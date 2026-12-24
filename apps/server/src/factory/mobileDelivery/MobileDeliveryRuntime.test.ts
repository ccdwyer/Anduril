import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryMobileDeliveryRecordReceiptInput,
  FactoryMobileDeliveryStatus,
} from "@t3tools/contracts/factoryMobileDelivery";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { MobileArtifactStore } from "./MobileArtifactStore.ts";
import { alwaysVerifiedProof } from "./MobileDelivery.testFixtures.ts";
import type { MobileDeliveryProof } from "./MobileDeliveryPorts.ts";
import { runFactoryMobileDeliveryMigrations } from "./MobileDeliveryMigrations.ts";
import {
  MobileDeliveryGateway,
  layer as mobileDeliveryLayer,
  type DeviceReceiptRequest,
} from "./MobileDeliveryRuntime.ts";
import { MobileDeliveryStore } from "./MobileDeliveryStore.ts";
import { MobileInstallLinks } from "./MobileInstallLinks.ts";

const REVISION = "1".repeat(40);
const decodeWireStatus = Schema.decodeUnknownSync(FactoryMobileDeliveryStatus);
const decodeWireReceipt = Schema.decodeEffect(FactoryMobileDeliveryRecordReceiptInput);
const HOUR = 60 * 60 * 1_000;
const phone = { sessionId: "session-phone-of-pm" as AuthSessionId };
const otherPhone = { sessionId: "session-someone-else" as AuthSessionId };

const withRuntime = <A, E>(
  body: Effect.Effect<
    A,
    E,
    MobileDeliveryGateway | MobileInstallLinks | MobileDeliveryStore | MobileArtifactStore
  >,
  proof: Layer.Layer<MobileDeliveryProof> | typeof Layer.empty = alwaysVerifiedProof,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-mobile-runtime-" });
    const disk = NodeSqliteClient.layer({ filename: `${dir}/mobile.sqlite` });
    return yield* Effect.gen(function* () {
      yield* runFactoryMobileDeliveryMigrations();
      return yield* body;
    }).pipe(
      Effect.provide(
        Layer.merge(mobileDeliveryLayer.pipe(Layer.provide(Layer.merge(disk, proof))), disk),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const deliveryToPhone = Effect.gen(function* () {
  const artifacts = yield* MobileArtifactStore;
  yield* artifacts.recordSubmittedBuild({
    platform: "android",
    candidateBuildId: `build:${REVISION.slice(0, 12)}:abcdefabcdef`,
    revision: REVISION,
    easBuildId: "eas-android-1",
    profile: "development",
  });
  yield* artifacts.completeBuild({
    easBuildId: "eas-android-1",
    buildEntry: {
      id: "eas-android-1",
      status: "FINISHED",
      platform: "ANDROID",
      appBuildVersion: "41",
      appIdentifier: "codes.t3.dev",
      message: `factory-effect-0123456789abcdef01234567 ${REVISION}`,
      artifacts: { buildUrl: "https://expo.dev/artifacts/eas/android-1.apk" },
    },
    artifactBytes: new TextEncoder().encode("apk"),
  });
  yield* MobileDeliveryStore.use((store) =>
    store.createDelivery({
      deliveryId: "delivery-1",
      route: "build",
      platform: "android",
      deviceId: phone.sessionId,
      revision: REVISION,
      easBuildId: "eas-android-1",
      expectedUpdateId: null,
      binding: {
        requestId: "request-1",
        createdByActorId: "owner",
        deviceSubject: "pm",
        deviceActorId: "pm",
      },
    }),
  );
});

const request: DeviceReceiptRequest = {
  deliveryId: "delivery-1",
  receiptId: "receipt-1",
  platform: "android",
  runningRevision: null,
  nativeBuildVersion: "41",
  runtimeVersion: null,
  updateId: null,
  reportedAtMs: 1_000,
};

it.effect(
  "the receipt RPC takes the device from the session and ignores any device id in the input",
  () =>
    withRuntime(
      Effect.gen(function* () {
        yield* deliveryToPhone;
        const gateway = yield* MobileDeliveryGateway;
        const smuggled = { ...request, deviceId: otherPhone.sessionId } as DeviceReceiptRequest;
        const status = yield* gateway.recordDeviceReceipt(smuggled, phone);
        assert.strictEqual(status.state, "installed");
        if (status.state !== "installed") return;
        assert.isFalse("deviceId" in status.receipt);
        const stored = yield* MobileDeliveryStore.use((store) => store.status("delivery-1"));
        assert.strictEqual(stored.state, "installed");
        if (stored.state !== "installed") return;
        assert.strictEqual(stored.receipt.deviceId, phone.sessionId);
      }),
    ),
);

it.effect(
  "the receipt RPC carries the app the device names, and another app is not installed",
  () =>
    withRuntime(
      Effect.gen(function* () {
        yield* deliveryToPhone;
        const gateway = yield* MobileDeliveryGateway;
        const wire = yield* decodeWireReceipt({
          ...request,
          appIdentifier: "codes.t3",
        });
        const status = decodeWireStatus(yield* gateway.recordDeviceReceipt(wire, phone));
        assert.strictEqual(status.state, "wrong_revision");
        if (status.state !== "wrong_revision") return;
        assert.strictEqual(status.reasonCode, "other_native_build");
        assert.strictEqual(status.receipt.appIdentifier, "codes.t3");
      }),
    ),
);

it.effect(
  "another session cannot report on, or read, a delivery meant for a different device",
  () =>
    withRuntime(
      Effect.gen(function* () {
        yield* deliveryToPhone;
        const gateway = yield* MobileDeliveryGateway;
        const smuggled = { ...request, deviceId: phone.sessionId } as DeviceReceiptRequest;
        const refused = yield* gateway.recordDeviceReceipt(smuggled, otherPhone).pipe(Effect.flip);
        const missing = yield* gateway
          .recordDeviceReceipt({ ...request, deliveryId: "delivery-unknown" }, otherPhone)
          .pipe(Effect.flip);
        assert.strictEqual(refused.reason, "not_found");
        assert.strictEqual(refused.message, missing.message);
        const read = yield* gateway
          .deliveryStatus({ deliveryId: "delivery-1" }, otherPhone)
          .pipe(Effect.flip);
        assert.strictEqual(read.reason, "not_found");
        const status = yield* MobileDeliveryStore.use((store) => store.status("delivery-1"));
        assert.strictEqual(status.state, "not_installed_yet");
      }),
    ),
);

it.effect("the intended device reads not installed yet until it reports", () =>
  withRuntime(
    Effect.gen(function* () {
      yield* deliveryToPhone;
      const gateway = yield* MobileDeliveryGateway;
      const status = yield* gateway.deliveryStatus({ deliveryId: "delivery-1" }, phone);
      assert.strictEqual(status.state, "not_installed_yet");
    }),
  ),
);

it.effect("the link route redirects a valid link and gives one identical answer otherwise", () =>
  withRuntime(
    Effect.gen(function* () {
      yield* deliveryToPhone;
      const gateway = yield* MobileDeliveryGateway;
      const links = yield* MobileInstallLinks;
      const valid = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR });
      const revoked = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR });
      const expiring = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR / 2 });
      yield* links.revoke(revoked.linkId);

      const ok = yield* gateway.openInstallLink(valid.token);
      assert.strictEqual(ok.status, 302);
      assert.strictEqual(ok.headers.location, "https://expo.dev/artifacts/eas/android-1.apk");
      assert.strictEqual(ok.headers["cache-control"], "no-store");

      yield* TestClock.adjust(HOUR / 2);
      const answers = [
        yield* gateway.openInstallLink(revoked.token),
        yield* gateway.openInstallLink(expiring.token),
        yield* gateway.openInstallLink("A".repeat(43)),
        yield* gateway.openInstallLink("not-a-token"),
      ];
      for (const answer of answers) assert.deepStrictEqual(answer, answers[0]);
      assert.strictEqual(answers[0]!.status, 404);
      assert.notProperty(answers[0]!.headers, "location");

      // Following the link is not an installation.
      const status = yield* gateway.deliveryStatus({ deliveryId: "delivery-1" }, phone);
      assert.strictEqual(status.state, "not_installed_yet");
    }),
  ),
);

it.effect("a server that cannot read proof keeps every link closed, and says why", () =>
  withRuntime(
    Effect.gen(function* () {
      yield* deliveryToPhone;
      const gateway = yield* MobileDeliveryGateway;
      const links = yield* MobileInstallLinks;
      const link = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR });
      assert.strictEqual((yield* gateway.openInstallLink(link.token)).status, 404);
      const view = yield* links.view(link.linkId);
      assert.include(view.refusedReason ?? "", "Proof cannot be checked");
      assert.strictEqual(view.openedCount, 0);
    }),
    Layer.empty,
  ),
);

it.effect("the wire status names what to fix and matches the contract", () =>
  withRuntime(
    Effect.gen(function* () {
      yield* deliveryToPhone;
      const gateway = yield* MobileDeliveryGateway;
      const status = yield* gateway.recordDeviceReceipt(
        { ...request, receiptId: "receipt-other", runningRevision: "9".repeat(40) },
        phone,
      );
      const wire = decodeWireStatus(status);
      assert.strictEqual(wire.state, "wrong_revision");
      if (wire.state !== "wrong_revision") return;
      assert.strictEqual(wire.reasonCode, "other_revision");
    }),
  ),
);
