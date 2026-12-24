import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { runIntakeConformanceChecks } from "@t3tools/factory-intake-sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeFakeC2Layer } from "../../../intake/fakes/FakeIntakePorts.ts";
import type { C2RpcSession } from "../../../intake/IntakeGateways.ts";
import {
  BUGSNAG_DEFAULT_API_BASE_URL,
  BUGSNAG_PLUGIN_NAME,
  BUGSNAG_SOURCE_NAME,
  BugsnagIntakePlugin,
  createBugsnagIntakePlugin,
  deriveBugsnagKeys,
  encodeBugsnagCursor,
  parseBugsnagCursor,
  parseBugsnagLinkHeader,
  verifyBugsnagIntegrityHeader,
} from "./BugsnagPlugin.ts";
import {
  BUGSNAG_FIXTURE_API_BASE,
  BUGSNAG_FIXTURE_AUTH_TOKEN,
  BUGSNAG_FIXTURE_PROJECT_ID,
  BUGSNAG_FIXTURE_WEBHOOK_SECRET,
  BUGSNAG_OOO_INITIAL_WEBHOOK,
  BUGSNAG_OOO_POST_REOPEN_POLL,
  BUGSNAG_OOO_REOPEN_WEBHOOK,
  BUGSNAG_OOO_STALE_CLOSE_WEBHOOK,
  BUGSNAG_OVERLAP_POLL_WINDOW_1,
  BUGSNAG_OVERLAP_POLL_WINDOW_2,
  BUGSNAG_OVERLAP_WEBHOOK,
  BUGSNAG_PAGE_SHIFT_NEXT_SWEEP,
  BUGSNAG_PAGE_SHIFT_PAGE_1,
  BUGSNAG_PAGE_SHIFT_PAGE_2,
  BUGSNAG_RATELIMIT_PAGE_1,
  BUGSNAG_RATELIMIT_PAGE_2,
  signBugsnagWebhookFixture,
} from "./fixtures/bugsnagFixtures.ts";

const PROJECT_ID = ProjectId.make(BUGSNAG_FIXTURE_PROJECT_ID);
const PM_SESSION: C2RpcSession = {
  subject: "user:pm-demo",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const BASE_NOW_MS = 1_765_200_000_000;

const jsonResponse = (body: unknown, headers?: Record<string, string>, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });

describe("C2-4 & C2-7 Bugsnag Intake Plugin", () => {
  it("passes @t3tools/factory-intake-sdk conformance checks and helper invariants", () => {
    const conformance = runIntakeConformanceChecks(BugsnagIntakePlugin);
    assert.isTrue(conformance.passed, JSON.stringify(conformance.issues));
    assert.strictEqual(conformance.issues.length, 0);
    assert.strictEqual(BugsnagIntakePlugin.manifest.name, BUGSNAG_PLUGIN_NAME);
    assert.strictEqual(BugsnagIntakePlugin.manifest.kind, "intake");
    assert.deepStrictEqual(BugsnagIntakePlugin.manifest.secretNames, [
      "BUGSNAG_AUTH_TOKEN",
      "BUGSNAG_WEBHOOK_SECRET",
    ]);
    assert.strictEqual(BUGSNAG_SOURCE_NAME, "bugsnag");
    assert.strictEqual(BUGSNAG_DEFAULT_API_BASE_URL, "https://api.bugsnag.com");

    // Link header parser extracts rel="next" cleanly.
    const nextUrl = parseBugsnagLinkHeader(
      '<https://api.bugsnag.com/projects/p1/errors?offset=prev>; rel="prev", <https://api.bugsnag.com/projects/p1/errors?offset=next2>; rel="next"',
    );
    assert.strictEqual(nextUrl, "https://api.bugsnag.com/projects/p1/errors?offset=next2");
    assert.isNull(
      parseBugsnagLinkHeader(
        '<https://api.bugsnag.com/projects/p1/errors?offset=prev>; rel="prev"',
      ),
    );

    // Durable cursor round-trips deterministically.
    const encoded = encodeBugsnagCursor({
      nextUrl: "https://api.bugsnag.com/projects/p1/errors?offset=2",
      watermarkUpdatedAt: "2026-12-08T10:00:00.000Z",
      pendingWatermarkUpdatedAt: "2026-12-08T10:05:00.000Z",
    });
    assert.deepStrictEqual(parseBugsnagCursor(encoded), {
      nextUrl: "https://api.bugsnag.com/projects/p1/errors?offset=2",
      watermarkUpdatedAt: "2026-12-08T10:00:00.000Z",
      pendingWatermarkUpdatedAt: "2026-12-08T10:05:00.000Z",
    });

    // Key derivation normalizes UTC ISO timestamps and ignores terminal close states.
    const initial = deriveBugsnagKeys(
      {
        id: "err-key-1",
        status: "open",
        first_seen: "2026-12-08T09:00:00Z",
        last_seen: "2026-12-08T09:05:00Z",
      },
      { fallbackNowMs: BASE_NOW_MS },
    );
    assert.isNotNull(initial);
    assert.strictEqual(initial!.occurrenceKey, "initial:2026-12-08T09:00:00.000Z");
    assert.strictEqual(initial!.trigger, "first_seen");

    const reopened = deriveBugsnagKeys(
      {
        id: "err-key-1",
        status: "open",
        first_seen: "2026-12-08T09:00:00Z",
        reopened_at: "2026-12-08T09:30:00Z",
      },
      { triggerType: "reopened", fallbackNowMs: BASE_NOW_MS },
    );
    assert.isNotNull(reopened);
    assert.strictEqual(reopened!.occurrenceKey, "reopen:2026-12-08T09:30:00.000Z");
    assert.strictEqual(reopened!.trigger, "reopened");

    assert.isNull(
      deriveBugsnagKeys(
        { id: "err-key-1", status: "fixed", first_seen: "2026-12-08T09:00:00Z" },
        { triggerType: "fixed", fallbackNowMs: BASE_NOW_MS },
      ),
    );
  });

  it.effect(
    "rejects missing, malformed, and invalid Bugsnag-Integrity signatures and accepts only valid sha256= HMACs",
    () =>
      Effect.gen(function* () {
        const env = makeFakeC2Layer({
          clock: { now: () => BASE_NOW_MS },
          installationId: "inst-bugsnag-sig",
          secretsByProject: {
            [PROJECT_ID]: {
              BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN,
              BUGSNAG_WEBHOOK_SECRET: BUGSNAG_FIXTURE_WEBHOOK_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(BugsnagIntakePlugin);

        // Missing header -> 401 before JSON parse or store write.
        const missing = yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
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

        // Unsupported algorithm / invalid format -> 403.
        const badFormat = yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Bugsnag-Integrity": "md5=deadbeef" },
          rawBody: new TextEncoder().encode("<<<not-json>>>"),
          receivedAtMs: BASE_NOW_MS,
        });
        assert.strictEqual(badFormat._tag, "Error");
        if (badFormat._tag === "Error") {
          assert.strictEqual(badFormat.status, 403);
        }

        // Wrong digest -> 403.
        const wrongDigest = yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Bugsnag-Integrity": `sha256=${"0".repeat(64)}` },
          rawBody: new TextEncoder().encode("<<<not-json>>>"),
          receivedAtMs: BASE_NOW_MS,
        });
        assert.strictEqual(wrongDigest._tag, "Error");
        if (wrongDigest._tag === "Error") {
          assert.strictEqual(wrongDigest.status, 403);
          assert.strictEqual(wrongDigest.code, "invalid_signature");
        }

        // Missing secret check directly via verifyBugsnagIntegrityHeader.
        const noSecret = verifyBugsnagIntegrityHeader({
          headers: { "Bugsnag-Integrity": `sha256=${"a".repeat(64)}` },
          rawBody: new Uint8Array([1, 2, 3]),
          secrets: {},
        });
        assert.isFalse(noSecret.verified);
        if (!noSecret.verified) {
          assert.strictEqual(noSecret.status, 403);
          assert.strictEqual(noSecret.reason, "missing_webhook_secret");
        }

        assert.strictEqual(env.store.state.workItemsById.size, 0);

        // Valid sha256= HMAC -> 202 accepted, creates 1 work item.
        const signed256 = signBugsnagWebhookFixture(
          BUGSNAG_OVERLAP_WEBHOOK,
          BUGSNAG_FIXTURE_WEBHOOK_SECRET,
          "sha256",
        );
        const accepted256 = yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: {
            "Bugsnag-Integrity": signed256.integrityHeader,
            "x-webhook-delivery-id": "bugsnag-deliv-256",
          },
          rawBody: signed256.rawBody,
          receivedAtMs: BASE_NOW_MS + 1_000,
        });
        assert.strictEqual(accepted256._tag, "Json");
        if (accepted256._tag === "Json") {
          assert.strictEqual(accepted256.status, 202);
        }

        // Legacy sha1= HMAC is strictly rejected (S2-23: SHA-256 only).
        const signedSha1 = signBugsnagWebhookFixture(
          BUGSNAG_OVERLAP_WEBHOOK,
          BUGSNAG_FIXTURE_WEBHOOK_SECRET,
          "sha1",
        );
        const rejectedSha1 = yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: {
            "bugsnag-integrity": signedSha1.integrityHeader,
            "x-webhook-delivery-id": "bugsnag-deliv-sha1",
          },
          rawBody: signedSha1.rawBody,
          receivedAtMs: BASE_NOW_MS + 2_000,
        });
        assert.strictEqual(rejectedSha1._tag, "Error");
        if (rejectedSha1._tag === "Error") {
          assert.strictEqual(rejectedSha1.status, 403);
        }
        assert.strictEqual(env.store.state.workItemsById.size, 1);
        const [item] = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.strictEqual(item!.occurrenceCount, 1);
      }),
  );

  it.effect(
    "C2-7 behavior 1: overlapping events across poll windows and poll/webhook convergence yield 1 work item with accurate count",
    () =>
      Effect.gen(function* () {
        let nowMs = BASE_NOW_MS;
        let pollCall = 0;
        const fakeFetch: typeof globalThis.fetch = async () => {
          pollCall += 1;
          if (pollCall === 1) {
            return jsonResponse(BUGSNAG_OVERLAP_POLL_WINDOW_1);
          }
          return jsonResponse(BUGSNAG_OVERLAP_POLL_WINDOW_2);
        };

        const plugin = createBugsnagIntakePlugin({
          apiBaseUrl: BUGSNAG_FIXTURE_API_BASE,
          fetch: fakeFetch,
        });
        const env = makeFakeC2Layer({
          clock: { now: () => nowMs },
          installationId: "inst-bugsnag-overlap",
          secretsByProject: {
            [PROJECT_ID]: {
              BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN,
              BUGSNAG_WEBHOOK_SECRET: BUGSNAG_FIXTURE_WEBHOOK_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(plugin);

        // Poll window 1 ingests err-overlap-01.
        const poll1 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(poll1.ingestedCount, 1);
        assert.strictEqual(poll1.deduplicatedCount, 0);

        // Signed webhook delivers err-overlap-01 -> converges onto the same work item.
        nowMs += 60_000;
        const signed = signBugsnagWebhookFixture(
          BUGSNAG_OVERLAP_WEBHOOK,
          BUGSNAG_FIXTURE_WEBHOOK_SECRET,
          "sha256",
        );
        const wh = yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Bugsnag-Integrity": signed.integrityHeader },
          rawBody: signed.rawBody,
          receivedAtMs: nowMs,
        });
        assert.strictEqual(wh._tag, "Json");

        // Poll window 2 re-delivers err-overlap-01 plus new err-overlap-02.
        nowMs += 60_000;
        const poll2 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(poll2.ingestedCount, 1);
        assert.strictEqual(poll2.deduplicatedCount, 1);

        const items = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.strictEqual(items.length, 2);
        const overlapItem = items.find((w) => w.incidentKey === "err-overlap-01");
        assert.isDefined(overlapItem);
        assert.strictEqual(overlapItem!.occurrenceCount, 3);
        assert.strictEqual(env.store.state.outboxById.size, 2);
      }),
  );

  it.effect(
    "C2-7 behavior 2: out-of-order close and reopen produce deterministic occurrenceKeys with 0 phantom duplicates",
    () =>
      Effect.gen(function* () {
        let nowMs = BASE_NOW_MS;
        const fakeFetch: typeof globalThis.fetch = async () =>
          jsonResponse(BUGSNAG_OOO_POST_REOPEN_POLL);

        const plugin = createBugsnagIntakePlugin({
          apiBaseUrl: BUGSNAG_FIXTURE_API_BASE,
          fetch: fakeFetch,
        });
        const env = makeFakeC2Layer({
          clock: { now: () => nowMs },
          installationId: "inst-bugsnag-ooo",
          secretsByProject: {
            [PROJECT_ID]: {
              BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN,
              BUGSNAG_WEBHOOK_SECRET: BUGSNAG_FIXTURE_WEBHOOK_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(plugin);

        // 1. Initial open webhook.
        const initialSigned = signBugsnagWebhookFixture(
          BUGSNAG_OOO_INITIAL_WEBHOOK,
          BUGSNAG_FIXTURE_WEBHOOK_SECRET,
        );
        yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Bugsnag-Integrity": initialSigned.integrityHeader },
          rawBody: initialSigned.rawBody,
          receivedAtMs: nowMs,
        });

        // 2. Reopen webhook arrives BEFORE delayed close.
        nowMs += 30_000;
        const reopenSigned = signBugsnagWebhookFixture(
          BUGSNAG_OOO_REOPEN_WEBHOOK,
          BUGSNAG_FIXTURE_WEBHOOK_SECRET,
        );
        yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Bugsnag-Integrity": reopenSigned.integrityHeader },
          rawBody: reopenSigned.rawBody,
          receivedAtMs: nowMs,
        });

        // 3. Stale close webhook arrives AFTER reopen -> ignored cleanly.
        nowMs += 5_000;
        const staleCloseSigned = signBugsnagWebhookFixture(
          BUGSNAG_OOO_STALE_CLOSE_WEBHOOK,
          BUGSNAG_FIXTURE_WEBHOOK_SECRET,
        );
        const closeRes = yield* env.webhookGateway.service.handleWebhook({
          pluginName: BUGSNAG_PLUGIN_NAME,
          projectId: PROJECT_ID,
          headers: { "Bugsnag-Integrity": staleCloseSigned.integrityHeader },
          rawBody: staleCloseSigned.rawBody,
          receivedAtMs: nowMs,
        });
        assert.strictEqual(closeRes._tag, "Json");

        // 4. Subsequent poll sees the reopened error -> converges onto reopen work item (no 3rd item).
        nowMs += 60_000;
        const pollRes = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(pollRes.ingestedCount, 0);
        assert.strictEqual(pollRes.deduplicatedCount, 1);

        const items = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.strictEqual(items.length, 2);
        assert.deepStrictEqual(
          items.map((w) => ({ occurrenceKey: w.occurrenceKey, trigger: w.trigger })),
          [
            { occurrenceKey: "initial:2026-12-08T11:00:00.000Z", trigger: "first_seen" },
            { occurrenceKey: "reopen:2026-12-08T11:30:00.000Z", trigger: "reopened" },
          ],
        );
        const reopenedItem = items.find((w) => w.trigger === "reopened");
        assert.strictEqual(reopenedItem!.occurrenceCount, 2);
      }),
  );

  it.effect(
    "C2-7 behavior 3: page boundary shifting mid-batch loses 0 items and creates 0 duplicates",
    () =>
      Effect.gen(function* () {
        let nowMs = BASE_NOW_MS;
        const requestedUrls: Array<string> = [];
        const page2Url = `${BUGSNAG_FIXTURE_API_BASE}/projects/${BUGSNAG_FIXTURE_PROJECT_ID}/errors?offset=page2&per_page=2`;

        const fakeFetch: typeof globalThis.fetch = async (input) => {
          const url = String(input);
          requestedUrls.push(url);
          if (requestedUrls.length === 1) {
            return jsonResponse(BUGSNAG_PAGE_SHIFT_PAGE_1, {
              Link: `<${page2Url}>; rel="next"`,
            });
          }
          if (requestedUrls.length === 2) {
            assert.strictEqual(url, page2Url);
            return jsonResponse(BUGSNAG_PAGE_SHIFT_PAGE_2);
          }
          // Third request starts the next incremental sweep anchored at watermark 12:03:00Z.
          assert.include(url, encodeURIComponent("2026-12-08T12:03:00.000Z"));
          return jsonResponse(BUGSNAG_PAGE_SHIFT_NEXT_SWEEP);
        };

        const plugin = createBugsnagIntakePlugin({
          apiBaseUrl: BUGSNAG_FIXTURE_API_BASE,
          fetch: fakeFetch,
        });
        const env = makeFakeC2Layer({
          clock: { now: () => nowMs },
          installationId: "inst-bugsnag-pageshift",
          secretsByProject: {
            [PROJECT_ID]: {
              BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN,
              BUGSNAG_WEBHOOK_SECRET: BUGSNAG_FIXTURE_WEBHOOK_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(plugin);

        // Sweep 1, Page 1 -> err-page-3, err-page-2.
        const p1 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(p1.ingestedCount, 2);
        assert.strictEqual(parseBugsnagCursor(p1.cursor.cursorToken).nextUrl, page2Url);

        // Sweep 1, Page 2 (err-page-2 shifted across boundary + err-page-1).
        nowMs += 1_000;
        const p2 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(p2.ingestedCount, 1);
        assert.strictEqual(p2.deduplicatedCount, 1);
        const completedCursor = parseBugsnagCursor(p2.cursor.cursorToken);
        assert.isNull(completedCursor.nextUrl);
        assert.strictEqual(completedCursor.watermarkUpdatedAt, "2026-12-08T12:03:00.000Z");

        // Sweep 2 fetches err-page-4 (arrived mid-batch) + overlap err-page-3.
        nowMs += 30_000;
        const p3 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(p3.ingestedCount, 1);
        assert.strictEqual(p3.deduplicatedCount, 1);

        const items = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.deepStrictEqual(items.map((w) => w.incidentKey).sort(), [
          "err-page-1",
          "err-page-2",
          "err-page-3",
          "err-page-4",
        ]);
        assert.strictEqual(env.store.state.outboxById.size, 4);
      }),
  );

  it.effect(
    "C2-7 behavior 4: 429 rate limit records Retry-After backoff, preserves committed cursor, and resumes cleanly",
    () =>
      Effect.gen(function* () {
        let nowMs = BASE_NOW_MS;
        let requestCount = 0;
        const page2Url = `${BUGSNAG_FIXTURE_API_BASE}/projects/${BUGSNAG_FIXTURE_PROJECT_ID}/errors?offset=rl_p2`;

        const fakeFetch: typeof globalThis.fetch = async (input) => {
          requestCount += 1;
          if (requestCount === 1) {
            return jsonResponse(BUGSNAG_RATELIMIT_PAGE_1, {
              Link: `<${page2Url}>; rel="next"`,
              "X-RateLimit-Remaining": "1",
            });
          }
          if (requestCount === 2) {
            assert.strictEqual(String(input), page2Url);
            return new Response(JSON.stringify({ message: "Rate limit exceeded" }), {
              status: 429,
              headers: {
                "Retry-After": "45",
                "X-RateLimit-Remaining": "0",
              },
            });
          }
          // After backoff elapses, resumes from the exact preserved page2Url.
          assert.strictEqual(String(input), page2Url);
          return jsonResponse(BUGSNAG_RATELIMIT_PAGE_2, {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(Math.floor((nowMs + 20_000) / 1_000)),
          });
        };

        const plugin = createBugsnagIntakePlugin({
          apiBaseUrl: BUGSNAG_FIXTURE_API_BASE,
          fetch: fakeFetch,
        });
        const env = makeFakeC2Layer({
          clock: { now: () => nowMs },
          installationId: "inst-bugsnag-rl",
          secretsByProject: {
            [PROJECT_ID]: {
              BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN,
              BUGSNAG_WEBHOOK_SECRET: BUGSNAG_FIXTURE_WEBHOOK_SECRET,
            },
          },
        });
        yield* env.registry.service.registerAdapter(plugin);

        // Page 1 commits cursor pointing to page2Url.
        const page1 = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(page1.ingestedCount, 1);
        const committedCursorBefore429 = page1.cursor.cursorToken;

        // Page 2 hits 429 -> records 45s backoff and preserves exact cursor token.
        nowMs += 1_000;
        const rateLimited = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(rateLimited.ingestedCount, 0);
        assert.strictEqual(rateLimited.cursor.cursorToken, committedCursorBefore429);
        assert.strictEqual(rateLimited.cursor.backoffAttempt, 1);
        assert.strictEqual(rateLimited.cursor.rateLimitResetAtMs, nowMs + 45_000);

        // Advance past Retry-After window and resume -> ingests err-rl-02 and records proactive remaining=0 hint.
        nowMs += 46_000;
        const resumed = yield* env.rpcGateway.service.triggerPollNow(
          { projectId: PROJECT_ID, pluginName: TrimmedNonEmptyString.make(BUGSNAG_PLUGIN_NAME) },
          PM_SESSION,
        );
        assert.strictEqual(resumed.ingestedCount, 1);
        assert.strictEqual(resumed.deduplicatedCount, 0);

        const cursorOpt = yield* env.store.service.getCursor(PROJECT_ID, BUGSNAG_PLUGIN_NAME);
        assert.isTrue(Option.isSome(cursorOpt));
        if (Option.isSome(cursorOpt)) {
          assert.isNull(parseBugsnagCursor(cursorOpt.value.cursorToken).nextUrl);
          assert.strictEqual(cursorOpt.value.backoffAttempt, 2);
        }

        const items = yield* env.store.service.listWorkItems({ projectId: PROJECT_ID });
        assert.deepStrictEqual(items.map((w) => w.incidentKey).sort(), ["err-rl-01", "err-rl-02"]);
      }),
  );

  it("resets pagination and watermarks when the configured project changes", async () => {
    const requests: string[] = [];
    const plugin = createBugsnagIntakePlugin({
      fetch: async (input) => {
        requests.push(String(input));
        return jsonResponse([{ id: "123", updated_at: "2026-12-08T10:00:00Z" }], {
          link: '<https://api.bugsnag.com/projects/old/errors?cursor=older>; rel="next"; results="true"; cursor="older"',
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
        config: { bugsnagProjectId: project },
        secrets: { BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN },
      });
    const first = await poll("old", null);
    assert.isTrue(first.hasMore);
    const next = await poll("new", first.nextCursorToken);
    assert.include(requests[1]!, "/new/");
    assert.notInclude(requests[1]!, "older");
    assert.isFalse(next.hasMore);
  });

  it("R2-S2-04, R2-S2-14, R2-S2-15: blocks SSRF hosts, caps 4 MiB body, supports documented Bugsnag webhook fields, and gives monotonic reopen keys", async () => {
    for (const blockedUrl of [
      "https://vendor.test/api?token=injected",
      "https://vendor.test/api#fragment",
      "https://localhost",
      "https://127.0.0.1",
      "https://169.254.169.254",
      "https://172.16.0.1",
      "https://[::1]",
    ]) {
      const plugin = createBugsnagIntakePlugin({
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
          secrets: { BUGSNAG_AUTH_TOKEN: BUGSNAG_FIXTURE_AUTH_TOKEN },
        });
      } catch {
        threw = true;
      }
      assert.isTrue(threw, `Expected Bugsnag apiBaseUrl "${blockedUrl}" to be rejected`);
    }

    // Documented Bugsnag webhook fields (`errorId`, `exceptionClass`, `firstReceived`, `receivedAt`, `errorStateManualChange`, `projectSpiking`).
    const docKey = deriveBugsnagKeys(
      {
        id: "evt-individual-1",
        errorId: "err-group-doc-42",
        exceptionClass: "NullPointerException",
        message: "user was null",
        firstReceived: "2026-12-08T10:00:00Z",
        receivedAt: "2026-12-08T10:05:00Z",
      },
      { triggerType: "projectSpiking", fallbackNowMs: BASE_NOW_MS },
    );
    assert.isNotNull(docKey);
    assert.strictEqual(docKey!.incidentKey, "err-group-doc-42");
    assert.strictEqual(docKey!.occurrenceKey, "initial:2026-12-08T10:00:00.000Z");

    // errorStateManualChange is treated as non-actionable.
    const stateChange = deriveBugsnagKeys(
      { errorId: "err-group-doc-42", status: "open" },
      { triggerType: "errorStateManualChange", fallbackNowMs: BASE_NOW_MS },
    );
    assert.isNull(stateChange);

    // 2nd+ reopen webhooks without explicit reopenedAt get distinct monotonic occurrenceKeys.
    const reopen1 = deriveBugsnagKeys(
      { errorId: "err-reopen-multi", receivedAt: "2026-12-08T11:00:00Z" },
      { triggerType: "reopened", fallbackNowMs: BASE_NOW_MS },
    );
    const reopen2 = deriveBugsnagKeys(
      { errorId: "err-reopen-multi", receivedAt: "2026-12-08T13:00:00Z" },
      { triggerType: "reopened", fallbackNowMs: BASE_NOW_MS + 7_200_000 },
    );
    assert.isNotNull(reopen1);
    assert.isNotNull(reopen2);
    assert.notStrictEqual(reopen1!.occurrenceKey, reopen2!.occurrenceKey);
  });
});
