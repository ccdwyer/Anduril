import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { MobileArtifactStore, layer as artifactStoreLayer } from "./MobileArtifactStore.ts";
import { runFactoryMobileDeliveryMigrations } from "./MobileDeliveryMigrations.ts";
import { MobileDeliveryStore, layer as deliveryStoreLayer } from "./MobileDeliveryStore.ts";
import { MobileInstallLinks, layer as installLinksLayer } from "./MobileInstallLinks.ts";

const REVISION = "1".repeat(40);
const HOUR = 60 * 60 * 1_000;

const withLinks = <A, E>(
  body: Effect.Effect<
    A,
    E,
    MobileInstallLinks | MobileDeliveryStore | MobileArtifactStore | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-mobile-links-" });
    const disk = NodeSqliteClient.layer({ filename: `${dir}/mobile.sqlite` });
    const artifacts = artifactStoreLayer.pipe(Layer.provide(disk));
    const deliveries = deliveryStoreLayer.pipe(Layer.provide(Layer.merge(disk, artifacts)));
    const links = installLinksLayer.pipe(
      Layer.provide(Layer.mergeAll(disk, artifacts, deliveries)),
    );
    return yield* Effect.gen(function* () {
      yield* runFactoryMobileDeliveryMigrations();
      return yield* body;
    }).pipe(Effect.provide(Layer.mergeAll(links, deliveries, artifacts, disk)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const deliveryReady = Effect.gen(function* () {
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
      runtimeVersion: "1.3.0",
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
      deviceId: "pixel-of-pm",
      revision: REVISION,
      easBuildId: "eas-android-1",
      expectedUpdateId: null,
    }),
  );
});

it.effect("a valid link redirects to the delivered artifact", () =>
  withLinks(
    Effect.gen(function* () {
      yield* deliveryReady;
      const links = yield* MobileInstallLinks;
      const issued = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR });
      assert.strictEqual(issued.expiresAtMs, HOUR);
      const resolved = yield* links.resolve(issued.token);
      assert.strictEqual(resolved._tag, "Redirect");
      if (resolved._tag !== "Redirect") return;
      assert.strictEqual(resolved.targetUrl, "https://expo.dev/artifacts/eas/android-1.apk");
      assert.strictEqual(resolved.deliveryId, "delivery-1");
    }),
  ),
);

it.effect("issuing, showing as QR and opening a link never counts as installed", () =>
  withLinks(
    Effect.gen(function* () {
      yield* deliveryReady;
      const links = yield* MobileInstallLinks;
      const issued = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR });
      yield* links.resolve(issued.token);
      yield* links.resolve(issued.token);
      const status = yield* MobileDeliveryStore.use((store) => store.status("delivery-1"));
      assert.strictEqual(status.state, "not_installed_yet");
      const view = yield* links.view(issued.linkId);
      assert.strictEqual(view.openedCount, 2);
      assert.strictEqual(view.delivery.state, "not_installed_yet");
    }),
  ),
);

it.effect("an expired link serves nothing", () =>
  withLinks(
    Effect.gen(function* () {
      yield* deliveryReady;
      const links = yield* MobileInstallLinks;
      const issued = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR });
      yield* TestClock.adjust(HOUR);
      const resolved = yield* links.resolve(issued.token);
      assert.deepStrictEqual(resolved, { _tag: "Gone", reason: "expired" });
    }),
  ),
);

it.effect("a revoked link serves nothing, even before it expires", () =>
  withLinks(
    Effect.gen(function* () {
      yield* deliveryReady;
      const links = yield* MobileInstallLinks;
      const issued = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR });
      yield* links.revoke(issued.linkId);
      const resolved = yield* links.resolve(issued.token);
      assert.deepStrictEqual(resolved, { _tag: "Gone", reason: "revoked" });
      // Revoking twice is harmless and does not bring it back.
      yield* links.revoke(issued.linkId);
      assert.deepStrictEqual(yield* links.resolve(issued.token), {
        _tag: "Gone",
        reason: "revoked",
      });
    }),
  ),
);

it.effect("an unknown or altered token serves nothing, and the raw token is never stored", () =>
  withLinks(
    Effect.gen(function* () {
      yield* deliveryReady;
      const links = yield* MobileInstallLinks;
      const issued = yield* links.issue({ deliveryId: "delivery-1", ttlMs: HOUR });
      const altered = `${issued.token.slice(0, -1)}${issued.token.endsWith("A") ? "B" : "A"}`;
      assert.deepStrictEqual(yield* links.resolve(altered), { _tag: "Gone", reason: "unknown" });
      assert.deepStrictEqual(yield* links.resolve(""), { _tag: "Gone", reason: "unknown" });
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly dump: string }>`
        SELECT json_group_array(json_object('a', link_id, 'b', token_sha256, 'c', target_url)) AS dump
        FROM factory_mobile_install_links
      `;
      assert.notInclude(rows[0]!.dump, issued.token);
    }),
  ),
);

it.effect("a link needs an existing delivery and a bounded lifetime", () =>
  withLinks(
    Effect.gen(function* () {
      yield* deliveryReady;
      const links = yield* MobileInstallLinks;
      const missing = yield* links.issue({ deliveryId: "nope", ttlMs: HOUR }).pipe(Effect.flip);
      assert.strictEqual(missing.reason, "not_found");
      for (const ttlMs of [0, -1, 8 * 24 * HOUR]) {
        const bad = yield* links.issue({ deliveryId: "delivery-1", ttlMs }).pipe(Effect.flip);
        assert.strictEqual(bad.reason, "invalid_input");
      }
    }),
  ),
);
