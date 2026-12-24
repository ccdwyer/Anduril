// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic HMAC signing in webhook tests.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { SlotId } from "@t3tools/contracts/factoryFleet";
import { formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import type { PilotWorkflowSummary } from "@t3tools/contracts/factoryWorkflows";
import { defineIntakePlugin } from "@t3tools/factory-intake-sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerHttp from "../../../http.ts";
import {
  C2RpcGateway,
  C2WebhookGateway,
  layerRpcStub,
  layerWebhookStub,
  type C2RpcSession,
} from "../IntakeGateways.ts";
import { IntakePluginRegistryPort } from "../core/IntakePluginRegistryPort.ts";
import { IntakeStorePort } from "../core/IntakeStorePort.ts";
import { WorkflowCompositionPort } from "../../workflows/WorkflowCompositionPort.ts";
import { WorkflowStarterPort } from "../../workflows/WorkflowStarterPort.ts";
import {
  makeFakeC2Layer,
  makeFakeC2RpcGateway,
  makeFakeC2WebhookGateway,
  makeFakeIntakePluginRegistry,
  makeFakeIntakeStore,
  makeFakeWorkflowComposition,
  makeFakeWorkflowStarter,
} from "./FakeIntakePorts.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PM_SESSION: C2RpcSession = {
  subject: "user:pm-alice",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const WEBHOOK_SECRET = "whsec_test_c2_wave0";

const signHmacSha256Hex = (rawBody: Uint8Array, secret: string): string =>
  `sha256=${NodeCrypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;

const makeSampleVendorPlugin = (options?: { readonly onParseCalled?: () => void }) =>
  defineIntakePlugin({
    manifest: {
      name: "factory.intake.sample-vendor",
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll", "intake.webhook"],
      secretNames: ["SAMPLE_AUTH_TOKEN", "SAMPLE_WEBHOOK_SECRET"],
      configSchema: { org: "string" },
    },
    keyDerivation: {
      incidentKeyField: "error.id",
      incidentKeyRule: "Stable vendor error ID.",
      occurrenceKeyRule: "initial:<firstSeen> or reopen:<reopenedAt>.",
      triggerRules: {
        first_seen: "First time the error is seen.",
        reopened: "Error regressed after resolution.",
        manual: "Not emitted by automated vendor deliveries.",
      },
    },
    signatureScheme: {
      kind: "hmac_sha256_header",
      headerName: "x-sample-signature",
      secretName: "SAMPLE_WEBHOOK_SECRET",
      prefix: "sha256=",
      encoding: "hex",
    },
    poll: (ctx) => ({
      events: [
        {
          source: "sample-vendor",
          incidentKey: "ERR-42",
          occurrenceKey: "initial:2026-12-08T00:00:00Z",
          trigger: "first_seen",
          summary: "Checkout crash on empty cart",
          sourceRecordUrl: "https://vendor.example/errors/ERR-42",
          severity: "high",
          observedAtMs: ctx.nowMs,
          firstSeenAtMs: ctx.nowMs - 5_000,
          vendorEventId: "evt-poll-1",
          rawPayload: { errorId: "ERR-42", stage: "prod" },
        },
      ],
      nextCursorToken: "cursor-page-2",
      hasMore: false,
      rateLimit: { retryAfterMs: 30_000, remaining: 0 },
    }),
    parseWebhook: (req) => {
      options?.onParseCalled?.();
      const parsed = JSON.parse(new TextDecoder().decode(req.rawBody)) as {
        readonly errorId: string;
        readonly occurrenceKey: string;
        readonly summary: string;
      };
      return [
        {
          source: "sample-vendor",
          incidentKey: parsed.errorId,
          occurrenceKey: parsed.occurrenceKey,
          trigger: "first_seen",
          summary: parsed.summary,
          sourceRecordUrl: `https://vendor.example/errors/${parsed.errorId}`,
          severity: "high",
          observedAtMs: req.receivedAtMs,
          vendorEventId: "evt-wh-1",
          rawPayload: parsed,
        },
      ];
    },
  });

describe("Milestone C2 Wave 0 ports, fakes, webhook route, and stubs", () => {
  it("formats N11 idempotency keys unambiguously across all 6 dimensions", () => {
    const first = formatIntakeIdempotencyKey({
      installationId: TrimmedNonEmptyString.make("inst/1"),
      projectId: PROJECT_ALPHA,
      source: TrimmedNonEmptyString.make("bugsnag"),
      incidentKey: TrimmedNonEmptyString.make("err/99"),
      occurrenceKey: TrimmedNonEmptyString.make("initial:2026-12-08T00:00:00Z"),
      trigger: "first_seen",
    });
    const reopened = formatIntakeIdempotencyKey({
      installationId: TrimmedNonEmptyString.make("inst/1"),
      projectId: PROJECT_ALPHA,
      source: TrimmedNonEmptyString.make("bugsnag"),
      incidentKey: TrimmedNonEmptyString.make("err/99"),
      occurrenceKey: TrimmedNonEmptyString.make("reopen:2026-12-09T00:00:00Z"),
      trigger: "reopened",
    });

    assert.strictEqual(first.split("/").length, 6);
    assert.strictEqual(reopened.split("/").length, 6);
    assert.notStrictEqual(first, reopened);
  });

  it.effect(
    "deduplicates atomic batch ingests to 1 work item and 1 outbox row, and advances cursors + backoff",
    () =>
      Effect.gen(function* () {
        let nowMs = 1_700_000_000_000;
        const fakeStore = makeFakeIntakeStore({ clock: { now: () => nowMs } });
        const store = fakeStore.service;

        const key = formatIntakeIdempotencyKey({
          installationId: TrimmedNonEmptyString.make("inst-1"),
          projectId: PROJECT_ALPHA,
          source: TrimmedNonEmptyString.make("sentry"),
          incidentKey: TrimmedNonEmptyString.make("ISSUE-100"),
          occurrenceKey: TrimmedNonEmptyString.make("initial:2026-12-08T00:00:00Z"),
          trigger: "first_seen",
        });

        const item = {
          projectId: PROJECT_ALPHA,
          source: "sentry",
          incidentKey: "ISSUE-100",
          occurrenceKey: "initial:2026-12-08T00:00:00Z",
          trigger: "first_seen" as const,
          idempotencyKey: key,
          redactedSummary: "TypeError in payment reducer",
          sourceRecordUrl: "https://sentry.io/issues/100",
          externalPayloadRef: {
            digestSha256: "b".repeat(64),
            redactedFieldCount: 2,
            vendorEventId: TrimmedNonEmptyString.make("evt-1"),
          },
          severity: "critical" as const,
          observedAtMs: nowMs,
        };

        const first = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [item],
          nextCursorToken: "cur-1",
          advanceCursor: true,
          nowMs,
        });
        assert.strictEqual(first.createdCount, 1);
        assert.strictEqual(first.deduplicatedCount, 0);
        assert.strictEqual(first.outboxIds.length, 1);
        assert.strictEqual(first.cursor.cursorToken, "cur-1");

        // Replay the same incident occurrence later -> strictly 1 work item, occurrenceCount = 2, 0 new outbox rows.
        nowMs += 5_000;
        const replay = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          items: [{ ...item, observedAtMs: nowMs }],
          nextCursorToken: "cur-2",
          advanceCursor: true,
          nowMs,
        });
        assert.strictEqual(replay.createdCount, 0);
        assert.strictEqual(replay.deduplicatedCount, 1);
        assert.strictEqual(replay.outboxIds.length, 0);
        assert.strictEqual(replay.workItems[0]!.workItemId, first.workItems[0]!.workItemId);
        assert.strictEqual(replay.workItems[0]!.occurrenceCount, 2);
        assert.strictEqual(replay.workItems[0]!.lastSeenAtMs, nowMs);

        // Claim and mark outbox dispatched -> links workflowRunId + requestId onto the work item.
        const claimed = yield* store.claimPendingOutbox({ limit: 10, nowMs });
        assert.strictEqual(claimed.length, 1);
        assert.strictEqual(claimed[0]!.status, "claimed");

        const runId = FactoryRunId.make("run:intake-1");
        const requestId = FactoryRequestId.make("req:intake-1");
        const dispatched = yield* store.markOutboxDispatched({
          outboxId: claimed[0]!.outboxId,
          workflowRunId: runId,
          requestId,
          nowMs: nowMs + 100,
        });
        assert.strictEqual(dispatched.status, "dispatched");
        assert.strictEqual(dispatched.dispatchedRunId, runId);

        const loaded = yield* store.getWorkItem(first.workItems[0]!.workItemId);
        assert.isTrue(Option.isSome(loaded));
        if (Option.isSome(loaded)) {
          assert.strictEqual(loaded.value.workflowRunId, runId);
          assert.strictEqual(loaded.value.requestId, requestId);
        }

        const backoff = yield* store.recordRateLimitBackoff({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.sentry",
          resetAtMs: nowMs + 60_000,
          nowMs,
        });
        assert.strictEqual(backoff.backoffAttempt, 1);
        assert.strictEqual(backoff.rateLimitResetAtMs, nowMs + 60_000);
        assert.strictEqual(backoff.cursorToken, "cur-2");
      }),
  );

  it.effect(
    "passes raw webhook bytes before JSON parsing over HTTP route, rejects unsigned/bad signatures with 401/403, and converges webhook + poll onto 1 work item",
    () =>
      Effect.gen(function* () {
        let parseCalls = 0;
        const nowMs = 1_700_000_050_000;
        const store = makeFakeIntakeStore({ clock: { now: () => nowMs } });
        const registry = makeFakeIntakePluginRegistry();
        const starter = makeFakeWorkflowStarter({ clock: { now: () => nowMs } });
        const composition = makeFakeWorkflowComposition({
          starter: starter.service,
          clock: { now: () => nowMs },
        });
        const webhookGateway = makeFakeC2WebhookGateway({
          registry: registry.service,
          store: store.service,
          installationId: "inst-wh",
          secretsByProject: {
            [PROJECT_ALPHA]: { SAMPLE_WEBHOOK_SECRET: WEBHOOK_SECRET },
          },
        });
        const rpcGateway = makeFakeC2RpcGateway({
          store: store.service,
          registry: registry.service,
          composition: composition.service,
          clock: { now: () => nowMs },
          installationId: "inst-wh",
          secretsByProject: {
            [PROJECT_ALPHA]: { SAMPLE_WEBHOOK_SECRET: WEBHOOK_SECRET },
          },
        });

        const plugin = makeSampleVendorPlugin({
          onParseCalled: () => {
            parseCalls += 1;
          },
        });
        yield* registry.service.registerAdapter(plugin);

        const webHandler = HttpRouter.toWebHandler(
          ServerHttp.layerFactoryC2WebhookRoutes.pipe(Layer.provideMerge(webhookGateway.layer)),
          { disableLogger: true },
        );

        try {
          const url = `http://localhost/api/factory/intake/webhooks/factory.intake.sample-vendor/${PROJECT_ALPHA}`;

          // 1. Unsigned non-JSON payload -> rejected 401 BEFORE any JSON parsing or DB write!
          const unsignedResponse = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(url, {
                method: "POST",
                body: "<<<not-even-json>>>",
              }),
            ),
          );
          assert.strictEqual(unsignedResponse.status, 401);
          assert.strictEqual(parseCalls, 0);
          assert.strictEqual(store.state.workItemsById.size, 0);

          // 2. Bad signature on raw bytes -> rejected 403 BEFORE any JSON parsing or DB write!
          const badSigResponse = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(url, {
                method: "POST",
                headers: { "x-sample-signature": "sha256=deadbeef" },
                body: "<<<still-not-json>>>",
              }),
            ),
          );
          assert.strictEqual(badSigResponse.status, 403);
          assert.strictEqual(parseCalls, 0);
          assert.strictEqual(store.state.workItemsById.size, 0);

          // 3. Valid HMAC-SHA256 over exact raw bytes -> accepted 202 and persists 1 work item + receipt.
          const rawPayloadString = JSON.stringify({
            errorId: "ERR-42",
            occurrenceKey: "initial:2026-12-08T00:00:00Z",
            summary: "Checkout crash on empty cart",
          });
          const rawBytes = new TextEncoder().encode(rawPayloadString);
          const validSignature = signHmacSha256Hex(rawBytes, WEBHOOK_SECRET);
          const okResponse = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(url, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-sample-signature": validSignature,
                  "x-webhook-delivery-id": "deliv-1",
                },
                body: rawBytes,
              }),
            ),
          );
          assert.strictEqual(okResponse.status, 202);
          assert.strictEqual(parseCalls, 1);
          assert.strictEqual(store.state.workItemsById.size, 1);
          assert.strictEqual(store.state.webhookReceipts.length, 1);

          // 4. Subsequent poll delivering the same incident converges onto the SAME 1 work item!
          const pollRes = yield* rpcGateway.service.triggerPollNow(
            {
              projectId: PROJECT_ALPHA,
              pluginName: TrimmedNonEmptyString.make("factory.intake.sample-vendor"),
            },
            PM_SESSION,
          );
          assert.strictEqual(pollRes.ingestedCount, 0);
          assert.strictEqual(pollRes.deduplicatedCount, 1);
          assert.strictEqual(pollRes.cursor.cursorToken, "cursor-page-2");
          assert.strictEqual(store.state.workItemsById.size, 1);

          const items = yield* store.service.listWorkItems({ projectId: PROJECT_ALPHA });
          assert.strictEqual(items.length, 1);
          assert.strictEqual(items[0]!.occurrenceCount, 2);
        } finally {
          yield* Effect.promise(() => webHandler.dispose());
        }
      }),
  );

  it.effect(
    "enforces version-pinned Call, Send Task dedup, and independent vs cancel_with_parent cancellation",
    () =>
      Effect.gen(function* () {
        let nowMs = 1_700_000_100_000;
        const pilots: ReadonlyArray<PilotWorkflowSummary> = [
          {
            workflowName: TrimmedNonEmptyString.make("pilot.feature-verify"),
            version: 1,
            title: TrimmedNonEmptyString.make("Feature -> Verify Call -> Release Notes"),
            description: "Pilot composed workflow",
            calls: [{ workflowName: TrimmedNonEmptyString.make("child.verify"), version: 2 }],
            detachedTasks: [
              { workflowName: TrimmedNonEmptyString.make("task.release-notes"), version: 1 },
            ],
            requiresInteractiveSlot: true,
          },
        ];

        const env = makeFakeC2Layer({
          clock: { now: () => (nowMs += 10) },
          installationId: "inst-comp",
          pilotWorkflows: pilots,
        });

        env.starter.registerChildWorkflow("child.verify", 2, (input) => ({
          verified: true,
          pinnedVersion: input.child.version,
        }));

        const parentRunId = FactoryRunId.make("run:parent-1");
        const slotId = SlotId.make("mac-1:interactive:1");

        yield* Effect.gen(function* () {
          const composition = yield* WorkflowCompositionPort;
          const starter = yield* WorkflowStarterPort;
          const rpc = yield* C2RpcGateway;

          // Version mismatch fails cleanly rather than floating to another version.
          const mismatch = yield* Effect.flip(
            composition.callChild({
              parentRunId,
              parentStepId: FactoryStepId.make("step:verify-bad"),
              projectId: PROJECT_ALPHA,
              child: { workflowName: TrimmedNonEmptyString.make("child.verify"), version: 99 },
              input: {},
              timeoutMs: 10_000,
              slotHandoff: "none",
              slotId: null,
            }),
          );
          assert.strictEqual(mismatch.reason, "version_mismatch");

          // Version-pinned Call succeeds and records slot transfer.
          const callRes = yield* composition.callChild({
            parentRunId,
            parentStepId: FactoryStepId.make("step:verify-v2"),
            projectId: PROJECT_ALPHA,
            child: { workflowName: TrimmedNonEmptyString.make("child.verify"), version: 2 },
            input: { branch: "feat/c2" },
            timeoutMs: 30_000,
            slotHandoff: "transfer_to_child",
            slotId,
          });
          assert.strictEqual(callRes.version, 2);
          assert.strictEqual(callRes.slotTransferred, true);
          assert.deepStrictEqual(callRes.output, { verified: true, pinnedVersion: 2 });

          // Send Task deduplicates on exact dedupKey and starts nothing on resend.
          const dedupKey = TrimmedNonEmptyString.make(
            "inst-comp/project-alpha/workflow/run:parent-1/notes/manual",
          );
          const task1 = yield* composition.sendTask({
            parentRunId,
            parentStepId: FactoryStepId.make("step:notes"),
            projectId: PROJECT_ALPHA,
            correlationId: TrimmedNonEmptyString.make("corr-notes"),
            dedupKey,
            target: { workflowName: TrimmedNonEmptyString.make("task.release-notes"), version: 1 },
            input: { pr: 42 },
            budget: { maxTurns: 8, maxDurationMs: 60_000, maxCostUsd: 0.75 },
            cancellationPolicy: "independent",
          });
          const task1Replay = yield* composition.sendTask({
            parentRunId,
            parentStepId: FactoryStepId.make("step:notes"),
            projectId: PROJECT_ALPHA,
            correlationId: TrimmedNonEmptyString.make("corr-notes"),
            dedupKey,
            target: { workflowName: TrimmedNonEmptyString.make("task.release-notes"), version: 1 },
            input: { pr: 42 },
            budget: { maxTurns: 8, maxDurationMs: 60_000, maxCostUsd: 0.75 },
            cancellationPolicy: "independent",
          });
          assert.isFalse(task1.deduplicated);
          assert.isTrue(task1Replay.deduplicated);
          assert.strictEqual(task1Replay.childRunId, task1.childRunId);
          assert.strictEqual(task1Replay.taskId, task1.taskId);

          // Detached task with `cancel_with_parent` cascades on parent cancel while `independent` survives.
          const linkedTask = yield* composition.sendTask({
            parentRunId,
            parentStepId: FactoryStepId.make("step:linked-cleanup"),
            projectId: PROJECT_ALPHA,
            correlationId: TrimmedNonEmptyString.make("corr-linked"),
            dedupKey: TrimmedNonEmptyString.make(
              "inst-comp/project-alpha/workflow/run:parent-1/linked/manual",
            ),
            target: { workflowName: TrimmedNonEmptyString.make("task.linked"), version: 1 },
            input: {},
            budget: { maxTurns: 4 },
            cancellationPolicy: "cancel_with_parent",
          });

          const tree = yield* rpc.getCompositionTree({ rootRunId: parentRunId }, PM_SESSION);
          assert.strictEqual(tree.nodes.length, 3);

          const cancelled = yield* rpc.cancelNode(
            { runId: parentRunId, reason: TrimmedNonEmptyString.make("PM stopped run") },
            PM_SESSION,
          );
          assert.include(cancelled.cancelledRunIds, parentRunId);
          assert.include(cancelled.cancelledRunIds, callRes.childRunId);
          assert.include(cancelled.cancelledRunIds, linkedTask.childRunId);
          assert.notInclude(cancelled.cancelledRunIds, task1.childRunId);
          assert.include(cancelled.releasedSlotIds, slotId);

          const independentStatus = yield* starter.getRunStatus(task1.childRunId);
          assert.isTrue(Option.isSome(independentStatus));
          if (Option.isSome(independentStatus)) {
            assert.strictEqual(independentStatus.value.status, "running");
          }

          const linkedStatus = yield* starter.getRunStatus(linkedTask.childRunId);
          assert.isTrue(Option.isSome(linkedStatus));
          if (Option.isSome(linkedStatus)) {
            assert.strictEqual(linkedStatus.value.status, "cancelled");
          }

          const listedPilots = yield* rpc.listPilotWorkflows({}, PM_SESSION);
          assert.strictEqual(listedPilots.workflows.length, 1);
          assert.strictEqual(listedPilots.workflows[0]!.workflowName, "pilot.feature-verify");
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect("wires full fake C2 layer (manual push + registry + stubs) cleanly", () =>
    Effect.gen(function* () {
      const env = makeFakeC2Layer({ installationId: "inst-wire" });

      yield* Effect.gen(function* () {
        const rpc = yield* C2RpcGateway;
        const registry = yield* IntakePluginRegistryPort;
        const store = yield* IntakeStorePort;

        const submitted = yield* rpc.submitManualPush(
          {
            projectId: PROJECT_ALPHA,
            title: TrimmedNonEmptyString.make("Fix checkout button"),
            summary: "Button stays disabled after discount code",
            severity: "medium",
            targetPlatforms: [TrimmedNonEmptyString.make("web")],
            clientSubmissionId: TrimmedNonEmptyString.make("pm-sub-1"),
          },
          PM_SESSION,
        );
        assert.isFalse(submitted.deduplicated);
        assert.strictEqual(submitted.workItem.source, "manual");
        assert.strictEqual(submitted.workItem.trigger, "manual");

        const duplicatePush = yield* rpc.submitManualPush(
          {
            projectId: PROJECT_ALPHA,
            title: TrimmedNonEmptyString.make("Fix checkout button"),
            summary: "Button stays disabled after discount code",
            severity: "medium",
            targetPlatforms: [TrimmedNonEmptyString.make("web")],
            clientSubmissionId: TrimmedNonEmptyString.make("pm-sub-1"),
          },
          PM_SESSION,
        );
        assert.isTrue(duplicatePush.deduplicated);
        assert.strictEqual(duplicatePush.workItem.workItemId, submitted.workItem.workItemId);

        const fetched = yield* rpc.getWorkItem(
          { workItemId: submitted.workItem.workItemId },
          PM_SESSION,
        );
        assert.strictEqual(fetched.workItem.occurrenceCount, 2);

        const listed = yield* rpc.listWorkItems({ projectId: PROJECT_ALPHA }, PM_SESSION);
        assert.strictEqual(listed.workItems.length, 1);
        assert.strictEqual(
          (yield* rpc.listCursors({ projectId: PROJECT_ALPHA }, PM_SESSION)).cursors.length,
          1,
        );
        assert.strictEqual((yield* registry.listAdapters()).length, 0);
        assert.strictEqual((yield* store.listWorkItems()).length, 1);
      }).pipe(Effect.provide(env.layer));

      // Gateway stub layers remain safe for isolated harness tests (e.g. ws.test.ts).
      yield* Effect.gen(function* () {
        const rpcStub = yield* C2RpcGateway;
        const webhookStub = yield* C2WebhookGateway;

        const rpcErr = yield* Effect.flip(rpcStub.listWorkItems({}, PM_SESSION));
        assert.strictEqual(rpcErr.reason, "unimplemented");

        const unsignedStubRes = yield* webhookStub.handleWebhook({
          pluginName: "factory.intake.bugsnag",
          projectId: PROJECT_ALPHA,
          headers: {},
          rawBody: new Uint8Array(),
          receivedAtMs: 1,
        });
        assert.strictEqual(unsignedStubRes._tag, "Error");
        if (unsignedStubRes._tag === "Error") {
          assert.strictEqual(unsignedStubRes.status, 401);
        }
      }).pipe(Effect.provide(Layer.mergeAll(layerRpcStub, layerWebhookStub)));
    }),
  );
});
