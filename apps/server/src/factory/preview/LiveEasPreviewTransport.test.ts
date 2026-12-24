// oxlint-disable effecttsgo/node-builtin-import -- Disposable Git checkout for testing EAS source identity.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeFakeOutboundSenderRegistry } from "../verification/fakes/FakeVerificationPorts.ts";
import { OutboundSenderRegistryPort } from "../steering/OutboundSenderRegistryPort.ts";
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
// Expo's fingerprint runtime policy: the runtime version is the native fingerprint itself.
/** Leaves a stale revision in the server's own environment; returns how to put it back. */
function plantStaleServerRevision() {
  const saved = {
    revision: process.env.EXPO_PUBLIC_FACTORY_REVISION,
    probe: process.env.FACTORY_LEAK_PROBE,
  };
  process.env.EXPO_PUBLIC_FACTORY_REVISION = "f".repeat(40);
  process.env.FACTORY_LEAK_PROBE = "1";
  return () => {
    if (saved.revision === undefined) delete process.env.EXPO_PUBLIC_FACTORY_REVISION;
    else process.env.EXPO_PUBLIC_FACTORY_REVISION = saved.revision;
    if (saved.probe === undefined) delete process.env.FACTORY_LEAK_PROBE;
    else process.env.FACTORY_LEAK_PROBE = saved.probe;
  };
}

const FINGERPRINT_RUNTIME = "0123456789abcdef0123456789abcdef01234567";

const makePayload = (overrides?: Partial<EasEffectPayload>): EasEffectPayload => ({
  requestId: FactoryRequestId.make("req:eas-live-1"),
  runId: FactoryRunId.make("run:eas-live-1"),
  stepId: FactoryStepId.make("step:eas-preview"),
  testedHead: TrimmedNonEmptyString.make(TEST_SHA),
  buildId: TrimmedNonEmptyString.make("ios-sim-build:11223344556677889900aabb"),
  runtimeVersion: TrimmedNonEmptyString.make(FINGERPRINT_RUNTIME),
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
      if (subcommand === "project:info") {
        return { exitCode: 0, stdout: JSON.stringify({ id: TEST_PROJECT_ID }), stderr: "" };
      }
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
          distribution: "INTERNAL",
          developmentClient: true,
          artifacts: { buildUrl: "https://expo.dev/artifacts/test.ipa" },
          url: "https://untrusted.invalid/?token=secret",
          runtimeVersion: FINGERPRINT_RUNTIME,
          message: msg,
          app: { id: TEST_PROJECT_ID, slug: "demo-app", ownerAccount: { name: "acme-org" } },
        };
        existingBuilds.push(created);
        return { exitCode: 0, stdout: JSON.stringify([created]), stderr: "" };
      }
      if (subcommand === "build:view") {
        return { exitCode: 0, stdout: JSON.stringify(existingBuilds[0]), stderr: "" };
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
          runtime: FINGERPRINT_RUNTIME,
          message: `"${msg}" (1 minute ago by bot)`,
        };
        existingUpdates.push(created);
        return { exitCode: 0, stdout: JSON.stringify([created]), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected command ${subcommand}` };
    };

    return Effect.gen(function* () {
      const projectDir = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-eas-preview-")),
        ),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: projectDir, encoding: "utf8" }).trim();
      git("init", "-q");
      NodeFS.writeFileSync(NodePath.join(projectDir, ".gitignore"), ".env\n");
      NodeFS.writeFileSync(
        NodePath.join(projectDir, "eas.json"),
        JSON.stringify({
          build: {
            development: { developmentClient: true, distribution: "internal" },
            "factory-preview": { extends: "development" },
            simulator: { extends: "development", ios: { simulator: true } },
          },
        }),
      );
      git("add", ".gitignore", "eas.json");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "fixture",
      );
      const transport = makeLiveEasPreviewTransport({
        projectDir,
        easProjectId: TEST_PROJECT_ID,
        ownerAccount: "acme-org",
        projectSlug: "demo-app",
        platform: "ios",
        defaultProfile: "factory-preview",
        defaultChannel: "preview",
        targetDeviceRuntimeVersion: FINGERPRINT_RUNTIME,
        approvedBinaryId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        expoToken: "expo-secret-token-xyz",
        cliRunner,
        nowMs: () => 1_700_000_000_000,
        defaultTtlMs: 3_600_000,
      });

      const buildEffectKey = "build.eas_submit:req:eas-live-1:abcdef:build-1";
      const buildReadbackKey = computeEasReadbackKey(buildEffectKey);
      const payload = makePayload({
        testedHead: TrimmedNonEmptyString.make(git("rev-parse", "HEAD")),
      });
      const wrong = yield* Effect.flip(
        transport.submitBuild({
          effectKey: buildEffectKey,
          readbackKey: buildReadbackKey,
          payload: makePayload(),
        }),
      );
      assert.strictEqual(wrong.operation, "eas.provenance_violation");
      NodeFS.writeFileSync(NodePath.join(projectDir, ".env"), "STALE=1");
      const dirty = yield* Effect.flip(
        transport.publishUpdate({
          effectKey: buildEffectKey,
          readbackKey: buildReadbackKey,
          payload,
        }),
      );
      assert.strictEqual(dirty.operation, "eas.provenance_violation");
      assert.strictEqual(cliCalls.length, 0);
      NodeFS.unlinkSync(NodePath.join(projectDir, ".env"));
      // An update is published only from exactly the verified head, unmodified.
      const otherHead = yield* Effect.flip(
        transport.publishUpdate({
          effectKey: buildEffectKey,
          readbackKey: buildReadbackKey,
          payload: makePayload(),
        }),
      );
      assert.strictEqual(otherHead.operation, "eas.provenance_violation");
      const easJson = NodeFS.readFileSync(NodePath.join(projectDir, "eas.json"), "utf8");
      NodeFS.writeFileSync(NodePath.join(projectDir, "eas.json"), easJson + "\n");
      const modified = yield* Effect.flip(
        transport.publishUpdate({
          effectKey: buildEffectKey,
          readbackKey: buildReadbackKey,
          payload,
        }),
      );
      assert.strictEqual(modified.operation, "eas.provenance_violation");
      NodeFS.writeFileSync(NodePath.join(projectDir, "eas.json"), easJson);
      assert.strictEqual(cliCalls.length, 0);

      const simulator = yield* Effect.flip(
        transport.submitBuild({
          effectKey: buildEffectKey,
          readbackKey: buildReadbackKey,
          payload: { ...payload, profile: TrimmedNonEmptyString.make("simulator") },
        }),
      );
      assert.strictEqual(simulator.operation, "eas.invalid_config");
      assert.include(
        (simulator.cause as Error).message,
        'Device builds are off until an owner sets up a build profile. In eas.json, give the "simulator" profile',
      );
      assert.strictEqual(cliCalls.length, 0);

      const buildRequest = { effectKey: buildEffectKey, readbackKey: buildReadbackKey, payload };
      const wrongProject = makeLiveEasPreviewTransport({
        projectDir,
        easProjectId: "another-project",
        expoToken: "test",
        cliRunner,
      });
      const projectError = yield* Effect.flip(wrongProject.submitBuild(buildRequest));
      assert.strictEqual(projectError.operation, "eas.invalid_config");
      assert.isFalse(cliCalls.some((call) => call.args[0] === "build"));

      const queued = yield* Effect.flip(transport.submitBuild(buildRequest));
      assert.strictEqual(queued.operation, "eas.build_pending");
      const pending = yield* Effect.flip(
        transport.lookupByReadbackKey({
          readbackKey: buildReadbackKey,
          effectType: EAS_SUBMIT_EFFECT_TYPE,
          payload,
        }),
      );
      assert.strictEqual(pending.operation, "eas.build_pending");
      const expirationDate = "2023-11-14T22:14:50.000Z";
      const clientExpiry = Date.parse(expirationDate);
      existingBuilds[0] = {
        ...existingBuilds[0],
        status: "FINISHED",
        expirationDate,
      };
      const build1 = yield* transport.submitBuild(buildRequest);
      assert.strictEqual(build1._tag, "Confirmed");
      if (build1._tag !== "Confirmed") return;
      assert.strictEqual(build1.record.provenance, "eas_device_build");
      assert.strictEqual(build1.record.expiresAtMs, clientExpiry);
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

      // Publish OTA update with matching fingerprint runtimeVersion.
      const updateEffectKey = "preview.eas_update:req:eas-live-1:abcdef:build-1";
      const updateReadbackKey = computeEasReadbackKey(updateEffectKey);
      const request = { effectKey: updateEffectKey, readbackKey: updateReadbackKey, payload };
      const unlinked = makeLiveEasPreviewTransport({
        projectDir,
        easProjectId: TEST_PROJECT_ID,
        expoToken: "test",
        cliRunner,
      });
      const missingClient = yield* Effect.flip(unlinked.publishUpdate(request));
      assert.strictEqual(missingClient.operation, "eas.client_unavailable");
      const build = existingBuilds[0];
      assert.isDefined(build);
      const original = { ...build };
      for (const [patch, operation] of [
        [{ status: "IN_PROGRESS" }, "eas.build_pending"],
        [{ developmentClient: false }, "eas.client_unavailable"],
        [{ isForIosSimulator: true }, "eas.client_unavailable"],
        [{ app: { id: "other-project" } }, "eas.client_unavailable"],
        [{ expirationDate: "2000-01-01" }, "eas.client_unavailable"],
        [{ expirationDate: 123 }, "eas.client_unavailable"],
        [{ artifacts: {} }, "eas.client_unavailable"],
        [{ runtimeVersion: "9" }, "eas.runtime_version_mismatch"],
      ] as const) {
        existingBuilds[0] = { ...original, ...patch };
        const error = yield* Effect.flip(transport.publishUpdate(request));
        assert.strictEqual(error.operation, operation);
      }
      // An appVersion runtime is shared by binaries with different native code: no update onto it.
      existingBuilds[0] = { ...original, runtimeVersion: "1.4.0" };
      const appVersion = yield* Effect.flip(
        makeLiveEasPreviewTransport({
          projectDir,
          easProjectId: TEST_PROJECT_ID,
          expoToken: "test",
          approvedBinaryId: original.id as string,
          cliRunner,
        }).publishUpdate({
          ...request,
          payload: { ...payload, runtimeVersion: TrimmedNonEmptyString.make("1.4.0") },
        }),
      );
      assert.strictEqual(appVersion.operation, "eas.runtime_version_mismatch");
      assert.include((appVersion.cause as Error).message, "not a native fingerprint");
      existingBuilds[0] = original;
      assert.isFalse(cliCalls.some((c) => c.args[0] === "update"));
      const lookup = {
        readbackKey: updateReadbackKey,
        effectType: EAS_UPDATE_EFFECT_TYPE,
        payload,
      } as const;
      assert.deepStrictEqual(yield* transport.lookupByReadbackKey(lookup), { _tag: "Unknown" });
      existingUpdates.push({
        message: updateReadbackKey + " " + TEST_SHA,
        platform: "ios",
        group: "wrong",
        runtime: FINGERPRINT_RUNTIME,
      });
      assert.deepStrictEqual(yield* transport.lookupByReadbackKey(lookup), { _tag: "Unknown" });
      const collision = yield* Effect.flip(transport.publishUpdate(request));
      assert.strictEqual(collision.operation, "eas.readback_inconclusive");
      existingUpdates.pop();
      // A revision left in the server's own environment must never reach the update.
      yield* Effect.acquireRelease(Effect.sync(plantStaleServerRevision), (restore) =>
        Effect.sync(restore),
      );
      const update1 = yield* transport.publishUpdate({
        effectKey: updateEffectKey,
        readbackKey: updateReadbackKey,
        payload,
      });
      assert.strictEqual(update1._tag, "Confirmed");
      if (update1._tag !== "Confirmed") return;
      assert.strictEqual(update1.record.provenance, "eas_ota_update");
      assert.strictEqual(update1.record.expiresAtMs, clientExpiry);
      assert.strictEqual(update1.record.deviceInstallVerified, false);
      assert.strictEqual(update1.record.updateGroupId, "12345678-1234-1234-1234-1234567890ab");

      // Second publishUpdate finds the existing update via update:list (handling eas-cli 27 quoted message format) -> ZERO duplicate publishes!
      const update2 = yield* transport.publishUpdate({
        effectKey: updateEffectKey,
        readbackKey: updateReadbackKey,
        payload,
      });
      assert.strictEqual(update2._tag, "Confirmed");
      if (update2._tag === "Confirmed")
        assert.strictEqual(update2.record.expiresAtMs, clientExpiry);
      const updateExecs = cliCalls.filter((c) => c.args[0] === "update");
      assert.strictEqual(updateExecs.length, 1);
      // Only an update bundles JS locally, so only it carries the revision the device reports.
      assert.strictEqual(updateExecs[0]?.env.EXPO_PUBLIC_FACTORY_REVISION, payload.testedHead);
      assert.strictEqual(
        updateExecs[0]?.env.EXPO_PUBLIC_FACTORY_REVISION,
        git("rev-parse", "HEAD"),
      );
      assert.notProperty(updateExecs[0]?.env ?? {}, "FACTORY_LEAK_PROBE");
      assert.isUndefined(buildExecs[0]?.env.EXPO_PUBLIC_FACTORY_REVISION);

      let current = true;
      const stale = makeLiveEasPreviewTransport({
        projectDir,
        easProjectId: TEST_PROJECT_ID,
        expoToken: "test",
        approvedBinaryId: original.id as string,
        resolveCandidateWorkspace: () => Effect.succeed(current ? projectDir : null),
        cliRunner: async (input) => {
          if (input.args[0] === "update:list") current = false;
          return cliRunner(input);
        },
      });
      const outdated = yield* Effect.flip(stale.lookupByReadbackKey(lookup));
      assert.strictEqual(outdated.operation, "eas.provenance_violation");
      const before = cliCalls.length;
      yield* Effect.flip(stale.publishUpdate(request));
      assert.strictEqual(cliCalls.length, before);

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
    }).pipe(Effect.scoped);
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

      const override = yield* Effect.flip(
        transport.publishUpdate({
          effectKey: "update",
          readbackKey: computeEasReadbackKey("update"),
          payload: makePayload({ targetDeviceRuntimeVersion: TrimmedNonEmptyString.make("1.4.0") }),
        }),
      );
      assert.strictEqual(override.operation, "eas.runtime_version_mismatch");
      assert.strictEqual(cliInvoked, 0);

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

it.effect(
  "says plainly when a build's workspace was removed before its preview was published",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-eas-gone-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const message = (projectDir: string) =>
        makeLiveEasPreviewTransport({
          projectDir,
          easProjectId: TEST_PROJECT_ID,
          expoToken: "test",
          resolveCandidateWorkspace: () => Effect.succeed(projectDir),
          cliRunner: async () => ({ exitCode: 1, stdout: "", stderr: "unexpected" }),
        })
          .lookupByReadbackKey({
            readbackKey: computeEasReadbackKey("update"),
            effectType: EAS_UPDATE_EFFECT_TYPE,
            payload: makePayload(),
          })
          .pipe(
            Effect.flip,
            Effect.map((error) => {
              assert.strictEqual(error.operation, "eas.provenance_violation");
              return (error.cause as Error).message;
            }),
          );
      // A directory that exists but is not the tested checkout keeps the stale-input wording.
      assert.include(yield* message(root), "Expo inputs changed");
      assert.strictEqual(
        yield* message(NodePath.join(root, "removed-workspace")),
        "This build’s workspace was removed after it finished, so its preview cannot be published. Start a new build to publish a preview.",
      );
    }).pipe(Effect.scoped),
);
