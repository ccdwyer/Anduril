import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { MobileArtifactStore, layer as artifactStoreLayer } from "./MobileArtifactStore.ts";
import { runFactoryMobileDeliveryMigrations } from "./MobileDeliveryMigrations.ts";
import {
  deliveryStatusFrom,
  MobileDeliveryStore,
  layer as deliveryStoreLayer,
  type DeviceReceiptInput,
  type InstalledBuildMatch,
  type MobileDeliveryInput,
} from "./MobileDeliveryStore.ts";

const REVISION = "1".repeat(40);
const OLD_REVISION = "2".repeat(40);
const CANDIDATE = `build:${REVISION.slice(0, 12)}:abcdefabcdef`;
const APK = new TextEncoder().encode("android apk bytes");

const withDeliveryStores = <A, E>(
  body: Effect.Effect<A, E, MobileDeliveryStore | MobileArtifactStore>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-mobile-delivery-" });
    const disk = NodeSqliteClient.layer({ filename: `${dir}/mobile.sqlite` });
    const artifacts = artifactStoreLayer.pipe(Layer.provide(disk));
    const deliveries = deliveryStoreLayer.pipe(Layer.provide(Layer.merge(disk, artifacts)));
    return yield* Effect.gen(function* () {
      yield* runFactoryMobileDeliveryMigrations();
      return yield* body;
    }).pipe(Effect.provide(Layer.mergeAll(deliveries, artifacts, disk)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const builtAndroidArtifact = (
  easBuildId = "eas-android-1",
  revision = REVISION,
  appBuildVersion?: string,
  appIdentifier?: string,
) =>
  MobileArtifactStore.use((store) =>
    Effect.gen(function* () {
      yield* store.recordSubmittedBuild({
        platform: "android",
        candidateBuildId: CANDIDATE,
        revision,
        easBuildId,
        profile: "development",
      });
      return yield* store.completeBuild({
        easBuildId,
        buildEntry: {
          id: easBuildId,
          status: "FINISHED",
          platform: "ANDROID",
          runtimeVersion: "1.3.0",
          appBuildVersion: appBuildVersion ?? `${easBuildId}-version`,
          ...(appIdentifier === undefined ? {} : { appIdentifier }),
          message: `factory-effect-0123456789abcdef01234567 ${revision}`,
          artifacts: { buildUrl: `https://expo.dev/artifacts/eas/${easBuildId}.apk` },
        },
        artifactBytes: APK,
      });
    }),
  );

const receipt = (overrides: Partial<DeviceReceiptInput> = {}): DeviceReceiptInput => ({
  receiptId: "receipt-1",
  deviceId: "pixel-of-pm",
  platform: "android",
  runningRevision: REVISION,
  nativeBuildVersion: "eas-android-1-version",
  runtimeVersion: "1.3.0",
  updateId: null,
  reportedAtMs: 1_000,
  ...overrides,
});

const newBuildDelivery = MobileDeliveryStore.use((store) =>
  store.createDelivery({
    deliveryId: "delivery-1",
    route: "build",
    platform: "android",
    deviceId: "pixel-of-pm",
    revision: REVISION,
    easBuildId: "eas-android-1",
    expectedUpdateId: null,
  }),
);

it.effect("a delivery with no device receipt reads not installed yet", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      yield* builtAndroidArtifact();
      yield* newBuildDelivery;
      const status = yield* MobileDeliveryStore.use((store) => store.status("delivery-1"));
      assert.strictEqual(status.state, "not_installed_yet");
      assert.match(status.reason, /not installed yet/i);
    }),
  ),
);

it.effect(
  "only a receipt from the intended device reporting the delivered revision counts as installed",
  () =>
    withDeliveryStores(
      Effect.gen(function* () {
        const store = yield* MobileDeliveryStore;
        yield* builtAndroidArtifact();
        yield* newBuildDelivery;
        yield* store.recordReceipt("delivery-1", receipt());
        const status = yield* store.status("delivery-1");
        assert.strictEqual(status.state, "installed");
        if (status.state !== "installed") return;
        assert.strictEqual(status.receipt.runningRevision, REVISION);
        assert.strictEqual(status.receipt.deviceId, "pixel-of-pm");
      }),
    ),
);

it.effect("a receipt from another device never counts for this delivery", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact();
      yield* newBuildDelivery;
      yield* store.recordReceipt("delivery-1", receipt({ deviceId: "someone-else" }));
      const status = yield* store.status("delivery-1");
      assert.strictEqual(status.state, "not_installed_yet");
    }),
  ),
);

it.effect("a device running another revision or build reads wrong revision, not installed", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact();
      yield* newBuildDelivery;
      yield* store.recordReceipt("delivery-1", receipt({ runningRevision: OLD_REVISION }));
      const wrongRevision = yield* store.status("delivery-1");
      assert.strictEqual(wrongRevision.state, "wrong_revision");
      if (wrongRevision.state !== "wrong_revision") return;
      assert.include(wrongRevision.reason, OLD_REVISION.slice(0, 12));

      yield* store.recordReceipt(
        "delivery-1",
        receipt({ receiptId: "receipt-2", nativeBuildVersion: "eas-android-old-version" }),
      );
      assert.strictEqual((yield* store.status("delivery-1")).state, "wrong_revision");

      yield* store.recordReceipt("delivery-1", receipt({ receiptId: "receipt-3" }));
      assert.strictEqual((yield* store.status("delivery-1")).state, "installed");
    }),
  ),
);

it.effect(
  "an update delivery is installed only when the device runs that update on that client",
  () =>
    withDeliveryStores(
      Effect.gen(function* () {
        const store = yield* MobileDeliveryStore;
        yield* builtAndroidArtifact("eas-android-client", OLD_REVISION);
        yield* store.createDelivery({
          deliveryId: "delivery-update",
          route: "update",
          platform: "android",
          deviceId: "pixel-of-pm",
          revision: REVISION,
          easBuildId: "eas-android-client",
          expectedUpdateId: "update-android-7",
        });
        // The client is installed, but it still runs its embedded bundle.
        yield* store.recordReceipt(
          "delivery-update",
          receipt({
            nativeBuildVersion: "eas-android-client-version",
            runningRevision: OLD_REVISION,
          }),
        );
        assert.strictEqual((yield* store.status("delivery-update")).state, "wrong_revision");
        yield* store.recordReceipt(
          "delivery-update",
          receipt({
            receiptId: "receipt-2",
            nativeBuildVersion: "eas-android-client-version",
            updateId: "update-android-7",
          }),
        );
        assert.strictEqual((yield* store.status("delivery-update")).state, "installed");
      }),
    ),
);

it.effect(
  "a delivery needs a built artifact of the same platform, and of the revision for a build",
  () =>
    withDeliveryStores(
      Effect.gen(function* () {
        const store = yield* MobileDeliveryStore;
        const missing = yield* store
          .createDelivery({
            deliveryId: "delivery-x",
            route: "build",
            platform: "android",
            deviceId: "pixel-of-pm",
            revision: REVISION,
            easBuildId: "eas-never-built",
            expectedUpdateId: null,
          })
          .pipe(Effect.flip);
        assert.strictEqual(missing.reason, "artifact_not_built");

        yield* builtAndroidArtifact("eas-old", OLD_REVISION);
        const otherRevision = yield* store
          .createDelivery({
            deliveryId: "delivery-y",
            route: "build",
            platform: "android",
            deviceId: "pixel-of-pm",
            revision: REVISION,
            easBuildId: "eas-old",
            expectedUpdateId: null,
          })
          .pipe(Effect.flip);
        assert.strictEqual(otherRevision.reason, "invalid_input");

        const crossPlatform = yield* store
          .createDelivery({
            deliveryId: "delivery-z",
            route: "build",
            platform: "ios",
            deviceId: "iphone-of-pm",
            revision: OLD_REVISION,
            easBuildId: "eas-old",
            expectedUpdateId: null,
          })
          .pipe(Effect.flip);
        assert.strictEqual(crossPlatform.reason, "invalid_input");
      }),
    ),
);

it.effect("a receipt that arrives late never outranks what the device reported after it", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact();
      yield* newBuildDelivery;
      yield* TestClock.setTime(100_000);
      // The old build reported at 9s and arrived at once; a report queued offline at 5s comes after.
      yield* store.recordReceipt(
        "delivery-1",
        receipt({ receiptId: "receipt-now", runningRevision: OLD_REVISION, reportedAtMs: 9_000 }),
      );
      yield* store.recordReceipt(
        "delivery-1",
        receipt({ receiptId: "receipt-queued", reportedAtMs: 5_000 }),
      );
      assert.strictEqual((yield* store.status("delivery-1")).state, "wrong_revision");

      // A device clock far ahead cannot pin the answer: such a receipt is refused.
      const ahead = yield* store
        .recordReceipt(
          "delivery-1",
          receipt({ receiptId: "receipt-ahead", reportedAtMs: 100_000 + 60 * 60 * 1_000 }),
        )
        .pipe(Effect.flip);
      assert.strictEqual(ahead.reason, "invalid_input");
      assert.include(ahead.message, "date and time");
      assert.strictEqual((yield* store.status("delivery-1")).state, "wrong_revision");

      yield* store.recordReceipt(
        "delivery-1",
        receipt({ receiptId: "receipt-later", reportedAtMs: 10_000 }),
      );
      assert.strictEqual((yield* store.status("delivery-1")).state, "installed");
    }),
  ),
);

it.effect("a replayed receipt id is recorded once", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact();
      yield* newBuildDelivery;
      yield* store.recordReceipt("delivery-1", receipt());
      yield* store.recordReceipt("delivery-1", receipt());
      const conflict = yield* store
        .recordReceipt("delivery-1", receipt({ runningRevision: OLD_REVISION }))
        .pipe(Effect.flip);
      assert.strictEqual(conflict.reason, "conflict");
      assert.strictEqual((yield* store.status("delivery-1")).state, "installed");
    }),
  ),
);

it.effect("an embedded launch counts by the revision our record bound to the reported build", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact();
      yield* newBuildDelivery;
      // An app that does not bake its build's revision in is tied to it only by build number.
      yield* store.recordReceipt("delivery-1", receipt({ runningRevision: null }));
      const byNumber = yield* store.status("delivery-1");
      assert.strictEqual(byNumber.state, "installed");
      assert.include(
        byNumber.reason,
        "could not be tied to a revision by anything but its build number",
      );

      // An embedded launch may report the revision baked into its build; it must match.
      yield* store.recordReceipt(
        "delivery-1",
        receipt({ receiptId: "receipt-2", runningRevision: REVISION }),
      );
      const byRevision = yield* store.status("delivery-1");
      assert.strictEqual(byRevision.state, "installed");
      assert.notInclude(byRevision.reason, "anything but its build number");
    }),
  ),
);

it.effect("the right revision from another of our builds is not the delivered build", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact();
      yield* builtAndroidArtifact("eas-android-other");
      yield* newBuildDelivery;
      yield* store.recordReceipt(
        "delivery-1",
        receipt({ runningRevision: REVISION, nativeBuildVersion: "eas-android-other-version" }),
      );
      const status = yield* store.status("delivery-1");
      assert.strictEqual(status.state, "wrong_revision");
      assert.include(status.reason, "eas-android-other");
    }),
  ),
);

it.effect(
  "an embedded launch of a build we never produced, or that contradicts its record, does not count",
  () =>
    withDeliveryStores(
      Effect.gen(function* () {
        const store = yield* MobileDeliveryStore;
        yield* builtAndroidArtifact();
        yield* newBuildDelivery;
        yield* store.recordReceipt(
          "delivery-1",
          receipt({ runningRevision: null, nativeBuildVersion: "eas-foreign-version" }),
        );
        const foreign = yield* store.status("delivery-1");
        assert.strictEqual(foreign.state, "wrong_revision");
        assert.match(foreign.reason, /not produced/);

        yield* store.recordReceipt(
          "delivery-1",
          receipt({ receiptId: "receipt-2", runningRevision: OLD_REVISION }),
        );
        assert.strictEqual((yield* store.status("delivery-1")).state, "wrong_revision");
      }),
    ),
);

it.effect("an update launch that does not report its bundle revision does not count", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact("eas-android-client", OLD_REVISION);
      yield* store.createDelivery({
        deliveryId: "delivery-update",
        route: "update",
        platform: "android",
        deviceId: "pixel-of-pm",
        revision: REVISION,
        easBuildId: "eas-android-client",
        expectedUpdateId: "update-android-7",
      });
      yield* store.recordReceipt(
        "delivery-update",
        receipt({
          nativeBuildVersion: "eas-android-client-version",
          updateId: "update-android-7",
          runningRevision: null,
        }),
      );
      const status = yield* store.status("delivery-update");
      assert.strictEqual(status.state, "wrong_revision");
      assert.match(status.reason, /did not report/);
    }),
  ),
);

it.effect("a build number shared by several builds never identifies the installed build", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact("eas-android-1", REVISION, "7");
      yield* builtAndroidArtifact("eas-android-2", OLD_REVISION, "7");
      yield* newBuildDelivery;
      yield* store.recordReceipt(
        "delivery-1",
        receipt({ runningRevision: null, nativeBuildVersion: "7" }),
      );
      const status = yield* store.status("delivery-1");
      assert.strictEqual(status.state, "wrong_revision");
      assert.include(
        status.reason,
        "build number shared by several builds: turn on autoIncrement for the development profile",
      );
    }),
  ),
);

const unfinishedAndroidBuild = (easBuildId: string, status: string, appBuildVersion: string) =>
  MobileArtifactStore.use((store) =>
    Effect.gen(function* () {
      yield* store.recordSubmittedBuild({
        platform: "android",
        candidateBuildId: CANDIDATE,
        revision: OLD_REVISION,
        easBuildId,
        profile: "development",
      });
      yield* store
        .completeBuild({
          easBuildId,
          buildEntry: { id: easBuildId, status, platform: "ANDROID", appBuildVersion },
          artifactBytes: APK,
        })
        .pipe(Effect.ignore);
    }),
  );

it.effect(
  "a rejected or unfinished build sharing the build number keeps the delivery from reading installed",
  () =>
    Effect.forEach(["ERRORED", "IN_PROGRESS"], (otherStatus) =>
      withDeliveryStores(
        Effect.gen(function* () {
          const store = yield* MobileDeliveryStore;
          yield* builtAndroidArtifact("eas-android-1", REVISION, "7");
          yield* unfinishedAndroidBuild("eas-android-other", otherStatus, "7");
          yield* newBuildDelivery;
          yield* store.recordReceipt(
            "delivery-1",
            receipt({ runningRevision: null, nativeBuildVersion: "7" }),
          );
          const status = yield* store.status("delivery-1");
          assert.strictEqual(status.state, "wrong_revision", otherStatus);
          assert.include(status.reason, "build number shared by several builds", otherStatus);
        }),
      ),
    ),
);

it.effect("a receipt from another app that shares our build number is never installed", () =>
  withDeliveryStores(
    Effect.gen(function* () {
      const store = yield* MobileDeliveryStore;
      yield* builtAndroidArtifact("eas-android-1", REVISION, "7", "codes.t3.dev");
      yield* newBuildDelivery;
      yield* store.recordReceipt(
        "delivery-1",
        receipt({ nativeBuildVersion: "7", appIdentifier: "codes.t3" }),
      );
      const status = yield* store.status("delivery-1");
      assert.strictEqual(status.state, "wrong_revision");
      if (status.state !== "wrong_revision") return;
      assert.strictEqual(status.reasonCode, "other_native_build");
      assert.include(status.reason, "codes.t3");
      assert.include(status.reason, "codes.t3.dev");
      assert.strictEqual(status.receipt.appIdentifier, "codes.t3");
    }),
  ),
);

it.effect("an installed answer says so when the app could not be identified", () =>
  Effect.forEach(
    [
      { built: "codes.t3.dev", reported: "codes.t3.dev", identified: true },
      { built: "codes.t3.dev", reported: undefined, identified: false },
      { built: undefined, reported: "codes.t3.dev", identified: false },
    ] as const,
    ({ built, reported, identified }) =>
      withDeliveryStores(
        Effect.gen(function* () {
          const store = yield* MobileDeliveryStore;
          yield* builtAndroidArtifact("eas-android-1", REVISION, "7", built);
          yield* newBuildDelivery;
          yield* store.recordReceipt(
            "delivery-1",
            receipt({
              nativeBuildVersion: "7",
              ...(reported === undefined ? {} : { appIdentifier: reported }),
            }),
          );
          const status = yield* store.status("delivery-1");
          const label = `built ${built} reported ${reported}`;
          assert.strictEqual(status.state, "installed", label);
          assert.strictEqual(/could not be identified/.test(status.reason), !identified, label);
        }),
      ),
  ),
);

it("a wrong revision names the one thing to fix, native build first", () => {
  const build: MobileDeliveryInput = {
    deliveryId: "delivery-1",
    route: "build",
    platform: "android",
    deviceId: "pixel-of-pm",
    revision: REVISION,
    easBuildId: "eas-android-1",
    expectedUpdateId: null,
  };
  const update: MobileDeliveryInput = { ...build, route: "update", expectedUpdateId: "update-7" };
  const ours: InstalledBuildMatch = {
    _tag: "one",
    easBuildId: "eas-android-1",
    revision: REVISION,
    appIdentifier: null,
  };
  const clientOfOld: InstalledBuildMatch = { ...ours, revision: OLD_REVISION };
  const latest = { ...receipt(), appIdentifier: null, receivedAtMs: 2_000 };
  const cases: ReadonlyArray<
    readonly [string, MobileDeliveryInput, typeof latest, InstalledBuildMatch, string]
  > = [
    ["foreign build", build, latest, { _tag: "none" }, "other_native_build"],
    [
      "shared build number",
      build,
      latest,
      { _tag: "ambiguous", profiles: ["development"] },
      "other_native_build",
    ],
    [
      "another of our builds",
      build,
      latest,
      { ...ours, easBuildId: "eas-android-2" },
      "other_native_build",
    ],
    [
      "another build, embedded, on an update",
      update,
      { ...latest, runningRevision: null },
      { ...clientOfOld, easBuildId: "eas-android-2" },
      "other_native_build",
    ],
    [
      "client still on its embedded bundle",
      update,
      { ...latest, runningRevision: null },
      clientOfOld,
      "embedded_bundle",
    ],
    ["other revision", build, { ...latest, runningRevision: OLD_REVISION }, ours, "other_revision"],
    ["other update", update, { ...latest, updateId: "update-6" }, clientOfOld, "other_revision"],
    [
      "update without its revision",
      update,
      { ...latest, runningRevision: null, updateId: "update-7" },
      clientOfOld,
      "other_revision",
    ],
  ];
  for (const [name, delivery, report, installed, code] of cases) {
    const status = deliveryStatusFrom(delivery, report, installed);
    assert.strictEqual(status.state, "wrong_revision", name);
    if (status.state !== "wrong_revision") continue;
    assert.strictEqual(status.reasonCode, code, name);
  }
});
