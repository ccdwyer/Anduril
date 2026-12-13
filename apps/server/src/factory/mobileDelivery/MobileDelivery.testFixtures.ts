import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";

import { MobileArtifactStore } from "./MobileArtifactStore.ts";
import { runFactoryMobileDeliveryMigrations } from "./MobileDeliveryMigrations.ts";
import { MobileDeliveryProof } from "./MobileDeliveryPorts.ts";
import {
  layer as mobileDeliveryLayer,
  type MobileDeliveryGateway,
} from "./MobileDeliveryRuntime.ts";
import { MobileDeliveryStore } from "./MobileDeliveryStore.ts";
import type { MobileInstallLinks } from "./MobileInstallLinks.ts";

type MobileDeliveryServices =
  | MobileDeliveryGateway
  | MobileInstallLinks
  | MobileDeliveryStore
  | MobileArtifactStore
  | SqlClient.SqlClient;

/** Proof that always reads verified, for tests about something other than proof. */
export const alwaysVerifiedProof = Layer.succeed(
  MobileDeliveryProof,
  MobileDeliveryProof.of({
    candidateRevision: Effect.fn("alwaysVerifiedProof.candidateRevision")(function* () {
      return yield* Effect.succeedNone;
    }),
    currentVerdict: Effect.fn("alwaysVerifiedProof.currentVerdict")(function* () {
      return yield* Effect.succeed({ verified: true } as const);
    }),
  }),
);

/** Runs `body` against the real mobile delivery stack on a fresh SQLite file. */
export const withMobileDelivery = Effect.fn("withMobileDelivery")(
  function* <A, E>(
    body: Effect.Effect<A, E, MobileDeliveryServices | Scope.Scope>,
    proof: Layer.Layer<MobileDeliveryProof> = alwaysVerifiedProof,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-mobile-delivery-" });
    const disk = NodeSqliteClient.layer({ filename: `${dir}/mobile.sqlite` });
    return yield* Effect.gen(function* () {
      yield* runFactoryMobileDeliveryMigrations();
      return yield* body;
    }).pipe(
      Effect.provide(
        Layer.merge(mobileDeliveryLayer.pipe(Layer.provide(Layer.merge(disk, proof))), disk),
      ),
    );
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

/** A built Android artifact for `revision`, and a delivery of it to `deviceId`. */
export const seedAndroidDelivery = Effect.fn("seedAndroidDelivery")(function* (input: {
  readonly deliveryId: string;
  readonly deviceId: string;
  readonly revision: string;
  readonly appBuildVersion: string;
}) {
  const easBuildId = `eas-${input.deliveryId}`;
  const artifacts = yield* MobileArtifactStore;
  yield* artifacts.recordSubmittedBuild({
    platform: "android",
    candidateBuildId: `build:${input.revision.slice(0, 12)}:abcdefabcdef`,
    revision: input.revision,
    easBuildId,
    profile: "development",
  });
  yield* artifacts.completeBuild({
    easBuildId,
    buildEntry: {
      id: easBuildId,
      status: "FINISHED",
      platform: "ANDROID",
      appBuildVersion: input.appBuildVersion,
      message: `factory-effect-0123456789abcdef01234567 ${input.revision}`,
      artifacts: { buildUrl: `https://expo.dev/artifacts/eas/${easBuildId}.apk` },
    },
    artifactBytes: new TextEncoder().encode(easBuildId),
  });
  yield* MobileDeliveryStore.use((store) =>
    store.createDelivery({
      deliveryId: input.deliveryId,
      route: "build",
      platform: "android",
      deviceId: input.deviceId,
      revision: input.revision,
      easBuildId,
      expectedUpdateId: null,
      binding: {
        requestId: "request-1",
        createdByActorId: "owner",
        deviceSubject: "pm",
        deviceActorId: "pm",
      },
    }),
  );
  return { artifactUrl: `https://expo.dev/artifacts/eas/${easBuildId}.apk` };
});
