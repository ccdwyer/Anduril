import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ArtifactStorePort } from "./ArtifactStorePort.ts";
import type { B2MediaResult, B2RpcSession } from "../../verification/VerificationGateways.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { factoryMediaResponseHeaders } from "../snapshots/SnapshotHttpHandler.ts";
import { isAmbientSnapshotId } from "./ArtifactStore.ts";

const EVIDENCE_MEDIA_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export interface EvidenceHttpResponse {
  readonly status: 200 | 403 | 404;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | string;
}

/**
 * B2-2: viewer-authorized verification artifact media handler implementing the evidence half of
 * Wave 0 `B2MediaGateway`. Never serves ambient snapshots (`404`); enforces `actor ∈ viewers`
 * (`403`) and security headers (`Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`).
 */
export class ArtifactHttpHandler extends Context.Service<
  ArtifactHttpHandler,
  {
    readonly readEvidenceArtifact: (
      artifactId: ArtifactId,
      session: B2RpcSession,
    ) => Effect.Effect<B2MediaResult>;
    readonly handleHttpRequest: (
      artifactId: ArtifactId,
      session: B2RpcSession,
    ) => Effect.Effect<EvidenceHttpResponse>;
  }
>()("t3/factory/evidence/artifacts/ArtifactHttpHandler") {}

const make = Effect.gen(function* () {
  const store = yield* ArtifactStorePort;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  const readEvidenceArtifact: ArtifactHttpHandler["Service"]["readEvidenceArtifact"] = Effect.fn(
    "ArtifactHttpHandler.readEvidenceArtifact",
  )(function* (artifactId, session) {
    if (!session.scopes.includes(AuthOrchestrationReadScope)) {
      return { _tag: "Forbidden", message: "Artifact read access required." } as const;
    }
    if (isAmbientSnapshotId(artifactId)) {
      return {
        _tag: "NotFound",
        message: `Verification artifact ${artifactId} not found.`,
      } as const;
    }
    const projectRoles = yield* resolveProjectRoles();
    let viewer = identity.actorOf(session);
    if (Option.isSome(projectRoles)) {
      const principalOpt = yield* projectRoles.value
        .resolveActor(session)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(principalOpt)) {
        return {
          _tag: "Forbidden",
          message: "Authenticated session is not mapped to a registered project principal.",
        } as const;
      }
      viewer = principalOpt.value.actorId;
      const metadata = yield* store.get(artifactId, viewer).pipe(Effect.result);
      if (metadata._tag === "Failure") {
        return { _tag: "Forbidden", message: "Artifact access denied." } as const;
      }
      if (Option.isNone(metadata.success)) {
        return { _tag: "NotFound", message: "Artifact unavailable." } as const;
      }
      const allowed = yield* projectRoles.value
        .canAccessRequest(viewer, metadata.success.value.requestId, "read_artifact")
        .pipe(Effect.orElseSucceed(() => false));
      if (!allowed) {
        return { _tag: "Forbidden", message: "Artifact access denied." } as const;
      }
    } else if (viewer === null) {
      return {
        _tag: "Forbidden",
        message: "Authenticated session has no permitted viewer identity.",
      } as const;
    }
    const proof = yield* store.readBytes(artifactId, viewer).pipe(Effect.result);
    if (proof._tag === "Failure") {
      return proof.failure.reason === "not_permitted"
        ? ({ _tag: "Forbidden", message: "Artifact access denied." } as const)
        : ({ _tag: "NotFound", message: "Artifact unavailable." } as const);
    }
    const { artifact, bytes } = proof.success;
    // Project membership can change while the blob backend is loading the proof.
    if (
      Option.isSome(projectRoles) &&
      !(yield* projectRoles.value
        .canAccessRequest(viewer, artifact.requestId, "read_artifact")
        .pipe(Effect.orElseSucceed(() => false)))
    ) {
      return { _tag: "Forbidden", message: "Artifact access denied." } as const;
    }
    return { _tag: "Ok", bytes, mimeType: artifact.mimeType } as const;
  });

  const handleHttpRequest: ArtifactHttpHandler["Service"]["handleHttpRequest"] = Effect.fn(
    "ArtifactHttpHandler.handleHttpRequest",
  )(function* (artifactId, session) {
    const result = yield* readEvidenceArtifact(artifactId, session);
    switch (result._tag) {
      case "Ok":
        return {
          status: 200,
          headers: factoryMediaResponseHeaders(result.mimeType),
          body: result.bytes,
        };
      case "Forbidden":
        return {
          status: 403,
          headers: {
            ...EVIDENCE_MEDIA_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
          },
          body: result.message,
        };
      case "NotFound":
        return {
          status: 404,
          headers: {
            ...EVIDENCE_MEDIA_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
          },
          body: result.message,
        };
    }
  });

  return ArtifactHttpHandler.of({
    readEvidenceArtifact,
    handleHttpRequest,
  });
});

export const layer = Layer.effect(ArtifactHttpHandler, make);
