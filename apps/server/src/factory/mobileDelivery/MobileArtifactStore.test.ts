// oxlint-disable effecttsgo/node-builtin-import -- Hashes fixture artifact bytes the same way the store does.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { runFactoryMobileDeliveryMigrations } from "./MobileDeliveryMigrations.ts";
import {
  MobileArtifactStore,
  layer as mobileArtifactStoreLayer,
  type MobileArtifactStoreError,
} from "./MobileArtifactStore.ts";

const REVISION = "1".repeat(40);
const OTHER_REVISION = "2".repeat(40);
const CANDIDATE = `build:${REVISION.slice(0, 12)}:abcdefabcdef`;
const APK = new TextEncoder().encode("android apk bytes built by EAS");
const IPA = new TextEncoder().encode("ios ipa bytes built by EAS");
const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const withStore = <A, E>(body: Effect.Effect<A, E, MobileArtifactStore>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-mobile-artifacts-" });
    const disk = NodeSqliteClient.layer({ filename: `${dir}/mobile.sqlite` });
    return yield* Effect.gen(function* () {
      yield* runFactoryMobileDeliveryMigrations();
      return yield* body;
    }).pipe(Effect.provide(Layer.merge(mobileArtifactStoreLayer.pipe(Layer.provide(disk)), disk)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const easEntry = (overrides: Record<string, unknown> = {}) => ({
  id: "eas-android-1",
  status: "FINISHED",
  platform: "ANDROID",
  distribution: "INTERNAL",
  developmentClient: true,
  runtimeVersion: "1.3.0",
  fingerprintHash: "fp-native-1",
  message: `factory-effect-0123456789abcdef01234567 ${REVISION}`,
  artifacts: { buildUrl: "https://expo.dev/artifacts/eas/android-1.apk" },
  ...overrides,
});

const submitAndroid = (easBuildId = "eas-android-1") =>
  MobileArtifactStore.use((store) =>
    store.recordSubmittedBuild({
      platform: "android",
      candidateBuildId: CANDIDATE,
      revision: REVISION,
      easBuildId,
      profile: "development",
    }),
  );

const failureReason = <A>(
  effect: Effect.Effect<A, MobileArtifactStoreError, MobileArtifactStore>,
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

it.effect("a finished EAS build submitted at the revision becomes a findable artifact", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      yield* submitAndroid();
      const record = yield* store.completeBuild({
        easBuildId: "eas-android-1",
        buildEntry: easEntry(),
        artifactBytes: APK,
      });
      assert.strictEqual(record.platform, "android");
      assert.strictEqual(record.revision, REVISION);
      assert.strictEqual(record.sha256, sha256(APK));
      assert.strictEqual(record.sha256.length, 64);
      assert.strictEqual(record.runtimeVersion, "1.3.0");
      assert.strictEqual(record.nativeFingerprint, "fp-native-1");

      const found = yield* store.findForVerification({
        candidateBuildId: CANDIDATE,
        revision: REVISION,
        platform: "android",
        sha256: sha256(APK),
      });
      assert.isTrue(Option.isSome(found));
    }),
  ),
);

it.effect("hashing a file found in the worktree never yields an artifact record", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      // A stale APK sitting in android/app/build/outputs: its digest was never produced by a build.
      const stale = new TextEncoder().encode("apk left over from an older commit");
      const found = yield* store.findForVerification({
        candidateBuildId: CANDIDATE,
        revision: REVISION,
        platform: "android",
        sha256: sha256(stale),
      });
      assert.isTrue(Option.isNone(found));

      // A build that was never submitted from a clean checkout at the revision cannot be completed.
      const reason = yield* failureReason(
        store.completeBuild({
          easBuildId: "eas-unknown",
          buildEntry: easEntry({ id: "eas-unknown" }),
          artifactBytes: stale,
        }),
      );
      assert.strictEqual(reason, "unknown_build");
    }),
  ),
);

it.effect("the lookup requires the full sha256, never the 24-hex verifier id", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      yield* submitAndroid();
      yield* store.completeBuild({
        easBuildId: "eas-android-1",
        buildEntry: easEntry(),
        artifactBytes: APK,
      });
      const reason = yield* failureReason(
        store.findForVerification({
          candidateBuildId: CANDIDATE,
          revision: REVISION,
          platform: "android",
          sha256: sha256(APK).slice(0, 24),
        }),
      );
      assert.strictEqual(reason, "invalid_input");
    }),
  ),
);

it.effect("a lookup with any other revision, candidate, platform or digest finds nothing", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      yield* submitAndroid();
      yield* store.completeBuild({
        easBuildId: "eas-android-1",
        buildEntry: easEntry(),
        artifactBytes: APK,
      });
      const exact = {
        candidateBuildId: CANDIDATE,
        revision: REVISION,
        platform: "android" as const,
        sha256: sha256(APK),
      };
      for (const lookup of [
        { ...exact, revision: OTHER_REVISION },
        { ...exact, candidateBuildId: `build:${REVISION.slice(0, 12)}:000000000000` },
        { ...exact, platform: "ios" as const },
        { ...exact, sha256: sha256(IPA) },
      ]) {
        assert.isTrue(Option.isNone(yield* store.findForVerification(lookup)));
      }
    }),
  ),
);

it.effect("iOS and Android artifacts of one revision are separate records", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      yield* submitAndroid();
      yield* store.recordSubmittedBuild({
        platform: "ios",
        candidateBuildId: CANDIDATE,
        revision: REVISION,
        easBuildId: "eas-ios-1",
        profile: "development",
      });
      yield* store.completeBuild({
        easBuildId: "eas-android-1",
        buildEntry: easEntry(),
        artifactBytes: APK,
      });
      yield* store.completeBuild({
        easBuildId: "eas-ios-1",
        buildEntry: easEntry({ id: "eas-ios-1", platform: "IOS" }),
        artifactBytes: IPA,
      });
      const ios = yield* store.findForVerification({
        candidateBuildId: CANDIDATE,
        revision: REVISION,
        platform: "ios",
        sha256: sha256(IPA),
      });
      assert.isTrue(Option.isSome(ios));
      assert.strictEqual(Option.getOrThrow(ios).easBuildId, "eas-ios-1");
      const crossed = yield* store.findForVerification({
        candidateBuildId: CANDIDATE,
        revision: REVISION,
        platform: "ios",
        sha256: sha256(APK),
      });
      assert.isTrue(Option.isNone(crossed));
    }),
  ),
);

it.effect("a build entry that contradicts the submission is rejected and never findable", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["eas-wrong-platform", { platform: "IOS" }],
        ["eas-simulator", { isForIosSimulator: true }],
        ["eas-other-commit", { gitCommitHash: OTHER_REVISION }],
        [
          "eas-other-message",
          { message: `factory-effect-0123456789abcdef01234567 ${OTHER_REVISION}` },
        ],
        ["eas-no-revision", { message: "manual build", gitCommitHash: undefined }],
      ];
      for (const [easBuildId, overrides] of cases) {
        yield* submitAndroid(easBuildId);
        const reason = yield* failureReason(
          store.completeBuild({
            easBuildId,
            buildEntry: easEntry({ id: easBuildId, ...overrides }),
            artifactBytes: APK,
          }),
        );
        assert.strictEqual(reason, "build_rejected", easBuildId);
      }
      const found = yield* store.findForVerification({
        candidateBuildId: CANDIDATE,
        revision: REVISION,
        platform: "android",
        sha256: sha256(APK),
      });
      assert.isTrue(Option.isNone(found));
    }),
  ),
);

it.effect("an unfinished build stays pending and can complete later", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      yield* submitAndroid();
      const pending = yield* failureReason(
        store.completeBuild({
          easBuildId: "eas-android-1",
          buildEntry: easEntry({ status: "IN_PROGRESS" }),
          artifactBytes: APK,
        }),
      );
      assert.strictEqual(pending, "build_pending");
      const record = yield* store.completeBuild({
        easBuildId: "eas-android-1",
        buildEntry: easEntry(),
        artifactBytes: APK,
      });
      assert.strictEqual(record.sha256, sha256(APK));
    }),
  ),
);

it.effect("a completed artifact keeps its bytes: other bytes for the same build are refused", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      yield* submitAndroid();
      yield* store.completeBuild({
        easBuildId: "eas-android-1",
        buildEntry: easEntry(),
        artifactBytes: APK,
      });
      const again = yield* store.completeBuild({
        easBuildId: "eas-android-1",
        buildEntry: easEntry(),
        artifactBytes: APK,
      });
      assert.strictEqual(again.sha256, sha256(APK));
      const reason = yield* failureReason(
        store.completeBuild({
          easBuildId: "eas-android-1",
          buildEntry: easEntry(),
          artifactBytes: IPA,
        }),
      );
      assert.strictEqual(reason, "conflict");
    }),
  ),
);

it.effect("submission refuses a short revision or a resubmission at another revision", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* MobileArtifactStore;
      const short = yield* failureReason(
        store.recordSubmittedBuild({
          platform: "android",
          candidateBuildId: CANDIDATE,
          revision: REVISION.slice(0, 12),
          easBuildId: "eas-android-1",
          profile: "development",
        }),
      );
      assert.strictEqual(short, "invalid_input");
      yield* submitAndroid();
      yield* submitAndroid();
      const moved = yield* failureReason(
        store.recordSubmittedBuild({
          platform: "android",
          candidateBuildId: CANDIDATE,
          revision: OTHER_REVISION,
          easBuildId: "eas-android-1",
          profile: "development",
        }),
      );
      assert.strictEqual(moved, "conflict");
    }),
  ),
);
