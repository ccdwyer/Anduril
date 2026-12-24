/**
 * The MCP tool `anduril factory` uses to set up a Factory project from a terminal: the same
 * repository binding, verifier presets and recommended workflow as the Board's project setup,
 * through the same RPC gateways. Advertised only while Factory is on. Only a session the CLI
 * issued on this machine may call it: an agent turn must not change the checks that judge it.
 */
import { ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  createIntakeWorkflow,
  type FactoryAuthoringError,
} from "@t3tools/contracts/factoryAuthoring";
import {
  FACTORY_REPOSITORY_PLUGIN,
  type FactoryPluginError,
  VerifierPlatform,
} from "@t3tools/contracts/factoryPlugins";
import {
  FactorySetupAction,
  FactorySetupGrantRequest,
  type FactorySetupGrantScope,
  FactorySetupGrantUse,
  FactorySetupState,
} from "@t3tools/contracts/factorySetup";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  intakeStarterDraftId,
  prepareIntakeStarter,
} from "@t3tools/shared/factoryWorkflowProposals";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { DRpcGateway } from "../authoring/AuthoringGateways.ts";
import { canonicalDefinitionSha256 } from "../authoring/registry/CanonicalSerializer.ts";
import { FactoryOwnerCaller, type FactorySetupGrant } from "../roles/FactoryOwnerCaller.ts";
import { B2RpcGateway } from "../verification/VerificationGateways.ts";
import { projectVerifierSecretVariable } from "../verification/verifierSecrets.ts";
import * as SetupGrants from "./SetupGrants.ts";

const FactorySetupTool = Tool.make("factory_setup", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    B2RpcGateway,
    DRpcGateway,
    SqlClient.SqlClient,
  ],
  description:
    "Set up a Factory project the way the Board's project setup does. Every action takes `projectId` and returns the project's setup. status: read it. bind_repository: confirm the project's Git checkout, with optional `baseBranch`, `worktreeRoot` (an absolute folder outside every checkout) and `repo` (owner/name). set_verifier: save `preset`, a verifier preset object whose `platform` is web, ios or android; `enabled` defaults to true. bind_secret / unbind_secret: bind `name`, a secret the `platform` verifier declares, to the project's own server variable, or remove that binding; never a value. publish_workflow: dry-run the recommended workflow and publish it. use_devices: check that the call's setup grant covers device commands, which the CLI then runs on this machine; with `platform`, also that it may change that platform's preset. grant_setup and revoke_setup_grants are the owner's alone. A call made under a setup grant passes `setupGrant`, which the CLI fills in.",
  parameters: Schema.Struct({
    action: FactorySetupAction,
    projectId: ProjectId,
    baseBranch: Schema.optional(TrimmedNonEmptyString),
    worktreeRoot: Schema.optional(TrimmedNonEmptyString),
    repo: Schema.optional(Schema.String),
    preset: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    enabled: Schema.optional(Schema.Boolean),
    platform: Schema.optional(VerifierPlatform),
    name: Schema.optional(TrimmedNonEmptyString),
    request: Schema.optional(FactorySetupGrantRequest),
    setupGrant: Schema.optional(FactorySetupGrantUse),
  }),
  success: FactorySetupState,
}).annotate(Tool.Destructive, false);

export const FactorySetupToolkit = Toolkit.make(FactorySetupTool);

type Params = typeof FactorySetupTool.parametersSchema.Type;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const REPOSITORY_FIXES: Record<NonNullable<FactoryPluginError["repositoryIssue"]>, string> = {
  checkout: "Use the Git checkout at the project folder.",
  branch: "Choose a local base branch with a commit.",
  worktree: "Choose a writable absolute worktree folder outside every Git checkout.",
  origin: "Use a single origin push URL that matches the repository.",
  managed: "The server administrator manages this repository binding.",
};

const refused = (error: FactoryPluginError | FactoryAuthoringError) =>
  invalid(
    error._tag === "FactoryPluginError" && error.repositoryIssue
      ? `${error.message} ${REPOSITORY_FIXES[error.repositoryIssue]}`
      : error.message,
  );

// The caller has no browser session; FactoryOwnerCaller, provided below, is what authorizes it.
const NO_SESSION = { subject: MCP_CLIENT_SUBJECT, scopes: [] };

/** Under a setup grant: the guard every write goes through, and the grant's scopes. */
const SetupGrantInForce = Context.Reference<{
  readonly guardWrite: SetupGrants.GuardWrite;
  readonly scopes: ReadonlyArray<FactorySetupGrantScope>;
} | null>("t3/factory/setup/SetupGrantInForce", { defaultValue: () => null });

const guarded = <A, E, R>(write: Effect.Effect<A, E, R>) =>
  Effect.flatMap(SetupGrantInForce, (grant) => (grant ? grant.guardWrite(write) : write));

const verifierPluginName = (platform: VerifierPlatform) => `factory.verifier.${platform}`;

/** Runs `effect` with only `grant`, replacing whatever grant the caller held. */
const withGrant = Effect.fn("FactorySetupTools.withGrant")(function* <A, E, R>(
  grant: FactorySetupGrant,
  effect: Effect.Effect<A, E, R>,
) {
  const { actorId } = yield* FactoryOwnerCaller;
  return yield* effect.pipe(Effect.provideService(FactoryOwnerCaller, { actorId, grant }));
});

const readState = (projectId: ProjectId, change: string | null) =>
  withGrant("read_setup", readStateWithGrant(projectId, change));

const readStateWithGrant = Effect.fn("FactorySetupTools.readState")(function* (
  projectId: ProjectId,
  change: string | null,
) {
  const b2 = yield* B2RpcGateway;
  const authoring = yield* DRpcGateway;
  const harness = yield* b2
    .listPlugins({ projectId, kind: "harness" }, NO_SESSION)
    .pipe(Effect.mapError(refused));
  const verifiers = yield* b2
    .listPlugins({ projectId, kind: "verifier" }, NO_SESSION)
    .pipe(Effect.mapError(refused));
  if (!harness.repositorySetup)
    return yield* invalid("Repository setup is unavailable on this server.");
  const starter = createIntakeWorkflow(projectId);
  const { definitions } = yield* authoring
    .listDefinitions({ projectId }, NO_SESSION)
    .pipe(Effect.mapError(refused));
  const published = definitions.find((item) => item.workflowId === starter.workflowId);
  return {
    projectId,
    repository: harness.repositorySetup,
    verifiers: VerifierPlatform.literals.flatMap((platform) => {
      const pluginName = verifierPluginName(platform);
      if (!verifiers.plugins.some((plugin) => plugin.name === pluginName)) return [];
      const binding = verifiers.bindings.find((item) => item.pluginName === pluginName);
      return [
        {
          platform,
          pluginName: TrimmedNonEmptyString.make(pluginName),
          enabled: binding?.enabled ?? false,
          preset: binding?.config ?? null,
          updatedAtMs: binding?.updatedAtMs ?? null,
          secrets: (verifiers.verifierSecrets ?? []).filter(
            (secret) => secret.pluginName === pluginName,
          ),
        },
      ];
    }),
    workflow: {
      workflowId: starter.workflowId,
      activeVersion: published?.activeVersion ?? null,
      recommended:
        published?.activeVersion != null &&
        published.canonicalSha256 === canonicalDefinitionSha256(starter),
    },
    change,
  } satisfies FactorySetupState;
});

const bindRepository = Effect.fn("FactorySetupTools.bindRepository")(function* (input: Params) {
  const { repository } = yield* readState(input.projectId, null);
  if (repository.status === "not_git")
    return yield* invalid(`${repository.repoPath} is not a Git checkout.`);
  if (repository.status === "managed") return yield* invalid(REPOSITORY_FIXES.managed);
  const config = {
    repoPath: repository.repoPath,
    repo: (input.repo ?? repository.repo).trim(),
    baseBranch: input.baseBranch ?? repository.baseBranch,
    worktreeRoot: input.worktreeRoot ?? repository.worktreeRoot,
  };
  const b2 = yield* B2RpcGateway;
  yield* guarded(
    b2
      .bindPluginProject(
        {
          projectId: input.projectId,
          pluginName: FACTORY_REPOSITORY_PLUGIN,
          expectedUpdatedAtMs: repository.expectedUpdatedAtMs,
          config,
        },
        NO_SESSION,
      )
      .pipe(Effect.mapError(refused)),
  );
  return yield* readState(
    input.projectId,
    `Repository ${config.repoPath} confirmed: base branch ${config.baseBranch}, worktrees in ${config.worktreeRoot}.`,
  );
});

const decodePlatform = Schema.decodeUnknownOption(VerifierPlatform);

/**
 * Device commands run on the CLI's machine once this passes. With `platform`, the command will
 * also write that platform's preset, so the grant must allow what set_verifier will ask then.
 */
const useDevices = Effect.fn("FactorySetupTools.useDevices")(function* (input: Params) {
  const grant = yield* SetupGrantInForce;
  const platform = input.platform;
  if (grant !== null && platform !== undefined) {
    if (!grant.scopes.includes("verifier"))
      return yield* denied(
        `Writing the device into the ${platform} preset needs the verifier scope as well as devices.`,
      );
    const listed = yield* (yield* B2RpcGateway)
      .listPlugins({ projectId: input.projectId, kind: "verifier" }, NO_SESSION)
      .pipe(Effect.mapError(refused));
    const pluginName = verifierPluginName(platform);
    const secretsRefusal = boundSecretsRefusal(
      grant,
      platform,
      listed.bindings.find((item) => item.pluginName === pluginName),
    );
    if (secretsRefusal !== null) return yield* denied(secretsRefusal);
  }
  return yield* readState(input.projectId, "Device commands are allowed.");
});

/** The preset decides where its bound secrets are typed, so changing it reaches them. */
const boundSecretsRefusal = (
  grant: { readonly scopes: ReadonlyArray<string> } | null,
  platform: string,
  binding: { readonly secretBindings?: Readonly<Record<string, unknown>> } | undefined,
) =>
  grant !== null &&
  !grant.scopes.includes("secrets") &&
  Object.keys(binding?.secretBindings ?? {}).length > 0
    ? `The ${platform} verifier has bound secrets, and its preset decides where they are used. Changing it under a setup grant needs the secrets scope as well as verifier.`
    : null;

const setVerifier = Effect.fn("FactorySetupTools.setVerifier")(function* (input: Params) {
  const preset = input.preset;
  if (preset === undefined) return yield* invalid("This action needs `preset`.");
  const platform = decodePlatform(preset.platform);
  if (platform._tag === "None")
    return yield* invalid('The preset needs "platform": "web", "ios" or "android".');
  const b2 = yield* B2RpcGateway;
  const pluginName = TrimmedNonEmptyString.make(verifierPluginName(platform.value));
  const listed = yield* b2
    .listPlugins({ projectId: input.projectId, kind: "verifier" }, NO_SESSION)
    .pipe(Effect.mapError(refused));
  if (!listed.plugins.some((plugin) => plugin.name === pluginName))
    return yield* invalid(
      `This server has no ${platform.value} verifier. Check that it is enabled.`,
    );
  const binding = listed.bindings.find((item) => item.pluginName === pluginName);
  const secretsRefusal = boundSecretsRefusal(yield* SetupGrantInForce, platform.value, binding);
  if (secretsRefusal !== null) return yield* denied(secretsRefusal);
  const enabled = input.enabled ?? true;
  yield* guarded(
    b2
      .bindPluginProject(
        {
          projectId: input.projectId,
          pluginName,
          enabled,
          expectedUpdatedAtMs: binding?.updatedAtMs ?? null,
          config: preset,
          ...(binding ? { secretBindings: binding.secretBindings } : {}),
        },
        NO_SESSION,
      )
      .pipe(Effect.mapError(refused)),
  );
  const verb = binding === undefined ? "added" : "updated";
  return yield* readState(
    input.projectId,
    `The ${platform.value} verifier preset was ${verb} and is ${enabled ? "on" : "off"}.`,
  );
});

/** Binds or unbinds one declared secret; the preset stays exactly as it is saved. */
const setSecret = Effect.fn("FactorySetupTools.setSecret")(function* (
  input: Params,
  bind: boolean,
) {
  const { platform, name } = input;
  if (platform === undefined || name === undefined)
    return yield* invalid("This action needs `platform` and `name`.");
  const b2 = yield* B2RpcGateway;
  const pluginName = TrimmedNonEmptyString.make(verifierPluginName(platform));
  const listed = yield* b2
    .listPlugins({ projectId: input.projectId, kind: "verifier" }, NO_SESSION)
    .pipe(Effect.mapError(refused));
  const plugin = listed.plugins.find((item) => item.name === pluginName);
  if (!plugin)
    return yield* invalid(`This server has no ${platform} verifier. Check that it is enabled.`);
  if (!plugin.secretNames.includes(name))
    return yield* invalid(
      plugin.secretNames.length === 0
        ? `The ${platform} verifier declares no secrets.`
        : `The ${platform} verifier does not declare ${name}. It declares ${plugin.secretNames.join(", ")}.`,
    );
  const binding = listed.bindings.find((item) => item.pluginName === pluginName);
  if (!binding)
    return yield* invalid(
      `The project has no ${platform} preset yet. Add one before binding its secrets.`,
    );
  const variable = projectVerifierSecretVariable(input.projectId, name);
  const { [name]: _previous, ...others } = binding.secretBindings;
  if (bind ? binding.secretBindings[name] !== variable : _previous !== undefined)
    yield* guarded(
      b2
        .bindPluginProject(
          {
            projectId: input.projectId,
            pluginName,
            enabled: binding.enabled,
            expectedUpdatedAtMs: binding.updatedAtMs,
            config: binding.config,
            secretBindings: bind
              ? { ...others, [name]: TrimmedNonEmptyString.make(variable) }
              : others,
          },
          NO_SESSION,
        )
        .pipe(Effect.mapError(refused)),
    );
  const state = yield* readState(input.projectId, null);
  const present = state.verifiers
    .find((verifier) => verifier.platform === platform)
    ?.secrets.find((secret) => secret.name === name)?.present;
  return {
    ...state,
    change: !bind
      ? `${name} is not bound for the ${platform} verifier.`
      : present
        ? `${name} is bound to ${variable}, which the running server has.`
        : `${name} is bound to ${variable}. Set that variable in the server's environment and restart the server.`,
  };
});

const publishWorkflow = Effect.fn("FactorySetupTools.publishWorkflow")(function* (
  input: Params,
  actorId: SteeringAuthorId,
) {
  const { projectId } = input;
  const before = yield* readState(projectId, null);
  if (before.workflow.recommended) return before;
  if (before.workflow.activeVersion !== null)
    return yield* invalid(
      `Version ${before.workflow.activeVersion} of ${before.workflow.workflowId} is published and differs from the recommended workflow. Change it in the Board's Designer.`,
    );
  const authoring = yield* DRpcGateway;
  const { drafts } = yield* authoring
    .listDrafts({ projectId, workflowId: before.workflow.workflowId }, NO_SESSION)
    .pipe(Effect.mapError(refused));
  const digest = canonicalDefinitionSha256(createIntakeWorkflow(projectId));
  const savedDraft =
    drafts.find(
      (draft) =>
        draft.draftId === intakeStarterDraftId(projectId) &&
        draft.baseVersion === 0 &&
        canonicalDefinitionSha256(draft.definition) === digest,
    ) ?? null;
  if (drafts.some((draft) => draft !== savedDraft))
    return yield* invalid(
      "A draft of this workflow is open in the Board's Designer. Review it there before publishing.",
    );
  const prepared = yield* prepareIntakeStarter({
    projectId,
    actorId,
    savedDraft,
    digest: canonicalDefinitionSha256,
    validate: (request) =>
      authoring.validateDefinition(request, NO_SESSION).pipe(Effect.map((out) => out.result)),
    save: (request) =>
      authoring.saveDraft(request, NO_SESSION).pipe(Effect.map((out) => out.draft)),
    dryRun: (request) =>
      authoring.runDryRun(request, NO_SESSION).pipe(Effect.map((out) => out.report)),
  }).pipe(Effect.mapError(refused));
  switch (prepared.status) {
    case "invalid":
      return yield* invalid(
        prepared.issues.map((issue) => issue.message).join(" ") ||
          "The recommended workflow did not pass validation.",
      );
    case "conflict":
      return yield* invalid("The workflow draft changed while it was being prepared. Try again.");
    case "unverified":
      return yield* invalid(
        "The dry run did not pass for the recommended workflow, so nothing was published.",
      );
  }
  const { published } = yield* guarded(
    authoring.publishDraft(prepared.publish, NO_SESSION).pipe(Effect.mapError(refused)),
  );
  return yield* readState(
    projectId,
    `Published version ${published.definition.version} of ${published.definition.workflowId}.`,
  );
});

const GRANTS: Record<Params["action"], FactorySetupGrant> = {
  status: "read_setup",
  bind_repository: "bind_repository",
  set_verifier: "set_verifier",
  bind_secret: "set_verifier_secrets",
  unbind_secret: "set_verifier_secrets",
  publish_workflow: "publish_recommended_workflow",
  grant_setup: "read_setup",
  revoke_setup_grants: "read_setup",
  use_devices: "read_setup",
};

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const storeFailed = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Factory could not record the setup grant, so nothing was changed.",
  });

/**
 * A session the `anduril` CLI issued on this machine, which no sign-in flow can grant: the owner
 * at a terminal, or, with a setup grant, the supervised agent the owner granted. Every agent
 * turn, a Factory builder's or verifier's included, is refused, as is every other client.
 */
const localCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.thread === undefined && scope.client?.localOperator === true && !scope.client.linked
      ? Effect.succeed({ label: scope.client.label, sessionId: scope.client.sessionId })
      : Effect.fail(
          denied(
            "Only the anduril CLI, run by the machine's owner, can change Factory setup. Agents and other clients cannot; use the Board instead.",
          ),
        ),
  ),
);

/**
 * Why a thread may not use a setup grant, or null if it may. A grant is for a person's own
 * thread: never a Factory builder, verifier or PM, a workflow step, a subagent, a thread another
 * agent or environment started, or any thread whose root is one of these.
 */
const threadRefusal = Effect.fn("FactorySetupTools.threadRefusal")(function* (
  threadId: string | null,
  projectId: ProjectId,
) {
  if (threadId === null) return null;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const shellOf = (id: string) =>
    threads.getThreadShell(ThreadId.make(id)).pipe(Effect.orElseSucceed(() => null));
  const roleOf = (id: string) =>
    sql<{
      readonly role: string;
    }>`SELECT role FROM factory_thread_roles WHERE thread_id = ${id}`.pipe(
      Effect.map(([row]) => row?.role ?? null),
      Effect.orElseSucceed(() => null),
    );
  const shell = yield* shellOf(threadId);
  if (shell === null || shell.deletedAt !== null)
    return `Thread ${threadId} is not a thread on this server.`;
  if (shell.projectId !== projectId) return `Thread ${threadId} belongs to another project.`;
  const root =
    shell.lineage.rootThreadId === shell.id ? shell : yield* shellOf(shell.lineage.rootThreadId);
  for (const thread of [shell, root]) {
    if (
      thread === null ||
      thread.id.startsWith("factory:") ||
      thread.createdBy !== "user" ||
      thread.workflowRun !== undefined ||
      thread.lineage.workflowStep === true ||
      thread.lineage.relationshipToParent === "subagent" ||
      thread.linkOrigin !== undefined ||
      thread.delegatedFrom !== undefined ||
      (yield* roleOf(thread.id)) === "pm"
    )
      return `Thread ${threadId} is run by Factory or by another agent, and such sessions cannot use a setup grant.`;
  }
  return null;
});

const grantSetup = Effect.fn("FactorySetupTools.grantSetup")(function* (
  input: Params,
  issuedBy: SteeringAuthorId,
) {
  const request = input.request;
  if (request === undefined) return yield* invalid("This action needs `request`.");
  if (request.threadId !== undefined) {
    const refusal = yield* threadRefusal(request.threadId, input.projectId);
    if (refusal !== null) return yield* invalid(refusal);
  }
  const issued = yield* SetupGrants.issue({ projectId: input.projectId, request, issuedBy }).pipe(
    Effect.catchTags({
      SetupGrantRefused: (refusal) => Effect.fail(invalid(refusal.message)),
      SqlError: () => Effect.fail(storeFailed()),
    }),
  );
  return {
    ...(yield* readState(input.projectId, `Setup grant ${issued.grantId} issued.`)),
    issuedGrant: issued,
  };
});

const revokeGrants = Effect.fn("FactorySetupTools.revokeGrants")(function* (input: Params) {
  const count = yield* SetupGrants.revokeAll().pipe(Effect.mapError(storeFailed));
  return yield* readState(
    input.projectId,
    count === 0
      ? "No setup grant was in force."
      : `Revoked ${count === 1 ? "the setup grant" : `${count} setup grants`} in force.`,
  );
});

const runAction = Effect.fn("FactorySetupTools.runAction")(
  function* (input: Params, actorId: SteeringAuthorId) {
    switch (input.action) {
      case "status":
        return yield* readState(input.projectId, null);
      case "bind_repository":
        return yield* bindRepository(input);
      case "set_verifier":
        return yield* setVerifier(input);
      case "bind_secret":
        return yield* setSecret(input, true);
      case "unbind_secret":
        return yield* setSecret(input, false);
      case "publish_workflow":
        return yield* publishWorkflow(input, actorId);
      case "grant_setup":
        return yield* grantSetup(input, actorId);
      case "revoke_setup_grants":
        return yield* revokeGrants(input);
      case "use_devices":
        return yield* useDevices(input);
    }
  },
  (effect, input, actorId) =>
    effect.pipe(
      Effect.provideService(FactoryOwnerCaller, { actorId, grant: GRANTS[input.action] }),
    ),
);

const grantRefused = (refusal: { readonly message: string }) =>
  Effect.fail(denied(refusal.message));
const grantStoreFailed = () => Effect.fail(storeFailed());

/** Runs an action under a setup grant: recorded before it runs, and stopped when the grant ends. */
const runGranted = Effect.fn("FactorySetupTools.runGranted")(function* (
  input: Params,
  use: FactorySetupGrantUse,
  sessionId: string,
) {
  const started = yield* SetupGrants.begin({
    use,
    sessionId,
    projectId: input.projectId,
    action: input.action,
    threadRefusal: threadRefusal(use.threadId, input.projectId),
  }).pipe(Effect.catchTags({ SetupGrantRefused: grantRefused, SqlError: grantStoreFailed }));
  const actorId = SteeringAuthorId.make(
    `${started.grantId} thread:${use.threadId ?? "outside Anduril threads"}`,
  );
  return yield* SetupGrants.runWhileInForce(started, (guardWrite) =>
    runAction(input, actorId).pipe(
      Effect.provideService(SetupGrantInForce, { guardWrite, scopes: started.scopes }),
    ),
  ).pipe(Effect.catchTags({ SetupGrantEnded: grantRefused, SqlError: grantStoreFailed }));
});

export const handlers = McpToolAccess.toLayer(FactorySetupToolkit, {
  // Setup decides which commands verifiers run on this machine, as the owner's work does.
  factory_setup: McpToolAccess.writesOwnerWork("change Factory setup", (input) =>
    Effect.gen(function* () {
      const caller = yield* localCaller;
      if (input.setupGrant !== undefined)
        return yield* runGranted(input, input.setupGrant, caller.sessionId);
      return yield* runAction(input, SteeringAuthorId.make(`operator:${caller.label}`)).pipe(
        Effect.catchTags({ SetupGrantEnded: grantRefused, SqlError: grantStoreFailed }),
      );
    }),
  ),
});
