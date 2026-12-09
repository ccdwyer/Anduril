import { assert, describe, it } from "@effect/vitest";
import {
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
        const hooksLayer = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {});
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
});
