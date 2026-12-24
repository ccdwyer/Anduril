import type { RequestProgress } from "@t3tools/shared/factoryBoardStatus";
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { VerificationArtifact } from "@t3tools/contracts/factoryEvidence";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import { useFactoryRequestActivity } from "../activity/FactoryActivityPanel";
import {
  AnnotateScreenshotModal,
  type EarlierScreenshotAnnotation,
  type ScreenshotAnnotationSubmissionPayload,
} from "../evidence/AnnotateScreenshotModal";
import {
  factoryIdeationEnvironment,
  submitFactoryScreenshotAnnotations,
} from "../ideation/ideationRpc";
import { FactoryReviewPanels } from "../preview/FactoryReviewPanels";
import type { PreviewRevisionContext } from "../preview/PreviewCardList";
import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";

export interface FactoryB2SlotProps {
  readonly offline?: boolean | undefined;
  readonly expectedRunId?: string | null | undefined;
  readonly notice?: string | null | undefined;
  readonly waitsForCheck?: boolean | undefined;
  /** A checked build waits for this person, so "Review build" is the next step. */
  readonly decidable?: boolean | undefined;
  /** The request in the person's own words. */
  readonly request?: string | null | undefined;
  /** Shows only the "Review build" button until the review is open. */
  readonly buttonOnly?: boolean | undefined;
  readonly onReviewToggle?: ((open: boolean) => void) | undefined;
  readonly progress?: RequestProgress;
  readonly refreshProgress?: (() => void) | undefined;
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
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, requestId, userId, artifact, onClose } = props;

  const annotationsQuery = useEnvironmentQuery(
    factoryIdeationEnvironment.listScreenshotAnnotations({
      environmentId,
      input: { projectId, requestId, includeHistorical: true },
    }),
  );

  const { criterionId, intentRevision } = artifact.binding;
  // The starter appends the revision to its visible-check ID when a mark revises the request.
  const starter = /^visible:(.+):(\d+)$/.exec(criterionId);
  const earlierAnnotations: ReadonlyArray<EarlierScreenshotAnnotation> = (
    annotationsQuery.error ? [] : (annotationsQuery.data?.annotations ?? [])
  )
    .filter(
      (ann) =>
        ann.projectId === projectId &&
        ann.requestId === requestId &&
        ann.intentRevision <= intentRevision &&
        (ann.criterionId === criterionId ||
          (starter?.[2] === String(intentRevision) &&
            ann.criterionId === `visible:${starter[1]}:${ann.intentRevision}`)),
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
    const result = await submitFactoryScreenshotAnnotations(registry, environmentId, {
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
    if (!AsyncResult.isSuccess(result)) {
      throw new Error(gt`Failed to submit screenshot annotations.`);
    }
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
 * Stays inert on non-factory threads and mounts `<FactoryReviewPanels />` plus `<AnnotateScreenshotModal />`.
 */
export function FactoryB2Slot(props: FactoryB2SlotProps) {
  const { environmentId, requestId, activeThreadId, projectId, composerConnection } = props;
  const gt = useGT();
  const [reviewRequest, setReviewRequest] = useState<FactoryRequestId | null>(null);
  const reviewOpen = reviewRequest === requestId && projectId !== undefined;

  // Shared query atom with `FactoryActivityPanel`: zero extra network calls on non-factory threads.
  const { data: activity } = useFactoryRequestActivity({
    environmentId,
    requestId,
    waitForBinding: true,
  });

  const hasActivity = activity !== null && activity.projection.cursor > 0;
  const toggle =
    projectId !== undefined ? (
      <Button
        size="compact"
        variant={props.decidable && !reviewOpen ? "default" : "outline"}
        aria-expanded={reviewOpen}
        data-testid="factory-review-build"
        onClick={() => {
          setReviewRequest(reviewOpen ? null : requestId);
          props.onReviewToggle?.(!reviewOpen);
        }}
      >{gt`Review build`}</Button>
    ) : null;
  if (!reviewOpen && props.buttonOnly) return toggle;
  if (!reviewOpen && !hasActivity && !hasFactoryComposerActivity(composerConnection)) {
    return toggle;
  }

  const handleRequestRevision = (context: PreviewRevisionContext, prompt: string) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("factory:b2:request-revision", {
          detail: { environmentId, requestId, activeThreadId, context, prompt },
        }),
      );
    }
    focusComposerInput();
  };

  return (
    <>
      {toggle}
      <FactoryReviewPanels
        key={requestId}
        request={props.request}
        notice={props.notice}
        waitsForCheck={props.waitsForCheck}
        progress={props.progress ?? null}
        offline={props.offline}
        expectedRunId={props.expectedRunId}
        refreshProgress={props.refreshProgress}
        reviewOpen={reviewOpen}
        environmentId={environmentId}
        requestId={requestId}
        activeThreadId={activeThreadId}
        {...(projectId !== undefined ? { projectId } : {})}
        composerConnection={composerConnection}
        onRequestRevision={handleRequestRevision}
        {...(projectId !== undefined
          ? {
              renderScreenshotAnnotator: (artifact, userId, onClose) => (
                <ScreenshotAnnotatorHost
                  environmentId={environmentId}
                  projectId={projectId}
                  requestId={requestId}
                  userId={userId}
                  artifact={artifact}
                  onClose={onClose}
                />
              ),
            }
          : {})}
      />
    </>
  );
}
