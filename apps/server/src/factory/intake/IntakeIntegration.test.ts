import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { PositiveInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as B2Runtime from "../verification/VerificationRuntime.ts";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { layerEnvironmentAuthTest } from "../../auth/EnvironmentAuth.testkit.ts";
import * as C1Runtime from "../fleet/FleetRuntime.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { SchedulerPort } from "../fleet/scheduler/SchedulerPort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { IntakeOutboxWorker } from "./core/IntakeOutboxWorker.ts";
import { IntakePollerScheduler } from "./core/IntakePollerScheduler.ts";
import { manualPmPushPlugin } from "./manual/ManualPmPushPlugin.ts";
import {
  BUGSNAG_PLUGIN_NAME,
  createBugsnagIntakePlugin,
  type BugsnagErrorPayload,
  type BugsnagWebhookPayload,
} from "../plugins/intake/bugsnag/BugsnagPlugin.ts";
import {
  BUGSNAG_FIXTURE_API_BASE,
  BUGSNAG_FIXTURE_AUTH_TOKEN,
  BUGSNAG_FIXTURE_PROJECT_ID,
  BUGSNAG_FIXTURE_WEBHOOK_SECRET,
  BUGSNAG_OVERLAP_POLL_WINDOW_1,
  BUGSNAG_OVERLAP_POLL_WINDOW_2,
  signBugsnagWebhookFixture,
} from "../plugins/intake/bugsnag/fixtures/bugsnagFixtures.ts";
import {
  SENTRY_PLUGIN_NAME,
  createSentryIntakePlugin,
  type SentryIssuePayload,
  type SentryWebhookPayload,
} from "../plugins/intake/sentry/SentryPlugin.ts";
import {
  SENTRY_FIXTURE_API_BASE,
  SENTRY_FIXTURE_AUTH_TOKEN,
  SENTRY_FIXTURE_CLIENT_SECRET,
  SENTRY_FIXTURE_ORG_SLUG,
  SENTRY_FIXTURE_PROJECT_ID,
  SENTRY_OVERLAP_POLL_WINDOW_1,
  signSentryWebhookFixture,
} from "../plugins/intake/sentry/fixtures/sentryFixtures.ts";
import { ProjectRoleStore } from "../roles/ProjectRoleStore.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as OutboundEffectSender from "../steering/OutboundEffectSender.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as ReplaySafeEffect from "../workflows/ReplaySafeEffect.ts";
import { WorkflowResourceManager } from "../workflows/WorkflowResourceManager.ts";
import { hasPendingC2Migrations, runC2Migrations } from "./IntakeMigrations.ts";
import * as C2Runtime from "./IntakeRuntime.ts";
import { C2RpcGateway, C2WebhookGateway, type C2RpcSession } from "./IntakeGateways.ts";
import { IntakePluginRegistryPort } from "./core/IntakePluginRegistryPort.ts";
import { IntakeStorePort } from "./core/IntakeStorePort.ts";
import { WorkflowCompositionPort } from "../workflows/WorkflowCompositionPort.ts";

const OPERATOR_SESSION: C2RpcSession = {
  subject: "user:operator",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const makeFullStackLayer = (input: {
  readonly now: () => number;
  readonly bugsnagFetch?: typeof globalThis.fetch;
  readonly sentryFetch?: typeof globalThis.fetch;
  readonly resolveSecrets?: (args: {
    readonly projectId: ProjectId;
    readonly pluginName: string;
    readonly secretBindings: Readonly<Record<string, string>>;
    readonly declaredSecretNames: ReadonlyArray<string>;
  }) => Effect.Effect<Readonly<Record<string, string>>>;
  readonly childHandlers?: C2Runtime.InProcessWorkflowStarterOptions["childHandlers"];
  readonly outboundSender?: OutboundEffectSender.OutboundEffectSender["Service"];
  readonly staleClaimTimeoutMs?: number;
}) => {
  const baseLayer = Layer.mergeAll(
    NodeSqliteClient.layer({ filename: ":memory:" }),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-c2-e2e-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const migrationsLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(baseLayer));

  const b2Layer = B2Runtime.layerWith().pipe(Layer.provideMerge(migrationsLayer));
  const c1Layer = C1Runtime.layerWith({
    workerRegistry: { signingSecret: "c2-e2e-worker-secret", now: input.now },
    leaseStore: { now: input.now },
    leaseFenceVerifier: { now: input.now },
    projectRoleStore: { now: input.now },
  }).pipe(Layer.provide(layerEnvironmentAuthTest), Layer.provideMerge(b2Layer));

  const steeringCoordinatorLayer = SteeringCoordinatorAdapter.layer.pipe(
    Layer.provide(Layer.mergeAll(FactoryCoordinator.layer, SteeringIdentity.layer)),
  );
  const drainControlLayer = FactoryDrainControl.layer.pipe(Layer.provide(steeringCoordinatorLayer));
  const senderLayer = Layer.succeed(
    OutboundEffectSender.OutboundEffectSender,
    input.outboundSender ??
      OutboundEffectSender.OutboundEffectSender.of({
        capabilities: () => ({ readback: false, idempotent: true }),
        send: (effect) =>
          Effect.succeed({ _tag: "Confirmed" as const, remoteRef: `remote:${effect.effectKey}` }),
        readback: () => Effect.succeed({ _tag: "Unknown" as const }),
      }),
  );
  const outboundLayer = OutboundDispatcher.layerWith({
    sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
  }).pipe(
    Layer.provide(senderLayer),
    Layer.provide(drainControlLayer),
    Layer.provide(steeringCoordinatorLayer),
    Layer.provideMerge(FactoryCoordinator.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(c1Layer),
  );

  const bugsnagPlugin = createBugsnagIntakePlugin({
    apiBaseUrl: BUGSNAG_FIXTURE_API_BASE,
    ...(input.bugsnagFetch === undefined ? {} : { fetch: input.bugsnagFetch }),
  });
  const sentryPlugin = createSentryIntakePlugin({
    apiBaseUrl: SENTRY_FIXTURE_API_BASE,
    organizationSlug: SENTRY_FIXTURE_ORG_SLUG,
    ...(input.sentryFetch === undefined ? {} : { fetch: input.sentryFetch }),
  });

  const c2Layer = C2Runtime.layerWith({
    intakeStore: {
      now: input.now,
      ...(input.staleClaimTimeoutMs === undefined
        ? {}
        : { staleClaimTimeoutMs: input.staleClaimTimeoutMs }),
    },
    manualPmPush: { now: input.now },
    intakePoller: {
      now: input.now,
      ...(input.resolveSecrets === undefined ? {} : { resolveSecrets: input.resolveSecrets }),
    },
    intakeOutbox: { now: input.now },
    ...(input.resolveSecrets === undefined
      ? {}
      : { webhookHandler: { resolveSecrets: input.resolveSecrets } }),
    initialAdapters: [
      // Use custom Bugsnag/Sentry instances with injected mock fetch alongside built-in manual PM push.
      manualPmPushPlugin,
      bugsnagPlugin,
      sentryPlugin,
    ],
    ...(input.childHandlers === undefined
      ? {}
      : { inProcessWorkflowStarter: { now: input.now, childHandlers: input.childHandlers } }),
  }).pipe(Layer.provideMerge(outboundLayer));

  return c2Layer;
};

describe("Milestone C2 Wave 2 real-SQLite E2E integration", () => {
  it.effect(
    "1. runs full runMigrations() including both C2 ledgers idempotently and read-only under PRAGMA query_only",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        assert.isTrue(yield* hasPendingMigrations());
        assert.isTrue(yield* hasPendingC2Migrations());

        yield* runMigrations();

        assert.isFalse(yield* hasPendingMigrations());
        assert.isFalse(yield* hasPendingC2Migrations());

        const intakeLedger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM factory_intake_sql_migrations ORDER BY migration_id ASC
        `;
        assert.strictEqual(intakeLedger.length, 12);

        const workflowLedger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM factory_workflow_sql_migrations ORDER BY migration_id ASC
        `;
        assert.strictEqual(workflowLedger.length, 4);

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND (name LIKE 'factory_work_%' OR name LIKE 'factory_intake_%' OR name LIKE 'factory_workflow_%')
          ORDER BY name ASC
        `;
        const tableNames = new Set(tables.map((row) => row.name));
        for (const required of [
          "factory_work_items",
          "factory_intake_cursors",
          "factory_intake_outbox",
          "factory_intake_webhook_receipts",
          "factory_workflow_calls",
          "factory_workflow_detached_tasks",
          "factory_workflow_slot_transfers",
          "factory_workflow_budgets",
        ]) {
          assert.isTrue(tableNames.has(required), `Expected table ${required} to exist`);
        }

        // Strict idempotency on second run.
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* runC2Migrations(), []);

        // Strictly read-only under PRAGMA query_only = ON.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingC2Migrations());
        assert.isFalse(yield* hasPendingMigrations());
        yield* sql`PRAGMA query_only = OFF`;
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect(
    "2. converges signed Bugsnag + Sentry webhooks and polls to 1 redacted FactoryWorkItem each, rejects bad/missing signatures, and starts strictly 1 run under outbox crash-restart",
    () => {
      let currentMs = 1_765_200_000_000;
      const now = () => currentMs;

      const leakedEmail = "victim.customer@example.com";
      const leakedBearer = "Bearer sntrys_super_secret_token_1234567890abcd";
      const leakedIp = "198.51.100.42";
      const leakedApiKey = "ghp_1234567890abcdefghijklmnop123456";

      const bugsnagPollItems: ReadonlyArray<BugsnagErrorPayload> = [
        {
          ...BUGSNAG_OVERLAP_POLL_WINDOW_1[0]!,
          message: `Checkout failed for ${leakedEmail} from ${leakedIp} with ${leakedBearer}`,
          html_url: `https://app.bugsnag.com/acme-demo/web/errors/err-overlap-01?api_key=${leakedApiKey}`,
          user: { email: leakedEmail, ip: leakedIp },
        },
      ];

      const bugsnagWebhookPayload: BugsnagWebhookPayload = {
        delivery_id: "bugsnag-wh-e2e-1",
        trigger: { type: "firstException", message: "New error in production" },
        project: { id: BUGSNAG_FIXTURE_PROJECT_ID, name: "acme-web-demo" },
        error: {
          id: "err-overlap-01",
          errorClass: "TypeError",
          message: `Checkout failed for ${leakedEmail} from ${leakedIp} with ${leakedBearer}`,
          context: "CheckoutController#calculate",
          severity: "error",
          status: "open",
          url: `https://app.bugsnag.com/acme-demo/web/errors/err-overlap-01?api_key=${leakedApiKey}`,
          firstSeen: "2026-12-08T10:00:00.000Z",
          lastSeen: "2026-12-08T10:06:00.000Z",
          user: { email: leakedEmail, ip: leakedIp },
        },
      };

      const sentryPollItems: ReadonlyArray<SentryIssuePayload> = [
        {
          ...SENTRY_OVERLAP_POLL_WINDOW_1[0]!,
          title: `ReferenceError for ${leakedEmail} using ${leakedBearer}`,
          permalink: `https://sentry.io/organizations/acme-demo/issues/9001001/?token=${leakedApiKey}`,
        },
      ];

      const sentryWebhookPayload: SentryWebhookPayload = {
        action: "created",
        installation: { uuid: "inst-sentry-demo" },
        data: {
          issue: {
            id: "9001001",
            shortId: "WEB-101",
            title: `ReferenceError for ${leakedEmail} using ${leakedBearer}`,
            culprit: "src/checkout/submitOrder.ts",
            level: "error",
            status: "unresolved",
            substatus: "new",
            permalink: `https://sentry.io/organizations/acme-demo/issues/9001001/?token=${leakedApiKey}`,
            firstSeen: "2026-12-08T14:00:00.000Z",
            lastSeen: "2026-12-08T14:05:00.000Z",
          },
        },
      };

      const bugsnagFetch = (async () =>
        new Response(JSON.stringify(bugsnagPollItems), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof globalThis.fetch;

      const sentryFetch = (async () =>
        new Response(JSON.stringify(sentryPollItems), {
          status: 200,
          headers: {
            "content-type": "application/json",
            link: '<https://sentry.fixture.test/api/0/next>; rel="next"; results="false"; cursor="0:1:0"',
          },
        })) as typeof globalThis.fetch;

      const resolveSecrets = (args: { readonly pluginName: string }) =>
        Effect.succeed<Readonly<Record<string, string>>>(
          args.pluginName === BUGSNAG_PLUGIN_NAME
            ? {
                BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN,
                BUGSNAG_WEBHOOK_SECRET: BUGSNAG_FIXTURE_WEBHOOK_SECRET,
              }
            : {
                SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN,
                SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET,
              },
        );

      const fullLayer = makeFullStackLayer({
        now,
        bugsnagFetch,
        sentryFetch,
        resolveSecrets,
        staleClaimTimeoutMs: 5_000,
      });

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const pluginHost = yield* PluginHostPort;
        const webhook = yield* C2WebhookGateway;
        const poller = yield* IntakePollerScheduler;
        const outboxWorker = yield* IntakeOutboxWorker;
        const intakeStore = yield* IntakeStorePort;

        // Verify all 3 built-in intake plugins are mirrored into B2 PluginHostPort on startup.
        const registeredPlugins = yield* pluginHost.listPlugins({ kind: "intake" });
        const pluginNames = new Set(registeredPlugins.map((p) => p.name));
        assert.isTrue(pluginNames.has(TrimmedNonEmptyString.make("factory.intake.manual")));
        assert.isTrue(pluginNames.has(TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME)));
        assert.isTrue(pluginNames.has(TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME)));

        // Bind both intake plugins to project-alpha (secret refs only).
        yield* pluginHost.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME),
          enabled: true,
          config: { bugsnagProjectId: BUGSNAG_FIXTURE_PROJECT_ID },
          secretBindings: {
            BUGSNAG_AUTH_TOKEN: TrimmedNonEmptyString.make("ENV_BUGSNAG_AUTH_TOKEN"),
            BUGSNAG_WEBHOOK_SECRET: TrimmedNonEmptyString.make("ENV_BUGSNAG_WEBHOOK_SECRET"),
          },
        });
        yield* pluginHost.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME),
          enabled: true,
          config: {
            organizationSlug: SENTRY_FIXTURE_ORG_SLUG,
            projectSlug: SENTRY_FIXTURE_PROJECT_ID,
          },
          secretBindings: {
            SENTRY_AUTH_TOKEN: TrimmedNonEmptyString.make("ENV_SENTRY_AUTH_TOKEN"),
            SENTRY_CLIENT_SECRET: TrimmedNonEmptyString.make("ENV_SENTRY_CLIENT_SECRET"),
          },
        });

        const signedBugsnag = signBugsnagWebhookFixture(
          bugsnagWebhookPayload,
          BUGSNAG_FIXTURE_WEBHOOK_SECRET,
        );
        const signedSentry = signSentryWebhookFixture(
          sentryWebhookPayload,
          SENTRY_FIXTURE_CLIENT_SECRET,
        );

        // Missing and invalid signatures must be rejected 401/403 before ANY SQLite write.
        const missingBugsnagSig = yield* webhook.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ALPHA,
          headers: {},
          rawBody: signedBugsnag.rawBody,
          receivedAtMs: currentMs,
        });
        assert.strictEqual(missingBugsnagSig._tag, "Error");
        if (missingBugsnagSig._tag === "Error") {
          assert.strictEqual(missingBugsnagSig.status, 401);
        }

        const badBugsnagSig = yield* webhook.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ALPHA,
          headers: { "Bugsnag-Integrity": `sha256=${"0".repeat(64)}` },
          rawBody: signedBugsnag.rawBody,
          receivedAtMs: currentMs,
        });
        assert.strictEqual(badBugsnagSig._tag, "Error");
        if (badBugsnagSig._tag === "Error") {
          assert.strictEqual(badBugsnagSig.status, 403);
        }

        const badSentrySig = yield* webhook.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ALPHA,
          headers: { "Sentry-Hook-Signature": "f".repeat(64) },
          rawBody: signedSentry.rawBody,
          receivedAtMs: currentMs,
        });
        assert.strictEqual(badSentrySig._tag, "Error");
        if (badSentrySig._tag === "Error") {
          assert.strictEqual(badSentrySig.status, 403);
        }

        assert.strictEqual(
          (yield* intakeStore.listWorkItems({ projectId: PROJECT_ALPHA })).length,
          0,
        );

        // Valid signed Bugsnag webhook + Bugsnag poll converge on strictly 1 FactoryWorkItem.
        const bugsnagWhRes = yield* webhook.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ALPHA,
          headers: {
            "Bugsnag-Integrity": signedBugsnag.integrityHeader,
            "X-Webhook-Delivery-Id": "bugsnag-wh-e2e-1",
          },
          rawBody: signedBugsnag.rawBody,
          receivedAtMs: currentMs,
        });
        assert.strictEqual(bugsnagWhRes._tag, "Json");
        if (bugsnagWhRes._tag === "Json") {
          assert.strictEqual(bugsnagWhRes.status, 202);
        }

        const bugsnagPollRes = yield* poller.pollOnce({
          projectId: PROJECT_ALPHA,
          pluginName: BUGSNAG_PLUGIN_NAME,
          nowMs: currentMs + 1_000,
        });
        assert.strictEqual(bugsnagPollRes.status, "polled");
        assert.strictEqual(bugsnagPollRes.ingestedCount, 0);
        assert.strictEqual(bugsnagPollRes.deduplicatedCount, 1);

        // Valid signed Sentry webhook + Sentry poll converge on strictly 1 FactoryWorkItem.
        const sentryWhRes = yield* webhook.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ALPHA,
          headers: {
            "Sentry-Hook-Signature": signedSentry.signatureHeader,
            "Request-Id": "sentry-wh-e2e-1",
          },
          rawBody: signedSentry.rawBody,
          receivedAtMs: currentMs + 2_000,
        });
        assert.strictEqual(sentryWhRes._tag, "Json");

        const sentryPollRes = yield* poller.pollOnce({
          projectId: PROJECT_ALPHA,
          pluginName: SENTRY_PLUGIN_NAME,
          nowMs: currentMs + 3_000,
        });
        assert.strictEqual(sentryPollRes.status, "polled");
        assert.strictEqual(sentryPollRes.ingestedCount, 0);
        assert.strictEqual(sentryPollRes.deduplicatedCount, 1);

        const allWorkItems = yield* intakeStore.listWorkItems({ projectId: PROJECT_ALPHA });
        assert.strictEqual(allWorkItems.length, 2);
        const bugsnagItem = allWorkItems.find((item) => item.source === "bugsnag")!;
        const sentryItem = allWorkItems.find((item) => item.source === "sentry")!;
        assert.strictEqual(bugsnagItem.occurrenceCount, 2);
        assert.strictEqual(sentryItem.occurrenceCount, 2);
        assert.isAbove(bugsnagItem.externalPayloadRef.redactedFieldCount, 0);
        assert.isAbove(sentryItem.externalPayloadRef.redactedFieldCount, 0);

        // Verify ZERO raw vendor JSON blobs or unredacted PII/secrets persisted anywhere in SQLite intake tables.
        const workItemDump = JSON.stringify(yield* sql`SELECT * FROM factory_work_items`);
        const outboxDump = JSON.stringify(yield* sql`SELECT * FROM factory_intake_outbox`);
        const receiptsDump = JSON.stringify(
          yield* sql`SELECT * FROM factory_intake_webhook_receipts`,
        );
        for (const dump of [workItemDump, outboxDump, receiptsDump]) {
          assert.isFalse(dump.includes(leakedEmail), "Raw email leaked into SQLite intake storage");
          assert.isFalse(
            dump.includes(leakedBearer),
            "Raw bearer token leaked into SQLite storage",
          );
          assert.isFalse(dump.includes(leakedIp), "Raw IP leaked into SQLite intake storage");
          assert.isFalse(dump.includes(leakedApiKey), "Raw API key leaked into SQLite storage");
        }

        // Drain outbox once -> starts strictly 1 workflow run per work item.
        const drain1 = yield* outboxWorker.drainOnce({ nowMs: currentMs + 4_000 });
        assert.strictEqual(drain1.claimedCount, 2);
        assert.strictEqual(drain1.dispatchedCount, 2);
        assert.strictEqual(drain1.deduplicatedCount, 0);
        assert.strictEqual(drain1.failedCount, 0);
        const [firstRunId] = drain1.dispatchedRunIds;
        assert.isDefined(firstRunId);

        // Simulate crash AFTER startWorkflow succeeded BEFORE markOutboxDispatched committed:
        // reset the first outbox row back to 'claimed' with a stale claimed_at_ms.
        const outboxRows = yield* sql<{
          readonly outbox_id: string;
          readonly work_item_id: string;
          readonly dispatched_run_id: string;
        }>`SELECT outbox_id, work_item_id, dispatched_run_id FROM factory_intake_outbox ORDER BY created_at_ms ASC`;
        const crashRow = outboxRows[0]!;
        yield* sql`
          UPDATE factory_intake_outbox
          SET status = 'claimed', claimed_at_ms = ${currentMs}, dispatched_run_id = NULL
          WHERE outbox_id = ${crashRow.outbox_id}
        `;

        // Restart drain after staleClaimTimeoutMs -> reclaims and deduplicates to the EXACT same runId.
        currentMs += 20_000;
        const drain2 = yield* outboxWorker.drainOnce({ nowMs: currentMs });
        assert.strictEqual(drain2.claimedCount, 1);
        assert.strictEqual(drain2.dispatchedCount, 1);
        assert.strictEqual(drain2.deduplicatedCount, 1);
        assert.strictEqual(drain2.dispatchedRunIds[0], crashRow.dispatched_run_id);

        const refreshedItem = yield* intakeStore.getWorkItem(
          bugsnagItem.workItemId === crashRow.work_item_id
            ? bugsnagItem.workItemId
            : sentryItem.workItemId,
        );
        assert.isTrue(Option.isSome(refreshedItem));
        if (Option.isSome(refreshedItem)) {
          assert.strictEqual(refreshedItem.value.workflowRunId, crashRow.dispatched_run_id);
        }
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "3. routes manual PM push through the identical FactoryWorkItem contract and preserves factory_intake_cursors across B2 PluginHostPort disable/re-enable",
    () => {
      let currentMs = 1_765_210_000_000;
      const now = () => currentMs;
      let pollCallCount = 0;

      const bugsnagFetch = (async () => {
        pollCallCount += 1;
        const page =
          pollCallCount === 1 ? BUGSNAG_OVERLAP_POLL_WINDOW_1 : BUGSNAG_OVERLAP_POLL_WINDOW_2;
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const resolveSecrets = () =>
        Effect.succeed<Readonly<Record<string, string>>>({
          BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN,
          BUGSNAG_WEBHOOK_SECRET: BUGSNAG_FIXTURE_WEBHOOK_SECRET,
        });

      const fullLayer = makeFullStackLayer({
        now,
        bugsnagFetch,
        resolveSecrets,
      });

      return Effect.gen(function* () {
        const rpc = yield* C2RpcGateway;
        const pluginHost = yield* PluginHostPort;
        const poller = yield* IntakePollerScheduler;
        const intakeStore = yield* IntakeStorePort;
        const registry = yield* IntakePluginRegistryPort;
        const roleStore = yield* ProjectRoleStore;

        yield* roleStore.registerPrincipal({
          subject: OPERATOR_SESSION.subject,
          actorId: SteeringAuthorId.make("user:operator"),
          displayName: "Operator",
          globalOperator: true,
        });
        yield* roleStore.setRole({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("user:operator"),
          role: "owner",
        });

        assert.isAbove((yield* registry.listAdapters()).length, 0);

        // Manual PM push via C2RpcGateway produces the identical unified FactoryWorkItem contract.
        const submission = {
          projectId: PROJECT_ALPHA,
          title: TrimmedNonEmptyString.make("Fix checkout discount calculation"),
          summary: "Customer pm.alice@example.com saw Bearer secret_token_abcdef1234567890",
          severity: "high",
          targetPlatforms: [TrimmedNonEmptyString.make("web"), TrimmedNonEmptyString.make("ios")],
          clientSubmissionId: TrimmedNonEmptyString.make("pm-sub-e2e-1"),
        } as const;
        const submitted = yield* rpc.submitManualPush(submission, OPERATOR_SESSION);
        assert.isFalse(submitted.deduplicated);
        assert.strictEqual(submitted.workItem.source, "manual");
        assert.strictEqual(submitted.workItem.trigger, "manual");
        assert.strictEqual(submitted.workItem.occurrenceKey, "v1");
        assert.isFalse(submitted.workItem.redactedSummary.includes("pm.alice@example.com"));
        assert.isTrue(submitted.workItem.redactedSummary.includes("[REDACTED_EMAIL]"));
        assert.strictEqual(
          submitted.workItem.idempotencyKey,
          formatIntakeIdempotencyKey({
            installationId: TrimmedNonEmptyString.make("inst-local"),
            projectId: PROJECT_ALPHA,
            source: TrimmedNonEmptyString.make("manual"),
            incidentKey: TrimmedNonEmptyString.make("pm-sub-e2e-1"),
            occurrenceKey: TrimmedNonEmptyString.make("v1"),
            trigger: "manual",
          }),
        );

        // Retrying the identical manual submission deduplicates cleanly.
        const retried = yield* rpc.submitManualPush(submission, OPERATOR_SESSION);
        assert.isTrue(retried.deduplicated);
        assert.strictEqual(retried.workItem.workItemId, submitted.workItem.workItemId);
        assert.strictEqual(retried.workItem.occurrenceCount, 2);

        // Bind & poll Bugsnag once to establish a durable cursor_token.
        yield* pluginHost.bindProject({
          projectId: PROJECT_ALPHA,
          pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME),
          enabled: true,
          config: { bugsnagProjectId: BUGSNAG_FIXTURE_PROJECT_ID },
          secretBindings: {
            BUGSNAG_AUTH_TOKEN: TrimmedNonEmptyString.make("ENV_BUGSNAG_AUTH_TOKEN"),
            BUGSNAG_WEBHOOK_SECRET: TrimmedNonEmptyString.make("ENV_BUGSNAG_WEBHOOK_SECRET"),
          },
        });

        const firstPoll = yield* poller.pollOnce({
          projectId: PROJECT_ALPHA,
          pluginName: BUGSNAG_PLUGIN_NAME,
          nowMs: currentMs,
        });
        assert.strictEqual(firstPoll.status, "polled");
        assert.strictEqual(firstPoll.ingestedCount, 1);
        const savedCursorToken = firstPoll.cursor.cursorToken;
        assert.isNotNull(savedCursorToken);
        assert.strictEqual(pollCallCount, 1);

        // Disable via B2 PluginHostPort: polling pauses with zero HTTP requests & cursor_token preserved.
        yield* pluginHost.setEnabled(PROJECT_ALPHA, BUGSNAG_PLUGIN_NAME, false);

        const pausedPoll = yield* poller.pollOnce({
          projectId: PROJECT_ALPHA,
          pluginName: BUGSNAG_PLUGIN_NAME,
          nowMs: currentMs + 5_000,
        });
        assert.strictEqual(pausedPoll.status, "paused_disabled");
        assert.strictEqual(pausedPoll.cursor.cursorToken, savedCursorToken);
        assert.strictEqual(pollCallCount, 1);

        const triggerErr = yield* Effect.flip(
          rpc.triggerPollNow(
            {
              projectId: PROJECT_ALPHA,
              pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME),
            },
            OPERATOR_SESSION,
          ),
        );
        assert.strictEqual(triggerErr.reason, "plugin_disabled");

        const cursorWhileDisabled = yield* intakeStore.getCursor(
          PROJECT_ALPHA,
          BUGSNAG_PLUGIN_NAME,
        );
        assert.isTrue(Option.isSome(cursorWhileDisabled));
        if (Option.isSome(cursorWhileDisabled)) {
          assert.strictEqual(cursorWhileDisabled.value.cursorToken, savedCursorToken);
        }

        // Re-enable via B2 PluginHostPort: polling resumes from the exact preserved cursor and ingests err-overlap-02.
        yield* pluginHost.setEnabled(PROJECT_ALPHA, BUGSNAG_PLUGIN_NAME, true);

        const resumed = yield* rpc.triggerPollNow(
          {
            projectId: PROJECT_ALPHA,
            pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME),
          },
          OPERATOR_SESSION,
        );
        assert.strictEqual(pollCallCount, 2);
        assert.strictEqual(resumed.ingestedCount, 1);
        assert.strictEqual(resumed.deduplicatedCount, 1);
        assert.isNotNull(resumed.cursor.cursorToken);
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "4. runs version-pinned Call with C1 single-simulator-slot transfer, N11 deduplicated budgeted Send Task, zero-leak cascade cancellation, and ReplaySafeEffect zero duplicate claims in B1 OutboundDispatcher",
    () => {
      let currentMs = 1_765_220_000_000;
      const now = () => currentMs;
      let outboundSends = 0;
      const observedChildRuns: Array<string> = [];

      const childHandlers = new Map<
        string,
        ReadonlyMap<number, C2Runtime.InProcessChildWorkflowHandler>
      >([
        [
          "factory.validation.verify-preview",
          new Map([
            [
              1,
              {
                version: 1,
                execute: (callInput) => {
                  observedChildRuns.push(
                    `${callInput.child.workflowName}@v${callInput.child.version}:${callInput.parentRunId}`,
                  );
                  return {
                    verdict: "verified",
                    pinnedVersion: callInput.child.version,
                    previewUrl: "https://preview.example.test/build-42",
                  };
                },
              },
            ],
          ]),
        ],
      ]);

      const outboundSender = OutboundEffectSender.OutboundEffectSender.of({
        capabilities: () => ({ readback: false, idempotent: true }),
        send: (effect) =>
          Effect.sync(() => {
            outboundSends += 1;
            return {
              _tag: "Confirmed" as const,
              remoteRef: `remote-e2e:${outboundSends}:${effect.effectType}`,
            };
          }),
        readback: () => Effect.succeed({ _tag: "Unknown" as const }),
      });

      const fullLayer = makeFullStackLayer({
        now,
        childHandlers,
        outboundSender,
      });

      const program = Effect.gen(function* () {
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const leases = yield* LeasePort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const composition = yield* WorkflowCompositionPort;
        const resources = yield* WorkflowResourceManager;
        const replay = yield* ReplaySafeEffect.ReplaySafeEffect;
        const rpc = yield* C2RpcGateway;
        const roleStore = yield* ProjectRoleStore;

        yield* roleStore.registerPrincipal({
          subject: OPERATOR_SESSION.subject,
          actorId: SteeringAuthorId.make("user:operator"),
          displayName: "Operator",
          globalOperator: true,
        });
        yield* roleStore.setRole({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("user:operator"),
          role: "owner",
        });

        // 1. Enroll a single-interactive-slot macOS worker in C1 fleet.
        const workerId = WorkerId.make("mac-sim-1");
        const enrolled = yield* registry.enroll({
          workerId,
          hostName: TrimmedNonEmptyString.make("mac-sim-1.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });

        yield* registry.checkIn({ workerId, bearerToken: enrolled.enrollmentToken });
        const parentRequestId = FactoryRequestId.make("req:c2-composed-parent");
        const parentRunId = FactoryRunId.make("run:c2-parent-1");
        const parentStepId = FactoryStepId.make("step:validate-preview");

        // Allocate the sole interactive simulator slot to the parent workflow.
        const initialAlloc = yield* scheduler.requestSlot({
          projectId: PROJECT_ALPHA,
          requestId: parentRequestId,
          runId: parentRunId,
          stepId: parentStepId,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: currentMs,
        });
        assert.strictEqual(initialAlloc._tag, "Assigned");
        if (initialAlloc._tag !== "Assigned") return;
        const soleSimSlotId = initialAlloc.slot.slotId;
        yield* resources.registerSlot(parentRunId, soleSimSlotId);

        // Execute version-pinned child Call with C1 single-simulator-slot transfer (`transfer_to_child`).
        const callResult = yield* composition.callChild({
          parentRunId,
          parentStepId,
          projectId: PROJECT_ALPHA,
          child: {
            workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
            version: PositiveInt.make(1),
          },
          input: { target: "ios-simulator" },
          timeoutMs: 30_000,
          slotHandoff: "transfer_to_child",
          slotId: soleSimSlotId,
        });
        assert.strictEqual(callResult.status, "completed");
        assert.strictEqual(callResult.version, 1);
        assert.isTrue(callResult.slotTransferred);
        assert.strictEqual(observedChildRuns.length, 1);

        // After synchronous Call completes, the transferred slot is automatically released (zero leaked slots).
        const slotsAfterCall = yield* scheduler.listSlots({ occupiedOnly: true });
        assert.strictEqual(slotsAfterCall.length, 0);

        // Version pinning strictly rejects unpinned/wrong version (v2).
        const versionErr = yield* Effect.flip(
          composition.callChild({
            parentRunId,
            parentStepId: FactoryStepId.make("step:wrong-version"),
            projectId: PROJECT_ALPHA,
            child: {
              workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
              version: PositiveInt.make(2),
            },
            input: {},
            timeoutMs: 10_000,
            slotHandoff: "none",
            slotId: null,
          }),
        );
        assert.strictEqual(versionErr.reason, "version_mismatch");

        // 2. Dispatch budgeted detached Send Tasks with N11 dedupKey.
        const cascadeDedupKey = formatIntakeIdempotencyKey({
          installationId: TrimmedNonEmptyString.make("inst-local"),
          projectId: PROJECT_ALPHA,
          source: TrimmedNonEmptyString.make("workflow"),
          incidentKey: TrimmedNonEmptyString.make("c2-parent-1"),
          occurrenceKey: TrimmedNonEmptyString.make("diag-sidecar"),
          trigger: "manual",
        });

        const sentCascade1 = yield* composition.sendTask({
          parentRunId,
          parentStepId: FactoryStepId.make("step:diagnostics"),
          projectId: PROJECT_ALPHA,
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.telemetry.capture-diagnostics"),
            version: PositiveInt.make(1),
          },
          input: { run: parentRunId },
          correlationId: TrimmedNonEmptyString.make("corr:c2-parent-1"),
          dedupKey: TrimmedNonEmptyString.make(cascadeDedupKey),
          cancellationPolicy: "cancel_with_parent",
          budget: {
            maxTurns: PositiveInt.make(4),
            maxDurationMs: PositiveInt.make(45_000),
            maxCostUsd: 0.5,
          },
        });
        assert.isFalse(sentCascade1.deduplicated);

        // Second Send Task with exact same N11 dedupKey returns the EXACT SAME childRunId.
        const sentCascade2 = yield* composition.sendTask({
          parentRunId,
          parentStepId: FactoryStepId.make("step:diagnostics"),
          projectId: PROJECT_ALPHA,
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.telemetry.capture-diagnostics"),
            version: PositiveInt.make(1),
          },
          input: { run: parentRunId },
          correlationId: TrimmedNonEmptyString.make("corr:c2-parent-1"),
          dedupKey: TrimmedNonEmptyString.make(cascadeDedupKey),
          cancellationPolicy: "cancel_with_parent",
          budget: {
            maxTurns: PositiveInt.make(4),
            maxDurationMs: PositiveInt.make(45_000),
            maxCostUsd: 0.5,
          },
        });
        assert.isTrue(sentCascade2.deduplicated);
        assert.strictEqual(sentCascade2.childRunId, sentCascade1.childRunId);
        assert.strictEqual(sentCascade2.taskId, sentCascade1.taskId);

        const independentDedupKey = formatIntakeIdempotencyKey({
          installationId: TrimmedNonEmptyString.make("inst-local"),
          projectId: PROJECT_ALPHA,
          source: TrimmedNonEmptyString.make("workflow"),
          incidentKey: TrimmedNonEmptyString.make("c2-parent-1"),
          occurrenceKey: TrimmedNonEmptyString.make("release-notes"),
          trigger: "manual",
        });

        const sentIndependent = yield* composition.sendTask({
          parentRunId,
          parentStepId: FactoryStepId.make("step:release-notes"),
          projectId: PROJECT_ALPHA,
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
            version: PositiveInt.make(1),
          },
          input: { run: parentRunId },
          correlationId: TrimmedNonEmptyString.make("corr:c2-parent-1"),
          dedupKey: TrimmedNonEmptyString.make(independentDedupKey),
          cancellationPolicy: "independent",
          budget: {
            maxTurns: PositiveInt.make(8),
            maxDurationMs: PositiveInt.make(120_000),
            maxCostUsd: 1.5,
          },
        });
        assert.isFalse(sentIndependent.deduplicated);

        // Verify live RPC queries return pilot workflows + full composition tree
        // (completed v1 Call, failed v2 version_mismatch Call, cancel_with_parent Send Task, independent Send Task).
        const pilots = yield* rpc.listPilotWorkflows({}, OPERATOR_SESSION);
        assert.strictEqual(pilots.workflows.length, 3);
        const treeBeforeCancel = yield* rpc.getCompositionTree(
          { rootRunId: parentRunId },
          OPERATOR_SESSION,
        );
        assert.strictEqual(treeBeforeCancel.nodes.length, 4);
        assert.strictEqual(
          treeBeforeCancel.nodes.filter((n) => n.edgeKind === "call" && n.status === "completed")
            .length,
          1,
        );
        assert.strictEqual(
          treeBeforeCancel.nodes.filter((n) => n.edgeKind === "call" && n.status === "failed")
            .length,
          1,
        );
        assert.strictEqual(
          treeBeforeCancel.nodes.filter((n) => n.edgeKind === "send_task").length,
          2,
        );

        // 3. Allocate a slot + C1 lease + tracked hold to the parent and cancel via C2RpcGateway:
        //    proves 0 leaked slots, leases, or holds and independent task survives parent cancel.
        const reAlloc = yield* scheduler.requestSlot({
          projectId: PROJECT_ALPHA,
          requestId: parentRequestId,
          runId: parentRunId,
          stepId: FactoryStepId.make("step:post-call"),
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: currentMs + 1_000,
        });
        assert.strictEqual(reAlloc._tag, "Assigned");
        if (reAlloc._tag !== "Assigned") return;

        const activeLease = yield* leases.acquire({
          workerId,
          projectId: PROJECT_ALPHA,
          requestId: parentRequestId,
          runId: parentRunId,
          stepId: FactoryStepId.make("step:post-call"),
          attemptId: FactoryAttemptId.make("attempt:post-call-1"),
          slotId: reAlloc.slot.slotId,
          poolKind: "interactive",
          emitterId: FactoryEmitterId.make("worker:mac-sim-1"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 60_000,
          nowMs: currentMs + 1_000,
        });
        yield* resources.registerLease(parentRunId, activeLease);

        let holdReleased = false;
        yield* resources.registerHold(parentRunId, {
          holdId: "hold:parent-pub",
          kind: "publication",
          release: () =>
            Effect.sync(() => {
              holdReleased = true;
            }),
        });

        const cancelRes = yield* rpc.cancelNode(
          { runId: parentRunId, reason: "operator_cancelled_e2e" },
          OPERATOR_SESSION,
        );
        assert.isTrue(cancelRes.cancelledRunIds.includes(parentRunId));
        assert.isTrue(cancelRes.cancelledRunIds.includes(sentCascade1.childRunId));
        assert.isFalse(cancelRes.cancelledRunIds.includes(sentIndependent.childRunId));
        assert.isTrue(cancelRes.releasedSlotIds.includes(reAlloc.slot.slotId));
        assert.isTrue(holdReleased);

        const activeAfterCancel = yield* resources.inspectActiveResources();
        assert.strictEqual(activeAfterCancel.activeSlots.length, 0);
        assert.strictEqual(activeAfterCancel.activeLeases.length, 0);
        assert.strictEqual(activeAfterCancel.activeHolds.length, 0);

        const treeAfterCancel = yield* rpc.getCompositionTree(
          { rootRunId: parentRunId },
          OPERATOR_SESSION,
        );
        const cascadeNode = treeAfterCancel.nodes.find((n) => n.runId === sentCascade1.childRunId)!;
        const independentNode = treeAfterCancel.nodes.find(
          (n) => n.runId === sentIndependent.childRunId,
        )!;
        assert.strictEqual(cascadeNode.status, "cancelled");
        assert.strictEqual(independentNode.status, "running");

        // 4. ReplaySafeEffect through live B1 OutboundDispatcher + real FactoryCoordinator + real C1 LeaseFenceVerifier:
        //    replaying parent + child Call + detached Send Task effects produces 0 duplicate claims.
        const replayRequestId = FactoryRequestId.make("req:c2-replay-e2e");
        const replayStepId = FactoryStepId.make("step:replay-effects");
        const replayAttemptId = FactoryAttemptId.make("attempt:replay-1");
        const replayEmitterId = FactoryEmitterId.make("runner:mac-sim-1");

        const replaySlotAlloc = yield* scheduler.requestSlot({
          projectId: PROJECT_ALPHA,
          requestId: replayRequestId,
          runId: parentRunId,
          stepId: replayStepId,
          requiredPool: "headless",
          requiredCapabilities: ["os.macos", "node.build"],
          nowMs: currentMs + 2_000,
        });
        assert.strictEqual(replaySlotAlloc._tag, "Assigned");
        if (replaySlotAlloc._tag !== "Assigned") return;

        const replayLease = yield* leases.acquire({
          workerId,
          projectId: PROJECT_ALPHA,
          requestId: replayRequestId,
          runId: parentRunId,
          stepId: replayStepId,
          attemptId: replayAttemptId,
          slotId: replaySlotAlloc.slot.slotId,
          poolKind: "headless",
          emitterId: replayEmitterId,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 60_000,
          nowMs: currentMs + 2_000,
        });

        let coordFence = yield* coordinator.registerAttempt({
          requestId: replayRequestId,
          runId: parentRunId,
          stepId: replayStepId,
          parentStepId: null,
          attemptId: replayAttemptId,
          label: "C2 replay-safe effects",
        });
        while (coordFence < replayLease.fenceToken) {
          coordFence = yield* coordinator.registerAttempt({
            requestId: replayRequestId,
            runId: parentRunId,
            stepId: replayStepId,
            parentStepId: null,
            attemptId: replayAttemptId,
            label: "C2 replay-safe effects",
          });
        }
        yield* coordinator.bindEmitter({
          attemptId: replayAttemptId,
          emitterId: replayEmitterId,
        });
        const handshake = yield* coordinator.openEmitterEpoch(replayEmitterId, (emitterEpoch) => ({
          eventId: FactoryEventId.make(`hs:c2-replay:${emitterEpoch}`),
          requestId: replayRequestId,
          runId: parentRunId,
          stepId: replayStepId,
          attemptId: replayAttemptId,
          turnEpoch: null,
          leaseFence: replayLease.fenceToken,
          emitterId: replayEmitterId,
          emitterEpoch,
          sourceSeq: 0,
          observedAt: currentMs + 2_000,
          replayed: false,
          kind: "liveness",
          label: "mac-sim-1 connected",
          payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
        }));
        const turnEpoch = yield* coordinator.beginTurn(replayAttemptId);
        const fence: OutboundDispatcher.OutboundFence = {
          leaseFence: FactoryLeaseFence.make(replayLease.fenceToken),
          emitterId: replayEmitterId,
          emitterEpoch: handshake.event.emitterEpoch,
          turnEpoch: FactoryTurnEpoch.make(turnEpoch),
        };
        const intentRevision = FactoryIntentRevision.make(0);

        const executeThreeEffects = () =>
          Effect.all([
            replay.executeEffect({
              runId: parentRunId,
              requestId: replayRequestId,
              stepId: replayStepId,
              attemptId: replayAttemptId,
              attemptIntentRevision: intentRevision,
              logicalEffectName: "preview_publish",
              effectType: "preview.web",
              fence,
              payload: { preview: "https://preview.example.test/42" },
            }),
            replay.executeEffect({
              runId: callResult.childRunId,
              requestId: replayRequestId,
              stepId: replayStepId,
              attemptId: replayAttemptId,
              attemptIntentRevision: intentRevision,
              logicalEffectName: "validation_report_comment",
              effectType: "pr.comment",
              fence,
              payload: { verdict: "verified" },
            }),
            replay.executeEffect({
              runId: sentIndependent.childRunId,
              requestId: replayRequestId,
              stepId: replayStepId,
              attemptId: replayAttemptId,
              attemptIntentRevision: intentRevision,
              logicalEffectName: "release_notes_publish",
              effectType: "release.notes",
              fence,
              payload: { version: "1.0.0" },
            }),
          ]);

        const pass1 = yield* executeThreeEffects();
        assert.isTrue(
          pass1.every((res) => res._tag === "Dispatched" && res.newClaimsCreated === 1),
        );
        assert.strictEqual(outboundSends, 3);

        // Full replay produces strictly 0 new claims and 0 duplicate outbound sends.
        const pass2 = yield* executeThreeEffects();
        assert.isTrue(
          pass2.every((res) => res._tag === "ReplayedDuplicate" && res.newClaimsCreated === 0),
        );
        assert.strictEqual(outboundSends, 3);

        const stats = yield* replay.inspectRunClaims([
          parentRunId,
          callResult.childRunId,
          sentIndependent.childRunId,
        ]);
        assert.strictEqual(stats.totalRows, 3);
        assert.strictEqual(stats.totalClaims, 3);
        assert.strictEqual(stats.duplicateClaims, 0);
      }).pipe(Effect.provide(fullLayer));
      return TestClock.setTime(currentMs).pipe(Effect.andThen(program));
    },
  );
});
