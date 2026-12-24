import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpCapabilitiesResult } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { isProviderAvailable } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { withWorkspaceModels } from "../../mcp/OrchestratorMcpService.ts";
import { ProjectToolkit, type ProjectListRow } from "../../mcp/toolkits/project/tools.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import { checkProjectReady } from "../../project/ComputerSetup.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { RepositoryIdentityResolver } from "../../project/RepositoryIdentityResolver.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  type AgentModel,
  type AgentTurn,
  isProjectPath,
  TEAM_REQUEST_WORKFLOW,
  WorkflowAgentError,
  WorkflowAgents,
} from "../../workflows/WorkflowAgents.ts";

export interface ComputerCheckout {
  readonly environmentId: EnvironmentId;
  readonly computer: string;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly root: string;
  readonly repository: string | null;
  readonly ready: boolean;
  readonly model: AgentModel | undefined;
}

type TeamAgent = NonNullable<
  (typeof ProjectToolkit.tools.t3_project_list.successSchema.Type)["teamAgents"]
>[number];
type TeamProviders = Pick<
  ProviderRegistry["Service"],
  "refresh" | "runtimeModeLimits" | "awaitingFirstCheck"
>;
type TeamSettings = Pick<ServerSettingsService["Service"], "getSettings" | "managedPolicy">;

const modeFor = (ceiling: RuntimeMode, supported: readonly RuntimeMode[] | undefined) => {
  if (
    ceiling !== "approval-required" &&
    (!supported?.length || supported.includes("auto-accept-edits"))
  )
    return "auto-accept-edits";
  return !supported?.length || supported.includes("approval-required")
    ? "approval-required"
    : undefined;
};

function repositoryOf(project: ProjectListRow) {
  const identity = project.repositoryIdentity;
  if (!identity) return null;
  if (!identity.rootPath) return identity.canonicalKey;
  const relative = workspaceRelativeFilePath(project.workspaceRoot, identity.rootPath);
  if (!relative) return null;
  return relative === "." ? identity.canonicalKey : identity.canonicalKey + "::" + relative;
}

function target(
  environmentId: EnvironmentId,
  computer: string,
  project: ProjectListRow,
  selected: TeamAgent | undefined,
  preferred = project.defaultModelSelection,
) {
  const model =
    selected &&
    (preferred && preferred.instanceId === selected.instanceId && preferred.model === selected.model
      ? preferred
      : { instanceId: selected.instanceId, model: selected.model });
  const checkout: ComputerCheckout = {
    environmentId,
    computer,
    projectId: project.id,
    title: project.title,
    root: project.workspaceRoot,
    repository: repositoryOf(project),
    ready: selected !== undefined,
    model,
  };
  return { checkout, mode: selected?.runtimeMode };
}

const validProject = (project: ProjectListRow) =>
  !project.deletedAt &&
  !project.archivedAt &&
  !isProjectPath(project.id) &&
  !project.id.startsWith("\\");

export const teamAgentsFor = Effect.fn("TeamComputers.teamAgentsFor")(function* <R>(
  projects: readonly ProjectListRow[],
  providers: TeamProviders,
  settings: TeamSettings,
  check: (project: ProjectListRow) => Effect.Effect<boolean, never, R>,
  ceiling?: RuntimeMode,
) {
  const active = projects.filter(validProject);
  if (!active.length) return [];
  const config = yield* settings.getSettings;
  const snapshots = yield* providers.refresh(undefined, { requireFresh: true }).pipe(
    Effect.timeout("8 seconds"),
    Effect.orElseSucceed(() => []),
  );
  const pending = yield* providers.awaitingFirstCheck ?? Effect.succeed([]);
  const now = yield* Clock.currentTimeMillis;
  const available = snapshots.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      !provider.modelsRetained &&
      isProviderAvailable(provider) &&
      provider.status !== "error" &&
      provider.status !== "disabled" &&
      provider.auth.status === "authenticated" &&
      !pending.includes(provider.instanceId),
  );
  if (!available.length) return [];
  const choices = yield* Effect.forEach(
    active,
    (project) =>
      Effect.gen(function* () {
        if (!(yield* check(project))) return;
        const defaults = resolveProjectSettings(config, project.id, project).settings;
        const preferred = defaults.defaultModelSelection;
        const max =
          ceiling === "approval-required" ||
          settings.managedPolicy?.limits?.maxRuntimeMode === "approval-required"
            ? "approval-required"
            : defaults.defaultRuntimeMode;
        let first: TeamAgent | undefined;
        for (const provider of withWorkspaceModels(available, project.workspaceRoot)) {
          if (!resolveReportedProviderEnabled(defaults, project.id, provider)) continue;
          const limits = yield* providers.runtimeModeLimits({
            instanceId: provider.instanceId,
            scanCwd: project.workspaceRoot,
          });
          const supported = provider.supportedRuntimeModes;
          const usable = (["auto-accept-edits", "approval-required"] as const).filter(
            (mode) =>
              (!supported?.length || supported.includes(mode)) &&
              !limits.some((limit) => limit.mode === mode),
          );
          if (!usable.length) continue;
          const runtimeMode = modeFor(max, usable);
          if (!runtimeMode) continue;
          for (const model of provider.models) {
            if (exhaustedUsageWindow(provider, now, model.slug)) continue;
            const agent: TeamAgent = {
              projectId: project.id,
              instanceId: provider.instanceId,
              model: model.slug,
              runtimeMode,
            };
            if (preferred?.instanceId === provider.instanceId && preferred.model === model.slug)
              return agent;
            first ??= agent;
          }
        }
        return first;
      }),
    { concurrency: 4 },
  );
  return choices.filter((choice) => choice !== undefined);
});

export const makeTeamComputers = Effect.gen(function* () {
  const environment = yield* ServerEnvironment;
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof checkProjectReady>>>();
  return createTeamComputers({
    here: yield* environment.getEnvironmentId,
    environment,
    links: yield* PeerLinks,
    client: yield* PeerMcpClient,
    projects: yield* ProjectService,
    identities: yield* RepositoryIdentityResolver,
    providers: yield* ProviderRegistry,
    settings: yield* ServerSettingsService,
    agents: yield* WorkflowAgents,
    check: (project) => checkProjectReady(project).pipe(Effect.provide(services)),
  });
});

export function createTeamComputers({
  here,
  environment,
  links,
  client,
  projects,
  identities,
  providers,
  settings,
  agents,
  check,
}: {
  here: EnvironmentId;
  environment: Pick<ServerEnvironment["Service"], "getDescriptor">;
  links: Pick<PeerLinks["Service"], "list" | "disabled">;
  client: PeerMcpClient["Service"];
  projects: Pick<ProjectService["Service"], "getById">;
  identities: RepositoryIdentityResolver["Service"];
  providers: TeamProviders;
  settings: TeamSettings;
  check: (project: ProjectListRow) => Effect.Effect<boolean>;
  agents: WorkflowAgents["Service"];
}) {
  const local = Effect.fn("TeamComputers.local")(
    function* (projectId: ProjectId) {
      const project = yield* projects.getById(projectId).pipe(Effect.map(Option.getOrUndefined));
      if (!project || !validProject(project)) return [];
      const identity = yield* identities
        .resolve(project.workspaceRoot)
        .pipe(Effect.orElseSucceed(() => null));
      const defaults = resolveProjectSettings(
        yield* settings.getSettings,
        projectId,
        project,
      ).settings;
      const [choice] = yield* teamAgentsFor([project], providers, settings, check);
      return [
        target(
          here,
          (yield* environment.getDescriptor).label,
          { ...project, repositoryIdentity: identity },
          choice,
          defaults.defaultModelSelection,
        ),
      ];
    },
    Effect.orElseSucceed(() => []),
  );

  const remote = Effect.fn("TeamComputers.remote")(
    function* (link: PeerLinkSummary) {
      if (link.status !== "reachable" || link.access === "read-only" || link.environmentId === here)
        return [];
      const environmentId = link.environmentId;
      const limits = {
        runtimeMode: modeFor(link.access, undefined) ?? "approval-required",
        interactionMode: "default",
      } as const;
      const capabilities = client
        .call({
          environmentId,
          tool: "orchestrator_capabilities",
          arguments: {},
          limits,
          success: OrchestratorMcpCapabilitiesResult,
        })
        .pipe(
          Effect.timeout("8 seconds"),
          Effect.orElseSucceed(() => undefined),
        );
      const list = Effect.gen(function* () {
        const rows = new Map<
          ProjectId,
          { project: ProjectListRow; agent: TeamAgent | undefined }
        >();
        let cursor: number | null = 0;
        while (cursor !== null) {
          const page: typeof ProjectToolkit.tools.t3_project_list.successSchema.Type =
            yield* client.call({
              environmentId,
              tool: "t3_project_list",
              arguments: { cursor, limit: 100, checkTeamReadiness: true },
              limits,
              success: ProjectToolkit.tools.t3_project_list.successSchema,
            });
          const agents = new Map(page.teamAgents?.map((agent) => [agent.projectId, agent]));
          for (const project of page.projects)
            if (validProject(project))
              rows.set(project.id, { project, agent: agents.get(project.id) });
          if (page.nextCursor !== null && page.nextCursor <= cursor) break;
          cursor = page.nextCursor;
        }
        return [...rows.values()];
      });
      const [catalog, rows] = yield* Effect.all(
        [capabilities, list.pipe(Effect.timeout("10 seconds"))],
        { concurrency: 2 },
      );
      return rows.map(({ project, agent }) => {
        const provider = catalog?.providers.find(
          (item) => item.providerInstanceId === agent?.instanceId,
        );
        // The per-project result includes workspace-only models absent from the host catalog.
        const eligible =
          agent &&
          provider?.canRunChildTask &&
          !provider.constraints.length &&
          (!provider.runtimeModes?.length || provider.runtimeModes.includes(agent.runtimeMode)) &&
          (agent.runtimeMode === "approval-required" ||
            (limits.runtimeMode !== "approval-required" &&
              catalog?.runtimeMode !== "approval-required"));
        return target(environmentId, link.label, project, eligible ? agent : undefined);
      });
    },
    Effect.orElseSucceed(() => []),
  );

  const linked =
    links.disabled === undefined
      ? links.list.pipe(Effect.orElseSucceed(() => []))
      : Effect.succeed([]);
  const discover = Effect.fn("TeamComputers.discover")(function* (
    projectId: ProjectId,
  ): Effect.fn.Return<readonly ComputerCheckout[]> {
    const [own, others] = yield* Effect.all(
      [
        local(projectId),
        linked.pipe(Effect.flatMap((peers) => Effect.forEach(peers, remote, { concurrency: 6 }))),
      ],
      { concurrency: 2 },
    );
    return [...own, ...others.flat()].map(({ checkout }) => checkout);
  });

  const start = Effect.fn("TeamComputers.start")(function* (input: {
    readonly checkout: ComputerCheckout;
    readonly key: string;
    readonly requestId: string;
    readonly title: string;
    readonly prompt: string;
    /** Asked again once the checks here are done, right before the turn starts. */
    readonly allowed: Effect.Effect<boolean>;
  }): Effect.fn.Return<AgentTurn | null, WorkflowAgentError> {
    const { checkout } = input;
    const localTarget = checkout.environmentId === here;
    const peer = localTarget
      ? undefined
      : (yield* linked).find((link) => link.environmentId === checkout.environmentId);
    const candidates = localTarget
      ? yield* local(checkout.projectId)
      : peer
        ? yield* remote(peer)
        : [];
    const current = candidates.find(
      ({ checkout: candidate }) => candidate.projectId === checkout.projectId,
    );
    if (
      !checkout.ready ||
      !checkout.model ||
      !current?.mode ||
      !current.checkout.model ||
      current.checkout.root !== checkout.root ||
      current.checkout.repository !== checkout.repository ||
      current.checkout.model.instanceId !== checkout.model.instanceId ||
      current.checkout.model.model !== checkout.model.model
    ) {
      return yield* new WorkflowAgentError({
        reason: "The selected project or agent is no longer available on this computer.",
        final: true,
      });
    }
    if (!(yield* input.allowed)) return null;
    return yield* agents.start({
      key: input.key,
      origin: { runId: input.requestId, workflow: TEAM_REQUEST_WORKFLOW, step: input.key },
      title: input.title,
      prompt: input.prompt,
      outputSchema: undefined,
      model: current.checkout.model,
      project: checkout.projectId,
      environment: localTarget ? undefined : checkout.environmentId,
      thread: undefined,
      launch: {
        workspace: { type: "worktree", baseRef: "HEAD" },
        runtimeMode: current.mode,
        interactionMode: "default",
      },
    });
  });
  const lookup = ({ key, checkout }: { key: string; checkout: ComputerCheckout }) =>
    agents.lookupLaunch?.(key, checkout.projectId, checkout.environmentId) ?? Effect.succeed(null);
  return { discover, start, lookup, result: agents.result, interrupt: agents.interrupt };
}
