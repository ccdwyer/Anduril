import { assert, describe, it } from "@effect/vitest";
import { defineIntakePlugin, type IntakeWebhookRequest } from "@t3tools/factory-intake-sdk";
import * as Effect from "effect/Effect";

import {
  SignatureVerifier,
  computeHmacSha256,
  computeTimestampedHmacSha256,
  constantTimeEqualUtf8,
  layer,
  lookupHeaderCaseInsensitive,
  verifyWebhookSignature,
} from "./SignatureVerifier.ts";

const SECRET = "whsec_c2_sig_verifier";
const RAW_BODY = new TextEncoder().encode('{"event":"crash","id":"123"}');
const NOW_MS = 1_700_000_000_000;

const makeHmacAdapter = (withTimestamp = false) =>
  defineIntakePlugin({
    manifest: {
      name: "factory.intake.hmac-test",
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.webhook"],
      secretNames: ["HOOK_SECRET"],
      configSchema: {},
    },
    keyDerivation: {
      incidentKeyField: "id",
      incidentKeyRule: "ID",
      occurrenceKeyRule: "v1",
      triggerRules: { first_seen: "first", reopened: "reopen", manual: "manual" },
    },
    signatureScheme: {
      kind: "hmac_sha256_header",
      headerName: "X-Vendor-Signature",
      secretName: "HOOK_SECRET",
      prefix: "sha256=",
      encoding: "hex",
      ...(withTimestamp ? { timestampHeaderName: "X-Vendor-Timestamp", maxAgeSeconds: 60 } : {}),
    },
    parseWebhook: () => [],
  });

const makeRequest = (
  headers: Readonly<Record<string, string | undefined>>,
  secrets: Readonly<Record<string, string>> = { HOOK_SECRET: SECRET },
  rawBody: Uint8Array = RAW_BODY,
): IntakeWebhookRequest => ({
  projectId: "project-alpha",
  installationId: "inst-1",
  headers,
  rawBody,
  receivedAtMs: NOW_MS,
  config: {},
  secrets,
});

describe("C2-6 SignatureVerifier", () => {
  it.effect("rejects ambiguous headers and blank signing keys even with a matching MAC", () =>
    Effect.gen(function* () {
      for (const secret of [SECRET, "   "]) {
        const result = yield* verifyWebhookSignature({
          adapter: makeHmacAdapter(),
          request: makeRequest(
            {
              "X-Vendor-Signature": `sha256=${computeHmacSha256(RAW_BODY, secret)}`,
              ...(secret === SECRET ? { "x-vendor-signature": "conflict" } : {}),
            },
            { HOOK_SECRET: secret },
          ),
        });
        assert.isFalse(result.verified);
      }
    }),
  );

  it("provides constant-time comparison and case-insensitive header lookup", () => {
    assert.isTrue(constantTimeEqualUtf8("abc123", "abc123"));
    assert.isFalse(constantTimeEqualUtf8("abc123", "abc124"));
    assert.isFalse(constantTimeEqualUtf8("short", "longer-string"));
    assert.strictEqual(
      lookupHeaderCaseInsensitive({ "X-Custom-Sig": "val" }, "x-custom-sig"),
      "val",
    );
  });

  it.effect(
    "verifies valid HMAC-SHA256 signatures and rejects missing headers, bad signatures, and stale timestamps",
    () =>
      Effect.gen(function* () {
        const verifier = yield* SignatureVerifier;
        const adapter = makeHmacAdapter(true);
        const freshTsSeconds = String(Math.floor(NOW_MS / 1_000) - 10);
        const validSig = `sha256=${computeTimestampedHmacSha256(freshTsSeconds, RAW_BODY, SECRET, "hex")}`;

        // 1. Valid signature + fresh timestamp -> verified.
        const ok = yield* verifier.verify({
          adapter,
          request: makeRequest({
            "x-vendor-signature": validSig,
            "x-vendor-timestamp": freshTsSeconds,
          }),
        });
        assert.isTrue(ok.verified);

        // 2. Missing signature header -> 401 missing_signature.
        const missing = yield* verifier.verify({
          adapter,
          request: makeRequest({ "x-vendor-timestamp": freshTsSeconds }),
        });
        assert.isFalse(missing.verified);
        if (!missing.verified) {
          assert.strictEqual(missing.status, 401);
          assert.strictEqual(missing.code, "missing_signature");
        }

        // 3. Stale timestamp outside 60s replay window -> 403 stale_timestamp.
        const staleTs = String(Math.floor(NOW_MS / 1_000) - 600);
        const stale = yield* verifier.verify({
          adapter,
          request: makeRequest({
            "x-vendor-signature": validSig,
            "x-vendor-timestamp": staleTs,
          }),
        });
        assert.isFalse(stale.verified);
        if (!stale.verified) {
          assert.strictEqual(stale.status, 403);
          assert.strictEqual(stale.code, "stale_timestamp");
        }

        // 4. Tampered raw bytes / bad signature -> 403 invalid_signature.
        const badSig = yield* verifier.verify({
          adapter,
          request: makeRequest(
            {
              "x-vendor-signature": validSig,
              "x-vendor-timestamp": freshTsSeconds,
            },
            { HOOK_SECRET: SECRET },
            new TextEncoder().encode('{"event":"crash","id":"999"}'),
          ),
        });
        assert.isFalse(badSig.verified);
        if (!badSig.verified) {
          assert.strictEqual(badSig.status, 403);
          assert.strictEqual(badSig.code, "invalid_signature");
        }
      }).pipe(Effect.provide(layer)),
  );

  it.effect("supports custom_verifier callbacks and rejects signatureScheme kind none", () =>
    Effect.gen(function* () {
      const customAdapter = defineIntakePlugin({
        manifest: {
          name: "factory.intake.custom-sig",
          version: "1.0.0",
          kind: "intake",
          capabilities: ["intake.webhook"],
          secretNames: ["CUSTOM_SECRET"],
          configSchema: {},
        },
        keyDerivation: {
          incidentKeyField: "id",
          incidentKeyRule: "ID",
          occurrenceKeyRule: "v1",
          triggerRules: { first_seen: "first", reopened: "reopen", manual: "manual" },
        },
        signatureScheme: {
          kind: "custom_verifier",
          secretName: "CUSTOM_SECRET",
          description: "Custom signed header verifier",
        },
        verifyWebhook: (req) => {
          const expected = `v1:${computeHmacSha256(req.rawBody, req.secrets.CUSTOM_SECRET ?? "", "base64")}`;
          const provided = lookupHeaderCaseInsensitive(req.headers, "x-custom-hmac") ?? "";
          return constantTimeEqualUtf8(provided, expected)
            ? { verified: true }
            : { verified: false, status: 403, reason: "custom_mismatch" };
        },
        parseWebhook: () => [],
      });

      const validCustom = `v1:${computeHmacSha256(RAW_BODY, SECRET, "base64")}`;
      const okCustom = yield* verifyWebhookSignature({
        adapter: customAdapter,
        request: makeRequest({ "x-custom-hmac": validCustom }, { CUSTOM_SECRET: SECRET }),
      });
      assert.isTrue(okCustom.verified);

      const badCustom = yield* verifyWebhookSignature({
        adapter: customAdapter,
        request: makeRequest({ "x-custom-hmac": "v1:wrong" }, { CUSTOM_SECRET: SECRET }),
      });
      assert.isFalse(badCustom.verified);
      if (!badCustom.verified) {
        assert.strictEqual(badCustom.status, 403);
        assert.strictEqual(badCustom.code, "custom_mismatch");
      }

      // Scheme kind: "none" is always refused for webhooks.
      const noneAdapter = defineIntakePlugin({
        manifest: {
          name: "factory.intake.none",
          version: "1.0.0",
          kind: "intake",
          capabilities: ["intake.poll"],
          secretNames: [],
          configSchema: {},
        },
        keyDerivation: {
          incidentKeyField: "id",
          incidentKeyRule: "ID",
          occurrenceKeyRule: "v1",
          triggerRules: { first_seen: "first", reopened: "reopen", manual: "manual" },
        },
        signatureScheme: { kind: "none", reason: "Poll only" },
        poll: () => ({ events: [], nextCursorToken: null, hasMore: false }),
      });
      const noneRejected = yield* verifyWebhookSignature({
        adapter: noneAdapter,
        request: makeRequest({}),
      });
      assert.isFalse(noneRejected.verified);
      if (!noneRejected.verified) {
        assert.strictEqual(noneRejected.status, 403);
        assert.strictEqual(noneRejected.code, "unsigned_webhook_forbidden");
      }
    }),
  );
});
