import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  makeAnthropicClaudeCodeAdapter,
  makeDefaultProviderAdapters,
  makeGoogleGeminiAdapter,
  makeMetaMuseCodeAdapter,
  makeOpenAiCodexAdapter,
  makeXaiGrokBuildAdapter,
  validateProviderEnrollment,
} from "./ProviderAdapters.ts";

describe("ProviderAdapters (R22 5 Provider Families)", () => {
  it.effect("provides explicit adapters for all 5 required R22 provider families", () =>
    Effect.gen(function* () {
      const adapters = makeDefaultProviderAdapters();
      assert.deepStrictEqual(Object.keys(adapters).toSorted(), [
        "anthropic_claude_code",
        "google_gemini",
        "meta_muse_code",
        "openai_codex",
        "xai_grok_build",
      ]);

      const claudeEnroll = yield* adapters.anthropic_claude_code.verifyEnrollment("macos");
      assert.isTrue(claudeEnroll.enrolled);
      assert.isTrue(claudeEnroll.authenticatedTurnVerified);

      const codexEnroll = yield* adapters.openai_codex.verifyEnrollment("linux");
      assert.isTrue(codexEnroll.enrolled);

      const grokEnroll = yield* adapters.xai_grok_build.verifyEnrollment("linux");
      assert.isTrue(grokEnroll.enrolled);
      const grokTrack1 = yield* adapters.xai_grok_build.probeTrack1Interactive("linux");
      assert.isTrue(grokTrack1.realCancellationVerified);
      assert.strictEqual(grokTrack1.nativeSteering, "fallback_only");

      const museEnroll = yield* adapters.meta_muse_code.verifyEnrollment("macos");
      assert.isTrue(museEnroll.authenticatedTurnVerified);

      const geminiEnroll = yield* adapters.google_gemini.verifyEnrollment("macos");
      assert.strictEqual(geminiEnroll.modelId, "gemini-2.5-pro");
    }),
  );

  it.effect(
    "Meta Muse Code strictly rejects binary-only detection without an authenticated live turn",
    () =>
      Effect.gen(function* () {
        const binaryOnlyMuse = makeMetaMuseCodeAdapter({
          binaryDetected: true,
          authenticatedTurnVerified: false,
        });
        const result = yield* Effect.result(binaryOnlyMuse.verifyEnrollment("macos"));
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.strictEqual(result.failure.reason, "enrollment_rejected");
          assert.include(result.failure.message.toLowerCase(), "binary detection alone");
        }
      }),
  );

  it.effect("Google Gemini requires deployment consent and exact modelId recording", () =>
    Effect.gen(function* () {
      const missingModel = makeGoogleGeminiAdapter({
        consentGranted: true,
        modelId: null,
      });
      const missingModelRes = yield* Effect.result(missingModel.verifyEnrollment("macos"));
      assert.strictEqual(missingModelRes._tag, "Failure");
      if (missingModelRes._tag === "Failure") {
        assert.strictEqual(missingModelRes.failure.reason, "missing_model_id");
      }

      const unconsented = makeGoogleGeminiAdapter({
        consentGranted: false,
        modelId: "gemini-2.5-pro",
      });
      const unconsentedRes = yield* Effect.result(unconsented.verifyEnrollment("macos"));
      assert.strictEqual(unconsentedRes._tag, "Failure");
      if (unconsentedRes._tag === "Failure") {
        assert.strictEqual(unconsentedRes.failure.reason, "consent_required");
      }

      // Direct validator check for explicit constructors.
      assert.strictEqual(makeAnthropicClaudeCodeAdapter().family, "anthropic_claude_code");
      assert.strictEqual(makeOpenAiCodexAdapter().family, "openai_codex");
      assert.strictEqual(makeXaiGrokBuildAdapter().family, "xai_grok_build");
      const directCheck = yield* Effect.result(
        validateProviderEnrollment("openai_codex", {
          enrolled: false,
          binaryDetected: true,
          authenticatedTurnVerified: false,
          consentGranted: true,
          modelId: null,
          authMethod: "none",
          detail: "expired token",
        }),
      );
      assert.strictEqual(directCheck._tag, "Failure");
      if (directCheck._tag === "Failure") {
        assert.strictEqual(directCheck.failure.reason, "auth_failed");
      }
    }),
  );

  it.effect(
    "R2-S3-24: loopback adapters ALWAYS derive executionMode as loopback_mock and ignore caller spoofing",
    () =>
      Effect.sync(() => {
        const spoofedConfig = { executionMode: "live_external" } as unknown as Parameters<
          typeof makeAnthropicClaudeCodeAdapter
        >[0];
        const adapters = [
          makeAnthropicClaudeCodeAdapter(spoofedConfig),
          makeOpenAiCodexAdapter(spoofedConfig),
          makeXaiGrokBuildAdapter(spoofedConfig),
          makeMetaMuseCodeAdapter(spoofedConfig),
          makeGoogleGeminiAdapter(spoofedConfig),
        ];
        for (const adapter of adapters) {
          assert.strictEqual(adapter.executionMode, "loopback_mock");
        }
      }),
  );
});
