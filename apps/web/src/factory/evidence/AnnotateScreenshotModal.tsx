import { useGT } from "gt-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";

import {
  AnnotateStage,
  toReviewMarks,
  withShape,
  type DraftMark,
  type MarkDispositionResult,
  type MarkShape,
  type ReviewMark,
  type Size,
} from "./AnnotateStage";

const MAX_SCREENSHOT_MARKS = 20;

export interface ScreenshotArtifactBinding {
  readonly artifactId: string;
  readonly artifactSha256: string;
  readonly headSha: string;
  readonly buildId: string;
  readonly criterionId: string;
  readonly intentRevision: number;
  readonly imageUrl: string;
  readonly imageAlt?: string;
  readonly imageSize?: Size;
}

export interface EarlierScreenshotAnnotation {
  readonly annotationId: string;
  readonly intentRevision: number;
  readonly historical: boolean;
  readonly marks: ReadonlyArray<ReviewMark>;
  readonly dispositions: ReadonlyArray<{
    readonly markNumber: number;
    readonly result: MarkDispositionResult;
    readonly reason: string;
  }>;
}

export interface ScreenshotAnnotationSubmissionPayload {
  readonly artifactId: string;
  readonly artifactSha256: string;
  readonly headSha: string;
  readonly buildId: string;
  readonly criterionId: string;
  readonly intentRevision: number;
  readonly submissionId: string;
  readonly marks: ReadonlyArray<ReviewMark>;
  readonly note: string;
}

export interface AnnotateScreenshotModalProps {
  readonly open: boolean;
  readonly userId: string;
  readonly binding: ScreenshotArtifactBinding;
  readonly earlierAnnotations?: ReadonlyArray<EarlierScreenshotAnnotation>;
  readonly onSubmit: (payload: ScreenshotAnnotationSubmissionPayload) => void | Promise<void>;
  readonly onClose: () => void;
}

interface StoredDraft {
  readonly submissionId: string;
  readonly marks: ReadonlyArray<DraftMark>;
  readonly note: string;
}

const makeId = (prefix: string): string => `${prefix}:${randomUUID()}`;

/** LocalStorage key scoped strictly per `(userId, artifactId)` (ported from DC AnnotateScreen). */
export const annotateDraftStorageKey = (userId: string, artifactId: string): string =>
  `factory:annotate-draft:${encodeURIComponent(userId)}:${encodeURIComponent(artifactId)}`;

const createEmptyDraft = (): StoredDraft => ({
  submissionId: makeId("sub"),
  marks: [],
  note: "",
});

const loadStoredDraft = (key: string): StoredDraft => {
  if (typeof window === "undefined" || !window.localStorage) return createEmptyDraft();
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return createEmptyDraft();
    const parsed = JSON.parse(raw) as Partial<StoredDraft>;
    if (
      typeof parsed.submissionId === "string" &&
      Array.isArray(parsed.marks) &&
      typeof parsed.note === "string"
    ) {
      return {
        submissionId: parsed.submissionId,
        marks: parsed.marks,
        note: parsed.note,
      };
    }
  } catch {
    // Ignore corrupt local draft
  }
  return createEmptyDraft();
};

const syncStoredDraft = (key: string, draft: StoredDraft): void => {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    if (draft.marks.length > 0 || draft.note.length > 0) {
      window.localStorage.setItem(key, JSON.stringify(draft));
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota failures
  }
};

const clearStoredDraft = (key: string): void => {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage failures
  }
};

const DISPOSITION_STYLE: Readonly<Record<MarkDispositionResult, string>> = {
  changed: "border-success/40 bg-success/15 text-success-foreground",
  unchanged: "border-error/40 bg-error-surface text-error-foreground",
  unchecked: "border-warning/40 bg-warning-surface text-warning-foreground",
};

interface AnnotateScreenshotModalBodyProps {
  readonly storageKey: string;
  readonly binding: ScreenshotArtifactBinding;
  readonly earlierAnnotations: ReadonlyArray<EarlierScreenshotAnnotation>;
  readonly onSubmit: (payload: ScreenshotAnnotationSubmissionPayload) => void | Promise<void>;
  readonly onClose: () => void;
}

function AnnotateScreenshotModalBody(props: AnnotateScreenshotModalBodyProps) {
  const gt = useGT();
  const { storageKey, binding, earlierAnnotations, onSubmit, onClose } = props;

  const [draft, setDraft] = useState<StoredDraft>(() => loadStoredDraft(storageKey));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showEarlier, setShowEarlier] = useState(true);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const commitDraft = (updater: (prev: StoredDraft) => StoredDraft) => {
    setDraft((prev) => {
      const next = updater(prev);
      syncStoredDraft(storageKey, next);
      return next;
    });
  };

  const imageSize: Size = binding.imageSize ?? { width: 1200, height: 800 };
  const earlierMarks: ReadonlyArray<ReviewMark> = showEarlier
    ? earlierAnnotations.flatMap((ann) => ann.marks)
    : [];

  const handleAddMark = (shape: MarkShape) => {
    if (draft.marks.length >= MAX_SCREENSHOT_MARKS) {
      setError(gt`Maximum of ${{ max: MAX_SCREENSHOT_MARKS }} marks per review.`);
      return;
    }
    const id = makeId("mark");
    const nextMark: DraftMark =
      shape.kind === "box"
        ? { id, kind: "box", x: shape.x, y: shape.y, w: shape.w ?? 0, h: shape.h ?? 0, comment: "" }
        : { id, kind: "pin", x: shape.x, y: shape.y, comment: "" };
    commitDraft((prev) => ({ ...prev, marks: [...prev.marks, nextMark] }));
    setSelectedId(id);
    setError(null);
  };

  const handleReshapeMark = (id: string, shape: MarkShape) => {
    commitDraft((prev) => ({
      ...prev,
      marks: prev.marks.map((m) => (m.id === id ? withShape(m, shape) : m)),
    }));
  };

  const handleCommentChange = (id: string, comment: string) => {
    commitDraft((prev) => ({
      ...prev,
      marks: prev.marks.map((m) => (m.id === id ? { ...m, comment } : m)),
    }));
  };

  const handleRemoveMark = (id: string) => {
    commitDraft((prev) => ({
      ...prev,
      marks: prev.marks.filter((m) => m.id !== id),
    }));
    if (selectedId === id) setSelectedId(null);
  };

  const handleCancel = () => {
    if (draft.marks.length > 0 || draft.note.trim().length > 0) {
      setConfirmDiscard(true);
      return;
    }
    clearStoredDraft(storageKey);
    onClose();
  };

  const handleDiscard = () => {
    clearStoredDraft(storageKey);
    setDraft(createEmptyDraft());
    setConfirmDiscard(false);
    onClose();
  };

  const handleSubmit = async () => {
    if (submitting) return;
    if (draft.marks.length === 0) {
      setError(gt`Add at least one pin or box mark before sending.`);
      return;
    }
    const missingCommentIdx = draft.marks.findIndex((m) => m.comment.trim().length === 0);
    if (missingCommentIdx !== -1) {
      setError(gt`Add a comment for mark #${{ n: missingCommentIdx + 1 }} before sending.`);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        artifactId: binding.artifactId,
        artifactSha256: binding.artifactSha256,
        headSha: binding.headSha,
        buildId: binding.buildId,
        criterionId: binding.criterionId,
        intentRevision: binding.intentRevision,
        submissionId: draft.submissionId,
        marks: toReviewMarks(draft.marks),
        note: draft.note.trim(),
      });
      clearStoredDraft(storageKey);
      setDraft(createEmptyDraft());
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt`Failed to submit screenshot annotations.`,
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="annotate-screenshot-heading"
      data-testid="annotate-screenshot-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/40 p-4 text-xs"
    >
      <div className="flex max-h-[92vh] w-full max-w-5xl flex-col gap-3 overflow-hidden rounded-lg border border-border bg-background p-4 shadow-xl">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-2">
          <div>
            <h2 id="annotate-screenshot-heading" className="text-sm font-semibold text-foreground">
              {gt`Annotate verification screenshot`}
            </h2>
            <p className="text-2xs text-muted-foreground">
              {gt`Click to place a pin or drag to draw a box. Each mark requires a comment.`}
            </p>
          </div>

          <dl
            data-testid="annotate-binding-summary"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-3xs text-muted-foreground"
          >
            <span>{gt`artifact: ${{ id: binding.artifactId }}`}</span>
            <span>{gt`head: ${{ head: binding.headSha }}`}</span>
            <span>{gt`build: ${{ build: binding.buildId }}`}</span>
            <span>{gt`criterion: ${{ criterion: binding.criterionId }}`}</span>
            <span>{gt`rev: ${{ rev: binding.intentRevision }}`}</span>
          </dl>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-3">
          <div className="md:col-span-2">
            <AnnotateStage
              src={binding.imageUrl}
              alt={binding.imageAlt ?? binding.artifactId}
              image={imageSize}
              marks={draft.marks}
              earlier={earlierMarks}
              selectedId={selectedId}
              disabled={submitting}
              tools={
                earlierAnnotations.length > 0 ? (
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={showEarlier}
                      onChange={(e) => setShowEarlier(e.target.checked)}
                    />
                    <span>{gt`Show earlier marks`}</span>
                  </label>
                ) : null
              }
              onAdd={handleAddMark}
              onChange={handleReshapeMark}
              onSelect={setSelectedId}
              onOpen={setSelectedId}
              onRemove={handleRemoveMark}
            />
          </div>

          <div className="flex flex-col gap-3">
            <div className="space-y-2">
              <h3 className="font-semibold text-foreground">
                {gt`Marks (${{ count: draft.marks.length }})`}
              </h3>
              {draft.marks.length === 0 ? (
                <p className="text-2xs text-muted-foreground">
                  {gt`No marks yet. Click or drag on the screenshot to add one.`}
                </p>
              ) : (
                <ol className="space-y-2">
                  {draft.marks.map((mark, idx) => {
                    const n = idx + 1;
                    return (
                      <li
                        key={mark.id}
                        data-testid={`mark-list-item-${n}`}
                        className={`space-y-1.5 rounded border p-2 ${
                          selectedId === mark.id
                            ? "border-primary bg-primary/5"
                            : "border-border bg-muted/20"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-2xs font-semibold text-foreground">
                            #{n} · {mark.kind} ({mark.x.toFixed(2)}, {mark.y.toFixed(2)})
                          </span>
                          <button
                            type="button"
                            data-testid={`remove-mark-${n}`}
                            disabled={submitting}
                            onClick={() => handleRemoveMark(mark.id)}
                            className="text-2xs text-destructive hover:underline"
                          >
                            {gt`Remove`}
                          </button>
                        </div>
                        <textarea
                          rows={2}
                          aria-label={gt`Comment for mark ${{ n }}`}
                          data-testid={`mark-comment-${n}`}
                          value={mark.comment}
                          disabled={submitting}
                          placeholder={gt`Describe what should change here…`}
                          onFocus={() => setSelectedId(mark.id)}
                          onChange={(event) => handleCommentChange(mark.id, event.target.value)}
                          className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                        />
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>

            <label className="space-y-1">
              <span className="block font-medium text-foreground">
                {gt`Note for the whole screenshot (optional)`}
              </span>
              <textarea
                rows={2}
                data-testid="annotate-whole-note"
                value={draft.note}
                disabled={submitting}
                onChange={(event) => commitDraft((prev) => ({ ...prev, note: event.target.value }))}
                className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>

            {earlierAnnotations.length > 0 && (
              <div
                data-testid="earlier-dispositions-panel"
                className="space-y-2 border-t border-border pt-2"
              >
                <h4 className="font-semibold text-foreground">{gt`Prior mark dispositions`}</h4>
                <ul className="space-y-1.5">
                  {earlierAnnotations.flatMap((ann) =>
                    ann.dispositions.map((disp) => (
                      <li
                        key={`${ann.annotationId}-${disp.markNumber}`}
                        className="flex flex-col gap-0.5 rounded border border-border/80 bg-muted/20 p-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-2xs font-medium">
                            {gt`Mark #${{ n: disp.markNumber }} (rev ${{ rev: ann.intentRevision }})`}
                          </span>
                          <span
                            data-testid={`disposition-badge-${disp.markNumber}`}
                            className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-semibold ${DISPOSITION_STYLE[disp.result]}`}
                          >
                            {disp.result}
                          </span>
                        </div>
                        <p className="text-2xs text-muted-foreground">{disp.reason}</p>
                      </li>
                    )),
                  )}
                </ul>
              </div>
            )}
          </div>
        </div>

        <div className="space-y-2 border-t border-border pt-2">
          {error !== null && (
            <p data-testid="annotate-error" role="alert" className="text-destructive">
              {error}
            </p>
          )}

          {confirmDiscard ? (
            <div
              data-testid="annotate-discard-confirm"
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning-surface p-2 text-warning-foreground"
            >
              <span>{gt`Discard your unsent marks for this screenshot?`}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(false)}
                  className="rounded border border-border bg-background px-2.5 py-1 text-foreground hover:bg-muted"
                >
                  {gt`Keep editing`}
                </button>
                <button
                  type="button"
                  data-testid="confirm-discard-btn"
                  onClick={handleDiscard}
                  className="rounded bg-destructive px-2.5 py-1 font-medium text-destructive-foreground"
                >
                  {gt`Discard`}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                data-testid="annotate-cancel-btn"
                disabled={submitting}
                onClick={handleCancel}
                className="rounded border border-border bg-background px-3 py-1.5 font-medium hover:bg-muted disabled:opacity-50"
              >
                {gt`Cancel`}
              </button>
              <button
                type="button"
                data-testid="annotate-submit-btn"
                disabled={submitting || draft.marks.length === 0}
                onClick={() => void handleSubmit()}
                className="rounded bg-primary px-3 py-1.5 font-medium text-primary-foreground disabled:opacity-50"
              >
                {submitting
                  ? gt`Sending…`
                  : gt`Submit annotations (${{ count: draft.marks.length }})`}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Port of `damage-control/web/src/review/AnnotateScreen.tsx`: modal screenshot markup editor
 * bound strictly to `(artifactId, artifactSha256, headSha, buildId, criterionId, intentRevision)`,
 * retaining local drafts per `(userId, artifactId)` and rendering per-mark dispositions.
 */
export function AnnotateScreenshotModal(props: AnnotateScreenshotModalProps) {
  const { open, userId, binding, earlierAnnotations = [], onSubmit, onClose } = props;
  if (!open) return null;
  const storageKey = annotateDraftStorageKey(userId, binding.artifactId);
  return (
    <AnnotateScreenshotModalBody
      key={storageKey}
      storageKey={storageKey}
      binding={binding}
      earlierAnnotations={earlierAnnotations}
      onSubmit={onSubmit}
      onClose={onClose}
    />
  );
}
