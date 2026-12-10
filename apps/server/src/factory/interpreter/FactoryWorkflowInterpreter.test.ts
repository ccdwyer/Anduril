import { assert, describe, it } from "@effect/vitest";
import {
  FactoryAuthoringError,
  ProjectId,
  type Sha256Hex,
  SteeringAuthorId,
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as WorkflowValidator from "../authoring/validator/WorkflowValidator.ts";
import { makeFakeWorkflowComposition, makeFakeWorkflowStarter } from "../c2/fakes/FakeC2Ports.ts";
import {
  makeFakePromptTemplateStore,
  makeFakeTrustedActionRegistry,
  makeFakeWorkflowDefinitionStore,
} from "../d/fakes/FakeDPorts.ts";
import { WorkflowInterpreterPort } from "../d/ports/WorkflowInterpreterPort.ts";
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
