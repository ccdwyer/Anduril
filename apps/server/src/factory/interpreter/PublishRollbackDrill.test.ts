import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import {
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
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
import { WorkflowInterpreterPort } from "./WorkflowInterpreterPort.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import * as FactoryWorkflowInterpreter from "./FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "./InterpreterMigrations.ts";
import { approvalGateDecisionId } from "./StepGovernance.ts";

const PROJECT_A = ProjectId.make("proj-drill-d9");
const WF_ID = WorkflowDefId.make("wf-publish-rollback");
const ADMIN = SteeringAuthorId.make("admin-1");
const OWNER = SteeringAuthorId.make("owner:drill");
const nodeId = (raw: string) => WorkflowNodeId.make(raw);

const makeV1Definition = (): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "Release Pipeline v1",
  entryNodeId: nodeId("n-v1-build"),
  pinnedTemplates: { refiner: 1 },
  nodes: [
    {
      nodeId: nodeId("n-v1-build"),
      kind: "step",
      label: "V1 Build",
      templateId: "refiner",
    },
    {
      nodeId: nodeId("n-v1-gate"),
      kind: "approval_gate",
      label: "V1 Release Gate",
      approvalGate: {
        gateId: "gate-v1",
        requiredRole: "owner",
        promptTitle: "Approve v1 release?",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: nodeId("n-v1-finish"),
      kind: "step",
      label: "V1 Finish",
      templateId: "refiner",
    },
  ],
  edges: [
    { edgeId: "e-v1-1", fromNodeId: nodeId("n-v1-build"), toNodeId: nodeId("n-v1-gate") },
    { edgeId: "e-v1-2", fromNodeId: nodeId("n-v1-gate"), toNodeId: nodeId("n-v1-finish") },
  ],
  layout: {},
});

const makeV2Definition = (): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 2,
  projectId: PROJECT_A,
  name: "Release Pipeline v2",
  entryNodeId: nodeId("n-v2-build"),
  pinnedTemplates: { refiner: 2 },
  nodes: [
    {
      nodeId: nodeId("n-v2-build"),
      kind: "step",
      label: "V2 Fast Build",
      templateId: "refiner",
    },
    {
      nodeId: nodeId("n-v2-extra"),
      kind: "step",
      label: "V2 Extra Check",
      templateId: "refiner",
    },
  ],
  edges: [{ edgeId: "e-v2-1", fromNodeId: nodeId("n-v2-build"), toNodeId: nodeId("n-v2-extra") }],
  layout: {},
});

describe("PublishRollbackDrill (D-9)", () => {
  it.effect(
    "active v1 run finishes strictly under pinned v1 across v2 publish, v2 execution, rollback to v1, and interpreter restart",
    () =>
      Effect.gen(function* () {
        const defStore = makeFakeWorkflowDefinitionStore();
        const templateStore = makeFakePromptTemplateStore();
        const trustedRegistry = makeFakeTrustedActionRegistry();
        const starter = makeFakeWorkflowStarter();
        const composition = makeFakeWorkflowComposition({ starter: starter.service });

        const executedLog: Array<{
          readonly runId: string;
          readonly version: number;
          readonly nodeId: string;
          readonly templateVersion: number | null;
        }> = [];

        // Seed template v1 and publish workflow v1
        yield* templateStore.service.createVersion({
          projectId: PROJECT_A,
          templateId: "refiner",
          body: "Refiner prompt v1",
          authorId: ADMIN,
        });
        const draftV1 = yield* defStore.service.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-v1"),
          expectedBaseVersion: 0,
          definition: makeV1Definition(),
          authorId: ADMIN,
        });
        const publishedV1 = yield* defStore.service.publishDraft({
          projectId: PROJECT_A,
          draftId: draftV1.draftId,
          expectedBaseVersion: 0,
          authorId: ADMIN,
        });
        assert.strictEqual(publishedV1.definition.version, 1);

        // Build shared SQLite + SteeringDecisions environment
        const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
        const buildInterpreterLayer = () => {
          const validatorLayer = WorkflowValidator.layer.pipe(
            Layer.provide(Layer.mergeAll(trustedRegistry.layer, templateStore.layer)),
          );
          const hooksLayer = Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, {
            stepHandler: ({ runId, definition, node, pinnedTemplateVersion }) =>
              Effect.sync(() => {
                executedLog.push({
                  runId,
                  version: definition.version,
                  nodeId: node.nodeId,
                  templateVersion: pinnedTemplateVersion,
                });
                return {
                  output: {
                    version: definition.version,
                    nodeId: node.nodeId,
                    templateVersion: pinnedTemplateVersion,
                  },
                };
              }),
          });
          return FactoryWorkflowInterpreter.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                defStore.layer,
                templateStore.layer,
                trustedRegistry.layer,
                composition.layer,
                validatorLayer,
                hooksLayer,
              ),
            ),
          );
        };

        const roles = makeFakeProjectRoleStore();
        yield* roles.service.setRole({ projectId: PROJECT_A, actorId: OWNER, role: "owner" });
        const baseEnv = Layer.mergeAll(
          sqliteLayer,
          Layer.effectDiscard(
            Effect.gen(function* () {
              yield* runInterpreterMigrations();
              yield* runFactorySteeringMigrations();
            }),
          ).pipe(Layer.provide(sqliteLayer)),
          SteeringDecisions.layer.pipe(
            Layer.provide(
              FakeSteeringCoordinator.layer({
                step: { _tag: "Active", currentAttemptId: "attempt:1" as never },
              }),
            ),
            Layer.provide(
              Layer.effectDiscard(runFactorySteeringMigrations()).pipe(Layer.provide(sqliteLayer)),
            ),
            Layer.provide(sqliteLayer),
          ),
        ).pipe(Layer.provideMerge(Layer.succeed(ProjectRolePort, roles.service)));

        yield* Effect.gen(function* () {
          // 1. Start v1 run on Process Instance #1; pauses at v1 approval gate
          const runV1 = yield* WorkflowInterpreterPort.pipe(
            Effect.flatMap((interp) =>
              interp.startInterpretedRun({
                projectId: PROJECT_A,
                workflowId: WF_ID,
                input: { release: "1.0.0" },
                idempotencyKey: "drill-run-v1",
              }),
            ),
            Effect.provide(buildInterpreterLayer()),
          );

          assert.strictEqual(runV1.status, "waiting_approval");
          assert.strictEqual(runV1.pin.version, 1);
          assert.strictEqual(runV1.pin.canonicalSha256, publishedV1.canonicalSha256);
          assert.strictEqual(runV1.currentNodeId, nodeId("n-v1-gate"));
          assert.deepStrictEqual(runV1.completedNodeIds, [nodeId("n-v1-build")]);

          // 2. While runV1 is in-flight, create template v2 and publish workflow v2
          yield* templateStore.service.createVersion({
            projectId: PROJECT_A,
            templateId: "refiner",
            body: "Refiner prompt v2",
            authorId: ADMIN,
          });
          const draftV2 = yield* defStore.service.saveDraftCas({
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-v2"),
            expectedBaseVersion: 1,
            definition: makeV2Definition(),
            authorId: ADMIN,
          });
          const publishedV2 = yield* defStore.service.publishDraft({
            projectId: PROJECT_A,
            draftId: draftV2.draftId,
            expectedBaseVersion: 1,
            authorId: ADMIN,
          });
          assert.strictEqual(publishedV2.definition.version, 2);
          assert.isTrue(publishedV2.isActive);

          // 3. A new run launched now uses v2 & template v2
          const runV2 = yield* WorkflowInterpreterPort.pipe(
            Effect.flatMap((interp) =>
              interp.startInterpretedRun({
                projectId: PROJECT_A,
                workflowId: WF_ID,
                input: { release: "2.0.0" },
                idempotencyKey: "drill-run-v2",
              }),
            ),
            Effect.provide(buildInterpreterLayer()),
          );
          assert.strictEqual(runV2.status, "completed");
          assert.strictEqual(runV2.pin.version, 2);
          assert.strictEqual(runV2.pin.canonicalSha256, publishedV2.canonicalSha256);
          assert.deepStrictEqual(runV2.completedNodeIds, [
            nodeId("n-v2-build"),
            nodeId("n-v2-extra"),
          ]);

          // 4. Roll back active pointer from v2 -> v1
          const rollback = yield* defStore.service.rollbackPointer({
            projectId: PROJECT_A,
            workflowId: WF_ID,
            expectedActiveVersion: 2,
            targetVersion: 1,
            reason: "Rollback v2 regression during drill",
            authorId: ADMIN,
          });
          assert.strictEqual(rollback.previousVersion, 2);
          assert.strictEqual(rollback.active.definition.version, 1);

          // 5. Approve v1's B1 decision card and resume runV1 on a brand-new interpreter instance (simulated restart)
          const decisions = yield* SteeringDecisions.SteeringDecisions;
          const decisionId = approvalGateDecisionId(runV1.runId, nodeId("n-v1-gate"), "gate-v1");
          yield* decisions.decide({
            commandId: CommandId.make("cmd-approve-v1"),
            decisionId,
            actor: OWNER,
            action: "approve",
            seenBinding: {
              intentRevision: FactoryIntentRevision.make(0),
              headRevision: null,
              build: null,
            },
            rationale: "Finish in-flight v1 run cleanly.",
            alternativesConsidered: [],
          });

          const completedV1 = yield* WorkflowInterpreterPort.pipe(
            Effect.flatMap((interp) => interp.resumeRun(runV1.runId)),
            Effect.provide(buildInterpreterLayer()),
          );

          assert.strictEqual(completedV1.status, "completed");
          assert.strictEqual(completedV1.pin.version, 1);
          assert.strictEqual(completedV1.pin.canonicalSha256, publishedV1.canonicalSha256);
          assert.deepStrictEqual(completedV1.pin.pinnedTemplates, { refiner: 1 });
          assert.deepStrictEqual(completedV1.completedNodeIds, [
            nodeId("n-v1-build"),
            nodeId("n-v1-gate"),
            nodeId("n-v1-finish"),
          ]);

          // Verify EVERY step executed for runV1 ran strictly under v1 and template v1
          const v1Entries = executedLog.filter((entry) => entry.runId === runV1.runId);
          assert.deepStrictEqual(
            v1Entries.map((e) => ({
              version: e.version,
              nodeId: e.nodeId,
              templateVersion: e.templateVersion,
            })),
            [
              { version: 1, nodeId: "n-v1-build", templateVersion: 1 },
              { version: 1, nodeId: "n-v1-finish", templateVersion: 1 },
            ],
          );

          // Verify v2 historical version remains intact and immutable
          const v2StillPresent = yield* defStore.service.getVersion(PROJECT_A, WF_ID, 2);
          assert.isTrue(Option.isSome(v2StillPresent));
          if (Option.isSome(v2StillPresent)) {
            assert.strictEqual(v2StillPresent.value.canonicalSha256, publishedV2.canonicalSha256);
          }

          // Verify pin read after restart matches v1 strictly
          const persistedPin = yield* WorkflowInterpreterPort.pipe(
            Effect.flatMap((interp) => interp.getRunNodePin(runV1.runId)),
            Effect.provide(buildInterpreterLayer()),
          );
          assert.isTrue(Option.isSome(persistedPin));
          if (Option.isSome(persistedPin)) {
            assert.strictEqual(persistedPin.value.version, 1);
            assert.strictEqual(persistedPin.value.canonicalSha256, publishedV1.canonicalSha256);
          }
        }).pipe(Effect.provide(baseEnv));
      }),
  );
});
