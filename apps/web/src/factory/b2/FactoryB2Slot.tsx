import { RegistryContext } from "@effect/atom-react";
import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  FactoryRequestId,
  ProjectId,
  ThreadId,
  VerificationArtifact,
} from "@t3tools/contracts";
import { useContext, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentQuery } from "../../state/query";
import { factoryActivityEnvironment } from "../activity/state";
import {
  AnnotateScreenshotModal,
  type EarlierScreenshotAnnotation,
  type ScreenshotAnnotationSubmissionPayload,
} from "../evidence/AnnotateScreenshotModal";
import {
  factoryIdeationEnvironment,
  submitFactoryScreenshotAnnotations,
} from "../ideation/ideationRpc";
import { FactoryB2Panels } from "../preview/FactoryB2Panels";
import type { PreviewRevisionContext } from "../preview/PreviewCardList";
import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";

export interface FactoryB2SlotProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly activeThreadId: ThreadId;
  readonly projectId?: ProjectId;
  readonly composerConnection: FactoryComposerConnection | "checking" | null;
}

const hasFactoryComposerActivity = (
  connection: FactoryComposerConnection | "checking" | null,
): connection is FactoryComposerConnection => {
  if (connection === null || connection === "checking") return false;
  const { snapshot } = connection;
  return (
    snapshot.active ||
    snapshot.targets.length > 0 ||
    snapshot.records.length > 0 ||
    snapshot.intentRevision > 0 ||
    snapshot.stopHolds.length > 0 ||
    snapshot.failedStops.length > 0 ||
    snapshot.unheldSends.length > 0 ||
    snapshot.unrecordedAgentMessages.length > 0
  );
};

const focusComposerInput = (): void => {
  if (typeof document === "undefined") return;
  const factoryTextarea = document.querySelector<HTMLTextAreaElement>(
    '[data-factory-composer="true"] textarea',
  );
  if (factoryTextarea !== null) {
    factoryTextarea.focus();
    const end = factoryTextarea.value.length;
    factoryTextarea.setSelectionRange(end, end);
    return;
  }
  const fallbackInput = document.querySelector<HTMLElement>(
    '[data-testid="composer-editor"], [contenteditable="true"]',
  );
  fallbackInput?.focus();
};

interface ScreenshotAnnotatorHostProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly userId: string;
  readonly artifact: VerificationArtifact;
  readonly onClose: () => void;
}

function ScreenshotAnnotatorHost(props: ScreenshotAnnotatorHostProps) {
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, requestId, userId, artifact, onClose } = props;

  const annotationsQuery = useEnvironmentQuery(
    factoryIdeationEnvironment.listScreenshotAnnotations({
      environmentId,
      input: { projectId, requestId, includeHistorical: true },
    }),
  );

  const earlierAnnotations: ReadonlyArray<EarlierScreenshotAnnotation> = (
    annotationsQuery.data?.annotations ?? []
  )
    .filter(
      (ann) =>
        ann.artifactId === artifact.artifactId || ann.criterionId === artifact.binding.criterionId,
    )
    .map((ann) => ({
      annotationId: ann.annotationId,
      intentRevision: ann.intentRevision,
      historical: ann.historical,
      marks: ann.marks.map((mark) => ({
        n: mark.n,
        kind: mark.kind,
        x: mark.x,
        y: mark.y,
        ...(mark.w !== undefined ? { w: mark.w } : {}),
        ...(mark.h !== undefined ? { h: mark.h } : {}),
        comment: mark.comment,
      })),
      dispositions: ann.dispositions,
    }));

  const handleSubmit = async (payload: ScreenshotAnnotationSubmissionPayload) => {
    await submitFactoryScreenshotAnnotations(registry, environmentId, {
      projectId,
      requestId,
      artifactId: payload.artifactId,
      artifactSha256: payload.artifactSha256,
      headSha: payload.headSha,
      buildId: payload.buildId,
      criterionId: payload.criterionId,
      intentRevision: payload.intentRevision,
      submissionId: payload.submissionId,
      marks: payload.marks.map((mark) => ({
        n: mark.n,
        kind: mark.kind,
        x: mark.x,
        y: mark.y,
        ...(mark.w !== undefined ? { w: mark.w } : {}),
        ...(mark.h !== undefined ? { h: mark.h } : {}),
        comment: mark.comment,
      })),
      ...(payload.note.length > 0 ? { note: payload.note } : {}),
    });
    annotationsQuery.refresh();
  };

  return (
    <AnnotateScreenshotModal
      open={true}
      userId={userId}
      binding={{
        artifactId: artifact.artifactId,
        artifactSha256: artifact.binding.contentSha256,
        headSha: artifact.binding.headRevision,
        buildId: artifact.binding.buildId,
        criterionId: artifact.binding.criterionId,
        intentRevision: artifact.binding.intentRevision,
        imageUrl: `/api/factory/evidence/${encodeURIComponent(artifact.artifactId)}/content`,
        imageAlt: artifact.artifactId,
      }}
      earlierAnnotations={earlierAnnotations}
      onSubmit={handleSubmit}
      onClose={onClose}
    />
  );
}

/**
 * Milestone B2 UI integration seam mounted beside `FactoryActivityPanel` in `ChatView`.
 * Stays inert on non-factory threads and mounts `<FactoryB2Panels />` plus `<AnnotateScreenshotModal />`.
 */
export function FactoryB2Slot(props: FactoryB2SlotProps) {
  const { environmentId, requestId, activeThreadId, projectId, composerConnection } = props;
  const setPrompt = useComposerDraftStore((state) => state.setPrompt);
  const [annotatingArtifact, setAnnotatingArtifact] = useState<VerificationArtifact | null>(null);

  // Shared query atom with `FactoryActivityPanel`: zero extra network calls on non-factory threads.
  const { data: activity } = useEnvironmentQuery<FactoryActivityClientState, unknown>(
    factoryActivityEnvironment.activity({
      environmentId,
      input: { requestId },
    }),
  );

  const hasActivity = activity !== null && activity.projection.cursor > 0;
  if (!hasActivity && !hasFactoryComposerActivity(composerConnection)) {
    return null;
  }

  const handleRequestRevision = (context: PreviewRevisionContext) => {
    const target = scopeThreadRef(environmentId, activeThreadId);
    const prompt = `Revision for ${context.artifactKind} (${context.artifactIdentity}, head ${context.testedHead}, intent rev ${context.intentRevision}): `;
    setPrompt(target, prompt);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("factory:b2:request-revision", {
          detail: { environmentId, requestId, activeThreadId, context, prompt },
        }),
      );
    }
    focusComposerInput();
  };

  const userId =
    composerConnection !== null &&
    composerConnection !== "checking" &&
    composerConnection.author !== null
      ? composerConnection.author
      : "anonymous";

  return (
    <>
      <FactoryB2Panels
        environmentId={environmentId}
        requestId={requestId}
        activeThreadId={activeThreadId}
        {...(projectId !== undefined ? { projectId } : {})}
        composerConnection={composerConnection}
        onRequestRevision={handleRequestRevision}
        {...(projectId !== undefined
          ? {
              onAnnotateScreenshot: (artifact: VerificationArtifact) =>
                setAnnotatingArtifact(artifact),
            }
          : {})}
      />
      {annotatingArtifact !== null && projectId !== undefined ? (
        <ScreenshotAnnotatorHost
          environmentId={environmentId}
          projectId={projectId}
          requestId={requestId}
          userId={userId}
          artifact={annotatingArtifact}
          onClose={() => setAnnotatingArtifact(null)}
        />
      ) : null}
    </>
  );
}
