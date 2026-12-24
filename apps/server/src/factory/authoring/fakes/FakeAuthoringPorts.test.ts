import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as ServerHttp from "../../../http.ts";
import {
  PromptTemplateResolverPort,
  layerBuiltInPromptTemplateResolver,
} from "../../steering/templates/promptTemplates.ts";
import { DHttpGateway, DRpcGateway, layerHttpStub, layerRpcStub } from "../AuthoringGateways.ts";
import {
  FROZEN_EDITOR_ROLE_SUMMARIES,
  canonicalDefinitionSha256,
  canonicalSerializeJson,
  canonicalSerializeYaml,
  computeWorkflowStructuralDiff,
  makeFakeAuthoringAcl,
  makeFakeDryRunSandbox,
  makeFakePromptTemplateStore,
  makeFakeTrustedActionRegistry,
  makeFakeWorkflowDefinitionStore,
  makeFakeWorkflowInterpreter,
  makeFakeWorkflowValidator,
} from "./FakeAuthoringPorts.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const WF_RELEASE = WorkflowDefId.make("wf-release");
const ADMIN_ACTOR = SteeringAuthorId.make("admin-1");
const OWNER_ACTOR = SteeringAuthorId.make("owner-1");
const PM_ACTOR = SteeringAuthorId.make("pm-1");
const TRUSTED_ACTION_SIGN = TrustedActionId.make("sign-release-bundle");
const VALID_SHA = "a".repeat(64) as Sha256Hex;
const WRONG_SHA = "b".repeat(64) as Sha256Hex;

const makeSampleWorkflow = (overrides?: Partial<WorkflowDefinitionV1>): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_RELEASE,
  version: 1,
  projectId: PROJECT_A,
  name: "Release Pipeline",
  entryNodeId: WorkflowNodeId.make("n-refine"),
  pinnedTemplates: { refiner: 1, builder: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-refine"),
      kind: "step",
      label: "Refine Spec",
      templateId: "refiner",
      budget: { maxTurns: 6, maxDurationMs: 60_000, maxCostUsd: 1.5 },
    },
    {
      nodeId: WorkflowNodeId.make("n-fanout"),
      kind: "fanout",
      label: "Verify Matrix",
      fanOutBounds: {
        maxBranches: 4,
        maxConcurrency: 2,
        joinNodeId: WorkflowNodeId.make("n-join"),
      },
    },
    {
      nodeId: WorkflowNodeId.make("n-call"),
      kind: "call",
      label: "Verify iOS",
      requiredPool: "interactive",
      callTarget: { workflowName: "verify-ios", version: 1 },
      timeoutMs: 120_000,
      slotHandoff: "transfer_to_child",
      childRequiresInteractiveSlot: true,
    },
    {
      nodeId: WorkflowNodeId.make("n-join"),
      kind: "join",
      label: "Join Verifiers",
      fanOutNodeId: WorkflowNodeId.make("n-fanout"),
      joinPolicy: "all",
    },
    {
      nodeId: WorkflowNodeId.make("n-gate"),
      kind: "approval_gate",
      label: "Owner Approval",
      approvalGate: {
        gateId: "gate-prod",
        requiredRole: "owner",
        promptTitle: "Approve production release",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: WorkflowNodeId.make("n-trusted"),
      kind: "trusted_action",
      label: "Sign Artifact",
      trustedAction: {
        actionId: TRUSTED_ACTION_SIGN,
        version: 1,
        contentSha256: VALID_SHA,
        displayLabel: "Sign Release Bundle",
        editable: false,
      },
    },
    {
      nodeId: WorkflowNodeId.make("n-send"),
      kind: "send_task",
      label: "Publish Release Notes",
      taskTarget: { workflowName: "release-notes", version: 1 },
      cancellationPolicy: "independent",
      taskBudget: { maxTurns: 4, maxDurationMs: 30_000, maxCostUsd: 0.5 },
    },
  ],
  edges: [
    {
      edgeId: "e-1",
      fromNodeId: WorkflowNodeId.make("n-refine"),
      toNodeId: WorkflowNodeId.make("n-fanout"),
    },
    {
      edgeId: "e-2",
      fromNodeId: WorkflowNodeId.make("n-fanout"),
      toNodeId: WorkflowNodeId.make("n-call"),
    },
    {
      edgeId: "e-3",
      fromNodeId: WorkflowNodeId.make("n-call"),
      toNodeId: WorkflowNodeId.make("n-join"),
    },
    {
      edgeId: "e-4",
      fromNodeId: WorkflowNodeId.make("n-join"),
      toNodeId: WorkflowNodeId.make("n-gate"),
    },
    {
      edgeId: "e-5",
      fromNodeId: WorkflowNodeId.make("n-gate"),
      toNodeId: WorkflowNodeId.make("n-trusted"),
    },
    {
      edgeId: "e-6",
      fromNodeId: WorkflowNodeId.make("n-trusted"),
      toNodeId: WorkflowNodeId.make("n-send"),
    },
  ],
  layout: {
    [WorkflowNodeId.make("n-refine")]: { x: 0, y: 0 },
    [WorkflowNodeId.make("n-fanout")]: { x: 200, y: 0 },
  },
  extensions: {
    "x-ui-zoom": 1.5,
    "x-custom": { tag: "lossless", ["__proto__"]: "retained" },
  },
  ...overrides,
});

describe("Milestone D Wave 0 fakes & seams", () => {
  it.effect(
    "enforces CAS draft conflict detection with structural diff and immutable published versions with rollback",
    () =>
      Effect.gen(function* () {
        let clock = 1_700_000_000_000;
        const store = makeFakeWorkflowDefinitionStore({ now: () => (clock += 1_000) });
        const interpreter = makeFakeWorkflowInterpreter({
          definitionStore: store.service,
          now: () => (clock += 1_000),
        });

        const v1Def = makeSampleWorkflow();

        // Admin A saves initial draft (baseVersion = 0) and publishes v1
        const draftA = yield* store.service.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-a"),
          expectedBaseVersion: 0,
          definition: v1Def,
          authorId: ADMIN_ACTOR,
        });
        assert.strictEqual(draftA.draftRevision, 1);
        assert.strictEqual(draftA.baseVersion, 0);

        const publishedV1 = yield* store.service.publishDraft({
          projectId: PROJECT_A,
          draftId: draftA.draftId,
          expectedBaseVersion: 0,
          authorId: ADMIN_ACTOR,
        });
        assert.strictEqual(publishedV1.definition.version, 1);
        assert.isTrue(publishedV1.isActive);

        // Start an in-flight v1 run before publishing v2
        const runV1 = yield* interpreter.service.startInterpretedRun({
          projectId: PROJECT_A,
          workflowId: WF_RELEASE,
          input: { release: "1.0.0" },
          idempotencyKey: "run-v1-key",
        });
        assert.strictEqual(runV1.pin.version, 1);
        assert.strictEqual(runV1.pin.canonicalSha256, publishedV1.canonicalSha256);

        // Admin A & Admin B both open drafts on baseVersion = 1; Admin A publishes v2
        const v2Def = makeSampleWorkflow({
          name: "Release Pipeline v2",
          nodes: v1Def.nodes.map((node) =>
            node.nodeId === WorkflowNodeId.make("n-refine")
              ? {
                  ...node,
                  budget: { maxTurns: 12, maxDurationMs: 90_000, maxCostUsd: 3.0 },
                }
              : node,
          ),
        });
        const draftV2A = yield* store.service.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-v2-a"),
          expectedBaseVersion: 1,
          definition: v2Def,
          authorId: ADMIN_ACTOR,
        });
        const draftV2B = yield* store.service.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-v2-b"),
          expectedBaseVersion: 1,
          definition: makeSampleWorkflow({ name: "Concurrent Edit B" }),
          authorId: OWNER_ACTOR,
        });

        const publishedV2 = yield* store.service.publishDraft({
          projectId: PROJECT_A,
          draftId: draftV2A.draftId,
          expectedBaseVersion: 1,
          authorId: ADMIN_ACTOR,
        });
        assert.strictEqual(publishedV2.definition.version, 2);

        // Admin B's stale save (expectedBaseVersion = 1 while latest = 2) fails with WorkflowDraftConflict + diff
        const staleSaveExit = yield* Effect.exit(
          store.service.saveDraftCas({
            projectId: PROJECT_A,
            draftId: draftV2B.draftId,
            expectedBaseVersion: 1,
            expectedDraftRevision: 1,
            definition: makeSampleWorkflow({ name: "Concurrent Edit B2" }),
            authorId: OWNER_ACTOR,
          }),
        );
        assert.isTrue(Exit.isFailure(staleSaveExit));
        if (Exit.isFailure(staleSaveExit)) {
          const err = staleSaveExit.cause.reasons[0];
          assert.isDefined(err);
        }
        const staleSaveErr = yield* Effect.flip(
          store.service.saveDraftCas({
            projectId: PROJECT_A,
            draftId: draftV2B.draftId,
            expectedBaseVersion: 1,
            expectedDraftRevision: 1,
            definition: makeSampleWorkflow({ name: "Concurrent Edit B2" }),
            authorId: OWNER_ACTOR,
          }),
        );
        assert.strictEqual(staleSaveErr.reason, "draft_conflict");
        assert.strictEqual(staleSaveErr.conflict?.expectedBaseVersion, 1);
        assert.strictEqual(staleSaveErr.conflict?.currentLatestVersion, 2);
        assert.isTrue((staleSaveErr.conflict?.diffEntries.length ?? 0) > 0);
        assert.isTrue(
          staleSaveErr.conflict?.diffEntries.some((entry) => entry.kind === "budget_modified") ??
            false,
        );

        // Rollback active pointer from v2 -> v1 leaves both v1 and v2 immutable and intact
        const reviewedRollback = {
          projectId: PROJECT_A,
          workflowId: WF_RELEASE,
          expectedActiveVersion: 2,
          targetVersion: 1,
          reason: "Revert regression in v2",
          authorId: OWNER_ACTOR,
        };
        const rollback = yield* store.service.rollbackPointer(reviewedRollback);
        const stale = yield* Effect.flip(store.service.rollbackPointer(reviewedRollback));
        assert.strictEqual(stale.reason, "active_version_conflict");
        assert.strictEqual(rollback.previousVersion, 2);
        assert.strictEqual(rollback.active.definition.version, 1);
        assert.isTrue(rollback.active.isActive);

        const stillV2 = yield* store.service.getVersion(PROJECT_A, WF_RELEASE, 2);
        assert.isTrue(Option.isSome(stillV2));
        if (Option.isSome(stillV2)) {
          assert.isFalse(stillV2.value.isActive);
          assert.strictEqual(stillV2.value.canonicalSha256, publishedV2.canonicalSha256);
        }

        // Canonical export preserves lossless extensions & layout deterministically
        const exportedJson = yield* store.service.exportCanonical({
          projectId: PROJECT_A,
          workflowId: WF_RELEASE,
          version: 1,
          format: "json",
        });
        assert.strictEqual(exportedJson.canonicalSha256, publishedV1.canonicalSha256);
        assert.strictEqual(
          exportedJson.canonicalSha256,
          canonicalDefinitionSha256(publishedV1.definition),
        );
        assert.strictEqual(exportedJson.content, canonicalSerializeJson(publishedV1.definition));
        assert.include(exportedJson.content, '"x-ui-zoom": 1.5');
        assert.include(exportedJson.content, '"__proto__": "retained"');

        const exportedYaml = yield* store.service.exportCanonical({
          projectId: PROJECT_A,
          workflowId: WF_RELEASE,
          version: 1,
          format: "yaml",
        });
        assert.strictEqual(exportedYaml.content, canonicalSerializeYaml(publishedV1.definition));
        assert.include(exportedYaml.content, "schemaVersion: 1");
        assert.isTrue(
          computeWorkflowStructuralDiff(publishedV1.definition, publishedV2.definition).some(
            (entry) => entry.kind === "budget_modified",
          ),
        );

        // In-flight v1 run still finishes strictly under pinned v1
        const completedV1 = yield* interpreter.service.resumeRun(runV1.runId);
        assert.strictEqual(completedV1.status, "completed");
        assert.strictEqual(completedV1.pin.version, 1);
        const pinOpt = yield* interpreter.service.getRunNodePin(runV1.runId);
        assert.isTrue(Option.isSome(pinOpt));
        if (Option.isSome(pinOpt)) {
          assert.strictEqual(pinOpt.value.version, 1);
          assert.strictEqual(pinOpt.value.canonicalSha256, publishedV1.canonicalSha256);
        }
      }),
  );

  it.effect(
    "enforces trusted action SHA-256 verification, static graph rules, and approval-gate removal ACL",
    () =>
      Effect.gen(function* () {
        const registry = makeFakeTrustedActionRegistry();
        const validator = makeFakeWorkflowValidator({
          trustedActionRegistry: registry.service,
        });

        yield* registry.service.register({
          actionId: TRUSTED_ACTION_SIGN,
          version: 1,
          scriptRelPath: "scripts/trusted/signRelease.ts",
          contentSha256: VALID_SHA,
          displayLabel: "Sign Release Bundle",
        });

        // Verified SHA resolves; wrong SHA fails with trusted_action_mismatch
        const resolved = yield* registry.service.resolveVerified(TRUSTED_ACTION_SIGN, VALID_SHA);
        assert.strictEqual(resolved.scriptRelPath, "scripts/trusted/signRelease.ts");

        const mismatchErr = yield* Effect.flip(
          registry.service.resolveVerified(TRUSTED_ACTION_SIGN, WRONG_SHA),
        );
        assert.strictEqual(mismatchErr.reason, "trusted_action_mismatch");

        const baseDef = makeSampleWorkflow();

        // Valid graph passes cleanly
        const okValidation = yield* validator.service.validate({
          definition: baseDef,
          actorPermissions: ["author_workflow", "publish_workflow"],
          baseDefinition: baseDef,
        });
        assert.isTrue(okValidation.valid);
        assert.deepStrictEqual(okValidation.issues, []);

        // Removing approval_gate without remove_approval_gate permission fails validation
        const withoutGate: WorkflowDefinitionV1 = makeSampleWorkflow({
          nodes: baseDef.nodes.filter((n) => n.nodeId !== WorkflowNodeId.make("n-gate")),
          edges: baseDef.edges
            .map((e) =>
              e.edgeId === "e-4" ? { ...e, toNodeId: WorkflowNodeId.make("n-trusted") } : e,
            )
            .filter((e) => e.edgeId !== "e-5"),
        });

        const deniedGateRemoval = yield* validator.service.validate({
          definition: withoutGate,
          actorPermissions: ["author_workflow", "publish_workflow"],
          baseDefinition: baseDef,
        });
        assert.isFalse(deniedGateRemoval.valid);
        assert.isTrue(
          deniedGateRemoval.issues.some((i) => i.code === "approval_gate_removal_forbidden"),
        );

        // Same edit with remove_approval_gate permission succeeds
        const allowedGateRemoval = yield* validator.service.validate({
          definition: withoutGate,
          actorPermissions: ["author_workflow", "publish_workflow", "remove_approval_gate"],
          baseDefinition: baseDef,
        });
        assert.isTrue(allowedGateRemoval.valid);

        // Interactive slot deadlock, inline code smuggling, and hash mismatch are all rejected
        const brokenDef = makeSampleWorkflow({
          nodes: baseDef.nodes.map((node) => {
            if (node.kind === "call") {
              return { ...node, slotHandoff: "none" as const };
            }
            if (node.kind === "trusted_action") {
              return {
                ...node,
                trustedAction: { ...node.trustedAction, contentSha256: WRONG_SHA },
                extensions: { inlineCode: "process.exit(1)" },
              };
            }
            return node;
          }),
        });
        const brokenValidation = yield* validator.service.validate({
          definition: brokenDef,
          actorPermissions: ["author_workflow"],
        });
        assert.isFalse(brokenValidation.valid);
        const codes = new Set(brokenValidation.issues.map((i) => i.code));
        assert.isTrue(codes.has("interactive_slot_deadlock"));
        assert.isTrue(codes.has("trusted_action_hash_mismatch"));
        assert.isTrue(codes.has("inline_code_forbidden"));
      }),
  );

  it.effect(
    "enforces server-side authoring RBAC (denies PMs, restricts approval-gate removal to owner)",
    () =>
      Effect.gen(function* () {
        const acl = makeFakeAuthoringAcl();
        acl.registerActor({
          subject: "sub-pm",
          actorId: PM_ACTOR,
          rolesByProject: { [PROJECT_A]: ["pm"] },
        });
        acl.registerActor({
          subject: "sub-admin",
          actorId: ADMIN_ACTOR,
          rolesByProject: { [PROJECT_A]: ["workflow_admin"] },
        });
        acl.registerActor({
          subject: "sub-owner",
          actorId: OWNER_ACTOR,
          rolesByProject: { [PROJECT_A]: ["owner"] },
        });

        const pmSession = { subject: "sub-pm", scopes: [AuthOrchestrationReadScope] };
        const adminSession = { subject: "sub-admin", scopes: [AuthOrchestrationReadScope] };
        const ownerSession = { subject: "sub-owner", scopes: [AuthOrchestrationReadScope] };

        // PM is refused on every authoring action and cannot view editor
        const pmAuthorErr = yield* Effect.flip(acl.service.assertCanAuthor(pmSession, PROJECT_A));
        assert.strictEqual(pmAuthorErr.reason, "authoring_forbidden");
        const pmAccess = yield* acl.service.getCallerEditorAccess(pmSession, PROJECT_A);
        assert.isFalse(pmAccess.canViewEditor);

        // workflow_admin can author/publish/edit templates, but CANNOT remove approval gates
        assert.strictEqual(
          yield* acl.service.assertCanAuthor(adminSession, PROJECT_A),
          ADMIN_ACTOR,
        );
        assert.strictEqual(
          yield* acl.service.assertCanPublish(adminSession, PROJECT_A),
          ADMIN_ACTOR,
        );
        assert.strictEqual(
          yield* acl.service.assertCanEditTemplates(adminSession, PROJECT_A),
          ADMIN_ACTOR,
        );
        const adminGateErr = yield* Effect.flip(
          acl.service.assertCanRemoveApprovalGate(adminSession, PROJECT_A),
        );
        assert.strictEqual(adminGateErr.reason, "approval_gate_removal_forbidden");

        // owner can remove approval gates
        assert.strictEqual(
          yield* acl.service.assertCanRemoveApprovalGate(ownerSession, PROJECT_A),
          OWNER_ACTOR,
        );

        const roleSummaries = yield* acl.service.listEditorRoleSummaries();
        assert.deepStrictEqual(roleSummaries, FROZEN_EDITOR_ROLE_SUMMARIES);
        assert.strictEqual(roleSummaries.length, 6);
        assert.isFalse(roleSummaries.find((r) => r.role === "pm")?.canViewEditor);
        assert.isTrue(roleSummaries.find((r) => r.role === "workflow_admin")?.canViewEditor);
        assert.isTrue(roleSummaries.find((r) => r.role === "owner")?.canRemoveApprovalGate);
      }),
  );

  it.effect(
    "versions prompt templates immutably, pins runs at launch, and resolves built-in v1 via PromptTemplateResolverPort",
    () =>
      Effect.gen(function* () {
        const templateStore = makeFakePromptTemplateStore();

        const v1 = yield* templateStore.service.createVersion({
          projectId: PROJECT_A,
          templateId: "builder",
          body: "Build v1: {{task}}",
          authorId: ADMIN_ACTOR,
        });
        assert.strictEqual(v1.version, 1);

        const runId = FactoryRunId.make("run-pinned-tpl");
        const pins = yield* templateStore.service.pinForRun({
          runId,
          projectId: PROJECT_A,
          templateVersions: [{ templateId: "builder", version: 1 }],
        });
        assert.strictEqual(pins.length, 1);
        assert.strictEqual(pins[0]?.version, 1);
        assert.strictEqual(pins[0]?.contentSha256, v1.contentSha256);

        // Creating v2 never mutates v1 or active run pins
        const edit = {
          projectId: PROJECT_A,
          templateId: "builder",
          expectedBaseVersion: 1,
          body: "Build v2: {{task}}",
          authorId: ADMIN_ACTOR,
        } as const;
        const v2 = yield* templateStore.service.createVersion(edit);
        assert.strictEqual(v2.version, 2);
        assert.deepStrictEqual(yield* templateStore.service.createVersion(edit), v2);
        assert.strictEqual(
          (yield* Effect.flip(templateStore.service.createVersion({ ...edit, body: "Stale" })))
            .reason,
          "version_conflict",
        );
        assert.notStrictEqual(v2.contentSha256, v1.contentSha256);

        const stillV1 = yield* templateStore.service.getVersion(PROJECT_A, "builder", 1);
        assert.isTrue(Option.isSome(stillV1));
        if (Option.isSome(stillV1)) {
          assert.strictEqual(stillV1.value.body, "Build v1: {{task}}");
        }
        const persistedPins = yield* templateStore.service.getRunPins(runId);
        assert.strictEqual(persistedPins[0]?.version, 1);
        assert.strictEqual(persistedPins[0]?.contentSha256, v1.contentSha256);

        // Built-in resolver seam defaults cleanly to immutable B1 v1 templates
        const builtInRefiner = yield* PromptTemplateResolverPort.pipe(
          Effect.flatMap((resolver) => resolver.resolveVersion(PROJECT_A, "refiner", 1)),
          Effect.provide(layerBuiltInPromptTemplateResolver),
        );
        assert.strictEqual(builtInRefiner.id, "refiner");
        assert.strictEqual(builtInRefiner.version, 1);
        assert.strictEqual(builtInRefiner.contentSha256.length, 64);
      }),
  );

  it.effect(
    "executes sandboxed dry-runs with fake effect receipts and blocks external egress attempts",
    () =>
      Effect.gen(function* () {
        const sandbox = makeFakeDryRunSandbox({ now: () => 1_700_000_000_000 });
        const report = yield* sandbox.service.executeDryRun({
          definition: makeSampleWorkflow(),
          draftOrVersion: { kind: "version", version: 1 },
          sampleInput: { issue: "demo" },
          options: {
            simulatedEgressTargets: ["http://127.0.0.1:41234/tripwire"],
          },
        });

        assert.strictEqual(report.status, "passed");
        assert.isTrue(report.sandboxIsolationVerified);
        assert.strictEqual(report.blockedEgressAttempts, 1);
        assert.strictEqual(report.stepTraces.length, 7);
        assert.isTrue(
          report.fakeEffectReceipts.some(
            (r) => r.blockedExternalEgress && r.target === "http://127.0.0.1:41234/tripwire",
          ),
        );
      }),
  );

  it.effect("routes Wave 0 DRpcGateway stubs and admin-gated HTTP export route cleanly", () =>
    Effect.gen(function* () {
      const rpcStubErr = yield* DRpcGateway.pipe(
        Effect.flatMap((gw) =>
          gw.listDefinitions(
            { projectId: PROJECT_A },
            { subject: "admin", scopes: [AuthOrchestrationReadScope] },
          ),
        ),
        Effect.flip,
        Effect.provide(layerRpcStub),
      );
      assert.strictEqual(rpcStubErr.reason, "unimplemented");

      const mockSession: EnvironmentAuth.AuthenticatedSession = {
        sessionId: AuthSessionId.make("sess-d-export"),
        subject: "admin-1",
        scopes: [AuthOrchestrationReadScope],
        method: "bearer-access-token",
        expiresAt: DateTime.makeUnsafe(1_700_000_060_000),
      };
      const mockAuthLayer = Layer.succeed(
        EnvironmentAuth.EnvironmentAuth,
        EnvironmentAuth.EnvironmentAuth.of({
          authenticateHttpRequest: () => Effect.succeed(mockSession),
        } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
      );

      const okHttpGateway = Layer.succeed(
        DHttpGateway,
        DHttpGateway.of({
          exportWorkflowVersion: Effect.fn("TestDHttpGateway.exportWorkflowVersion")((input) =>
            Effect.sync(() => {
              return {
                _tag: "Ok" as const,
                contentType: "application/json; charset=utf-8",
                content: JSON.stringify({
                  workflowId: input.workflowId,
                  version: input.version,
                  projectId: input.projectId,
                  format: input.format,
                }),
                filename: `${input.workflowId}-v${input.version}.${input.format}`,
                canonicalSha256: VALID_SHA,
              };
            }),
          ),
        }),
      );

      const webHandler = HttpRouter.toWebHandler(
        ServerHttp.layerFactoryDAuthoringRoutes.pipe(
          Layer.provideMerge(Layer.mergeAll(mockAuthLayer, okHttpGateway)),
        ),
        { disableLogger: true },
      );

      try {
        const okRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(
              `http://localhost/api/factory/authoring/workflows/${WF_RELEASE}/versions/1/export?projectId=${PROJECT_A}&format=json`,
              { method: "GET" },
            ),
          ),
        );
        assert.strictEqual(okRes.status, 200);
        assert.strictEqual(okRes.headers.get("x-factory-workflow-sha256"), VALID_SHA);
        const body = yield* Effect.promise(() => okRes.json());
        assert.deepStrictEqual(body, {
          workflowId: WF_RELEASE,
          version: 1,
          projectId: PROJECT_A,
          format: "json",
        });

        // Invalid version returns 400
        const badVerRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request(
              `http://localhost/api/factory/authoring/workflows/${WF_RELEASE}/versions/0/export`,
              { method: "GET" },
            ),
          ),
        );
        assert.strictEqual(badVerRes.status, 400);
      } finally {
        yield* Effect.promise(() => webHandler.dispose());
      }

      // Stub HTTP gateway returns 501 unimplemented
      const stubHandler = HttpRouter.toWebHandler(
        ServerHttp.layerFactoryDAuthoringRoutes.pipe(
          Layer.provideMerge(Layer.mergeAll(mockAuthLayer, layerHttpStub)),
        ),
        { disableLogger: true },
      );
      try {
        const stubRes = yield* Effect.promise(() =>
          stubHandler.handler(
            new Request(
              `http://localhost/api/factory/authoring/workflows/${WF_RELEASE}/versions/1/export`,
              { method: "GET" },
            ),
          ),
        );
        assert.strictEqual(stubRes.status, 501);
      } finally {
        yield* Effect.promise(() => stubHandler.dispose());
      }
    }),
  );
});
