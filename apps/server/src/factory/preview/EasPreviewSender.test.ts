import { assert, it } from "@effect/vitest";
import { FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { makeFakeOutboundSenderRegistry } from "../verification/fakes/FakeVerificationPorts.ts";
import { OutboundSenderRegistryPort } from "../steering/OutboundSenderRegistryPort.ts";
import {
  computeEasReadbackKey,
  DEFAULT_EAS_PREVIEW_TTL_MS,
  EAS_SUBMIT_EFFECT_TYPE,
  EAS_UPDATE_EFFECT_TYPE,
  EasRemoteRefPayload,
  makeLoopbackEasTransport,
  registerEasPreviewSenders,
  sanitizeEasPreviewUrl,
} from "./EasPreviewSender.ts";

const decodeRemoteRef = Schema.decodeSync(Schema.fromJsonString(EasRemoteRefPayload));

it("computes deterministic factory-effect-<24-hex> readbackKey", () => {
  const k1 = computeEasReadbackKey("build.eas_submit:req:1:head-abc:build-1");
  const k2 = computeEasReadbackKey("build.eas_submit:req:1:head-abc:build-1");
  const k3 = computeEasReadbackKey("build.eas_submit:req:1:head-def:build-1");
  assert.strictEqual(k1, k2);
  assert.notStrictEqual(k1, k3);
  assert.match(k1, /^factory-effect-[a-f0-9]{24}$/);
  assert.isAbove(DEFAULT_EAS_PREVIEW_TTL_MS, 0);
});

it.effect(
  "registers non-idempotent EAS handlers with readback recovery and zero duplicate sends",
  () =>
    Effect.gen(function* () {
      const registry = yield* OutboundSenderRegistryPort;
      const eas = makeLoopbackEasTransport({
        nowMs: () => 1_700_000_000_000,
        defaultTtlMs: 3_600_000,
      });

      yield* registerEasPreviewSenders(eas.transport);

      assert.deepStrictEqual(registry.sender.capabilities(EAS_SUBMIT_EFFECT_TYPE), {
        idempotent: false,
        readback: true,
      });
      assert.deepStrictEqual(registry.sender.capabilities(EAS_UPDATE_EFFECT_TYPE), {
        idempotent: false,
        readback: true,
      });

      const effectKey = SteeringEffectKey.make("build.eas_submit:req:1:deadbeef:build-99");
      const readbackKey = computeEasReadbackKey(effectKey);
      const effect = {
        effectKey,
        effectType: EAS_SUBMIT_EFFECT_TYPE,
        requestId: FactoryRequestId.make("req:1"),
        stepId: FactoryStepId.make("step:ios-preview"),
        payload: JSON.stringify({
          requestId: "req:1",
          runId: "run:1",
          stepId: "step:ios-preview",
          testedHead: "deadbeef0001",
          buildId: "build-99",
          runtimeVersion: "1.0.0",
          nativeFingerprint: "fp-native-1",
          verifiedOnBinaryId: "sim-binary-001",
        }),
      };

      // Simulate timeout AFTER EAS accepted the submission.
      eas.setFailureMode("timeout_after_accept");
      const failedSend = yield* Effect.exit(registry.sender.send(effect));
      assert.isTrue(Exit.isFailure(failedSend));
      assert.strictEqual(eas.submissionCount(readbackKey), 1);

      // Readback locates the exact submission by deterministic readbackKey without re-submitting.
      const rb = yield* registry.sender.readback(effect);
      assert.strictEqual(rb._tag, "Sent");
      if (rb._tag !== "Sent") return;
      assert.strictEqual(eas.submissionCount(readbackKey), 1);

      const parsed = decodeRemoteRef(rb.remoteRef);
      assert.strictEqual(parsed.kind, "ios_device_build");
      assert.strictEqual(parsed.readbackKey, readbackKey);
      assert.isDefined(parsed.installableBinaryId);
      assert.notStrictEqual(parsed.installableBinaryId, "sim-binary-001");
      assert.strictEqual(parsed.expiresAtMs, 1_700_003_600_000);
      assert.strictEqual(parsed.provenance, "eas_device_build");
      assert.strictEqual(parsed.deviceInstallVerified, false);

      const accepted = eas.recordsByReadbackKey().get(readbackKey);
      if (!accepted) throw new Error("Expected an accepted build");
      for (const patch of [
        { readbackKey: computeEasReadbackKey("different-effect") },
        { kind: "eas_compatible_update" },
        { provenance: "ios_simulator_build" },
        { runtimeVersion: "2.0.0" },
        { installableBinaryId: "sim-binary-001" },
        { installableBinaryId: "another-device-build" },
        { previewUrl: "https://expo.dev/projects/demo/builds/wrong" },
      ] as const) {
        const record = { ...accepted, ...patch };
        const { submitHandler } = yield* registerEasPreviewSenders({
          ...eas.transport,
          submitBuild: () => Effect.succeed({ _tag: "Confirmed", record }),
          lookupByReadbackKey: () => Effect.succeed({ _tag: "Found", record }),
        });
        assert.deepStrictEqual(yield* submitHandler.readback(effect), { _tag: "Unknown" });
        const mismatch = yield* Effect.flip(submitHandler.send(effect));
        assert.strictEqual(mismatch.operation, "preview.eas.receipt_mismatch");
      }
      assert.strictEqual(eas.submissionCount(readbackKey), 1);
    }).pipe(Effect.provideService(OutboundSenderRegistryPort, makeFakeOutboundSenderRegistry())),
);

it.effect(
  "sanitizes EAS preview URLs by stripping credentials and sensitive password/token params",
  () =>
    Effect.gen(function* () {
      const clean = yield* sanitizeEasPreviewUrl(
        "https://user:cleartext@expo.dev/accounts/org/projects/app/builds/1?install=internal&password=secret&token=tok&signature=123#secret",
      );
      assert.strictEqual(
        clean,
        "https://expo.dev/accounts/org/projects/app/builds/1?install=internal",
      );
      assert.notInclude(clean, "cleartext");
      assert.notInclude(clean, "secret");
      assert.notInclude(clean, "tok");

      for (const url of ["http://expo.dev/builds/1", "https://expo.dev.example.com/?secret=test"]) {
        const error = yield* Effect.flip(sanitizeEasPreviewUrl(url));
        assert.strictEqual(error.operation, "preview.eas.invalid_url");
        assert.notInclude(String(error.cause), url);
      }
      const invalid = yield* Effect.flip(sanitizeEasPreviewUrl("file:///etc/passwd"));
      assert.strictEqual(invalid.operation, "preview.eas.invalid_url");
    }),
);
