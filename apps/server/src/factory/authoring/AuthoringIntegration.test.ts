// oxlint-disable effecttsgo/node-builtin-import -- Real temp workspace fixture for R2-S3-04 on-disk SHA-256 verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import {
  canonicalDefinitionSha256,
  parseCanonicalWorkflow,
} from "./registry/CanonicalSerializer.ts";
import * as B2Runtime from "../verification/VerificationRuntime.ts";
import { layerEnvironmentAuthTest } from "../../auth/EnvironmentAuth.testkit.ts";
import * as C1Runtime from "../fleet/FleetRuntime.ts";
import * as C2Runtime from "../intake/IntakeRuntime.ts";
import { WorkflowCompositionPort } from "../workflows/WorkflowCompositionPort.ts";
import * as FactoryWorkflowInterpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import { approvalGateDecisionId } from "../interpreter/StepGovernance.ts";
import { ProjectRoleStore } from "../roles/ProjectRoleStore.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { PromptTemplateResolverPort } from "../steering/templates/promptTemplates.ts";
import { hasPendingDMigrations, runDMigrations } from "./AuthoringMigrations.ts";
import * as DRuntime from "./AuthoringRuntime.ts";
import { DHttpGateway, DRpcGateway, type DRpcSession } from "./AuthoringGateways.ts";
import { DryRunSandboxPort } from "./sandbox/DryRunSandboxPort.ts";
import { PromptTemplateStorePort } from "./templates/PromptTemplateStorePort.ts";
import { TrustedActionRegistryPort } from "./registry/TrustedActionRegistryPort.ts";
import { WorkflowDefinitionStorePort } from "./registry/WorkflowDefinitionStorePort.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";

const PROJECT_A = ProjectId.make("proj-d-e2e");
const WF_ID = WorkflowDefId.make("wf-d-full-pipeline");
const ACTION_SIGN = TrustedActionId.make("verify-release-signature");
const ACTION_SCRIPT_SOURCE =
  "// Trusted action fixture for Milestone D E2E integration\nexport const verify = () => true;\n";
const ACTION_SHA = NodeCrypto.createHash("sha256")
  .update(ACTION_SCRIPT_SOURCE, "utf8")
  .digest("hex") as Sha256Hex;

const createTrustedActionWorkspace = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-d-e2e-ws-"));
  const scriptPath = NodePath.join(dir, "scripts", "trusted", "verifyReleaseSignature.ts");
  NodeFS.mkdirSync(NodePath.dirname(scriptPath), { recursive: true });
  NodeFS.writeFileSync(scriptPath, ACTION_SCRIPT_SOURCE, "utf8");
  return dir;
};

const PM_ACTOR = SteeringAuthorId.make("actor-pm-d");
const ADMIN1_ACTOR = SteeringAuthorId.make("actor-admin1-d");
const ADMIN2_ACTOR = SteeringAuthorId.make("actor-admin2-d");
const OWNER_ACTOR = SteeringAuthorId.make("actor-owner-d");

const PM_SESSION: DRpcSession = {
  subject: "sub-pm-d",
  scopes: [AuthOrchestrationReadScope],
};
const ADMIN1_SESSION: DRpcSession = {
  subject: "sub-admin1-d",
  scopes: [AuthOrchestrationReadScope],
};
const ADMIN2_SESSION: DRpcSession = {
  subject: "sub-admin2-d",
  scopes: [AuthOrchestrationReadScope],
};
const OWNER_SESSION: DRpcSession = {
  subject: "sub-owner-d",
  scopes: [AuthOrchestrationReadScope],
};

const nodeId = (raw: string) => WorkflowNodeId.make(raw);

const makeFullDeclarativeWorkflowV1 = (overrides?: {
  readonly name?: string;
  readonly refinerVersion?: number;
}): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: TrimmedNonEmptyString.make(overrides?.name ?? "Full Declarative Release Pipeline v1"),
  entryNodeId: nodeId("n-refine"),
  pinnedTemplates: {
    refiner: overrides?.refinerVersion ?? 1,
    builder: 1,
  },
  nodes: [
    {
      nodeId: nodeId("n-refine"),
      kind: "step",
      label: TrimmedNonEmptyString.make("Refine Spec"),
      templateId: "refiner",
      budget: { maxTurns: 4, maxDurationMs: 60_000, maxCostUsd: 2 },
    },
    {
      nodeId: nodeId("n-call-verify"),
      kind: "call",
      label: TrimmedNonEmptyString.make("Call Preview Verifier"),
      callTarget: {
        workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
        version: 1,
      },
      timeoutMs: 30_000,
      slotHandoff: "transfer_to_child",
    },
    {
      nodeId: nodeId("n-send-notes"),
      kind: "send_task",
      label: TrimmedNonEmptyString.make("Send Release Notes Task"),
      taskTarget: {
        workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
        version: 1,
      },
      cancellationPolicy: "independent",
      taskBudget: { maxDurationMs: 30_000, maxCostUsd: 1 },
    },
    {
      nodeId: nodeId("n-fanout"),
      kind: "fanout",
      label: TrimmedNonEmptyString.make("Parallel Checks"),
      fanOutBounds: {
        joinNodeId: nodeId("n-join"),
        maxBranches: 4,
        maxConcurrency: 2,
      },
    },
    {
      nodeId: nodeId("n-check-web"),
      kind: "step",
      label: TrimmedNonEmptyString.make("Web Build Check"),
      templateId: "builder",
    },
    {
      nodeId: nodeId("n-check-api"),
      kind: "step",
      label: TrimmedNonEmptyString.make("API Contract Check"),
      templateId: "builder",
    },
    {
      nodeId: nodeId("n-join"),
      kind: "join",
      label: TrimmedNonEmptyString.make("Join Checks"),
      fanOutNodeId: nodeId("n-fanout"),
      joinPolicy: "all",
    },
    {
      nodeId: nodeId("n-gate"),
      kind: "approval_gate",
      label: TrimmedNonEmptyString.make("Owner Release Gate"),
      approvalGate: {
        gateId: TrimmedNonEmptyString.make("gate-release-prod"),
        requiredRole: "owner",
        promptTitle: TrimmedNonEmptyString.make("Approve production release?"),
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: nodeId("n-sign"),
      kind: "trusted_action",
      label: TrimmedNonEmptyString.make("Verify Release Signature"),
      trustedAction: {
        actionId: ACTION_SIGN,
        version: 1,
        contentSha256: ACTION_SHA,
        displayLabel: TrimmedNonEmptyString.make("Verify Release Signature"),
        editable: false,
      },
    },
  ],
  edges: [
    { edgeId: "e-1", fromNodeId: nodeId("n-refine"), toNodeId: nodeId("n-call-verify") },
    { edgeId: "e-2", fromNodeId: nodeId("n-call-verify"), toNodeId: nodeId("n-send-notes") },
    { edgeId: "e-3", fromNodeId: nodeId("n-send-notes"), toNodeId: nodeId("n-fanout") },
    { edgeId: "e-4a", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-check-web") },
    { edgeId: "e-4b", fromNodeId: nodeId("n-fanout"), toNodeId: nodeId("n-check-api") },
    { edgeId: "e-5a", fromNodeId: nodeId("n-check-web"), toNodeId: nodeId("n-join") },
    { edgeId: "e-5b", fromNodeId: nodeId("n-check-api"), toNodeId: nodeId("n-join") },
    { edgeId: "e-6", fromNodeId: nodeId("n-join"), toNodeId: nodeId("n-gate") },
    { edgeId: "e-7", fromNodeId: nodeId("n-gate"), toNodeId: nodeId("n-sign") },
  ],
  layout: {
    [nodeId("n-refine")]: { x: 0, y: 0 },
    [nodeId("n-call-verify")]: { x: 180, y: 0 },
    [nodeId("n-send-notes")]: { x: 360, y: 0 },
    [nodeId("n-fanout")]: { x: 540, y: 0 },
    [nodeId("n-check-web")]: { x: 720, y: -80 },
    [nodeId("n-check-api")]: { x: 720, y: 80 },
    [nodeId("n-join")]: { x: 900, y: 0 },
    [nodeId("n-gate")]: { x: 1080, y: 0 },
    [nodeId("n-sign")]: { x: 1260, y: 0 },
  },
  extensions: {
    "x-domain": "factory-d-e2e",
  },
});

const makeWorkflowWithoutGate = (
  base: WorkflowDefinitionV1,
  version: number,
  name: string,
  refinerVersion = 1,
): WorkflowDefinitionV1 => ({
  ...base,
  version,
  name: TrimmedNonEmptyString.make(name),
  pinnedTemplates: {
    ...base.pinnedTemplates,
    refiner: refinerVersion,
  },
  nodes: base.nodes.filter((node) => node.nodeId !== nodeId("n-gate")),
  edges: [
    ...base.edges.filter(
      (edge) => edge.fromNodeId !== nodeId("n-gate") && edge.toNodeId !== nodeId("n-gate"),
    ),
    { edgeId: "e-6-direct", fromNodeId: nodeId("n-join"), toNodeId: nodeId("n-sign") },
  ],
});

const makeRealDRuntimeLayer = (input: {
  readonly now: () => number;
  readonly interpreterHooks?: FactoryWorkflowInterpreter.DeclarativeInterpreterHooks;
}) => {
  const baseLayer = Layer.mergeAll(
    NodeSqliteClient.layer({ filename: ":memory:" }),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-d-e2e-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const migrationsLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(baseLayer));

  const b2Layer = B2Runtime.layerWith().pipe(Layer.provideMerge(migrationsLayer));
  const c1Layer = C1Runtime.layerWith({
    workerRegistry: { signingSecret: "d-e2e-worker-secret", now: input.now },
    leaseStore: { now: input.now },
    leaseFenceVerifier: { now: input.now },
    projectRoleStore: { now: input.now },
  }).pipe(Layer.provide(layerEnvironmentAuthTest), Layer.provideMerge(b2Layer));

  const steeringCoordinatorLayer = SteeringCoordinatorAdapter.layer.pipe(
    Layer.provide(Layer.mergeAll(FactoryCoordinator.layer, SteeringIdentity.layer)),
  );
  const steeringDecisionsLayer = SteeringDecisions.layer.pipe(
    Layer.provide(steeringCoordinatorLayer),
    Layer.provideMerge(FactoryCoordinator.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(c1Layer),
  );

  const c2Layer = C2Runtime.layerWith({
    intakeStore: { now: input.now },
    manualPmPush: { now: input.now },
    intakePoller: { now: input.now },
    intakeOutbox: { now: input.now },
    inProcessWorkflowStarter: {
      now: input.now,
      childHandlers: new Map([
        [
          "factory.validation.verify-preview",
          new Map([
            [
              1,
              {
                version: 1,
                execute: (callInput) => ({
                  verified: true,
                  workflow: callInput.child.workflowName,
                  version: callInput.child.version,
                }),
              },
            ],
          ]),
        ],
      ]),
    },
  }).pipe(Layer.provideMerge(steeringDecisionsLayer));

  const trustedWorkspaceDir = createTrustedActionWorkspace();
  const dLayer = DRuntime.layerWith({
    workspaceDir: trustedWorkspaceDir,
    trustedActionRegistry: { now: input.now, workspaceDir: trustedWorkspaceDir },
    draftStore: { now: input.now },
    workflowDefinitionStore: { now: input.now },
    promptTemplateStore: { now: input.now },
    ...(input.interpreterHooks !== undefined ? { interpreterHooks: input.interpreterHooks } : {}),
  }).pipe(Layer.provideMerge(c2Layer));

  return dLayer;
};

const seedActors = Effect.gen(function* () {
  const roleStore = yield* ProjectRoleStore;

  yield* roleStore.registerPrincipal({
    subject: PM_SESSION.subject,
    actorId: PM_ACTOR,
    displayName: "PM Alice",
  });
  yield* roleStore.setRole({
    projectId: PROJECT_A,
    actorId: PM_ACTOR,
    role: "pm",
  });

  yield* roleStore.registerPrincipal({
    subject: ADMIN1_SESSION.subject,
    actorId: ADMIN1_ACTOR,
    displayName: "Workflow Admin One",
  });
  yield* roleStore.setRole({
    projectId: PROJECT_A,
    actorId: ADMIN1_ACTOR,
    role: "workflow_admin",
  });

  yield* roleStore.registerPrincipal({
    subject: ADMIN2_SESSION.subject,
    actorId: ADMIN2_ACTOR,
    displayName: "Workflow Admin Two",
  });
  yield* roleStore.setRole({
    projectId: PROJECT_A,
    actorId: ADMIN2_ACTOR,
    role: "workflow_admin",
  });

  yield* roleStore.registerPrincipal({
    subject: OWNER_SESSION.subject,
    actorId: OWNER_ACTOR,
    displayName: "Project Owner",
  });
  yield* roleStore.setRole({
    projectId: PROJECT_A,
    actorId: OWNER_ACTOR,
    role: "owner",
  });
});

const seedTrustedAction = Effect.gen(function* () {
  const trustedRegistry = yield* TrustedActionRegistryPort;
  return yield* trustedRegistry.register({
    actionId: ACTION_SIGN,
    version: 1,
    scriptRelPath: "scripts/trusted/verifyReleaseSignature.ts",
    contentSha256: ACTION_SHA,
    displayLabel: "Verify Release Signature",
    description: "Verifies release artifact cryptographic signature.",
  });
});

describe("Milestone D Wave 2 real-SQLite E2E integration", () => {
  it.effect(
    "1. runs full runMigrations() including both independent D ledgers idempotently and read-only under PRAGMA query_only",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        assert.isTrue(yield* hasPendingMigrations());
        assert.isTrue(yield* hasPendingDMigrations());

        yield* runMigrations();

        assert.isFalse(yield* hasPendingMigrations());
        assert.isFalse(yield* hasPendingDMigrations());

        const authoringLedger = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`
          SELECT migration_id, name FROM factory_authoring_sql_migrations ORDER BY migration_id ASC
        `;
        assert.deepStrictEqual(
          authoringLedger.map((row) => row.migration_id),
          [1, 2, 3, 4, 5, 6],
        );

        const interpreterLedger = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`
          SELECT migration_id, name FROM factory_interpreter_sql_migrations ORDER BY migration_id ASC
        `;
        assert.deepStrictEqual(
          interpreterLedger.map((row) => row.migration_id),
          [1, 2, 3, 4, 5, 6, 7],
        );

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table'
          ORDER BY name ASC
        `;
        const tableNames = new Set(tables.map((row) => row.name));
        for (const required of [
          "factory_workflow_definitions",
          "factory_workflow_published_pointers",
          "factory_workflow_pointer_audit",
          "factory_workflow_drafts",
          "factory_prompt_template_versions",
          "factory_prompt_run_pins",
          "factory_trusted_actions",
          "factory_interpreter_runs",
          "factory_interpreter_step_budgets",
          "factory_interpreter_fanout_joins",
          "factory_dry_run_records",
        ]) {
          assert.isTrue(tableNames.has(required), `Missing expected Milestone D table ${required}`);
        }

        // Idempotent re-runs return empty lists
        assert.deepStrictEqual(yield* runDMigrations(), []);
        assert.deepStrictEqual(yield* runMigrations(), []);

        // Strictly read-only under PRAGMA query_only = ON
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingDMigrations());
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "2. registers TrustedActionRef, publishes full multi-kind v1 workflow, exports canonical JSON/YAML via live DHttpGateway (403 for PM), and executes end-to-end on real SQLite",
    () => {
      let currentMs = 1_765_300_000_000;
      const now = () => (currentMs += 1_000);

      return Effect.gen(function* () {
        yield* seedActors;
        const registered = yield* seedTrustedAction;
        assert.strictEqual(registered.contentSha256, ACTION_SHA);

        const rpc = yield* DRpcGateway;
        const http = yield* DHttpGateway;
        const interpreter = yield* WorkflowInterpreterPort;
        const decisions = yield* SteeringDecisions.SteeringDecisions;
        const composition = yield* WorkflowCompositionPort;
        const sql = yield* SqlClient.SqlClient;

        const v1Def = makeFullDeclarativeWorkflowV1();

        // PM is refused on authoring RPCs and reports callerCanViewEditor=false
        const pmRoles = yield* rpc.listEditorRoles({ projectId: PROJECT_A }, PM_SESSION);
        assert.isFalse(pmRoles.callerCanViewEditor);
        assert.deepStrictEqual(pmRoles.callerRoles, ["pm"]);

        const pmSaveErr = yield* Effect.flip(
          rpc.saveDraft(
            {
              projectId: PROJECT_A,
              draftId: WorkflowDraftId.make("draft-pm-denied"),
              expectedBaseVersion: 0,
              definition: v1Def,
            },
            PM_SESSION,
          ),
        );
        assert.strictEqual(pmSaveErr.reason, "authoring_forbidden");

        // Admin validates, saves draft, and publishes v1
        const validation = yield* rpc.validateDefinition(
          { projectId: PROJECT_A, definition: v1Def },
          ADMIN1_SESSION,
        );
        assert.isTrue(validation.result.valid);
        assert.deepStrictEqual(validation.result.issues, []);

        const saved = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-v1-main"),
            expectedBaseVersion: 0,
            definition: v1Def,
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(saved.draft.baseVersion, 0);
        assert.strictEqual(saved.draft.draftRevision, 1);

        const published = yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: saved.draft.draftId,
            reviewedDryRunId: (yield* rpc.runDryRun(
              {
                projectId: saved.draft.projectId,
                workflowId: saved.draft.workflowId,
                draftId: saved.draft.draftId,
                expectedDraftRevision: saved.draft.draftRevision,
              },
              ADMIN1_SESSION,
            )).report.dryRunId,
            expectedCanonicalSha256: canonicalDefinitionSha256(saved.draft.definition),
            expectedBaseVersion: 0,
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(published.published.definition.version, 1);

        // Live DHttpGateway enforces 403 authoring_forbidden for PM
        const pmHttpExport = yield* http.exportWorkflowVersion({
          projectId: PROJECT_A,
          workflowId: WF_ID,
          version: 1,
          format: "json",
          session: PM_SESSION,
        });
        assert.strictEqual(pmHttpExport._tag, "Error");
        if (pmHttpExport._tag === "Error") {
          assert.strictEqual(pmHttpExport.status, 403);
          assert.strictEqual(pmHttpExport.code, "authoring_forbidden");
        }

        // Live DHttpGateway serves lossless canonical JSON & YAML for admin
        const jsonExport = yield* http.exportWorkflowVersion({
          projectId: PROJECT_A,
          workflowId: WF_ID,
          version: 1,
          format: "json",
          session: ADMIN1_SESSION,
        });
        const yamlExport = yield* http.exportWorkflowVersion({
          projectId: PROJECT_A,
          workflowId: WF_ID,
          version: 1,
          format: "yaml",
          session: ADMIN1_SESSION,
        });
        assert.strictEqual(jsonExport._tag, "Ok");
        assert.strictEqual(yamlExport._tag, "Ok");
        if (jsonExport._tag === "Ok" && yamlExport._tag === "Ok") {
          assert.strictEqual(jsonExport.canonicalSha256, published.published.canonicalSha256);
          assert.strictEqual(yamlExport.canonicalSha256, published.published.canonicalSha256);
          const reparsedJson = yield* parseCanonicalWorkflow(jsonExport.content, "json");
          const reparsedYaml = yield* parseCanonicalWorkflow(yamlExport.content, "yaml");
          assert.strictEqual(reparsedJson.nodes.length, 9);
          assert.deepStrictEqual(reparsedYaml, reparsedJson);
        }

        // Execute published v1 workflow through live interpreter + C2 composition + B1 SteeringDecisions
        const started = yield* interpreter.startInterpretedRun({
          projectId: PROJECT_A,
          workflowId: WF_ID,
          input: { releaseTag: "v2026.12.08" },
          idempotencyKey: "d-e2e-full-v1-run",
        });
        assert.strictEqual(started.status, "waiting_approval");
        assert.strictEqual(started.currentNodeId, nodeId("n-gate"));

        // Verify C2 composition recorded both synchronous call & detached send_task
        const tree = yield* composition.getCompositionTree(started.runId);
        assert.strictEqual(tree.length, 2);
        assert.isTrue(
          tree.some(
            (n) =>
              n.edgeKind === "call" &&
              n.workflowName === "factory.validation.verify-preview" &&
              n.version === 1,
          ),
        );
        assert.isTrue(
          tree.some(
            (n) =>
              n.edgeKind === "send_task" &&
              n.workflowName === "factory.release.publish-notes" &&
              n.version === 1,
          ),
        );

        // Verify bounded fanout/join persisted in SQLite
        const fanoutRows = yield* sql<{
          readonly status: string;
          readonly max_concurrency: number;
        }>`
          SELECT status, max_concurrency FROM factory_interpreter_fanout_joins
          WHERE run_id = ${started.runId}
        `;
        assert.strictEqual(fanoutRows.length, 1);
        assert.strictEqual(fanoutRows[0]?.status, "completed");
        assert.strictEqual(fanoutRows[0]?.max_concurrency, 2);

        // Approve real B1 SteeringDecisions card and resume to completion (executing trusted_action)
        const gateDecisionId = approvalGateDecisionId(
          started.runId,
          nodeId("n-gate"),
          "gate-release-prod",
        );
        const cardOpt = yield* decisions.get(gateDecisionId);
        assert.isTrue(Option.isSome(cardOpt));
        if (Option.isSome(cardOpt)) {
          yield* decisions.decide({
            commandId: CommandId.make("cmd-approve-d-e2e-gate"),
            decisionId: gateDecisionId,
            action: "approve",
            actor: cardOpt.value.card.owner,
            seenBinding: cardOpt.value.card.binding,
            rationale: "Owner approved release gate",
            alternativesConsidered: [],
          });
        }

        const completed = yield* interpreter.resumeRun(started.runId);
        assert.strictEqual(completed.status, "completed");
        assert.include(completed.completedNodeIds, nodeId("n-gate"));
        assert.include(completed.completedNodeIds, nodeId("n-sign"));
      }).pipe(
        Effect.provide(
          makeRealDRuntimeLayer({
            now,
            interpreterHooks: {
              stepHandler: ({ node, pinnedTemplateVersion }) =>
                Effect.succeed({
                  output: { nodeId: node.nodeId, pinnedTemplateVersion },
                  turnsUsed: 1,
                  durationMs: 10,
                  costUsd: 0.01,
                }),
              trustedActionHandler: ({ node, descriptor }) =>
                Effect.succeed({
                  output: {
                    nodeId: node.nodeId,
                    actionId: descriptor.actionId,
                    version: descriptor.version,
                    verified: true,
                  },
                  turnsUsed: 1,
                  durationMs: 5,
                  costUsd: 0,
                }),
            },
          }),
        ),
      );
    },
  );

  it.effect(
    "3. detects concurrent admin CAS conflict against baseVersion 1 with exact structural diff and zero overwrite",
    () => {
      let currentMs = 1_765_310_000_000;
      const now = () => (currentMs += 1_000);

      return Effect.gen(function* () {
        yield* seedActors;
        yield* seedTrustedAction;

        const rpc = yield* DRpcGateway;
        const v1Def = makeFullDeclarativeWorkflowV1();

        // Publish v1 first
        const initialDraft = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-cas-seed"),
            expectedBaseVersion: 0,
            definition: v1Def,
          },
          ADMIN1_SESSION,
        );
        yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: initialDraft.draft.draftId,
            reviewedDryRunId: (yield* rpc.runDryRun(
              {
                projectId: initialDraft.draft.projectId,
                workflowId: initialDraft.draft.workflowId,
                draftId: initialDraft.draft.draftId,
                expectedDraftRevision: initialDraft.draft.draftRevision,
              },
              ADMIN1_SESSION,
            )).report.dryRunId,
            expectedCanonicalSha256: canonicalDefinitionSha256(initialDraft.draft.definition),
            expectedBaseVersion: 0,
          },
          ADMIN1_SESSION,
        );

        // Create shared draft based on published v1
        const sharedDraftId = WorkflowDraftId.make("draft-cas-shared");
        const baseDraft = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: sharedDraftId,
            expectedBaseVersion: 1,
            definition: v1Def,
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(baseDraft.draft.baseVersion, 1);
        assert.strictEqual(baseDraft.draft.draftRevision, 1);

        // Admin 1 saves an edit against baseVersion: 1, expectedDraftRevision: 1 -> succeeds (rev 2)
        const admin1Edit: WorkflowDefinitionV1 = {
          ...v1Def,
          name: TrimmedNonEmptyString.make("Admin 1 Updated Pipeline"),
        };
        const savedByAdmin1 = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: sharedDraftId,
            expectedBaseVersion: 1,
            expectedDraftRevision: 1,
            definition: admin1Edit,
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(savedByAdmin1.draft.draftRevision, 2);

        // Admin 2 concurrently saves against stale baseVersion: 1, expectedDraftRevision: 1 -> draft_conflict
        const admin2Edit: WorkflowDefinitionV1 = {
          ...v1Def,
          name: TrimmedNonEmptyString.make("Admin 2 Conflicting Pipeline"),
          nodes: v1Def.nodes.map((node) =>
            node.nodeId === nodeId("n-refine")
              ? { ...node, label: TrimmedNonEmptyString.make("Admin 2 Refine Label") }
              : node,
          ),
        };
        const conflictErr = yield* Effect.flip(
          rpc.saveDraft(
            {
              projectId: PROJECT_A,
              draftId: sharedDraftId,
              expectedBaseVersion: 1,
              expectedDraftRevision: 1,
              definition: admin2Edit,
            },
            ADMIN2_SESSION,
          ),
        );
        assert.strictEqual(conflictErr.reason, "draft_conflict");
        assert.isDefined(conflictErr.conflict);
        assert.strictEqual(conflictErr.conflict!.expectedBaseVersion, 1);
        assert.strictEqual(conflictErr.conflict!.currentDraftRevision, 2);
        assert.isAbove(conflictErr.conflict!.diffEntries.length, 0);
        assert.isTrue(
          conflictErr.conflict!.diffEntries.some((entry) => entry.kind === "metadata_modified"),
        );
        assert.isTrue(
          conflictErr.conflict!.diffEntries.some(
            (entry) => entry.kind === "node_modified" && entry.nodeId === nodeId("n-refine"),
          ),
        );

        // Zero overwrite: stored draft still holds Admin 1's revision 2 unchanged
        const drafts = yield* rpc.listDrafts(
          { projectId: PROJECT_A, workflowId: WF_ID },
          ADMIN1_SESSION,
        );
        const stored = drafts.drafts.find((d) => d.draftId === sharedDraftId);
        assert.isDefined(stored);
        assert.strictEqual(stored!.draftRevision, 2);
        assert.strictEqual(stored!.definition.name, "Admin 1 Updated Pipeline");
        assert.strictEqual(stored!.updatedBy, ADMIN1_ACTOR);
      }).pipe(Effect.provide(makeRealDRuntimeLayer({ now })));
    },
  );

  it.effect(
    "4. refuses workflow_admin attempting to remove approval_gate while owner succeeds",
    () => {
      let currentMs = 1_765_320_000_000;
      const now = () => (currentMs += 1_000);

      return Effect.gen(function* () {
        yield* seedActors;
        yield* seedTrustedAction;

        const rpc = yield* DRpcGateway;
        const v1Def = makeFullDeclarativeWorkflowV1();

        // Publish v1 containing owner approval_gate
        const d1 = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-gate-v1"),
            expectedBaseVersion: 0,
            definition: v1Def,
          },
          ADMIN1_SESSION,
        );
        yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: d1.draft.draftId,
            reviewedDryRunId: (yield* rpc.runDryRun(
              {
                projectId: d1.draft.projectId,
                workflowId: d1.draft.workflowId,
                draftId: d1.draft.draftId,
                expectedDraftRevision: d1.draft.draftRevision,
              },
              ADMIN1_SESSION,
            )).report.dryRunId,
            expectedCanonicalSha256: canonicalDefinitionSha256(d1.draft.definition),
            expectedBaseVersion: 0,
          },
          ADMIN1_SESSION,
        );

        const gateRemovedDef = makeWorkflowWithoutGate(v1Def, 2, "Gate Removed v2");

        // workflow_admin validation flags approval_gate_removal_forbidden
        const adminValidation = yield* rpc.validateDefinition(
          { projectId: PROJECT_A, definition: gateRemovedDef, baseVersion: 1 },
          ADMIN1_SESSION,
        );
        assert.isFalse(adminValidation.result.valid);
        assert.isTrue(
          adminValidation.result.issues.some(
            (issue) => issue.code === "approval_gate_removal_forbidden",
          ),
        );

        // workflow_admin attempting to save draft removing approval_gate is refused
        const adminSaveErr = yield* Effect.flip(
          rpc.saveDraft(
            {
              projectId: PROJECT_A,
              draftId: WorkflowDraftId.make("draft-gate-remove-admin"),
              expectedBaseVersion: 1,
              definition: gateRemovedDef,
            },
            ADMIN1_SESSION,
          ),
        );
        assert.strictEqual(adminSaveErr.reason, "approval_gate_removal_forbidden");

        // owner succeeds in saving & publishing the gate-removed v2
        const ownerDraft = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-gate-remove-owner"),
            expectedBaseVersion: 1,
            definition: gateRemovedDef,
          },
          OWNER_SESSION,
        );
        const ownerPublished = yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: ownerDraft.draft.draftId,
            reviewedDryRunId: (yield* rpc.runDryRun(
              {
                projectId: ownerDraft.draft.projectId,
                workflowId: ownerDraft.draft.workflowId,
                draftId: ownerDraft.draft.draftId,
                expectedDraftRevision: ownerDraft.draft.draftRevision,
              },
              OWNER_SESSION,
            )).report.dryRunId,
            expectedCanonicalSha256: canonicalDefinitionSha256(ownerDraft.draft.definition),
            expectedBaseVersion: 1,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(ownerPublished.published.definition.version, 2);
        assert.isFalse(
          ownerPublished.published.definition.nodes.some((n) => n.kind === "approval_gate"),
        );
      }).pipe(Effect.provide(makeRealDRuntimeLayer({ now })));
    },
  );

  it.effect(
    "5. creates immutable v2 prompt template, resolves live versions, and keeps active v1 run pinned to v1 template & workflow across v2 publish and rollback to v1",
    () => {
      let currentMs = 1_765_330_000_000;
      const now = () => (currentMs += 1_000);
      const stepExecutions: Array<{
        readonly runId: string;
        readonly workflowVersion: number;
        readonly nodeId: string;
        readonly pinnedTemplateVersion: number | null;
      }> = [];

      return Effect.gen(function* () {
        yield* seedActors;
        yield* seedTrustedAction;

        const rpc = yield* DRpcGateway;
        const resolver = yield* PromptTemplateResolverPort;
        const templateStore = yield* PromptTemplateStorePort;
        const definitionStore = yield* WorkflowDefinitionStorePort;
        const interpreter = yield* WorkflowInterpreterPort;
        const decisions = yield* SteeringDecisions.SteeringDecisions;

        // Built-in v1 resolves before any project override
        const builtInV1 = yield* resolver.resolveLatest(PROJECT_A, "refiner");
        assert.strictEqual(builtInV1.version, 1);

        // S3-16: Custom project templates start at max(builtInVersion) + 1 (v2) so built-in v1 is never shadowed
        const tplV2 = yield* rpc.createTemplateVersion(
          {
            projectId: PROJECT_A,
            templateId: "refiner",
            body: TrimmedNonEmptyString.make("Project Refiner Template v2"),
            note: "Initial project v2",
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(tplV2.template.version, 2);

        // Publish workflow v1 pinned to refiner@v2
        const v1Def = makeFullDeclarativeWorkflowV1({ refinerVersion: 2 });
        const d1 = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-pin-v1"),
            expectedBaseVersion: 0,
            definition: v1Def,
          },
          ADMIN1_SESSION,
        );
        const pubV1 = yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: d1.draft.draftId,
            reviewedDryRunId: (yield* rpc.runDryRun(
              {
                projectId: d1.draft.projectId,
                workflowId: d1.draft.workflowId,
                draftId: d1.draft.draftId,
                expectedDraftRevision: d1.draft.draftRevision,
              },
              ADMIN1_SESSION,
            )).report.dryRunId,
            expectedCanonicalSha256: canonicalDefinitionSha256(d1.draft.definition),
            expectedBaseVersion: 0,
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(pubV1.published.definition.version, 1);

        // Start active v1 run -> pauses at approval_gate pinned to workflow v1 & refiner@v2
        const runV1 = yield* interpreter.startInterpretedRun({
          projectId: PROJECT_A,
          workflowId: WF_ID,
          input: { ticket: "T-100" },
          idempotencyKey: "d-e2e-active-v1",
        });
        assert.strictEqual(runV1.status, "waiting_approval");
        assert.strictEqual(runV1.pin.version, 1);

        const pinV1Before = yield* interpreter.getRunNodePin(runV1.runId);
        assert.isTrue(Option.isSome(pinV1Before));
        if (Option.isSome(pinV1Before)) {
          assert.strictEqual(pinV1Before.value.version, 1);
          assert.strictEqual(pinV1Before.value.pinnedTemplates.refiner, 2);
        }

        // Create immutable v3 prompt template
        const tplV3 = yield* rpc.createTemplateVersion(
          {
            projectId: PROJECT_A,
            templateId: "refiner",
            body: TrimmedNonEmptyString.make("Project Refiner Template v3 (strict acceptance)"),
            note: "Tighten acceptance criteria",
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(tplV3.template.version, 3);

        // Live PromptTemplateResolverPort resolves latest -> v3 while built-in v1 and custom v2 stay intact
        const resolvedLatest = yield* resolver.resolveLatest(PROJECT_A, "refiner");
        const resolvedBuiltInV1 = yield* resolver.resolveVersion(PROJECT_A, "refiner", 1);
        const resolvedV2 = yield* resolver.resolveVersion(PROJECT_A, "refiner", 2);
        assert.strictEqual(resolvedLatest.version, 3);
        assert.strictEqual(resolvedLatest.contentSha256, tplV3.template.contentSha256);
        assert.strictEqual(resolvedBuiltInV1.version, 1);
        assert.strictEqual(resolvedBuiltInV1.contentSha256, builtInV1.contentSha256);
        assert.strictEqual(resolvedV2.version, 2);
        assert.strictEqual(resolvedV2.contentSha256, tplV2.template.contentSha256);

        // Publish workflow v2 pinned to refiner@v3 (owner removes gate for immediate completion)
        const v2Def = makeWorkflowWithoutGate(v1Def, 2, "Release Pipeline v2", 3);
        const d2 = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-pin-v2"),
            expectedBaseVersion: 1,
            definition: v2Def,
          },
          OWNER_SESSION,
        );
        const pubV2 = yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: d2.draft.draftId,
            reviewedDryRunId: (yield* rpc.runDryRun(
              {
                projectId: d2.draft.projectId,
                workflowId: d2.draft.workflowId,
                draftId: d2.draft.draftId,
                expectedDraftRevision: d2.draft.draftRevision,
              },
              OWNER_SESSION,
            )).report.dryRunId,
            expectedCanonicalSha256: canonicalDefinitionSha256(d2.draft.definition),
            expectedBaseVersion: 1,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(pubV2.published.definition.version, 2);

        // Start a v2 run -> executes under v2 + refiner@v3
        const runV2 = yield* interpreter.startInterpretedRun({
          projectId: PROJECT_A,
          workflowId: WF_ID,
          input: { ticket: "T-200" },
          idempotencyKey: "d-e2e-run-v2",
        });
        assert.strictEqual(runV2.status, "completed");
        assert.strictEqual(runV2.pin.version, 2);

        const v2RefinerExec = stepExecutions.find(
          (entry) => entry.runId === runV2.runId && entry.nodeId === "n-refine",
        );
        assert.isDefined(v2RefinerExec);
        assert.strictEqual(v2RefinerExec!.workflowVersion, 2);
        assert.strictEqual(v2RefinerExec!.pinnedTemplateVersion, 3);

        // Roll back active pointer to v1
        const rollback = yield* rpc.rollbackVersion(
          {
            projectId: PROJECT_A,
            workflowId: WF_ID,
            expectedActiveVersion: 2,
            targetVersion: 1,
            reason: TrimmedNonEmptyString.make("Revert to gated v1 pipeline"),
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(rollback.previousVersion, 2);
        assert.strictEqual(rollback.active.definition.version, 1);

        const activeAfterRollback = yield* definitionStore.getPublished(PROJECT_A, WF_ID);
        assert.isTrue(Option.isSome(activeAfterRollback));
        if (Option.isSome(activeAfterRollback)) {
          assert.strictEqual(activeAfterRollback.value.definition.version, 1);
        }

        // Approve & resume active v1 run -> finishes strictly under pinned v1 workflow & v2 template
        const gateDecisionId = approvalGateDecisionId(
          runV1.runId,
          nodeId("n-gate"),
          "gate-release-prod",
        );
        const cardOpt = yield* decisions.get(gateDecisionId);
        assert.isTrue(Option.isSome(cardOpt));
        if (Option.isSome(cardOpt)) {
          yield* decisions.decide({
            commandId: CommandId.make("cmd-approve-v1-after-rollback"),
            decisionId: gateDecisionId,
            action: "approve",
            actor: cardOpt.value.card.owner,
            seenBinding: cardOpt.value.card.binding,
            rationale: "Approve pinned v1 run",
            alternativesConsidered: [],
          });
        }
        const resumedV1 = yield* interpreter.resumeRun(runV1.runId);
        assert.strictEqual(resumedV1.status, "completed");
        assert.strictEqual(resumedV1.pin.version, 1);
        assert.strictEqual(resumedV1.pin.canonicalSha256, pubV1.published.canonicalSha256);

        // Verify prompt run pins recorded immutable v2 SHA for runV1 and v3 SHA for runV2
        const runV1TemplatePins = yield* templateStore.getRunPins(runV1.runId);
        const runV2TemplatePins = yield* templateStore.getRunPins(runV2.runId);
        assert.strictEqual(runV1TemplatePins.find((p) => p.templateId === "refiner")?.version, 2);
        assert.strictEqual(
          runV1TemplatePins.find((p) => p.templateId === "refiner")?.contentSha256,
          tplV2.template.contentSha256,
        );
        assert.strictEqual(runV2TemplatePins.find((p) => p.templateId === "refiner")?.version, 3);
        assert.strictEqual(
          runV2TemplatePins.find((p) => p.templateId === "refiner")?.contentSha256,
          tplV3.template.contentSha256,
        );
      }).pipe(
        Effect.provide(
          makeRealDRuntimeLayer({
            now,
            interpreterHooks: {
              stepHandler: ({ runId, definition, node, pinnedTemplateVersion }) =>
                Effect.sync(() => {
                  stepExecutions.push({
                    runId,
                    workflowVersion: definition.version,
                    nodeId: node.nodeId,
                    pinnedTemplateVersion,
                  });
                  return {
                    output: {
                      nodeId: node.nodeId,
                      workflowVersion: definition.version,
                      pinnedTemplateVersion,
                    },
                    turnsUsed: 1,
                    durationMs: 10,
                    costUsd: 0.01,
                  };
                }),
              trustedActionHandler: ({ node, descriptor }) =>
                Effect.succeed({
                  output: {
                    nodeId: node.nodeId,
                    actionId: descriptor.actionId,
                    version: descriptor.version,
                    verified: true,
                  },
                  turnsUsed: 1,
                  durationMs: 5,
                  costUsd: 0,
                }),
            },
          }),
        ),
      );
    },
  );

  it.effect(
    "6. executes DryRunSandbox on a draft with sandboxIsolationVerified=true, blocks simulated egress, persists dry-run record, and causes zero real side effects",
    () => {
      let currentMs = 1_765_340_000_000;
      const now = () => (currentMs += 1_000);

      return Effect.gen(function* () {
        yield* seedActors;
        yield* seedTrustedAction;

        const rpc = yield* DRpcGateway;
        const sandbox = yield* DryRunSandboxPort;
        const sql = yield* SqlClient.SqlClient;

        const draftDef = makeFullDeclarativeWorkflowV1({ name: "Dry-Run Draft Pipeline" });
        const savedDraft = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-dry-run-e2e"),
            expectedBaseVersion: 0,
            definition: draftDef,
          },
          ADMIN1_SESSION,
        );

        // Execute dry run via live DRpcGateway
        const rpcDryRun = yield* rpc.runDryRun(
          {
            projectId: PROJECT_A,
            workflowId: WF_ID,
            draftId: savedDraft.draft.draftId,
            sampleInput: { prNumber: 42 },
          },
          ADMIN1_SESSION,
        );
        assert.strictEqual(rpcDryRun.report.status, "passed");
        assert.isTrue(rpcDryRun.report.sandboxIsolationVerified);
        assert.isAbove(rpcDryRun.report.stepTraces.length, 0);
        assert.isAbove(rpcDryRun.report.fakeEffectReceipts.length, 0);

        // Execute direct DryRunSandboxPort with active egress probes to prove strict sandbox blocking
        const probedReport = yield* sandbox.executeDryRun({
          definition: draftDef,
          draftOrVersion: { kind: "draft", draftId: savedDraft.draft.draftId },
          sampleInput: { prNumber: 43 },
          options: {
            simulatedEgressTargets: [
              "https://api.github.com/repos/example/repo/issues",
              "http://127.0.0.1:1/tripwire",
            ],
          },
        });
        assert.strictEqual(probedReport.status, "passed");
        assert.isTrue(probedReport.sandboxIsolationVerified);
        assert.isAbove(probedReport.blockedEgressAttempts, 0);

        // Verify dry-run audit records persisted in SQLite
        const dryRunRows = yield* sql<{
          readonly dry_run_id: string;
          readonly sandbox_isolation_verified: number;
        }>`
          SELECT dry_run_id, sandbox_isolation_verified FROM factory_dry_run_records
          WHERE project_id = ${PROJECT_A}
        `;
        assert.strictEqual(dryRunRows.length, 2);
        assert.isTrue(dryRunRows.every((row) => row.sandbox_isolation_verified === 1));

        // Verify ZERO real production side effects (no interpreter runs, no C2 child calls/tasks, no B1 decisions)
        const [interpCount] = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM factory_interpreter_runs
        `;
        const [callCount] = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM factory_workflow_calls
        `;
        const [sendTaskCount] = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM factory_workflow_detached_tasks
        `;
        const [decisionCount] = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM factory_steering_decisions
        `;
        assert.strictEqual(interpCount?.cnt ?? 0, 0);
        assert.strictEqual(callCount?.cnt ?? 0, 0);
        assert.strictEqual(sendTaskCount?.cnt ?? 0, 0);
        assert.strictEqual(decisionCount?.cnt ?? 0, 0);
      }).pipe(Effect.provide(makeRealDRuntimeLayer({ now })));
    },
  );
});
