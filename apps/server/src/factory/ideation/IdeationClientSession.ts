import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import type { IdeationSessionSnapshot, ScreenshotAnnotationRecord } from "./IdeationEngine.ts";

type ArtifactStore = Option.Option<ArtifactStorePort["Service"]>;

/**
 * Marks on a screenshot the viewer may not open are dropped, not redacted, so not even their
 * count reaches them. With no artifact store wired, no mark can be checked, so none is shown.
 */
export const readableAnnotations = Effect.fn("IdeationClientSession.readableAnnotations")(
  function* (
    artifacts: ArtifactStore,
    viewer: SteeringAuthorId,
    requestId: string,
    annotations: ReadonlyArray<ScreenshotAnnotationRecord>,
  ) {
    if (annotations.length === 0) return annotations;
    if (Option.isNone(artifacts)) return [];
    const readable = yield* artifacts.value.listByRequest(FactoryRequestId.make(requestId), viewer);
    const ids = new Set<string>(readable.map((artifact) => artifact.artifactId));
    return annotations.filter((annotation) => ids.has(annotation.artifactId));
  },
);

/** The only way an engine session is handed to a person. */
export const clientSession = (
  artifacts: ArtifactStore,
  viewer: SteeringAuthorId,
  session: IdeationSessionSnapshot,
) =>
  readableAnnotations(artifacts, viewer, session.requestId, session.annotations).pipe(
    Effect.map((annotations): IdeationSessionSnapshot => ({ ...session, annotations })),
  );
