import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { runIntakeConformanceChecks } from "@t3tools/factory-intake-sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeFakeC2Layer } from "../../../intake/fakes/FakeIntakePorts.ts";
import type { C2RpcSession } from "../../../intake/IntakeGateways.ts";
import {
  SENTRY_DEFAULT_API_BASE_URL,
  SENTRY_PLUGIN_NAME,
  SENTRY_SOURCE_NAME,
  SentryIntakePlugin,
  createSentryIntakePlugin,
  deriveSentryKeys,
  encodeSentryCursor,
  parseSentryCursor,
  parseSentryLinkHeader,
  parseSentryRateLimitHeaders,
  verifySentrySignature,
} from "./SentryPlugin.ts";
import {
  SENTRY_FIXTURE_API_BASE,
  SENTRY_FIXTURE_AUTH_TOKEN,
  SENTRY_FIXTURE_CLIENT_SECRET,
  SENTRY_FIXTURE_ORG_SLUG,
  SENTRY_FIXTURE_PROJECT_ID,
  SENTRY_OOO_INITIAL_WEBHOOK,
  SENTRY_OOO_POST_REGRESSION_POLL,
  SENTRY_OOO_REGRESSED_WEBHOOK,
  SENTRY_OOO_STALE_RESOLVED_WEBHOOK,
  SENTRY_OVERLAP_POLL_WINDOW_1,
  SENTRY_OVERLAP_POLL_WINDOW_2,
  SENTRY_OVERLAP_WEBHOOK,
  SENTRY_PAGE_SHIFT_NEXT_SWEEP,
  SENTRY_PAGE_SHIFT_PAGE_1,
  SENTRY_PAGE_SHIFT_PAGE_2,
  SENTRY_RATELIMIT_PAGE_1,
  SENTRY_RATELIMIT_PAGE_2,
  signSentryWebhookFixture,
} from "./fixtures/sentryFixtures.ts";

const PROJECT_ID = ProjectId.make(SENTRY_FIXTURE_PROJECT_ID);
const PM_SESSION: C2RpcSession = {
  subject: "user:pm-demo",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const BASE_NOW_MS = 1_765_220_000_000;

const jsonResponse = (body: unknown, headers?: Record<string, string>, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });

describe("C2-5 & C2-7 Sentry Intake Plugin", () => {
  it("passes @t3tools/factory-intake-sdk conformance checks and helper invariants", () => {
    const conformance = runIntakeConformanceChecks(SentryIntakePlugin);
    assert.isTrue(conformance.passed, JSON.stringify(conformance.issues));
    assert.strictEqual(conformance.issues.length, 0);
    assert.strictEqual(SentryIntakePlugin.manifest.name, SENTRY_PLUGIN_NAME);
    assert.strictEqual(SentryIntakePlugin.manifest.kind, "intake");
    assert.deepStrictEqual(SentryIntakePlugin.manifest.secretNames, [
      "SENTRY_AUTH_TOKEN",
      "SENTRY_CLIENT_SECRET",
    ]);
    assert.strictEqual(SENTRY_SOURCE_NAME, "sentry");
    assert.strictEqual(SENTRY_DEFAULT_API_BASE_URL, "https://sentry.io/api/0");

    // Link header parser distinguishes results="true" vs results="false".
    const hasMoreLink = parseSentryLinkHeader(
      '<https://sentry.io/api/0/projects/o/p/issues/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", <https://sentry.io/api/0/projects/o/p/issues/?cursor=0:100:0>; rel="next"; results="true"; cursor="0:100:0"',
    );
    assert.deepStrictEqual(hasMoreLink, {
      url: "https://sentry.io/api/0/projects/o/p/issues/?cursor=0:100:0",
      cursor: "0:100:0",
      hasResults: true,
    });

    const endLink = parseSentryLinkHeader(
      '<https://sentry.io/api/0/projects/o/p/issues/?cursor=0:200:0>; rel="next"; results="false"; cursor="0:200:0"',
    );
    assert.isNotNull(endLink);
    assert.isFalse(endLink!.hasResults);

    // Durable cursor round-trips cleanly.
    const encoded = encodeSentryCursor({
      nextUrl: "https://sentry.io/api/0/projects/o/p/issues/?cursor=0:100:0",
      nextCursor: "0:100:0",
      watermarkLastSeen: "2026-12-08T14:00:00.000Z",
      pendingWatermarkLastSeen: "2026-12-08T14:05:00.000Z",
    });
    assert.deepStrictEqual(parseSentryCursor(encoded), {
      nextUrl: "https://sentry.io/api/0/projects/o/p/issues/?cursor=0:100:0",
      nextCursor: "0:100:0",
      watermarkLastSeen: "2026-12-08T14:00:00.000Z",
      pendingWatermarkLastSeen: "2026-12-08T14:05:00.000Z",
    });

    // Rate-limit header parser extracts max bucket from X-Sentry-Rate-Limits.
    const rlHint = parseSentryRateLimitHeaders(
      new Headers({
        "X-Sentry-Rate-Limits": "30:error:project, 120:default:organization:quota_exceeded",
        "Retry-After": "45",
      }),
      429,
      BASE_NOW_MS,
    );
    assert.deepStrictEqual(rlHint, { retryAfterMs: 120_000, remaining: 0 });

    // Key derivation supports initial, regressedAt, and substatus_epoch while ignoring resolved issues.
    const initial = deriveSentryKeys(
      {
        id: "777",
        status: "unresolved",
        firstSeen: "2026-12-08T14:00:00Z",
        lastSeen: "2026-12-08T14:01:00Z",
      },
      { fallbackNowMs: BASE_NOW_MS },
    );
    assert.isNotNull(initial);
    assert.strictEqual(initial!.occurrenceKey, "initial:2026-12-08T14:00:00.000Z");
    assert.strictEqual(initial!.trigger, "first_seen");

    const epochRegressed = deriveSentryKeys(
      {
        id: "777",
        status: "unresolved",
        substatus: "regressed",
        substatus_epoch: "epoch-v3",
        firstSeen: "2026-12-08T14:00:00Z",
        lastSeen: "2026-12-08T14:30:00Z",
      },
      { fallbackNowMs: BASE_NOW_MS },
    );
    assert.isNotNull(epochRegressed);
    assert.strictEqual(epochRegressed!.occurrenceKey, "regressed:epoch-v3");
    assert.strictEqual(epochRegressed!.trigger, "reopened");

    assert.isNull(
      deriveSentryKeys(
        { id: "777", status: "resolved", firstSeen: "2026-12-08T14:00:00Z" },
        { action: "resolved", fallbackNowMs: BASE_NOW_MS },
      ),
    );
  });

  it.effect(
    "rejects missing and invalid Sentry-Hook-Signature headers before parsing and accepts valid HMAC-SHA256 webhooks",
    () =>
      Effect.gen(function* () {
        const env = makeFakeC2Layer({
          clock: { now: () => BASE_NOW_MS },
          installationId: "inst-sentry-sig",
          secretsByProject: {
            [PROJECT_ID]: {
              SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN,
              SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(SentryIntakePlugin);

        // Missing header -> 401 before JSON parse.
        const missing = yield* env.webhookGateway.service.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: {},
          rawBody: new TextEncoder().encode("<<<not-json>>>"),
          receivedAtMs: BASE_NOW_MS,
        });
        assert.strictEqual(missing._tag, "Error");
        if (missing._tag === "Error") {
          assert.strictEqual(missing.status, 401);
          assert.strictEqual(missing.code, "missing_signature");
        }

        // Invalid signature -> 403 before JSON parse.
        const invalid = yield* env.webhookGateway.service.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Sentry-Hook-Signature": "f".repeat(64) },
          rawBody: new TextEncoder().encode("<<<not-json>>>"),
          receivedAtMs: BASE_NOW_MS,
        });
        assert.strictEqual(invalid._tag, "Error");
        if (invalid._tag === "Error") {
          assert.strictEqual(invalid.status, 403);
          assert.strictEqual(invalid.code, "invalid_signature");
        }

        // Direct verifySentrySignature checks missing secret & valid signature.
        const noSecret = verifySentrySignature({
          headers: { "Sentry-Hook-Signature": "a".repeat(64) },
          rawBody: new Uint8Array([1, 2, 3]),
          secrets: {},
        });
        assert.isFalse(noSecret.verified);

        const signed = signSentryWebhookFixture(
          SENTRY_OVERLAP_WEBHOOK,
          SENTRY_FIXTURE_CLIENT_SECRET,
        );
        const directOk = verifySentrySignature({
          headers: { "Sentry-Hook-Signature": signed.signatureHeader },
          rawBody: signed.rawBody,
          secrets: { SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET },
        });
        assert.isTrue(directOk.verified);

        assert.strictEqual(env.store.state.workItemsById.size, 0);

        const accepted = yield* env.webhookGateway.service.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: {
            "Sentry-Hook-Signature": signed.signatureHeader,
            "request-id": "sentry-req-1",
          },
          rawBody: signed.rawBody,
          receivedAtMs: BASE_NOW_MS + 1_000,
        });
        assert.strictEqual(accepted._tag, "Json");
        if (accepted._tag === "Json") {
          assert.strictEqual(accepted.status, 202);
        }
        assert.strictEqual(env.store.state.workItemsById.size, 1);
      }),
  );

  it.effect(
    "C2-7 behavior 1: overlapping events across poll windows and poll/webhook overlap yield 1 work item with accurate count",
    () =>
      Effect.gen(function* () {
        let nowMs = BASE_NOW_MS;
        let pollCall = 0;
        const fakeFetch: typeof globalThis.fetch = async () => {
          pollCall += 1;
          return jsonResponse(
            pollCall === 1 ? SENTRY_OVERLAP_POLL_WINDOW_1 : SENTRY_OVERLAP_POLL_WINDOW_2,
          );
        };

        const plugin = createSentryIntakePlugin({
          apiBaseUrl: SENTRY_FIXTURE_API_BASE,
          organizationSlug: SENTRY_FIXTURE_ORG_SLUG,
          projectSlug: SENTRY_FIXTURE_PROJECT_ID,
          fetch: fakeFetch,
        });
        const env = makeFakeC2Layer({
          clock: { now: () => nowMs },
          installationId: "inst-sentry-overlap",
          secretsByProject: {
            [PROJECT_ID]: {
              SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN,
              SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(plugin);

        // Poll window 1 creates 9001001.
        const poll1 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(poll1.ingestedCount, 1);

        // Signed webhook delivers 9001001 -> converges onto the SAME 1 work item.
        nowMs += 60_000;
        const signed = signSentryWebhookFixture(
          SENTRY_OVERLAP_WEBHOOK,
          SENTRY_FIXTURE_CLIENT_SECRET,
        );
        yield* env.webhookGateway.service.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Sentry-Hook-Signature": signed.signatureHeader },
          rawBody: signed.rawBody,
          receivedAtMs: nowMs,
        });

        // Poll window 2 re-delivers 9001001 + new 9001002.
        nowMs += 60_000;
        const poll2 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(poll2.ingestedCount, 1);
        assert.strictEqual(poll2.deduplicatedCount, 1);

        const items = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.strictEqual(items.length, 2);
        const overlap = items.find((w) => w.incidentKey === "9001001");
        assert.isDefined(overlap);
        assert.strictEqual(overlap!.occurrenceCount, 3);
        assert.strictEqual(env.store.state.outboxById.size, 2);
      }),
  );

  it.effect(
    "C2-7 behavior 2: out-of-order close and regression produce deterministic occurrenceKeys with 0 phantom duplicates",
    () =>
      Effect.gen(function* () {
        let nowMs = BASE_NOW_MS;
        const fakeFetch: typeof globalThis.fetch = async () =>
          jsonResponse(SENTRY_OOO_POST_REGRESSION_POLL);

        const plugin = createSentryIntakePlugin({
          apiBaseUrl: SENTRY_FIXTURE_API_BASE,
          organizationSlug: SENTRY_FIXTURE_ORG_SLUG,
          projectSlug: SENTRY_FIXTURE_PROJECT_ID,
          fetch: fakeFetch,
        });
        const env = makeFakeC2Layer({
          clock: { now: () => nowMs },
          installationId: "inst-sentry-ooo",
          secretsByProject: {
            [PROJECT_ID]: {
              SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN,
              SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(plugin);

        // 1. Initial issue created webhook.
        const initialSigned = signSentryWebhookFixture(
          SENTRY_OOO_INITIAL_WEBHOOK,
          SENTRY_FIXTURE_CLIENT_SECRET,
        );
        yield* env.webhookGateway.service.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Sentry-Hook-Signature": initialSigned.signatureHeader },
          rawBody: initialSigned.rawBody,
          receivedAtMs: nowMs,
        });

        // 2. Regressed webhook arrives BEFORE stale resolved webhook.
        nowMs += 30_000;
        const regressedSigned = signSentryWebhookFixture(
          SENTRY_OOO_REGRESSED_WEBHOOK,
          SENTRY_FIXTURE_CLIENT_SECRET,
        );
        yield* env.webhookGateway.service.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Sentry-Hook-Signature": regressedSigned.signatureHeader },
          rawBody: regressedSigned.rawBody,
          receivedAtMs: nowMs,
        });

        // 3. Stale resolved webhook arrives AFTER regression -> ignored cleanly.
        nowMs += 5_000;
        const staleResolvedSigned = signSentryWebhookFixture(
          SENTRY_OOO_STALE_RESOLVED_WEBHOOK,
          SENTRY_FIXTURE_CLIENT_SECRET,
        );
        yield* env.webhookGateway.service.handleWebhook({
          pluginName: SENTRY_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Sentry-Hook-Signature": staleResolvedSigned.signatureHeader },
          rawBody: staleResolvedSigned.rawBody,
          receivedAtMs: nowMs,
        });

        // 4. Subsequent poll observes the regressed issue -> converges onto the regression work item.
        nowMs += 60_000;
        const pollRes = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(pollRes.ingestedCount, 0);
        assert.strictEqual(pollRes.deduplicatedCount, 1);

        const items = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.strictEqual(items.length, 2);
        assert.deepStrictEqual(
          items.map((w) => ({ occurrenceKey: w.occurrenceKey, trigger: w.trigger })),
          [
            { occurrenceKey: "initial:2026-12-08T15:00:00.000Z", trigger: "first_seen" },
            { occurrenceKey: "regressed:2026-12-08T15:45:00.000Z", trigger: "reopened" },
          ],
        );
        const regressedItem = items.find((w) => w.trigger === "reopened");
        assert.strictEqual(regressedItem!.occurrenceCount, 2);
      }),
  );

  it.effect(
    "C2-7 behavior 3: page boundary shifting mid-batch across Sentry Link cursors loses 0 items and creates 0 duplicates",
    () =>
      Effect.gen(function* () {
        let nowMs = BASE_NOW_MS;
        const requestedUrls: Array<string> = [];
        const page2Url = `${SENTRY_FIXTURE_API_BASE}/projects/${SENTRY_FIXTURE_ORG_SLUG}/${SENTRY_FIXTURE_PROJECT_ID}/issues/?cursor=0:2:0`;
        const pageEndUrl = `${SENTRY_FIXTURE_API_BASE}/projects/${SENTRY_FIXTURE_ORG_SLUG}/${SENTRY_FIXTURE_PROJECT_ID}/issues/?cursor=0:4:0`;

        const fakeFetch: typeof globalThis.fetch = async (input) => {
          const url = String(input);
          requestedUrls.push(url);
          if (requestedUrls.length === 1) {
            return jsonResponse(SENTRY_PAGE_SHIFT_PAGE_1, {
              Link: `<${page2Url}>; rel="next"; results="true"; cursor="0:2:0"`,
            });
          }
          if (requestedUrls.length === 2) {
            assert.strictEqual(url, page2Url);
            return jsonResponse(SENTRY_PAGE_SHIFT_PAGE_2, {
              Link: `<${pageEndUrl}>; rel="next"; results="false"; cursor="0:4:0"`,
            });
          }
          assert.include(url, encodeURIComponent("lastSeen:>=2026-12-08T16:03:00.000Z"));
          return jsonResponse(SENTRY_PAGE_SHIFT_NEXT_SWEEP, {
            Link: `<${pageEndUrl}>; rel="next"; results="false"; cursor="0:4:0"`,
          });
        };

        const plugin = createSentryIntakePlugin({
          apiBaseUrl: SENTRY_FIXTURE_API_BASE,
          organizationSlug: SENTRY_FIXTURE_ORG_SLUG,
          projectSlug: SENTRY_FIXTURE_PROJECT_ID,
          fetch: fakeFetch,
        });
        const env = makeFakeC2Layer({
          clock: { now: () => nowMs },
          installationId: "inst-sentry-pageshift",
          secretsByProject: {
            [PROJECT_ID]: {
              SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN,
              SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(plugin);

        // Sweep 1, Page 1 -> 9003003, 9003002.
        const p1 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(p1.ingestedCount, 2);
        assert.strictEqual(parseSentryCursor(p1.cursor.cursorToken).nextCursor, "0:2:0");

        // Sweep 1, Page 2 -> 9003002 (shifted) + 9003001; results="false" closes sweep at watermark 16:03:00Z.
        nowMs += 1_000;
        const p2 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(p2.ingestedCount, 1);
        assert.strictEqual(p2.deduplicatedCount, 1);
        const completed = parseSentryCursor(p2.cursor.cursorToken);
        assert.isNull(completed.nextUrl);
        assert.strictEqual(completed.watermarkLastSeen, "2026-12-08T16:03:00.000Z");

        // Sweep 2 -> picks up 9003004 arrived mid-batch + dedups 9003003.
        nowMs += 30_000;
        const p3 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(p3.ingestedCount, 1);
        assert.strictEqual(p3.deduplicatedCount, 1);

        const items = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.deepStrictEqual(items.map((w) => w.incidentKey).sort(), [
          "9003001",
          "9003002",
          "9003003",
          "9003004",
        ]);
        assert.strictEqual(env.store.state.outboxById.size, 4);
      }),
  );

  it.effect(
    "C2-7 behavior 4: 429 rate limit honors X-Sentry-Rate-Limits/Retry-After, preserves cursor, and resumes cleanly",
    () =>
      Effect.gen(function* () {
        let nowMs = BASE_NOW_MS;
        let requestCount = 0;
        const page2Url = `${SENTRY_FIXTURE_API_BASE}/projects/${SENTRY_FIXTURE_ORG_SLUG}/${SENTRY_FIXTURE_PROJECT_ID}/issues/?cursor=0:1:0`;

        const fakeFetch: typeof globalThis.fetch = async (input) => {
          requestCount += 1;
          if (requestCount === 1) {
            return jsonResponse(SENTRY_RATELIMIT_PAGE_1, {
              Link: `<${page2Url}>; rel="next"; results="true"; cursor="0:1:0"`,
              "X-Sentry-Rate-Limit-Remaining": "1",
            });
          }
          if (requestCount === 2) {
            assert.strictEqual(String(input), page2Url);
            return new Response(JSON.stringify({ detail: "Request was throttled." }), {
              status: 429,
              headers: {
                "Retry-After": "30",
                "X-Sentry-Rate-Limits": "75:error:project:quota_exceeded",
                "X-Sentry-Rate-Limit-Remaining": "0",
              },
            });
          }
          assert.strictEqual(String(input), page2Url);
          return jsonResponse(SENTRY_RATELIMIT_PAGE_2, {
            Link: `<${page2Url}>; rel="next"; results="false"; cursor="0:2:0"`,
            "X-Sentry-Rate-Limit-Remaining": "10",
          });
        };

        const plugin = createSentryIntakePlugin({
          apiBaseUrl: SENTRY_FIXTURE_API_BASE,
          organizationSlug: SENTRY_FIXTURE_ORG_SLUG,
          projectSlug: SENTRY_FIXTURE_PROJECT_ID,
          fetch: fakeFetch,
        });
        const env = makeFakeC2Layer({
          clock: { now: () => nowMs },
          installationId: "inst-sentry-rl",
          secretsByProject: {
            [PROJECT_ID]: {
              SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN,
              SENTRY_CLIENT_SECRET: SENTRY_FIXTURE_CLIENT_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(plugin);

        // Page 1 advances cursor to page2Url.
        const p1 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(p1.ingestedCount, 1);
        const committedCursor = p1.cursor.cursorToken;

        // Page 2 receives 429 with 75s X-Sentry-Rate-Limits bucket -> cursor preserved, backoff recorded.
        nowMs += 1_000;
        const throttled = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(throttled.ingestedCount, 0);
        assert.strictEqual(throttled.cursor.cursorToken, committedCursor);
        assert.strictEqual(throttled.cursor.backoffAttempt, 1);
        assert.strictEqual(throttled.cursor.rateLimitResetAtMs, nowMs + 75_000);

        // After backoff window passes, resumes cleanly from page2Url.
        nowMs += 76_000;
        const resumed = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(SENTRY_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(resumed.ingestedCount, 1);
        assert.strictEqual(resumed.deduplicatedCount, 0);

        const cursorOpt = yield* env.store.service.getCursor(PROJECT_ID, SENTRY_PLUGIN_NAME);
        assert.isTrue(Option.isSome(cursorOpt));
        if (Option.isSome(cursorOpt)) {
          assert.isNull(parseSentryCursor(cursorOpt.value.cursorToken).nextUrl);
        }

        const items = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.deepStrictEqual(items.map((w) => w.incidentKey).sort(), ["9004001", "9004002"]);
      }),
  );

  it("resets pagination and watermarks when the configured project changes", async () => {
    const requests: string[] = [];
    const plugin = createSentryIntakePlugin({
      fetch: async (input) => {
        requests.push(String(input));
        return jsonResponse([{ id: "123", lastSeen: "2026-12-08T10:00:00Z" }], {
          link: '<https://sentry.io/api/0/projects/studio/old/issues/?cursor=older>; rel="next"; results="true"; cursor="older"',
        });
      },
    });
    const poll = (project: string, cursorToken: string | null) =>
      plugin.poll!({
        installationId: "inst",
        projectId: PROJECT_ID,
        cursorToken,
        maxItems: 10,
        nowMs: BASE_NOW_MS,
        config: { organizationSlug: "studio", projectSlug: project },
        secrets: { SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN },
      });
    const first = await poll("old", null);
    assert.isTrue(first.hasMore);
    const next = await poll("new", first.nextCursorToken);
    assert.include(requests[1]!, "/new/");
    assert.notInclude(requests[1]!, "older");
    assert.isFalse(next.hasMore);
  });

  it("R2-S2-04, R2-S2-14, R2-S2-20: blocks private/loopback apiBaseUrl, caps response size at 4 MiB, passes redirect:error + timeout signal, and generates distinct keys for 2nd+ regressions", async () => {
    // 1. SSRF host blocks
    for (const blockedUrl of [
      "https://vendor.test/api?token=injected",
      "https://vendor.test/api#fragment",
      "https://localhost/api/0",
      "https://127.0.0.1/api/0",
      "https://169.254.169.254/latest",
      "https://10.0.0.5/api/0",
      "https://192.168.1.10/api/0",
      "https://[::1]/api/0",
      "http://sentry.io/api/0",
    ]) {
      const plugin = createSentryIntakePlugin({
        apiBaseUrl: blockedUrl,
        fetch: async () => jsonResponse([]),
      });
      let threw = false;
      try {
        await plugin.poll!({
          installationId: "inst-ssrf",
          projectId: PROJECT_ID,
          cursorToken: null,
          maxItems: 10,
          nowMs: BASE_NOW_MS,
          config: {},
          secrets: { SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN },
        });
      } catch {
        threw = true;
      }
      assert.isTrue(threw, `Expected Sentry apiBaseUrl "${blockedUrl}" to be rejected`);
    }

    // 2. redirect: "error", AbortSignal timeout, and 4 MiB response body cap.
    let capturedInit: RequestInit | undefined;
    const oversizedPlugin = createSentryIntakePlugin({
      apiBaseUrl: SENTRY_FIXTURE_API_BASE,
      fetch: async (_input, init) => {
        capturedInit = init;
        return new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200 });
      },
    });
    let capThrew = false;
    try {
      await oversizedPlugin.poll!({
        installationId: "inst-cap",
        projectId: PROJECT_ID,
        cursorToken: null,
        maxItems: 10,
        nowMs: BASE_NOW_MS,
        config: {},
        secrets: { SENTRY_AUTH_TOKEN: SENTRY_FIXTURE_AUTH_TOKEN },
      });
    } catch (err) {
      capThrew = String(err).includes("byte limit");
    }
    assert.isTrue(capThrew, "Expected > 4 MiB response body to be rejected");
    assert.strictEqual(capturedInit?.redirect, "error");
    assert.isDefined(capturedInit?.signal);

    // 3. Monotonic 2nd+ regression keys via timesRegressed or discrete regression webhooks.
    const r1 = deriveSentryKeys(
      {
        id: "888",
        status: "unresolved",
        substatus: "regressed",
        firstSeen: "2026-12-08T10:00:00Z",
        lastSeen: "2026-12-08T11:00:00Z",
      },
      { action: "unresolved", fallbackNowMs: BASE_NOW_MS },
    );
    const r2 = deriveSentryKeys(
      {
        id: "888",
        status: "unresolved",
        substatus: "regressed",
        firstSeen: "2026-12-08T10:00:00Z",
        lastSeen: "2026-12-08T14:00:00Z",
      },
      { action: "unresolved", fallbackNowMs: BASE_NOW_MS + 10_800_000 },
    );
    assert.isNotNull(r1);
    assert.isNotNull(r2);
    assert.notStrictEqual(r1!.occurrenceKey, r2!.occurrenceKey);

    const c1 = deriveSentryKeys(
      { id: "889", status: "unresolved", substatus: "regressed", timesRegressed: 1 },
      { fallbackNowMs: BASE_NOW_MS },
    );
    const c2 = deriveSentryKeys(
      { id: "889", status: "unresolved", substatus: "regressed", timesRegressed: 2 },
      { fallbackNowMs: BASE_NOW_MS },
    );
    assert.strictEqual(c1!.occurrenceKey, "regressed:count:1");
    assert.strictEqual(c2!.occurrenceKey, "regressed:count:2");
  });
});
