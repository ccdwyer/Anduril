/**
 * The MCP tool `anduril factory` uses to set up a Factory project from a terminal: the same
 * repository binding, verifier presets and recommended workflow as the Board's project setup,
 * through the same RPC gateways. Advertised only while Factory is on. Only a session the CLI
 * issued on this machine may call it: an agent turn must not change the checks that judge it.
 */
import {
  createIntakeWorkflow,
  FACTORY_REPOSITORY_PLUGIN,
  type FactoryAuthoringError,
  type FactoryPluginError,
  FactorySetupAction,
  FactorySetupState,
  OrchestratorMcpFailure,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  VerifierPlatform,
} from "@t3tools/contracts";
import {
  intakeStarterDraftId,
  prepareIntakeStarter,
} from "@t3tools/shared/factoryWorkflowProposals";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { DRpcGateway } from "../authoring/AuthoringGateways.ts";
import { canonicalDefinitionSha256 } from "../authoring/registry/CanonicalSerializer.ts";
import { FactoryOwnerCaller, type FactorySetupGrant } from "../roles/FactoryOwnerCaller.ts";
import { B2RpcGateway } from "../verification/VerificationGateways.ts";
import { projectVerifierSecretVariable } from "../verification/verifierSecrets.ts";

const FactorySetupTool = Tool.make("factory_setup", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    B2RpcGateway,
    DRpcGateway,
  ],
  description:
    "Set up a Factory project the way the Board's project setup does. Every action takes `projectId` and returns the project's setup. status: read it. bind_repository: confirm the project's Git checkout, with optional `baseBranch`, `worktreeRoot` (an absolute folder outside every checkout) and `repo` (owner/name). set_verifier: save `preset`, a verifier preset object whose `platform` is web, ios or android; `enabled` defaults to true. bind_secret / unbind_secret: bind `name`, a secret the `platform` verifier declares, to the project's own server variable, or remove that binding; never a value. publish_workflow: dry-run the recommended workflow and publish it.",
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
  yield* b2
    .bindPluginProject(
      {
        projectId: input.projectId,
        pluginName: FACTORY_REPOSITORY_PLUGIN,
        expectedUpdatedAtMs: repository.expectedUpdatedAtMs,
        config,
      },
      NO_SESSION,
    )
    .pipe(Effect.mapError(refused));
  return yield* readState(
    input.projectId,
    `Repository ${config.repoPath} confirmed: base branch ${config.baseBranch}, worktrees in ${config.worktreeRoot}.`,
  );
});

const decodePlatform = Schema.decodeUnknownOption(VerifierPlatform);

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
  const enabled = input.enabled ?? true;
  yield* b2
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
    .pipe(Effect.mapError(refused));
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
    yield* b2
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
      .pipe(Effect.mapError(refused));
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
  const { published } = yield* authoring
    .publishDraft(prepared.publish, NO_SESSION)
    .pipe(Effect.mapError(refused));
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
};

/**
 * The owner at a terminal: a session the `anduril` CLI issued on this machine, which no sign-in
 * flow can grant. Every agent turn, a Factory builder's or verifier's included, is refused,
 * whatever its runtime mode, as is every other client.
 */
const localOperator = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.thread === undefined && scope.client?.localOperator === true && !scope.client.linked
      ? Effect.succeed(SteeringAuthorId.make(`operator:${scope.client.label}`))
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Only the anduril CLI, run by the machine's owner, can change Factory setup. Agents and other clients cannot; use the Board instead.",
          }),
        ),
  ),
);

export const handlers = McpToolAccess.toLayer(FactorySetupToolkit, {
  // Setup decides which commands verifiers run on this machine, as the owner's work does.
  factory_setup: McpToolAccess.writesOwnerWork("change Factory setup", (input) =>
    Effect.gen(function* () {
      const actorId = yield* localOperator;
      const run = Effect.gen(function* () {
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
        }
      });
      return yield* run.pipe(
        Effect.provideService(FactoryOwnerCaller, { actorId, grant: GRANTS[input.action] }),
      );
    }),
  ),
});
