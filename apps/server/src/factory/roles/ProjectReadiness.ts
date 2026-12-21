import { starterReview } from "@t3tools/shared/factoryWorkflowProposals";
import { canonicalDefinitionSha256 } from "../authoring/registry/CanonicalSerializer.ts";
import { reviewerConfig } from "../execution/MemberProviders.ts";
import type { ServerSettingsService } from "../../serverSettings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  type FactoryProducts,
  PLAIN_SITE,
  PROJECT_CHECKS,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type SteeringAuthorId,
  WebVerifierPresetConfig,
  WorkflowDefId,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { projectCheckConflict } from "../evidence/mobileCoverage.ts";
import { offeredScripts } from "../execution/ProjectCheckSettings.ts";
import { suggestProducts } from "./ProjectProducts.ts";
import { isolationAvailable, isolationProblem } from "../verification/CandidateIsolation.ts";
import { ServerConfig } from "../../config.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import { isFilesystemRoot } from "../../worktreesDirectory.ts";
import type { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { DEFAULT_WORKFLOW_NAME } from "../intake/core/IntakeStorePort.ts";
import type { WorkflowExecutionDelegate } from "../workflows/WorkflowStarterPort.ts";
import { BlobStorageBackendPort } from "../ops/storage/BlobStorageBackendPort.ts";
import { LOCAL_COORDINATOR_WORKER_ID } from "../execution/LocalCoordinatorWorker.ts";
import { usesRemoteBuilder } from "../distributed/BuilderChoice.ts";
import { builderDefaults, readSavedBuilderModel } from "../execution/BuilderModel.ts";
import { readBuildsPin, readBuildsState } from "../execution/BuildsSwitch.ts";
import {
  awaitsFirstCheck,
  builderModelChoices,
  defaultModelProblem,
  matchLocalProvider,
  memberProviderPins,
  supportsMeteredModel,
} from "../execution/MemberProviders.ts";
import { modelPricing, readModelPrices } from "../execution/ProviderMeteredDispatcher.ts";
import {
  readAdminProjectRepository,
  resolveServerProjectWorkspaceBinding,
} from "../execution/ProjectWorkspaceBinding.ts";
import { checkProjectBase } from "../execution/WorktreeSessionCoordinator.ts";
import type { validateRepository } from "../intake/core/RepositorySetup.ts";
import {
  parseWebBuildCommand,
  webBuildToolProblem,
} from "../plugins/verifiers/VerifierRunnerFactory.ts";
import { isPlainSite, readPlainSiteAt } from "../plugins/verifiers/PlainSite.ts";
import { WEB_VERIFIER_PLUGIN_NAME } from "../plugins/verifiers/web/manifest.ts";
import { sanitizeWebPreviewUrl } from "../preview/WebPreviewSender.ts";

const setting = (name: string) => Config.String(name).pipe(Effect.orElseSucceed(() => ""));

const lstatIfPresent = (fs: FileSystem.FileSystem, path: string) =>
  fs.lstat(path).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );

// Delivery accepts [host/]owner/repository, not a clone URL or a local path.
export const pullRequestTarget = /^(?:[\w-]+(?:\.[\w-]+)*\/)?[\w-]+\/(?!\.+$)[\w.-]+$/;

export const makeProofStorageCheck = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig);
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const backend = yield* Effect.serviceOption(BlobStorageBackendPort);
  if (!fs || !path || Option.isNone(config) || Option.isSome(backend))
    return Effect.succeed("unavailable" as const);
  const { stateDir } = config.value;
  return Effect.gen(function* () {
    const root = yield* fs.lstat(stateDir);
    if (root.type !== "Directory" || !(root.mode & 0o100)) return "inaccessible" as const;
    if ((root.mode & 0o077) !== 0) return "permissions" as const;
    // ArtifactStore creates missing descendants on first use. Probe only the
    // nearest existing directory and never follow links out of private state.
    let dir = stateDir;
    for (const child of ["factory", "evidence"]) {
      const next = path.join(dir, child);
      const info = yield* lstatIfPresent(fs, next);
      if (!info) break;
      if (info.type !== "Directory" || !(info.mode & 0o100)) return "inaccessible" as const;
      dir = next;
    }
    yield* fs.access(dir, { readable: true, writable: true });
    return "protected" as const;
  }).pipe(Effect.orElseSucceed(() => "inaccessible" as const));
});

const readPreviewHost = Effect.fn("ProjectReadiness.readPreviewHost")(function* () {
  const raw = (yield* setting("T3CODE_FACTORY_WEB_PREVIEW_BASE_URL")).trim();
  if (!raw) return "local" as const;
  const url = yield* Effect.option(sanitizeWebPreviewUrl(raw));
  if (Option.isNone(url) || /[?#]/.test(url.value)) return "invalid" as const;
  return isLocalLoopbackHost(new URL(url.value).hostname)
    ? ("local" as const)
    : ("external" as const);
});

const readLocalWorker = Effect.fn("ProjectReadiness.readLocalWorker")(
  function* (
    projectId: ProjectId,
    sql: SqlClient.SqlClient,
    workers: WorkerRegistryPort["Service"],
  ) {
    const local = yield* workers.getWorker(LOCAL_COORDINATOR_WORKER_ID);
    if (Option.isNone(local)) return "on_demand" as const;
    const worker = local.value;
    if (worker.allowedProjectIds !== null && !worker.allowedProjectIds.includes(projectId))
      return "restricted" as const;
    if (
      worker.status !== "active" ||
      worker.labels.dispatch === "distributed" ||
      !worker.headlessSlotsTotal ||
      worker.blockedPools?.includes("headless")
    )
      return "inactive" as const;
    const now = yield* Clock.currentTimeMillis;
    const [scheduler] = yield* sql`
      SELECT 1 FROM sqlite_schema WHERE type='table' AND name='factory_scheduler_slots'`;
    // A placement consumes capacity before acquisition. Its lease occupies the same slot.
    const reservations = scheduler
      ? sql`UNION SELECT slot_id FROM factory_scheduler_slots
          WHERE worker_id=${LOCAL_COORDINATOR_WORKER_ID} AND pool_kind='headless' AND occupied_by_request_id IS NOT NULL`
      : sql``;
    const [row] = yield* sql<{ occupied: number }>`
      SELECT COUNT(*) AS occupied FROM (
        SELECT slot_id FROM factory_fleet_leases
        WHERE worker_id=${LOCAL_COORDINATOR_WORKER_ID} AND pool_kind='headless' AND active=1
          AND released_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms>${now}
        ${reservations}
      )`;
    return row && row.occupied < worker.headlessSlotsTotal
      ? ("available" as const)
      : ("busy" as const);
  },
  Effect.orElseSucceed(() => "unavailable" as const),
);

const decodeWebPreset = Schema.decodeUnknownOption(Schema.fromJsonString(WebVerifierPresetConfig));

export const webVerifierDisabledBy = Effect.gen(function* () {
  const all = (yield* setting("T3CODE_FACTORY_VERIFIERS_ENABLED")) !== "1";
  const web = (yield* setting("T3CODE_FACTORY_WEB_VERIFIER")) === "0";
  if (all) return web ? ("both" as const) : ("all" as const);
  return web ? ("web" as const) : undefined;
});

const webChecksOptIn = Effect.gen(function* () {
  return (
    Option.isNone(yield* Config.option(Config.String("T3CODE_FACTORY_VERIFIERS_ENABLED"))) &&
    (yield* Config.String("T3CODE_FACTORY_WEB_VERIFIER").pipe(Config.withDefault("1"))) !== "0" &&
    (yield* Config.String("T3CODE_FACTORY").pipe(Config.withDefault("1"))) === "1"
  );
}).pipe(Effect.orElseSucceed(() => false));

export const webVerifierEnabled = webVerifierDisabledBy.pipe(Effect.map((reason) => !reason));

const buildManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ scripts: Schema.Struct({ build: Schema.String }) })),
);

// Return only fixed recipes. A project's script text can contain private configuration.
const detectWebBuild = Effect.fn("ProjectReadiness.detectWebBuild")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, repo: string) {
    const root = yield* fs.realPath(repo);
    const file = (name: string) => lstatIfPresent(fs, path.join(root, name));
    const manifest = yield* file("package.json");
    if (manifest?.type === "File" && manifest.size <= 512 * 1024) {
      const decoded = buildManifest(yield* fs.readFileString(path.join(root, "package.json")));
      if (Option.isSome(decoded) && decoded.value.scripts.build.trim()) {
        if ((yield* file("package-lock.json"))?.type === "File")
          return "npm ci && npm run build" as const;
        return "npm run build" as const;
      }
    }
    if ((yield* file("build.mjs"))?.type === "File") return "node build.mjs" as const;
  },
  Effect.orElseSucceed(() => undefined),
);

function webBuildIssue(preset: ReturnType<typeof decodeWebPreset>) {
  if (Option.isNone(preset)) return "preset" as const;
  const url = URL.parse(preset.value.targetUrl);
  const validUrl = url?.protocol === "http:" || url?.protocol === "https:";
  if (!isPlainSite(preset.value.buildCommand) && !parseWebBuildCommand(preset.value.buildCommand))
    return validUrl ? ("command" as const) : ("preset" as const);
  return validUrl ? undefined : ("url" as const);
}

const readWebBinding = Effect.fn("ProjectReadiness.readWebBinding")(function* (
  projectId: ProjectId,
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{
    enabled: number;
    requires_review: number;
    config_json: string;
    updated_at_ms: number;
  }>`
    SELECT enabled, requires_review, config_json, updated_at_ms FROM factory_plugin_project_bindings
    WHERE project_id = ${projectId} AND plugin_name = ${WEB_VERIFIER_PLUGIN_NAME}
  `.pipe(Effect.orElseSucceed(() => null));
  if (!rows) return { webBuild: "unavailable", command: undefined } as const;
  const binding = rows[0];
  if (!binding) return { webBuild: "missing", command: undefined } as const;
  const preset = decodeWebPreset(binding.config_json);
  const issue = webBuildIssue(preset);
  return {
    webBuild: binding.requires_review
      ? "review"
      : !binding.enabled
        ? "disabled"
        : issue
          ? "invalid"
          : "configured",
    ...(!issue && binding.enabled && !binding.requires_review && Option.isSome(preset)
      ? { command: preset.value.buildCommand }
      : {}),
    webBindingUpdatedAtMs: binding.updated_at_ms,
    ...(issue ? { webBuildIssue: issue } : {}),
  } as const;
});

export function webToolStatus(problem: string | undefined) {
  if (problem === isolationProblem) return { isolationProblem };
  return problem ? { webToolProblem: problem } : {};
}

export const checkProjectBuildTool = Effect.fn("ProjectReadiness.checkProjectBuildTool")(function* (
  projectId: ProjectId,
  sql: SqlClient.SqlClient,
  workspaceRoot?: string,
) {
  const binding = yield* readWebBinding(projectId, sql);
  const configured = binding.command;
  if (configured) {
    const binding = yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql));
    return yield* Effect.promise(() =>
      webBuildToolProblem(configured, false, binding?.repoPath ?? workspaceRoot),
    );
  }
  if (!workspaceRoot) return "node";
  if (binding.webBuild === "missing") {
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    if (Option.isNone(fs)) return;
    const command = yield* detectWebBuild(
      fs.value,
      yield* Path.Path.pipe(Effect.provide(NodePath.layer)),
      workspaceRoot,
    );
    if (command)
      return yield* Effect.promise(() => webBuildToolProblem(command, false, workspaceRoot));
  }
});

export const readWebBuild = Effect.fn("ProjectReadiness.readWebBuild")(function* (
  projectId: ProjectId,
  sql: SqlClient.SqlClient,
) {
  return (yield* readWebBinding(projectId, sql)).webBuild;
});

const readDefaultWorkflowVersion = Effect.fn("ProjectReadiness.readDefaultWorkflowVersion")(
  function* (projectId: ProjectId, delegate: WorkflowExecutionDelegate | null | undefined) {
    if (!delegate) return "unavailable" as const;
    const workflowId = WorkflowDefId.make(DEFAULT_WORKFLOW_NAME);
    const result = yield* Effect.result(delegate.resolveEffectiveVersion(projectId, workflowId));
    if (result._tag === "Failure") return "unavailable" as const;
    if (Option.isNone(result.success)) return null;
    const { definition } = result.success.value;
    return definition.projectId === projectId && definition.workflowId === workflowId
      ? definition
      : ("unavailable" as const);
  },
);

export const writableDirectory = Effect.fn("ProjectReadiness.writableDirectory")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, target: string, worktree: boolean) {
    // Both publishers and the worktree runner create missing parents on first use.
    let dir = path.resolve(target);
    while (!(yield* lstatIfPresent(fs, dir))) {
      if (isFilesystemRoot(dir, path)) return false;
      dir = path.dirname(dir);
    }
    const real = yield* fs.realPath(dir);
    const info = yield* fs.stat(real);
    if (info.type !== "Directory" || !(info.mode & 0o111)) return false;
    // Resolving "." also checks that the server can traverse the directory.
    yield* fs.access(`${real}${path.sep}.`, { readable: true, writable: true });
    if (worktree) {
      if (dir === target && isFilesystemRoot(real, path)) return false;
      for (let parent = real; ; parent = path.dirname(parent)) {
        if (yield* lstatIfPresent(fs, path.join(parent, ".git"))) return false;
        if (isFilesystemRoot(parent, path)) break;
      }
    } else if (dir === path.resolve(target)) {
      // LiveWebPreviewTransport stores verification receipts and publication records here.
      for (const child of [".verified", ".preview-index"]) {
        const subdir = path.join(real, child);
        if (yield* lstatIfPresent(fs, subdir))
          yield* fs.access(`${subdir}${path.sep}.`, { readable: true, writable: true });
      }
    }
    return true;
  },
  Effect.orElseSucceed(() => false),
);

// The server setting decides for every project; otherwise the server permission and the owner's switch.
const executionReadiness = Effect.fn("ProjectReadiness.execution")(function* (
  projectId: ProjectId,
  sql: SqlClient.SqlClient,
) {
  const pin = yield* readBuildsPin;
  // One read decides everything shown, so the row can't disagree with itself.
  const read = yield* readBuildsState(sql, projectId).pipe(Effect.option);
  const saved = Option.getOrElse(read, () => ({ server: null, project: null }));
  const execution =
    pin === "on" ||
    (pin === "unset" &&
      Option.isSome(read) &&
      saved.server?.enabled === true &&
      saved.project?.enabled === true);
  return {
    execution,
    ...(pin !== "unset" ? { executionPinned: true } : {}),
    ...(pin === "unreadable" ? { executionUnreadable: true } : {}),
    ...(saved.project ? { executionUpdatedAtMs: saved.project.updatedAtMs } : {}),
    executionServerAllowed: saved.server?.enabled === true,
    ...(saved.server ? { executionServerUpdatedAtMs: saved.server.updatedAtMs } : {}),
  };
});

// Report only the switches and bindings the runtime can resolve without launching
// a worker. Paths, provider identities and configuration values stay on the host.
export const readProjectSetup = Effect.fn("ProjectReadiness.readProjectSetup")(function* (
  projectId: ProjectId,
  actorId: SteeringAuthorId,
  sql: SqlClient.SqlClient,
  workers: WorkerRegistryPort["Service"],
  delegate: WorkflowExecutionDelegate | null | undefined,
  providers: readonly ServerProvider[] | undefined,
  fs: FileSystem.FileSystem | undefined,
  checkRepository: typeof validateRepository,
  awaitingFirstCheck: readonly ProviderInstanceId[] = [],
  choice?: FactoryProducts,
  hasPhoneCheck = false,
  settings?: ServerSettingsService["Service"],
) {
  const workflow = yield* readDefaultWorkflowVersion(projectId, delegate);
  const active = typeof workflow === "object" ? workflow : null;
  const secondReview = active ? starterReview(active, canonicalDefinitionSha256) : null;
  const latest = active
    ? (yield* sql<{
        version: number;
      }>`SELECT version FROM factory_workflow_definitions WHERE project_id=${projectId} AND workflow_id=${active.workflowId} ORDER BY version DESC LIMIT 1`.pipe(
        Effect.orElseSucceed(() => []),
      ))[0]?.version
    : undefined;
  const config =
    settings &&
    providers?.some((p) => p.driver === "claudeAgent") &&
    (yield* HostProcess.Platform) !== "win32"
      ? yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const binding = yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql));
  const path = yield* Path.Path.pipe(Effect.provide(NodePath.layer));
  const absoluteDirectory = (value: string | undefined) =>
    value && !value.includes("\0") && path.isAbsolute(value) ? path.resolve(value) : null;
  const repo = absoluteDirectory(binding?.repoPath);
  const base = binding?.baseBranch;
  const root = absoluteDirectory(binding?.worktreeRoot);
  let baseRevision: string | undefined;
  const repositoryIssue =
    fs && binding && !binding.requiresConfirmation && repo && base
      ? yield* checkRepository({ ...binding, repo: binding.repo ?? "" }).pipe(
          Effect.flatMap(() => checkProjectBase(repo, base, !binding.repo)),
          Effect.tap((revision) =>
            Effect.sync(() => {
              baseRevision = revision;
            }),
          ),
          Effect.match({
            onSuccess: () => undefined,
            onFailure: (error) =>
              error._tag === "WorktreeSessionError"
                ? error.reason === "ancestry_violation"
                  ? ("history" as const)
                  : ("checkout" as const)
                : (error.repositoryIssue ?? ("checkout" as const)),
          }),
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => "checkout" as const),
        )
      : undefined;
  const preview = (yield* setting("T3CODE_FACTORY_WEB_PREVIEW_DIR")).trim();
  const remoteBuilder = yield* usesRemoteBuilder(sql, projectId).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const saved = yield* readSavedBuilderModel(sql, projectId).pipe(Effect.orElseSucceed(() => null));
  const { providerFamily, model, source } = builderDefaults(
    saved,
    yield* setting("T3CODE_FACTORY_DEFAULT_PROVIDER"),
    yield* setting("T3CODE_FACTORY_DEFAULT_MODEL"),
  );
  const pins = yield* memberProviderPins;
  const request = providerFamily && { projectId, providerFamily, model };
  const matched = !request
    ? ("unsupported" as const)
    : providers
      ? matchLocalProvider(pins, actorId, request, providers)
      : ("unavailable" as const);
  // A placeholder before the first check is not a verdict; it must never read as configured.
  const provider =
    matched === "unsupported" &&
    request &&
    providers &&
    awaitsFirstCheck(pins, actorId, request, providers, awaitingFirstCheck)
      ? ("checking" as const)
      : matched;
  const modelProblem = request ? defaultModelProblem(pins, actorId, request, providers) : undefined;
  const prices = yield* readModelPrices(sql).pipe(Effect.orElseSucceed(() => null));
  const pricing =
    providerFamily &&
    (typeof provider === "string" || supportsMeteredModel(provider, model)) &&
    prices
      ? modelPricing(providerFamily, model, prices)
      : null;
  const tariff = pricing?.tariff ?? null;
  const disabledBy = yield* webVerifierDisabledBy;
  const { command, ...web } = yield* readWebBinding(projectId, sql);
  const projectCommandsReady =
    choice === "other"
      ? yield* Effect.gen(function* () {
          if (yield* projectCheckConflict(sql, projectId)) return false;
          const { projectScripts } = yield* offeredScripts(sql, projectId);
          const selected = yield* sql<{
            script: string;
          }>`SELECT j.key AS script FROM factory_plugin_project_bindings b,json_each(b.config_json) j
      WHERE b.project_id=${projectId} AND b.plugin_name=${PROJECT_CHECKS} AND b.enabled=1 AND b.requires_review=0 AND j.type='true'`;
          return (
            selected.length > 0 &&
            selected.every(({ script }) => projectScripts.some((name) => name === script))
          );
        }).pipe(Effect.orElseSucceed(() => false))
      : undefined;
  const suggestedProducts =
    choice || web.webBuild === "configured" || web.webBuild === "unavailable"
      ? undefined
      : repo && fs
        ? yield* suggestProducts(fs, path, repo, hasPhoneCheck)
        : hasPhoneCheck
          ? ("phone" as const)
          : null;
  const webChecks = choice !== "phone" && choice !== "other" && !disabledBy;
  const undecided = web.webBuild === "missing" || ("webBuildIssue" in web && !!web.webBuildIssue);
  const detected = webChecks && repo && fs ? yield* detectWebBuild(fs, path, repo) : undefined;
  const webBuildCommand =
    undecided || (command !== undefined && isPlainSite(command)) ? detected : undefined;
  // A folder nobody confirmed yet has no base branch, so its current commit stands in.
  const revision = baseRevision ?? (binding?.requiresConfirmation ? "HEAD" : undefined);
  // Without a build command, the committed files can still be a website as they are.
  const plain =
    webChecks && !detected && repo && revision
      ? yield* Effect.tryPromise({
          try: (signal) => readPlainSiteAt(repo, revision, signal),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const plainSite = plain && !("reason" in plain) ? plain : undefined;
  const tool =
    webChecks && (command ?? webBuildCommand ?? (undecided && plainSite ? PLAIN_SITE : undefined));
  const problem = tool
    ? yield* Effect.promise(() => webBuildToolProblem(tool, true, repo ?? undefined))
    : (yield* Effect.promise(() => isolationAvailable(repo ?? undefined)))
      ? undefined
      : isolationProblem;
  return {
    actorId,
    projectId,
    ...webToolStatus(problem),
    ...(projectCommandsReady !== undefined ? { projectCommandsReady } : {}),
    ...(suggestedProducts !== undefined ? { suggestedProducts } : {}),
    localWorker: yield* readLocalWorker(projectId, sql, workers),
    ...(remoteBuilder ? { remoteBuilder } : {}),
    defaultProvider: typeof provider === "string" ? provider : ("configured" as const),
    ...(providerFamily && model
      ? {
          defaultModel: {
            providerFamily,
            model,
            source,
            ...(saved ? { updatedAtMs: saved.updatedAtMs } : {}),
            ...(saved?.effort ? { effort: saved.effort } : {}),
          },
        }
      : {}),
    ...(providers
      ? {
          modelChoices: builderModelChoices(providers).map((choice) => {
            const {
              builtIn,
              supplied,
              tariff: rate,
            } = modelPricing(choice.providerFamily, choice.model, prices ?? []);
            const match =
              choice.providerFamily === "claude" &&
              config &&
              rate &&
              matchLocalProvider(pins, actorId, { ...choice, projectId }, providers);
            const canReview =
              match &&
              typeof match !== "string" &&
              !awaitingFirstCheck.includes(match.instanceId) &&
              reviewerConfig(config!, projectId, match, choice.model, settings?.managedPolicy) &&
              choice.efforts?.some((e) => /^(low|medium|high|xhigh|max)$/.test(e.id));
            return {
              ...choice,
              ...(canReview ? { canReview: true } : {}),
              priced: prices !== null && !!rate,
              ...(builtIn
                ? {
                    builtInPrice: {
                      inputUsdPer1M: builtIn.inputUsdPer1M,
                      cachedInputUsdPer1M: builtIn.cachedInputUsdPer1M,
                      outputUsdPer1M: builtIn.outputUsdPer1M,
                    },
                  }
                : {}),
              ...(supplied ? { suppliedPrice: supplied } : {}),
            };
          }),
        }
      : {}),
    ...(modelProblem ? { defaultModelProblem: modelProblem } : {}),
    defaultPricing: tariff && {
      ...(pricing?.supplied && pricing.builtIn !== tariff ? { supplied: true } : {}),
      inputUsdPer1M: tariff.inputUsdPer1M,
      outputUsdPer1M: tariff.outputUsdPer1M,
      cachedInputUsdPer1M: tariff.cachedInputUsdPer1M,
    },
    workflowVersion: typeof workflow === "object" ? (workflow?.version ?? null) : workflow,
    ...(active && latest && latest > active.version ? { latestWorkflowVersion: latest } : {}),
    ...(secondReview === null ? {} : { secondReview: secondReview ?? ("custom" as const) }),
    ...web,
    ...(webBuildCommand ? { webBuildCommand } : {}),
    ...(plainSite
      ? {
          plainSite: {
            leftOut: plainSite.leftOut.length,
            leftOutNames: plainSite.leftOut.slice(0, 3),
          },
        }
      : {}),
    ...(undecided && plain && "reason" in plain ? { plainSiteRefusal: plain } : {}),
    ...(yield* executionReadiness(projectId, sql)),
    ...((yield* readAdminProjectRepository(projectId)) ? { repositoryManaged: true } : {}),
    ...(binding && !binding.requiresConfirmation && !binding.repo ? { localRepository: true } : {}),
    repository:
      !binding?.requiresConfirmation &&
      !!repo &&
      !!base &&
      !base.includes("\0") &&
      (!repositoryIssue || repositoryIssue === "worktree"),
    ...(repositoryIssue === "history" ? { repositoryHistoryConflict: true as const } : {}),
    ...(repositoryIssue === "branch" || repositoryIssue === "origin" ? { repositoryIssue } : {}),
    worktree:
      !binding?.requiresConfirmation &&
      repositoryIssue !== "worktree" &&
      !!root &&
      !isFilesystemRoot(root, path) &&
      (!repo || !isWithinRoot(path, root, repo)) &&
      (!fs || (yield* writableDirectory(fs, path, root, true))),
    webVerifier: !disabledBy,
    ...(disabledBy ? { webVerifierDisabledBy: disabledBy } : {}),
    ...(disabledBy === "all" && (yield* webChecksOptIn) ? { webChecksOptIn: true } : {}),
    webPreview: !!preview && (!fs || (yield* writableDirectory(fs, path, preview, false))),
    previewHost: yield* readPreviewHost(),
    pullRequests: (yield* setting("T3CODE_FACTORY_GITHUB_PR_ENABLED")) === "1",
    pullRequestTarget: !!binding?.baseBranch && pullRequestTarget.test(binding.repo ?? ""),
  };
});
