import { FactoryIntentRevision, FactoryRequestId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { SessionStore } from "../../auth/SessionStore.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { checkCandidateProof } from "../evidence/checkCandidateProof.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { currentVerifiedPreview } from "../preview/CandidatePreviewTurn.ts";
import { MobileDeliveryProof, MobileDeviceDirectory } from "./MobileDeliveryPorts.ts";

const unreadable = { verified: false, reason: "The build's proof could not be read." } as const;

/** Reads the verifier's evidence for the request's current candidate; never writes to it. */
export const layerVerifierProof = Layer.effect(
  MobileDeliveryProof,
  Effect.gen(function* () {
    const ledger = yield* ExecutionLedgerStore;
    const verdicts = yield* VerdictPort;
    const evidence = yield* ArtifactStorePort;

    const current = (requestId: string) =>
      currentVerifiedPreview(ledger, FactoryRequestId.make(requestId));

    const candidateRevision = Effect.fn("MobileDeliveryProof.candidateRevision")(
      function* (requestId: string) {
        const found = yield* current(requestId);
        return found ? Option.some(found.manifest.headSha) : Option.none<string>();
      },
      Effect.orElseSucceed(() => Option.none<string>()),
    );

    const currentVerdict = Effect.fn("MobileDeliveryProof.currentVerdict")(
      function* (input: Parameters<MobileDeliveryProof["Service"]["currentVerdict"]>[0]) {
        const found = yield* current(input.requestId);
        if (!found) {
          return { verified: false, reason: "The request has no current verified candidate." };
        }
        const { manifest, revision } = found;
        if (
          manifest.headSha !== input.artifact.revision ||
          manifest.buildId !== input.artifact.candidateBuildId
        ) {
          return {
            verified: false,
            reason: "This build is not the request's current verified candidate.",
          };
        }
        const proof = yield* checkCandidateProof(
          manifest,
          {
            viewerActorId: SteeringAuthorId.make(input.viewerActorId),
            expectedIntentRevision: FactoryIntentRevision.make(revision),
            previewPlatforms: [input.artifact.platform],
            disallowExceptions: true,
          },
          verdicts,
          evidence,
        );
        return proof.blockingReasons.length === 0
          ? { verified: true as const }
          : { verified: false as const, reason: proof.blockingReasons.join("; ") };
      },
      Effect.orElseSucceed(() => unreadable),
    );

    return MobileDeliveryProof.of({ candidateRevision, currentVerdict });
  }),
);

/** A device is an active session of this server; phones and tablets both run the mobile app. */
export const layerSessionDirectory = Layer.effect(
  MobileDeviceDirectory,
  Effect.gen(function* () {
    const sessions = yield* SessionStore;
    const lookup = Effect.fn("MobileDeviceDirectory.lookup")(
      function* (sessionId: Parameters<MobileDeviceDirectory["Service"]["lookup"]>[0]) {
        const active = yield* sessions.listActive();
        const found = active.find((session) => session.sessionId === sessionId);
        return found
          ? Option.some({
              subject: found.subject,
              scopes: found.scopes,
              mobile: found.client.deviceType === "mobile" || found.client.deviceType === "tablet",
            })
          : Option.none();
      },
      Effect.orElseSucceed(() => Option.none()),
    );
    return MobileDeviceDirectory.of({ lookup });
  }),
);
