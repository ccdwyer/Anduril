import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EAS_SUBMIT_EFFECT_TYPE,
  EAS_UPDATE_EFFECT_TYPE,
  makeLoopbackEasTransport,
  type EasEffectPayload,
} from "../preview/EasPreviewSender.ts";
import { MobileArtifactStore } from "./MobileArtifactStore.ts";
import { recordingSubmittedMobileBuilds } from "./MobileArtifactRecordingTransport.ts";
import { withMobileDelivery } from "./MobileDelivery.testFixtures.ts";

const REVISION = "4".repeat(40);
const payload: EasEffectPayload = {
  requestId: "request-1",
  runId: "run-1",
  stepId: "step-1",
  testedHead: REVISION,
  buildId: `build:${REVISION.slice(0, 12)}:abcdefabcdef`,
  runtimeVersion: null,
  nativeFingerprint: null,
  verifiedOnBinaryId: "binary-1",
  platform: "android",
  profile: "development",
};
const DEFAULTS = { platform: "ios", profile: "preview" } as const;

const artifactRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    eas_build_id: string;
    platform: string;
    candidate_build_id: string;
    revision: string;
    profile: string;
    status: string;
  }>`SELECT eas_build_id, platform, candidate_build_id, revision, profile, status
     FROM factory_mobile_artifacts ORDER BY eas_build_id`;
});

it.effect("a confirmed device build is recorded as building, bound to its revision", () =>
  withMobileDelivery(
    Effect.gen(function* () {
      const artifacts = yield* MobileArtifactStore;
      const loopback = makeLoopbackEasTransport();
      const transport = recordingSubmittedMobileBuilds(loopback.transport, artifacts, DEFAULTS);
      const sent = yield* transport.submitBuild({
        effectKey: "effect-1",
        readbackKey: "readback-1",
        payload,
      });
      assert.strictEqual(sent._tag, "Confirmed");
      if (sent._tag !== "Confirmed") return;
      assert.deepStrictEqual(yield* artifactRows, [
        {
          eas_build_id: sent.record.easId,
          platform: "android",
          candidate_build_id: payload.buildId,
          revision: REVISION,
          profile: "development",
          status: "building",
        },
      ]);
      // Submitted is not built, so nothing can be verified or installed from it yet.
      assert.isTrue((yield* artifacts.getBuilt(sent.record.easId))._tag === "None");
    }),
  ),
);

it.effect(
  "updates, rejected builds and ledger failures record nothing and do not fail the send",
  () =>
    withMobileDelivery(
      Effect.gen(function* () {
        const artifacts = yield* MobileArtifactStore;
        const loopback = makeLoopbackEasTransport();
        const transport = recordingSubmittedMobileBuilds(loopback.transport, artifacts, DEFAULTS);

        const update = yield* transport.publishUpdate({
          effectKey: "effect-u",
          readbackKey: "readback-u",
          payload,
        });
        assert.strictEqual(update._tag, "Confirmed");

        const shortHead = yield* transport.submitBuild({
          effectKey: "effect-s",
          readbackKey: "readback-s",
          payload: { ...payload, testedHead: REVISION.slice(0, 12) },
        });
        assert.strictEqual(shortHead._tag, "Confirmed");

        loopback.setFailureMode("reject");
        const rejected = yield* transport.submitBuild({
          effectKey: "effect-r",
          readbackKey: "readback-r",
          payload,
        });
        assert.strictEqual(rejected._tag, "Rejected");

        assert.deepStrictEqual(yield* artifactRows, []);
      }),
    ),
);

it.effect("a build accepted before a timeout is recorded when readback finds it", () =>
  withMobileDelivery(
    Effect.gen(function* () {
      const artifacts = yield* MobileArtifactStore;
      const loopback = makeLoopbackEasTransport({ initialFailureMode: "timeout_after_accept" });
      const transport = recordingSubmittedMobileBuilds(loopback.transport, artifacts, DEFAULTS);
      yield* transport
        .submitBuild({ effectKey: "effect-t", readbackKey: "readback-t", payload })
        .pipe(Effect.flip);
      assert.deepStrictEqual(yield* artifactRows, []);

      const updateLookup = yield* transport.lookupByReadbackKey({
        readbackKey: "readback-t",
        payload,
        effectType: EAS_UPDATE_EFFECT_TYPE,
      });
      assert.strictEqual(updateLookup._tag, "Found");
      assert.deepStrictEqual(yield* artifactRows, []);

      const found = yield* transport.lookupByReadbackKey({
        readbackKey: "readback-t",
        payload,
        effectType: EAS_SUBMIT_EFFECT_TYPE,
      });
      assert.strictEqual(found._tag, "Found");
      const rows = yield* artifactRows;
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]!.revision, REVISION);
      assert.strictEqual(rows[0]!.status, "building");
    }),
  ),
);
