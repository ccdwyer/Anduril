import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { SessionStore } from "../../auth/SessionStore.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { ExecutionLedgerError, ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { layerSessionDirectory, layerVerifierProof } from "./MobileDeliveryAdapters.ts";
import type { MobileArtifactRecord } from "./MobileArtifactStore.ts";
import { MobileDeliveryProof, MobileDeviceDirectory } from "./MobileDeliveryPorts.ts";

const REVISION = "3".repeat(40);
const BUILD = `build:${REVISION.slice(0, 12)}:abcdefabcdef`;

const artifact = (overrides: Partial<MobileArtifactRecord> = {}): MobileArtifactRecord => ({
  easBuildId: "eas-ios-1",
  platform: "ios",
  candidateBuildId: BUILD,
  revision: REVISION,
  profile: "development",
  sha256: "a".repeat(64),
  runtimeVersion: null,
  nativeFingerprint: null,
  appBuildVersion: "12",
  appIdentifier: null,
  artifactUrl: "https://expo.dev/artifacts/eas/ios-1.ipa",
  completedAtMs: 1,
  ...overrides,
});

const correlation = {
  correlationId: "corr-1",
  projectId: "project-1",
  requestId: "request-1",
  intentRevision: 2,
  status: "verifying",
  interpretedRunId: null,
};
const manifest = {
  candidateId: "candidate-1",
  correlationId: "corr-1",
  projectId: "project-1",
  requestId: "request-1",
  runId: "run-1",
  attemptId: "attempt-1",
  headSha: REVISION,
  buildId: BUILD,
  status: "committed",
};

const ledger = (state: "verified" | "none" | "broken") =>
  Layer.succeed(ExecutionLedgerStore, {
    getCorrelationByRequest: () =>
      state === "broken"
        ? Effect.fail(new ExecutionLedgerError({ reason: "store", message: "disk gone" }))
        : Effect.succeed(state === "verified" ? Option.some(correlation) : Option.none()),
    getCorrelationByInterpretedRun: () => Effect.succeedNone,
    getLatestCandidateManifest: () => Effect.succeedSome(manifest),
    getCandidateVerification: () => Effect.succeed({ intentRevision: 2, status: "verified" }),
    isDeliveryCurrent: () => Effect.succeed(true),
  } as unknown as ExecutionLedgerStore["Service"]);

// Every check below must refuse before the proof bytes are read, so these ports must not be used.
const unusedProofPorts = Layer.mergeAll(
  Layer.succeed(VerdictPort, {} as VerdictPort["Service"]),
  Layer.succeed(ArtifactStorePort, {} as ArtifactStorePort["Service"]),
);

const withProof = <A, E>(
  state: "verified" | "none" | "broken",
  body: Effect.Effect<A, E, MobileDeliveryProof>,
) =>
  body.pipe(
    Effect.provide(
      layerVerifierProof.pipe(Layer.provide(Layer.merge(ledger(state), unusedProofPorts))),
    ),
  );

it.effect("only the request's current verified candidate build can read verified", () =>
  Effect.gen(function* () {
    const verdictFor = (state: "verified" | "none" | "broken", record: MobileArtifactRecord) =>
      withProof(
        state,
        MobileDeliveryProof.use((proof) =>
          proof.currentVerdict({
            requestId: "request-1",
            artifact: record,
            viewerActorId: "olive",
          }),
        ),
      );
    const revisionFor = (state: "verified" | "none" | "broken") =>
      withProof(
        state,
        MobileDeliveryProof.use((proof) => proof.candidateRevision("request-1")),
      );

    assert.deepStrictEqual(yield* revisionFor("verified"), Option.some(REVISION));
    assert.deepStrictEqual(yield* revisionFor("none"), Option.none());
    assert.deepStrictEqual(yield* revisionFor("broken"), Option.none());

    assert.deepStrictEqual(yield* verdictFor("none", artifact()), {
      verified: false,
      reason: "The request has no current verified candidate.",
    });
    const otherBuild = yield* verdictFor("verified", artifact({ candidateBuildId: "build:other" }));
    const otherRevision = yield* verdictFor("verified", artifact({ revision: "4".repeat(40) }));
    for (const verdict of [otherBuild, otherRevision]) {
      assert.deepStrictEqual(verdict, {
        verified: false,
        reason: "This build is not the request's current verified candidate.",
      });
    }
    assert.deepStrictEqual(yield* verdictFor("broken", artifact()), {
      verified: false,
      reason: "The build's proof could not be read.",
    });
  }),
);

it.effect("a device is an active phone or tablet session, named by its account", () => {
  const session = (sessionId: string, subject: string, deviceType: string) => ({
    sessionId: AuthSessionId.make(sessionId),
    subject,
    scopes: [],
    client: { deviceType },
  });
  const sessions = Layer.succeed(SessionStore, {
    listActive: () =>
      Effect.succeed([
        session("s-phone", "alex", "mobile"),
        session("s-tablet", "alex", "tablet"),
        session("s-desktop", "alex", "desktop"),
      ]),
  } as unknown as SessionStore["Service"]);
  return Effect.gen(function* () {
    const directory = yield* MobileDeviceDirectory;
    const look = (id: string) => directory.lookup(AuthSessionId.make(id));
    assert.deepStrictEqual(
      yield* look("s-phone"),
      Option.some({ subject: "alex", scopes: [], mobile: true }),
    );
    assert.deepStrictEqual(
      yield* look("s-tablet"),
      Option.some({ subject: "alex", scopes: [], mobile: true }),
    );
    assert.deepStrictEqual(
      yield* look("s-desktop"),
      Option.some({ subject: "alex", scopes: [], mobile: false }),
    );
    assert.deepStrictEqual(yield* look("s-revoked"), Option.none());
  }).pipe(Effect.provide(layerSessionDirectory.pipe(Layer.provide(sessions))));
});
