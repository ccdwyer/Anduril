import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  FactoryAuthoringError,
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { runAuthoringMigrations } from "../authoring/registry/AuthoringMigrations.ts";
import * as PromptTemplateStore from "../authoring/templates/PromptTemplateStore.ts";
import * as WorkflowValidator from "../authoring/validator/WorkflowValidator.ts";
import {
  makeFakeWorkflowComposition,
  makeFakeWorkflowStarter,
} from "../intake/fakes/FakeIntakePorts.ts";
import {
  makeFakePromptTemplateStore,
  makeFakeTrustedActionRegistry,
  makeFakeWorkflowDefinitionStore,
} from "../authoring/fakes/FakeAuthoringPorts.ts";
import { PromptTemplateStorePort } from "../authoring/templates/PromptTemplateStorePort.ts";
import { InterpreterIdentityMismatch, WorkflowInterpreterPort } from "./WorkflowInterpreterPort.ts";
import * as Approval from "../execution/DurableApprovalResumeService.ts";
import * as Ledger from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import * as FactoryWorkflowInterpreter from "./FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "./InterpreterMigrations.ts";

const PROJECT_A = ProjectId.make("proj-interp");
const WF_ID = WorkflowDefId.make("wf-interp-basic");
const SIGN_ACTION = TrustedActionId.make("sign-release");
const GOOD_SHA = "e".repeat(64) as Sha256Hex;
const ADMIN = SteeringAuthorId.make("admin-1");
const nodeId = (raw: string) => WorkflowNodeId.make(raw);

const makeSampleDef = (): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "Basic Pipeline",
  entryNodeId: nodeId("n-1"),
  pinnedTemplates: { refiner: 1 },
  nodes: [
    {
      nodeId: nodeId("n-1"),
      kind: "step",
      label: "Refine",
      templateId: "refiner",
      budget: { maxTurns: 5, maxDurationMs: 30_000, maxCostUsd: 1.0 },
    },
    {
      nodeId: nodeId("n-2"),
      kind: "trusted_action",
      label: "Sign",
      trustedAction: {
        actionId: SIGN_ACTION,
        version: 1,
        contentSha256: GOOD_SHA,
        displayLabel: "Sign Release",
        editable: false,
      },
    },
    {
      nodeId: nodeId("n-3"),
      kind: "send_task",
      label: "Notify",
      taskTarget: { workflowName: "notify-team", version: 1 },
      cancellationPolicy: "independent",
      taskBudget: { maxTurns: 2, maxDurationMs: 10_000, maxCostUsd: 0.2 },
    },
  ],
  edges: [
    { edgeId: "e-1", fromNodeId: nodeId("n-1"), toNodeId: nodeId("n-2") },
    { edgeId: "e-2", fromNodeId: nodeId("n-2"), toNodeId: nodeId("n-3") },
  ],
  layout: {},
});

describe("FactoryWorkflowInterpreter (D-1)", () => {
  it.effect.each([1, 2])("never starts or resumes without the builder@%i digest", (version) => {
    const store = makeFakeWorkflowDefinitionStore();
    const sample = makeSampleDef();
    store.seedPublished({
      ...sample,
      pinnedTemplates: { builder: version },
      nodes: [{ nodeId: sample.entryNodeId, kind: "step", label: "Build", templateId: "builder" }],
      edges: [],
    });
    let calls = 0;
    const hooks = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
      stepHandler: () => Effect.sync(() => ({ output: ++calls })),
    });
    return Effect.gen(function* () {
      yield* runAuthoringMigrations();
      yield* runInterpreterMigrations();
      const sql = yield* SqlClient.SqlClient;
      const templates = yield* PromptTemplateStorePort;
      const interpreter = yield* WorkflowInterpreterPort;
      if (version === 2)
        yield* templates.createVersion({
          projectId: PROJECT_A,
          templateId: "builder",
          body: "Build {{task}}",
          authorId: ADMIN,
        });
      const start = {
        runId: FactoryRunId.make("builder-retry"),
        projectId: PROJECT_A,
        workflowId: WF_ID,
        input: {},
        idempotencyKey: "build",
      };
      yield* sql`CREATE TRIGGER unavailable BEFORE INSERT ON factory_prompt_run_pins
        BEGIN SELECT RAISE(ABORT,'pin interrupted'); END`;
      for (const attempt of [
        interpreter.startInterpretedRun(start),
        interpreter.resumeRun(start.runId),
      ]) {
        assert.include((yield* Effect.flip(attempt)).message, "Failed to pin prompt templates");
        assert.strictEqual(calls, 0);
      }
      yield* sql`DROP TRIGGER unavailable`;
      assert.strictEqual((yield* interpreter.startInterpretedRun(start)).status, "completed");
      assert.strictEqual(calls, 1);
      const pins = yield* templates.getRunPins(start.runId);
      assert.lengthOf(pins, 1);
      assert.strictEqual(pins[0]?.version, version);
      assert.lengthOf(pins[0]!.contentSha256, 64);
    }).pipe(
      Effect.provide(
        FactoryWorkflowInterpreter.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(PromptTemplateStore.layer, store.layer, hooks)),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    );
  });

  it.effect("resumes the approval on the original request without a live ledger lookup", () => {
    const store = makeFakeWorkflowDefinitionStore();
    store.seedPublished({
      ...makeSampleDef(),
      pinnedTemplates: {},
      nodes: [
        {
          nodeId: nodeId("n-1"),
          kind: "approval_gate",
          label: "Review",
          approvalGate: {
            gateId: "review",
            requiredRole: "owner",
            promptTitle: "Approve?",
            removableOnlyWithPermission: "remove_approval_gate",
          },
        },
      ],
      edges: [],
    });
    const decisions = SteeringDecisions.layer.pipe(
      Layer.provide(FakeSteeringCoordinator.layer({ step: { _tag: "Unknown" } })),
    );
    return Effect.gen(function* () {
      yield* runInterpreterMigrations();
      yield* runFactorySteeringMigrations();
      const interpreter = yield* WorkflowInterpreterPort;
      const requestId = FactoryRequestId.make("request-under-review");
      const start = {
        projectId: PROJECT_A,
        workflowId: WF_ID,
        input: {},
        idempotencyKey: "review",
        requestId,
      };
      const run = yield* interpreter.startInterpretedRun({
        ...start,
        runId: FactoryRunId.make("interp-run-review"),
      });
      assert.strictEqual(run.status, "waiting_approval");
      const resume = {
        ...start,
        runId: run.runId,
        starterRunId: FactoryRunId.make("review"),
        version: run.pin.version,
        resumeDigest: run.pin.canonicalSha256,
      };
      assert.strictEqual((yield* interpreter.startInterpretedRun(resume)).runId, run.runId);
      for (const mismatch of [
        { idempotencyKey: "new" },
        { requestId: FactoryRequestId.make("other") },
        { starterRunId: FactoryRunId.make("other") },
        { input: { changed: true } },
        { resumeDigest: "0".repeat(64) as Sha256Hex },
        { version: run.pin.version + 1 },
      ]) {
        const refused = yield* Effect.flip(
          interpreter.startInterpretedRun({ ...resume, ...mismatch }),
        );
        assert.instanceOf(refused, InterpreterIdentityMismatch);
        assert.strictEqual(refused.reason, "invalid_input");
      }
      const mismatch = yield* Effect.flip(
        interpreter.startInterpretedRun({ ...start, requestId: FactoryRequestId.make("other") }),
      );
      assert.strictEqual(mismatch.reason, "invalid_input");
      assert.strictEqual((yield* interpreter.resumeRun(run.runId)).status, "waiting_approval");
      const cards = yield* (yield* SteeringDecisions.SteeringDecisions).listForRequest(requestId);
      assert.strictEqual(cards.length, 1);
    }).pipe(
      Effect.provide(
        FactoryWorkflowInterpreter.layer.pipe(
          Layer.provideMerge(decisions),
          Layer.provide(store.layer),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    );
  });

  it.effect(
    "pins workflow version, canonicalSha256, template pins, and nodeIds in SQLite and stays idempotent",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(
          FactoryWorkflowInterpreter.DECLARATIVE_INTERPRETER_WORKFLOW_NAME,
          "factory.declarative.interpreter",
        );

        const defStore = makeFakeWorkflowDefinitionStore();
        const templateStore = makeFakePromptTemplateStore();
        const trustedRegistry = makeFakeTrustedActionRegistry();
        const starter = makeFakeWorkflowStarter();
        const composition = makeFakeWorkflowComposition({ starter: starter.service });

        yield* templateStore.service.createVersion({
          projectId: PROJECT_A,
          templateId: "refiner",
          body: "Refine v1: {{task}}",
          authorId: ADMIN,
        });
        yield* trustedRegistry.service.register({
          actionId: SIGN_ACTION,
          version: 1,
          scriptRelPath: "scripts/trusted/sign.ts",
          contentSha256: GOOD_SHA,
          displayLabel: "Sign Release",
        });
        const published = defStore.seedPublished(makeSampleDef());

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const migrations = Layer.effectDiscard(runInterpreterMigrations()).pipe(
          Layer.provide(sqlite),
        );
        const validatorLayer = WorkflowValidator.layer.pipe(
          Layer.provide(Layer.mergeAll(trustedRegistry.layer, templateStore.layer)),
        );
        const hooksLayer = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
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
        });
        const fullLayer = FactoryWorkflowInterpreter.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              sqlite,
              migrations,
              defStore.layer,
              templateStore.layer,
              trustedRegistry.layer,
              composition.layer,
              validatorLayer,
              hooksLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const interpreter = yield* WorkflowInterpreterPort;

          const run = yield* interpreter.startInterpretedRun({
            projectId: PROJECT_A,
            workflowId: WF_ID,
            input: { ticket: "D-1" },
            idempotencyKey: "idem-d1-basic",
          });

          assert.strictEqual(run.status, "completed");
          assert.strictEqual(run.pin.version, 1);
          assert.strictEqual(run.pin.canonicalSha256, published.canonicalSha256);
          assert.deepStrictEqual(run.pin.pinnedTemplates, { refiner: 1 });
          assert.deepStrictEqual(run.pin.nodeIds, [nodeId("n-1"), nodeId("n-2"), nodeId("n-3")]);
          assert.deepStrictEqual(run.completedNodeIds, [
            nodeId("n-1"),
            nodeId("n-2"),
            nodeId("n-3"),
          ]);

          // Idempotent repeat returns exact same runId
          const duplicate = yield* interpreter.startInterpretedRun({
            projectId: PROJECT_A,
            workflowId: WF_ID,
            input: { ticket: "D-1" },
            idempotencyKey: "idem-d1-basic",
          });
          assert.strictEqual(duplicate.runId, run.runId);

          const mismatchedReceipts = yield* Effect.forEach(
            [
              { runId: FactoryRunId.make("another-run") },
              { workflowId: WorkflowDefId.make("another-workflow") },
              { version: 2 },
            ],
            (change) =>
              Effect.isFailure(
                interpreter.startInterpretedRun({
                  projectId: PROJECT_A,
                  runId: run.runId,
                  workflowId: WF_ID,
                  version: 1,
                  input: { ticket: "D-1" },
                  idempotencyKey: "idem-d1-basic",
                  ...change,
                }),
              ),
          );
          assert.deepStrictEqual(mismatchedReceipts, [true, true, true]);

          // getRunNodePin reads immutable SQLite pin
          const pinOpt = yield* interpreter.getRunNodePin(run.runId);
          assert.isTrue(Option.isSome(pinOpt));
          if (Option.isSome(pinOpt)) {
            assert.strictEqual(pinOpt.value.canonicalSha256, published.canonicalSha256);
            assert.deepStrictEqual(pinOpt.value.pinnedTemplates, { refiner: 1 });
          }

          // PromptTemplateStorePort recorded run pins
          const tplPins = yield* templateStore.service.getRunPins(run.runId);
          assert.strictEqual(tplPins.length, 1);
          assert.strictEqual(tplPins[0]?.templateId, "refiner");
          assert.strictEqual(tplPins[0]?.version, 1);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect("a late step cannot overwrite cancellation or dispatch the next step", () =>
    Effect.gen(function* () {
      const store = makeFakeWorkflowDefinitionStore();
      const sample = makeSampleDef();
      store.seedPublished({
        ...sample,
        pinnedTemplates: {},
        nodes: ["n-1", "n-2"].map((id) => ({
          kind: "step" as const,
          nodeId: nodeId(id),
          label: id,
        })),
        edges: sample.edges.slice(0, 1),
      });
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const calls: string[] = [];
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runInterpreterMigrations();
        let overlap: Effect.Effect<void> = Effect.die("missing resume probe");
        const hooks = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
          stepHandler: ({ node, runId }) =>
            Effect.gen(function* () {
              calls.push(node.nodeId);
              if (calls.length === 1) yield* overlap;
              yield* sql`UPDATE factory_interpreter_runs SET status='cancelled' WHERE run_id=${runId}`.pipe(
                Effect.orDie,
              );
              return { output: null };
            }),
        });
        yield* Effect.gen(function* () {
          const interpreter = yield* WorkflowInterpreterPort;
          const runId = FactoryRunId.make("late-checkpoint");
          yield* runFactoryExecutionMigrations();
          const ledger = yield* Ledger.ExecutionLedgerStore.pipe(
            Effect.provide(Ledger.layerWith({ checkBuilds: false })),
          );
          const approval = yield* Approval.DurableApprovalResumeService.pipe(
            Effect.provide(Approval.layer),
            Effect.provideService(Ledger.ExecutionLedgerStore, ledger),
          );
          const correlation = yield* ledger.createCorrelation({
            projectId: PROJECT_A,
            requestId: "late",
            interpretedRunId: runId,
            status: "running",
          });
          const drain = approval.processPendingWakeups({ maxAttempts: 1 });
          overlap = Effect.gen(function* () {
            const error = yield* Effect.flip(interpreter.resumeRun(runId));
            assert.include(error.message, "concurrent_resume_in_progress");
            yield* approval.notifyDecisionApproved({
              decisionId: "late-decision",
              gateId: "release",
              interpretedRunId: runId,
              correlationId: correlation.correlationId,
              intentRevision: correlation.intentRevision,
            });
            assert.isEmpty(yield* drain);
            const held = Option.getOrThrow(yield* ledger.getWakeupByDecisionId("late-decision"));
            assert.deepEqual([held.status, held.attemptCount], ["pending", 0]);
          }).pipe(Effect.orDie);
          const error = yield* Effect.flip(
            interpreter.startInterpretedRun({
              runId,
              projectId: PROJECT_A,
              workflowId: WF_ID,
              input: {},
              idempotencyKey: "late",
            }),
          );
          assert.include(error.message, "Reload");
          assert.strictEqual((yield* drain)[0]?.interpretedStatus, "cancelled");
          const saved = yield* interpreter.resumeRun(runId);
          assert.strictEqual(saved.status, "cancelled");
          assert.deepStrictEqual(saved.completedNodeIds, []);
          assert.deepStrictEqual(calls, ["n-1"]);
        }).pipe(
          Effect.provide(
            FactoryWorkflowInterpreter.layer.pipe(
              Layer.provide(Layer.mergeAll(store.layer, hooks)),
            ),
          ),
        );
      }).pipe(Effect.provide(sqlite));
    }),
  );

  it.effect.each([0.5, 0.51])(
    "charges a settled step once when its completion checkpoint fails at $%s",
    (costUsd) =>
      Effect.gen(function* () {
        const store = makeFakeWorkflowDefinitionStore();
        const sample = makeSampleDef();
        store.seedPublished({
          ...sample,
          pinnedTemplates: {},
          nodes: [
            {
              kind: "step",
              nodeId: sample.entryNodeId,
              label: "Build",
              budget: { maxTurns: 1, maxDurationMs: 1_000, maxCostUsd: 0.5 },
            },
          ],
          edges: [],
        });
        const sql = yield* SqlClient.SqlClient;
        yield* runInterpreterMigrations();
        yield* sql`CREATE TRIGGER fail_checkpoint BEFORE UPDATE OF completed_node_ids_json
        ON factory_interpreter_runs BEGIN SELECT RAISE(ABORT, 'checkpoint interrupted'); END`;
        const hooks = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
          stepHandler: () =>
            Effect.succeed({ output: "settled", turnsUsed: 1, durationMs: 250, costUsd }),
        });
        const runId = FactoryRunId.make("interrupted-checkpoint");
        yield* Effect.gen(function* () {
          const interpreter = yield* WorkflowInterpreterPort;
          const error = yield* Effect.flip(
            interpreter.startInterpretedRun({
              runId,
              projectId: PROJECT_A,
              workflowId: WF_ID,
              input: {},
              idempotencyKey: "interrupted",
            }),
          );
          assert.include(error.message, "Failed to update interpreted run state");
          yield* sql`DROP TRIGGER fail_checkpoint`;
          const resumed = yield* interpreter.resumeRun(runId);
          assert.strictEqual(resumed.status, costUsd > 0.5 ? "budget_exceeded" : "completed");
          assert.deepStrictEqual(
            yield* sql`SELECT turns_used, duration_ms_used, cost_usd_used, exceeded_reason
            FROM factory_interpreter_step_budgets WHERE run_id=${runId}`,
            [
              {
                turns_used: 1,
                duration_ms_used: 250,
                cost_usd_used: costUsd,
                exceeded_reason: costUsd > 0.5 ? "max_cost_usd" : null,
              },
            ],
          );
        }).pipe(
          Effect.provide(
            FactoryWorkflowInterpreter.layer.pipe(
              Layer.provide(Layer.mergeAll(store.layer, hooks)),
            ),
          ),
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("resumes a fanout after a sibling crash without replaying a completed step", () =>
    Effect.gen(function* () {
      const defStore = makeFakeWorkflowDefinitionStore();
      const fork = nodeId("fork"),
        join = nodeId("join"),
        first = nodeId("first"),
        second = nodeId("second");
      defStore.seedPublished({
        ...makeSampleDef(),
        entryNodeId: fork,
        pinnedTemplates: {},
        nodes: [
          {
            kind: "fanout",
            nodeId: fork,
            label: "Split",
            fanOutBounds: { maxBranches: 2, maxConcurrency: 1, joinNodeId: join },
          },
          { kind: "step", nodeId: first, label: "Export" },
          { kind: "step", nodeId: second, label: "Inspect" },
          { kind: "join", nodeId: join, label: "Join", fanOutNodeId: fork, joinPolicy: "all" },
        ],
        edges: [first, second].flatMap((id) => [
          { edgeId: "to-" + id, fromNodeId: fork, toNodeId: id },
          { edgeId: "from-" + id, fromNodeId: id, toNodeId: join },
        ]),
      });
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const effects: string[] = [];
      const hooks = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
        stepHandler: ({ node, outputs }) =>
          Effect.gen(function* () {
            effects.push(node.nodeId);
            if (node.nodeId === second) {
              if (effects.length === 2)
                return yield* new FactoryAuthoringError({
                  reason: "store",
                  message: "Injected sibling crash",
                });
              assert.deepStrictEqual(outputs[first], { receipt: 1 });
            }
            return { output: { receipt: effects.length } };
          }),
      });
      const layer = FactoryWorkflowInterpreter.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            sqlite,
            Layer.effectDiscard(runInterpreterMigrations()).pipe(Layer.provide(sqlite)),
            defStore.layer,
            hooks,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const interpreter = yield* WorkflowInterpreterPort;
        const sql = yield* SqlClient.SqlClient;
        const failed = yield* Effect.flip(
          interpreter.startInterpretedRun({
            projectId: PROJECT_A,
            workflowId: WF_ID,
            input: {},
            idempotencyKey: "fanout-crash",
          }),
        );
        assert.include(failed.message, "Injected sibling crash");
        const [row] = yield* sql<{
          run_id: string;
          current_node_id: string;
          completed_node_ids_json: string;
        }>`SELECT run_id,current_node_id,completed_node_ids_json FROM factory_interpreter_runs`;
        assert.strictEqual(row!.current_node_id, fork);
        // Cursor-only arrival must not skip the second branch after a torn recovery.
        yield* sql`UPDATE factory_interpreter_runs SET execution_context_json=json_set(execution_context_json,'$.fanOutCursors.fork',json('{"first":null,"second":null}')) WHERE run_id=${row!.run_id}`;
        const result = yield* interpreter.resumeRun(FactoryRunId.make(row!.run_id));
        assert.strictEqual(result.status, "completed");
        assert.deepStrictEqual(effects, [first, second, second]);
        assert.deepStrictEqual(result.completedNodeIds, [first, second, fork, join]);
        assert.strictEqual(row!.completed_node_ids_json, JSON.stringify([first]));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "S3-18: checkpoints per node on crash/resume, verifies snapshot SHA on resume, and scopes idempotencyKey by projectId",
    () =>
      Effect.gen(function* () {
        const PROJECT_B = ProjectId.make("proj-interp-b");
        const defStore = makeFakeWorkflowDefinitionStore();
        const templateStore = makeFakePromptTemplateStore();
        const trustedRegistry = makeFakeTrustedActionRegistry();
        const starter = makeFakeWorkflowStarter();
        const composition = makeFakeWorkflowComposition({ starter: starter.service });

        const twoStepDef = (projectId: ProjectId): WorkflowDefinitionV1 => ({
          schemaVersion: 1,
          workflowId: WF_ID,
          version: 1,
          projectId,
          name: "Two Step Checkpointed",
          entryNodeId: nodeId("n-1"),
          pinnedTemplates: {},
          nodes: [
            { nodeId: nodeId("n-1"), kind: "step", label: "Step 1" },
            { nodeId: nodeId("n-2"), kind: "step", label: "Step 2" },
          ],
          edges: [{ edgeId: "e-1", fromNodeId: nodeId("n-1"), toNodeId: nodeId("n-2") }],
          layout: {},
        });

        defStore.seedPublished(twoStepDef(PROJECT_A));
        defStore.seedPublished(twoStepDef(PROJECT_B));

        const executions: Array<string> = [];
        let failNode2Once = true;

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const migrations = Layer.effectDiscard(runInterpreterMigrations()).pipe(
          Layer.provide(sqlite),
        );
        const validatorLayer = WorkflowValidator.layer.pipe(
          Layer.provide(Layer.mergeAll(trustedRegistry.layer, templateStore.layer)),
        );
        const hooksLayer = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
          stepHandler: ({ node }) =>
            Effect.gen(function* () {
              executions.push(node.nodeId);
              if (node.nodeId === nodeId("n-2") && failNode2Once) {
                failNode2Once = false;
                return yield* new FactoryAuthoringError({
                  reason: "store",
                  message: "Simulated crash during node 2",
                });
              }
              return { output: { step: node.nodeId } };
            }),
        });
        const fullLayer = FactoryWorkflowInterpreter.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              sqlite,
              migrations,
              defStore.layer,
              templateStore.layer,
              trustedRegistry.layer,
              composition.layer,
              validatorLayer,
              hooksLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const interpreter = yield* WorkflowInterpreterPort;
          const sql = yield* SqlClient.SqlClient;

          // 1. Start run for PROJECT_A -> node 1 succeeds & is checkpointed, node 2 crashes
          const crashErr = yield* Effect.flip(
            interpreter.startInterpretedRun({
              projectId: PROJECT_A,
              workflowId: WF_ID,
              input: {},
              idempotencyKey: "shared-idem-key",
            }),
          );
          assert.include(crashErr.message, "Simulated crash during node 2");
          assert.deepStrictEqual(executions, ["n-1", "n-2"]);

          // Verify node 1 was already persisted in SQLite before node 2 failed!
          const rows = yield* sql<{
            readonly run_id: string;
            readonly completed_node_ids_json: string;
            readonly definition_snapshot_json: string;
          }>`
            SELECT run_id, completed_node_ids_json, definition_snapshot_json
            FROM factory_interpreter_runs
            WHERE project_id = ${PROJECT_A}
          `;
          assert.strictEqual(rows.length, 1);
          const runAId = rows[0]!.run_id as never;
          const checkpointedNodes = JSON.parse(rows[0]!.completed_node_ids_json) as Array<string>;
          assert.deepStrictEqual(checkpointedNodes, ["n-1"]);

          // 2. Starting a run in PROJECT_B with the EXACT SAME idempotencyKey MUST NOT return PROJECT_A's run!
          const runB = yield* interpreter.startInterpretedRun({
            projectId: PROJECT_B,
            workflowId: WF_ID,
            input: {},
            idempotencyKey: "shared-idem-key",
          });
          assert.notStrictEqual(runB.runId, runAId);
          assert.strictEqual(runB.pin.projectId, PROJECT_B);
          assert.strictEqual(runB.status, "completed");

          // 3. Resuming PROJECT_A's crashed run MUST NOT re-execute node 1 (already checkpointed)!
          const countBeforeResume = executions.filter((n) => n === "n-1").length;
          const resumedA = yield* interpreter.resumeRun(runAId);
          assert.strictEqual(resumedA.status, "completed");
          assert.strictEqual(executions.filter((n) => n === "n-1").length, countBeforeResume);
          assert.deepStrictEqual(resumedA.completedNodeIds, [nodeId("n-1"), nodeId("n-2")]);

          // The last persisted step must settle the run atomically. A crash in
          // between a null cursor and completion leaves no work to resume.
          const ghosts =
            yield* sql`SELECT seq FROM factory_interpreter_checkpoints WHERE run_id=${runAId} AND status='running' AND node_id IS NULL`;
          assert.strictEqual(ghosts.length, 0);

          // 4. Tampering definition_snapshot_json in SQLite MUST cause resumeRun to fail with immutable_version!
          const tamperedDef = {
            ...twoStepDef(PROJECT_A),
            name: "Tampered Snapshot Name",
          };
          yield* sql`
            UPDATE factory_interpreter_runs
            SET status = 'waiting_approval',
                current_node_id = 'n-2',
                definition_snapshot_json = ${JSON.stringify(tamperedDef)}
            WHERE run_id = ${runAId}
          `;
          const tamperErr = yield* Effect.flip(interpreter.resumeRun(runAId));
          assert.strictEqual(tamperErr.reason, "immutable_version");
          assert.include(tamperErr.message, "SHA-256 mismatch");
        }).pipe(Effect.provide(fullLayer));
      }),
  );
});
