import { assert, describe, it } from "@effect/vitest";
import type { IntakeNormalizedEvent } from "@t3tools/factory-intake-sdk";
import * as Effect from "effect/Effect";

import {
  PayloadRedactor,
  computePayloadDigestSha256,
  layer,
  redactNormalizedEvent,
  redactPayload,
} from "./PayloadRedactor.ts";

describe("C2-8 PayloadRedactor", () => {
  it("removes long secret tails, truncated private keys and unsafe source links", () => {
    const input = {
      summary: `GET /?token=${"a".repeat(650)}hidden-tail\nPASSWORD=${"b".repeat(600)}hidden-tail\n-----BEGIN PRIVATE KEY-----\nhidden-material`,
      sourceRecordUrl: "https://example.test/issues/7#access_token=hidden",
      vendorEventId: null,
      rawPayload: {},
    };
    const result = redactPayload(input);
    assert.notInclude(result.redactedSummary, "hidden");
    assert.strictEqual(result.sourceRecordUrl, "https://example.test/issues/7");
    for (const sourceRecordUrl of [
      "javascript:alert(1)",
      "https://user:password@example.test",
      "//example.test",
    ]) {
      assert.isNull(redactPayload({ ...input, sourceRecordUrl }).sourceRecordUrl);
    }
  });

  it("redacts emails, vendor/API/bearer tokens, auth headers, cookies, query secrets, and IPv4/IPv6 addresses", () => {
    const summary = [
      "User alice.smith@example.com failed checkout from 192.168.10.42 and 2001:db8:85a3::8a2e:370:7334",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload.sig",
      "Cookie: session_id=abc123def456; theme=dark",
      "GitHub ghp_1234567890abcdefghij1234567890abcd",
      "Expo expo_live_token_9876543210abcdef",
      "AWS AKIAIOSFODNN7EXAMPLE AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "Stripe sk_live_51Nx999999999999999999",
      "Sentry sntrys_eyJpYXQiOjE3MDAwMDAwMDAsInVybCI6Imh0dHBzOi8vc2VudHJ5LmlvIn0_secretvalue",
      "Bugsnag BUGSNAG_AUTH_TOKEN=bgs_secret_9876543210abcdef",
      "URL https://user:supersecret@api.vendor.test/v1/events?api_key=live_key_123&token=tok_999&safe=ok",
    ].join("\n");

    const result = redactPayload({
      summary,
      sourceRecordUrl:
        "https://sentry.io/organizations/acme/issues/42/?sentry_key=abc123secret&project=9",
      vendorEventId: " evt-99 ",
      rawPayload: {
        user: { email: "bob@company.org", ip_address: "10.0.0.55" },
        headers: {
          Authorization: "Bearer super_secret_header_token",
          Cookie: "sid=secret_cookie_val",
        },
        sentryDsn: "https://deadbeef1234@o123.ingest.sentry.io/456",
      },
    });

    // None of the sensitive values may survive in redactedSummary or sourceRecordUrl.
    const forbiddenSubstrings = [
      "alice.smith@example.com",
      "192.168.10.42",
      "2001:db8:85a3::8a2e:370:7334",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "abc123def456",
      "ghp_1234567890abcdefghij1234567890abcd",
      "expo_live_token_9876543210abcdef",
      "AKIAIOSFODNN7EXAMPLE",
      "wJalrXUtnFEMI",
      "sk_live_51Nx999999999999999999",
      "sntrys_eyJpYXQiOjE3MDAwMDAwMDAsInVybCI6Imh0dHBzOi8vc2VudHJ5LmlvIn0_secretvalue",
      "bgs_secret_9876543210abcdef",
      "supersecret",
      "live_key_123",
      "tok_999",
      "bob@company.org",
      "secret_cookie_val",
      "deadbeef1234",
    ];
    for (const secret of forbiddenSubstrings) {
      assert.isFalse(
        result.redactedSummary.includes(secret),
        `Expected redactedSummary not to contain "${secret}"`,
      );
    }

    assert.isNotNull(result.sourceRecordUrl);
    assert.isFalse(result.sourceRecordUrl!.includes("abc123secret"));
    assert.isTrue(result.sourceRecordUrl!.includes("project=9"));
    assert.isTrue(result.redactedSummary.includes("safe=ok"));

    // ExternalPayloadRef contains deterministic SHA-256 digest, redacted count, and trimmed vendorEventId.
    assert.match(result.externalPayloadRef.digestSha256, /^[a-f0-9]{64}$/);
    assert.isAbove(result.externalPayloadRef.redactedFieldCount, 10);
    assert.strictEqual(result.externalPayloadRef.vendorEventId, "evt-99");
    assert.include(result.redactedCategories, "email");
    assert.include(result.redactedCategories, "ip_address");
    assert.include(result.redactedCategories, "authorization_header");
    assert.include(result.redactedCategories, "cookie");
    assert.include(result.redactedCategories, "query_secret");
    assert.include(result.redactedCategories, "api_token");
  });

  it("truncates oversized stack frames and clamps summaries to 2048 characters", () => {
    const longFrame = `    at handleRequest (/app/src/${"very_long_segment/".repeat(25)}handler.ts:42:13)`;
    const frames = Array.from({ length: 15 }, (_, idx) =>
      idx === 0 ? longFrame : `    at frame${idx} (/app/src/mod${idx}.ts:${idx + 1}:1)`,
    );
    const summary = `TypeError: Cannot read properties of undefined\n${frames.join("\n")}`;

    const result = redactPayload({
      summary,
      sourceRecordUrl: null,
      vendorEventId: null,
      rawPayload: {
        stacktrace: Array.from({ length: 20 }, (_, i) => ({ fn: `fn_${i}`, line: i })),
      },
      options: { maxStackFrames: 5, maxStackFrameChars: 100 },
    });

    assert.isTrue(result.redactedSummary.includes("[REDACTED_FRAME_TRUNCATED]"));
    assert.isTrue(result.redactedSummary.includes("[... 10 stack frames omitted ...]"));
    assert.isAtMost(result.redactedSummary.length, 2_048);
    assert.include(result.redactedCategories, "oversized_stack_frame");
    assert.isAbove(result.externalPayloadRef.redactedFieldCount, 20);
  });

  it("produces deterministic canonical SHA-256 digests regardless of object key order", () => {
    const digestA = computePayloadDigestSha256({ b: 2, a: { z: true, m: "hello" } });
    const digestB = computePayloadDigestSha256({ a: { m: "hello", z: true }, b: 2 });
    assert.strictEqual(digestA, digestB);
    assert.match(digestA, /^[a-f0-9]{64}$/);
  });

  it.effect("redacts normalized SDK events via PayloadRedactor Effect service", () =>
    Effect.gen(function* () {
      const redactor = yield* PayloadRedactor;
      const event: IntakeNormalizedEvent = {
        source: "sentry",
        incidentKey: "ISSUE-7",
        occurrenceKey: "initial:2026-12-08T00:00:00Z",
        trigger: "first_seen",
        summary: "Crash for user dev@t3.dev at 127.0.0.1",
        sourceRecordUrl: "https://sentry.io/issues/7?token=secret123",
        severity: "high",
        observedAtMs: 1_700_000_000_000,
        vendorEventId: "evt-7",
        rawPayload: { extra: { ip: "127.0.0.1" } },
      };

      const viaService = redactor.redactEvent(event);
      const viaHelper = redactNormalizedEvent(event);

      assert.deepStrictEqual(viaService, viaHelper);
      assert.isFalse(viaService.redactedSummary.includes("dev@t3.dev"));
      assert.isFalse(viaService.redactedSummary.includes("127.0.0.1"));
      assert.isFalse(viaService.sourceRecordUrl!.includes("secret123"));
      assert.isAbove(viaService.externalPayloadRef.redactedFieldCount, 0);
    }).pipe(Effect.provide(layer)),
  );

  it("R2-S2-09: redacts 40 KB adversarial dotted input in linear time (< 50 ms)", () => {
    const adversarial = "a.".repeat(20_000);
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- R2-S2-09 ReDoS regression timing bound (< 50 ms on 40 KB input)
    const t0 = performance.now();
    const res = redactPayload({
      summary: `${adversarial} alice@example.com`,
      sourceRecordUrl: null,
      vendorEventId: null,
      rawPayload: { blob: adversarial },
    });
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- R2-S2-09 ReDoS regression timing bound (< 50 ms on 40 KB input)
    const elapsedMs = performance.now() - t0;
    assert.isBelow(
      elapsedMs,
      50,
      `Expected 40 KB adversarial redaction to complete in < 50 ms (took ${elapsedMs.toFixed(1)} ms)`,
    );
    assert.isFalse(res.redactedSummary.includes("alice@example.com"));
  });

  it("R2-S2-09: redacts 160 KB adversarial JWT and PEM-BEGIN inputs in linear time (< 50 ms)", () => {
    const jwtAdversarial = "eyJ-".repeat(40_000);
    const pemAdversarial = "-----BEGIN PRIVATE KEY-----".repeat(6_000);
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- R2-S2-09 linear JWT/PEM redaction timing bound
    const t0 = performance.now();
    const jwtRes = redactPayload({
      summary: `${jwtAdversarial} eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`,
      sourceRecordUrl: null,
      vendorEventId: null,
      rawPayload: { jwt: jwtAdversarial },
    });
    const pemRes = redactPayload({
      summary: pemAdversarial,
      sourceRecordUrl: null,
      vendorEventId: null,
      rawPayload: { pem: pemAdversarial },
    });
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- R2-S2-09 linear JWT/PEM redaction timing bound
    const elapsedMs = performance.now() - t0;
    assert.isBelow(
      elapsedMs,
      50,
      `Expected 160 KB JWT/PEM adversarial redaction in < 50 ms (took ${elapsedMs.toFixed(1)} ms)`,
    );
    assert.isFalse(jwtRes.redactedSummary.includes("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"));
    assert.include(jwtRes.redactedCategories, "api_token");
    assert.isFalse(pemRes.redactedSummary.includes("-----BEGIN PRIVATE KEY-----"));
    assert.include(pemRes.redactedCategories, "private_key");
  });
});
