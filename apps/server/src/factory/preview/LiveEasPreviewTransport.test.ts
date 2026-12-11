import { assert, it } from "@effect/vitest";
import {
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  SteeringEffectKey,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeFakeOutboundSenderRegistry } from "../b2/fakes/FakeB2Ports.ts";
import { OutboundSenderRegistryPort } from "../b2/ports/OutboundSenderRegistryPort.ts";
import {
  computeEasReadbackKey,
  EAS_SUBMIT_EFFECT_TYPE,
  EAS_UPDATE_EFFECT_TYPE,
  EasRemoteRefPayload,
  registerEasPreviewSenders,
  type EasEffectPayload,
} from "./EasPreviewSender.ts";
import {
  makeLiveEasPreviewTransport,
  redactSensitivePreviewText,
  type EasCliExecInput,
  type EasCliRunner,
} from "./LiveEasPreviewTransport.ts";

const decodeRemoteRef = Schema.decodeSync(Schema.fromJsonString(EasRemoteRefPayload));

const TEST_PROJECT_ID = "11111111-2222-3333-4444-555555555555";
const TEST_SHA = "abcdef1234567890abcdef1234567890abcdef12";

const makePayload = (overrides?: Partial<EasEffectPayload>): EasEffectPayload => ({
  requestId: FactoryRequestId.make("req:eas-live-1"),
  runId: FactoryRunId.make("run:eas-live-1"),
  stepId: FactoryStepId.make("step:eas-preview"),
  testedHead: TrimmedNonEmptyString.make(TEST_SHA),
  buildId: TrimmedNonEmptyString.make("ios-sim-build:11223344556677889900aabb"),
  runtimeVersion: TrimmedNonEmptyString.make("1.4.0"),
  nativeFingerprint: TrimmedNonEmptyString.make("fp-native-v1"),
  verifiedOnBinaryId: TrimmedNonEmptyString.make("ios-sim-build:11223344556677889900aabb"),
  profile: TrimmedNonEmptyString.make("factory-preview"),
  channel: TrimmedNonEmptyString.make("preview"),
  ...overrides,
});

it.effect(
  "performs pre-publish idempotent readback before submitting EAS build/update and enforces strict device provenance (deviceInstallVerified: false)",
  () => {
    const cliCalls: Array<EasCliExecInput> = [];
    const existingBuilds: Array<Record<string, unknown>> = [];
    const existingUpdates: Array<Record<string, unknown>> = [];

    const cliRunner: EasCliRunner = async (input) => {
      cliCalls.push(input);
      const subcommand = input.args[0];
      if (subcommand === "build:list") {
        return { exitCode: 0, stdout: JSON.stringify(existingBuilds), stderr: "" };
      }
      if (subcommand === "build") {
        const msgIdx = input.args.indexOf("--message");
        const msg = msgIdx >= 0 ? (input.args[msgIdx + 1] ?? "") : "";
        const created = {
          id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          platform: "IOS",
          status: "NEW",
          runtimeVersion: "1.4.0",
          message: msg,
          project: { slug: "demo-app", ownerAccount: { name: "acme-org" } },
        };
        existingBuilds.push(created);
        return { exitCode: 0, stdout: JSON.stringify([created]), stderr: "" };
      }
      if (subcommand === "update:list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ currentPage: existingUpdates }),
          stderr: "",
        };
      }
      if (subcommand === "update") {
        const msgIdx = input.args.indexOf("--message");
        const msg = msgIdx >= 0 ? (input.args[msgIdx + 1] ?? "") : "";
        const created = {
          id: "99999999-8888-7777-6666-555555555555",
          group: "12345678-1234-1234-1234-1234567890ab",
          platform: "ios",
          platforms: "ios",
          runtimeVersion: "1.4.0",
          message: `"${msg}" (1 minute ago by bot)`,
        };
        existingUpdates.push(created);
        return { exitCode: 0, stdout: JSON.stringify([created]), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected command ${subcommand}` };
    };

    const transport = makeLiveEasPreviewTransport({
      projectDir: "/workspace/demo-expo-app",
      easProjectId: TEST_PROJECT_ID,
      ownerAccount: "acme-org",
      projectSlug: "demo-app",
      platform: "ios",
      defaultProfile: "factory-preview",
      defaultChannel: "preview",
      targetDeviceRuntimeVersion: "1.4.0",
      approvedBinaryId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      expoToken: "expo-secret-token-xyz",
      cliRunner,
      nowMs: () => 1_700_000_000_000,
      defaultTtlMs: 3_600_000,
    });

    return Effect.gen(function* () {
      const buildEffectKey = "build.eas_submit:req:eas-live-1:abcdef:build-1";
      const buildReadbackKey = computeEasReadbackKey(buildEffectKey);
      const payload = makePayload();

      // First submitBuild checks build:list (NotSent) then runs eas build once.
      const build1 = yield* transport.submitBuild({
        effectKey: buildEffectKey,
        readbackKey: buildReadbackKey,
        payload,
      });
      assert.strictEqual(build1._tag, "Confirmed");
      if (build1._tag !== "Confirmed") return;
      assert.strictEqual(build1.record.provenance, "eas_device_build");
      assert.strictEqual(build1.record.deviceInstallVerified, false);
      assert.strictEqual(build1.record.installableBinaryId, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
      assert.notStrictEqual(build1.record.installableBinaryId, payload.verifiedOnBinaryId);
      assert.include(
        build1.record.previewUrl,
        "https://expo.dev/accounts/acme-org/projects/demo-app/builds/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      );

      // Second submitBuild with same readbackKey finds existing build via build:list and NEVER runs `eas build` again!
      const build2 = yield* transport.submitBuild({
        effectKey: buildEffectKey,
        readbackKey: buildReadbackKey,
        payload,
      });
      assert.deepStrictEqual(build2, build1);
      const buildExecs = cliCalls.filter((c) => c.args[0] === "build");
      assert.strictEqual(buildExecs.length, 1);

      // Publish OTA update with matching runtimeVersion ("1.4.0").
      const updateEffectKey = "preview.eas_update:req:eas-live-1:abcdef:build-1";
      const updateReadbackKey = computeEasReadbackKey(updateEffectKey);
      const update1 = yield* transport.publishUpdate({
        effectKey: updateEffectKey,
        readbackKey: updateReadbackKey,
        payload,
      });
      assert.strictEqual(update1._tag, "Confirmed");
      if (update1._tag !== "Confirmed") return;
      assert.strictEqual(update1.record.provenance, "eas_ota_update");
      assert.strictEqual(update1.record.deviceInstallVerified, false);
      assert.strictEqual(update1.record.updateGroupId, "12345678-1234-1234-1234-1234567890ab");

      // Second publishUpdate finds the existing update via update:list (handling eas-cli 27 quoted message format) -> ZERO duplicate publishes!
      const update2 = yield* transport.publishUpdate({
        effectKey: updateEffectKey,
        readbackKey: updateReadbackKey,
        payload,
      });
      assert.strictEqual(update2._tag, "Confirmed");
      const updateExecs = cliCalls.filter((c) => c.args[0] === "update");
      assert.strictEqual(updateExecs.length, 1);

      // Verify EasPreviewSender serializes provenance and deviceInstallVerified: false cleanly.
      const registry = makeFakeOutboundSenderRegistry();
      yield* Effect.gen(function* () {
        yield* registerEasPreviewSenders(transport);
        const rb = yield* registry.sender.readback({
          effectKey: SteeringEffectKey.make(buildEffectKey),
          effectType: EAS_SUBMIT_EFFECT_TYPE,
          requestId: FactoryRequestId.make(payload.requestId),
          stepId: FactoryStepId.make(payload.stepId),
          payload: JSON.stringify(payload),
        });
        assert.strictEqual(rb._tag, "Sent");
        if (rb._tag !== "Sent") return;
        const decoded = decodeRemoteRef(rb.remoteRef);
        assert.strictEqual(decoded.provenance, "eas_device_build");
        assert.strictEqual(decoded.deviceInstallVerified, false);
      }).pipe(Effect.provideService(OutboundSenderRegistryPort, registry));
    });
  },
);

it.effect(
  "refuses OTA update on runtime_version_mismatch BEFORE calling eas CLI, rejects simulator binary as approvedBinaryId, and redacts tokens",
  () => {
    let cliInvoked = 0;
    const cliRunner: EasCliRunner = async () => {
      cliInvoked += 1;
      return {
        exitCode: 1,
        stdout: "",
        stderr: "Failed auth for expo-secret-token-999 password=mysecret",
      };
    };

    return Effect.gen(function* () {
      const transport = makeLiveEasPreviewTransport({
        projectDir: "/workspace/demo-expo-app",
        easProjectId: TEST_PROJECT_ID,
        targetDeviceRuntimeVersion: "2.0.0",
        expoToken: "expo-secret-token-999",
        cliRunner,
      });

      // Candidate runtimeVersion "1.4.0" != targetDeviceRuntimeVersion "2.0.0" -> refused BEFORE any CLI call!
      const mismatchErr = yield* Effect.flip(
        transport.publishUpdate({
          effectKey: "preview.eas_update:mismatch",
          readbackKey: computeEasReadbackKey("preview.eas_update:mismatch"),
          payload: makePayload({ runtimeVersion: TrimmedNonEmptyString.make("1.4.0") }),
        }),
      );
      assert.strictEqual(mismatchErr.operation, "eas.runtime_version_mismatch");
      assert.strictEqual(cliInvoked, 0);

      // Conflating a local simulator binary as approvedBinaryId must be rejected with provenance_violation.
      const provenanceErr = yield* Effect.flip(
        transport.publishUpdate({
          effectKey: "preview.eas_update:sim-conflation",
          readbackKey: computeEasReadbackKey("preview.eas_update:sim-conflation"),
          payload: makePayload({
            runtimeVersion: TrimmedNonEmptyString.make("2.0.0"),
            approvedBinaryId: TrimmedNonEmptyString.make("ios-sim-build:11223344556677889900aabb"),
          }),
        }),
      );
      assert.strictEqual(provenanceErr.operation, "eas.provenance_violation");
      assert.strictEqual(cliInvoked, 0);

      // Missing branch during update:list returns NotSent (never Unknown).
      const notFoundBranchTransport = makeLiveEasPreviewTransport({
        projectDir: "/workspace/demo-expo-app",
        easProjectId: TEST_PROJECT_ID,
        expoToken: "expo-secret-token-999",
        cliRunner: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: 'Could not find branch "preview"',
        }),
      });
      const lookupRes = yield* notFoundBranchTransport.lookupByReadbackKey({
        readbackKey: computeEasReadbackKey("preview.eas_update:first-branch"),
        effectType: EAS_UPDATE_EFFECT_TYPE,
      });
      assert.deepStrictEqual(lookupRes, { _tag: "NotSent" });

      // Redaction strips both explicit tokens and password= assignments.
      const redacted = redactSensitivePreviewText(
        "Failed with token expo-secret-token-999 and password=cleartext-pass",
        ["expo-secret-token-999"],
      );
      assert.notInclude(redacted, "expo-secret-token-999");
      assert.notInclude(redacted, "cleartext-pass");
      assert.include(redacted, "[REDACTED]");
    });
  },
);
