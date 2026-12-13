import { useGT } from "gt-react";
import { useState, useLayoutEffect, useRef } from "react";

import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { useScreenshotImage } from "./AnnotateScreenshotImage";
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
  readonly attempted?: true;
  readonly marks: ReadonlyArray<DraftMark>;
  readonly note: string;
}

const makeId = (prefix: string): string => `${prefix}:${randomUUID()}`;

export const annotateDraftStorageKey = (
  userId: string,
  binding: ScreenshotArtifactBinding,
): string =>
  "factory:annotate-draft:v2:" +
  JSON.stringify([
    userId,
    binding.artifactId,
    binding.artifactSha256,
    binding.headSha,
    binding.buildId,
    binding.criterionId,
    binding.intentRevision,
  ]);

function validMark(m: DraftMark) {
  return (
    m &&
    typeof m.id === "string" &&
    m.id.length > 0 &&
    typeof m.comment === "string" &&
    Number.isFinite(m.x) &&
    Number.isFinite(m.y) &&
    m.x >= 0 &&
    m.y >= 0 &&
    m.x <= 1 &&
    m.y <= 1 &&
    (m.kind === "pin" ||
      (m.kind === "box" &&
        typeof m.w === "number" &&
        typeof m.h === "number" &&
        m.w > 0 &&
        m.h > 0 &&
        m.x + m.w <= 1 &&
        m.y + m.h <= 1))
  );
}

const createEmptyDraft = (): StoredDraft => ({
  submissionId: makeId("sub"),
  marks: [],
  note: "",
});

const parseStoredDraft = (raw: string | null): StoredDraft | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredDraft>;
    if (
      typeof parsed.submissionId === "string" &&
      parsed.submissionId.trim().length > 0 &&
      Array.isArray(parsed.marks) &&
      parsed.marks.length <= MAX_SCREENSHOT_MARKS &&
      parsed.marks.every(validMark) &&
      new Set(parsed.marks.map((m) => m.id)).size === parsed.marks.length &&
      typeof parsed.note === "string"
    ) {
      return {
        submissionId: parsed.submissionId,
        marks: parsed.marks,
        note: parsed.note,
        ...(parsed.attempted === true ? { attempted: true } : {}),
      };
    }
  } catch {
    // Ignore corrupt local draft
  }
  return null;
};

const DISPOSITION_STYLE: Readonly<Record<MarkDispositionResult, string>> = {
  changed: "border-success/40 bg-success/15 text-success-foreground",
  unchanged: "border-error/40 bg-error-surface text-error-foreground",
  unchecked: "border-warning/40 bg-warning-surface text-warning-foreground",
};

interface AnnotateScreenshotModalBodyProps {
  readonly storageKey: string | null;
  readonly binding: ScreenshotArtifactBinding;
  readonly earlierAnnotations: ReadonlyArray<EarlierScreenshotAnnotation>;
  readonly onSubmit: (payload: ScreenshotAnnotationSubmissionPayload) => void | Promise<void>;
  readonly onClose: () => void;
}

function AnnotateScreenshotModalBody(props: AnnotateScreenshotModalBodyProps) {
  const gt = useGT();
  const { storageKey, binding, earlierAnnotations, onSubmit, onClose } = props;

  const dialog = useRef<HTMLDialogElement>(null);
  const { image, retry } = useScreenshotImage(binding);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- use native modal focus containment and restore focus on close
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  const [initial] = useState(() => {
    try {
      return storageKey === null ? null : window.localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const saved = useRef(initial);
  const [draft, setDraft] = useState<StoredDraft>(
    () => parseStoredDraft(initial) ?? createEmptyDraft(),
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [removed, setRemoved] = useState<{ mark: DraftMark; index: number } | null>(null);
  const [showEarlier, setShowEarlier] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [saveFailed, setSaveFailed] = useState(false);
  const syncStoredDraft = (next: StoredDraft | null) => {
    if (storageKey === null) return false;
    try {
      // A response or an edit in this tab can arrive after another tab changed the same draft.
      if (window.localStorage.getItem(storageKey) !== saved.current) return false;
      if (next && (next.marks.length > 0 || next.note.length > 0)) {
        const serialized = JSON.stringify(next);
        window.localStorage.setItem(storageKey, serialized);
        saved.current = serialized;
      } else {
        window.localStorage.removeItem(storageKey);
        saved.current = null;
      }
      return true;
    } catch {
      return false;
    }
  };
  const commitDraft = (updater: (prev: StoredDraft) => StoredDraft) => {
    const edited = updater(draft);
    const changedAfterSend =
      draft.attempted &&
      (draft.note.trim() !== edited.note.trim() ||
        JSON.stringify(toReviewMarks(draft.marks)) !== JSON.stringify(toReviewMarks(edited.marks)));
    const next = changedAfterSend
      ? { submissionId: makeId("sub"), marks: edited.marks, note: edited.note }
      : edited;
    setDraft(next);
    setSaveFailed(!syncStoredDraft(next));
  };

  const focusComment = (id: string) =>
    dialog.current?.querySelector<HTMLTextAreaElement>(`#${CSS.escape("comment-" + id)}`)?.focus();
  const earlierMarks = showEarlier
    ? earlierAnnotations.flatMap((ann) =>
        ann.marks.map((mark) => ({ ...mark, annotationId: ann.annotationId })),
      )
    : [];

  const handleAddMark = (shape: MarkShape) => {
    if (draft.marks.length >= MAX_SCREENSHOT_MARKS) {
      setError(gt`Maximum of ${{ max: MAX_SCREENSHOT_MARKS }} marks per review.`);
      return;
    }
    if (draft.marks.length + 1 === MAX_SCREENSHOT_MARKS) setRemoved(null);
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

  const handleUndoRemove = () => {
    if (!removed || submitting || draft.marks.length >= MAX_SCREENSHOT_MARKS) return;
    const { mark, index } = removed;
    commitDraft((prev) => ({
      ...prev,
      marks: [...prev.marks.slice(0, index), mark, ...prev.marks.slice(index)],
    }));
    setSelectedId(mark.id);
    setRemoved(null);
    setError(null);
  };

  const handleRemoveMark = (id: string) => {
    const index = draft.marks.findIndex((mark) => mark.id === id);
    const mark = draft.marks[index];
    if (!mark) return;
    setRemoved({ mark, index });
    setError(null);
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
    syncStoredDraft(null);
    onClose();
  };

  const handleDiscard = () => {
    syncStoredDraft(null);
    setDraft(createEmptyDraft());
    setRemoved(null);
    setConfirmDiscard(false);
    onClose();
  };

  const handleSubmit = async () => {
    if (submitting || !image || image === "failed") return;
    if (draft.marks.length === 0) {
      setError(gt`Add at least one pin or box mark before sending.`);
      return;
    }
    const missingCommentIdx = draft.marks.findIndex((m) => m.comment.trim().length === 0);
    if (missingCommentIdx !== -1) {
      focusComment(draft.marks[missingCommentIdx]!.id);
      setError(gt`Add a comment for mark #${{ n: missingCommentIdx + 1 }} before sending.`);
      return;
    }

    setSubmitting(true);
    setError(null);
    if (!draft.attempted) {
      // The server may commit this exact payload even if its reply never arrives.
      const attempted = { ...draft, attempted: true } as const;
      setDraft(attempted);
      setSaveFailed(!syncStoredDraft(attempted));
    }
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
      syncStoredDraft(null);
      setDraft(createEmptyDraft());
      setRemoved(null);
      if (dialog.current?.open) onClose();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt`Failed to submit screenshot annotations.`,
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!submitting) {
          if (confirmDiscard) setConfirmDiscard(false);
          else handleCancel();
        }
      }}
      aria-modal="true"
      aria-labelledby="annotate-screenshot-heading"
      data-testid="annotate-screenshot-modal"
      className="m-auto w-[96vw] max-w-5xl bg-transparent text-xs text-foreground backdrop:bg-foreground/40"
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

          <div
            data-testid="annotate-binding-summary"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs wrap-anywhere text-muted-foreground"
          >
            <span>{gt`artifact: ${{ id: binding.artifactId }}`}</span>
            <span>{gt`head: ${{ head: binding.headSha }}`}</span>
            <span>{gt`build: ${{ build: binding.buildId }}`}</span>
            <span>{gt`criterion: ${{ criterion: binding.criterionId }}`}</span>
            <span>{gt`rev: ${{ rev: binding.intentRevision }}`}</span>
          </div>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-3">
          <div className="min-w-0 md:col-span-2">
            {image === null ? (
              <p role="status">{gt`Checking screenshot…`}</p>
            ) : image === "failed" ? (
              <div role="alert" className="space-y-3 rounded border border-border p-4">
                <p>{gt`Could not verify this screenshot. Retry or reopen the latest build before submitting.`}</p>
                <Button size="sm" variant="outline" onClick={retry}>{gt`Retry`}</Button>
              </div>
            ) : (
              <AnnotateStage
                src={image.src}
                alt={binding.imageAlt ?? binding.artifactId}
                image={image}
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
                      <span>{gt`Overlay earlier marks (positions may differ)`}</span>
                    </label>
                  ) : null
                }
                onAdd={handleAddMark}
                onChange={handleReshapeMark}
                onSelect={setSelectedId}
                onOpen={focusComment}
                onRemove={handleRemoveMark}
              />
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-3 md:max-h-[60vh] md:overflow-y-auto">
            <div className="space-y-2">
              <h3 className="font-semibold text-foreground">
                {gt`Marks (${{ count: draft.marks.length }})`}
              </h3>
              {removed && (
                <Button
                  size="sm"
                  variant="outline"
                  type="button"
                  disabled={submitting}
                  onClick={handleUndoRemove}
                >
                  {gt`Undo remove mark #${{ n: removed.index + 1 }}`}
                </Button>
              )}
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
                          <Button
                            size="sm"
                            variant="ghost-destructive"
                            type="button"
                            aria-label={gt`Remove mark ${{ n }}`}
                            data-testid={`remove-mark-${n}`}
                            disabled={submitting}
                            onClick={() => handleRemoveMark(mark.id)}
                          >
                            {gt`Remove`}
                          </Button>
                        </div>
                        <Textarea
                          size="sm"
                          id={`comment-${mark.id}`}
                          rows={2}
                          aria-label={gt`Comment for mark ${{ n }}`}
                          data-testid={`mark-comment-${n}`}
                          value={mark.comment}
                          disabled={submitting}
                          placeholder={gt`Describe what should change here…`}
                          onFocus={() => setSelectedId(mark.id)}
                          onChange={(event) => handleCommentChange(mark.id, event.target.value)}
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
              <Textarea
                size="sm"
                rows={2}
                data-testid="annotate-whole-note"
                value={draft.note}
                disabled={submitting}
                onChange={(event) => commitDraft((prev) => ({ ...prev, note: event.target.value }))}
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
                    ann.marks.map((mark) => {
                      const disp = ann.dispositions.find((entry) => entry.markNumber === mark.n);
                      return (
                        <li
                          key={`${ann.annotationId}-${mark.n}`}
                          className="flex flex-col gap-0.5 rounded border border-border/80 bg-muted/20 p-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-2xs font-medium">
                              {gt`Mark #${{ n: mark.n }} (rev ${{ rev: ann.intentRevision }})`}
                            </span>
                            <span
                              data-testid={`disposition-badge-${mark.n}`}
                              className={`rounded border px-1.5 py-0.5 text-3xs font-semibold ${DISPOSITION_STYLE[disp?.result ?? "unchecked"]}`}
                            >
                              {disp === undefined
                                ? gt`Awaiting verification`
                                : disp.result === "changed"
                                  ? gt`Changed`
                                  : disp.result === "unchanged"
                                    ? gt`Not changed`
                                    : gt`Not checked`}
                            </span>
                          </div>
                          <p className="wrap-anywhere text-2xs">{mark.comment}</p>
                          {disp && <p className="text-2xs text-muted-foreground">{disp.reason}</p>}
                        </li>
                      );
                    }),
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
                <Button
                  size="sm"
                  variant="outline"
                  type="button"
                  onClick={() => setConfirmDiscard(false)}
                >
                  {gt`Keep editing`}
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  type="button"
                  data-testid="confirm-discard-btn"
                  onClick={handleDiscard}
                >
                  {gt`Discard`}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <span className="mr-auto text-muted-foreground">{gt`Marks, comments and notes will be shared on this request.`}</span>
              {saveFailed && (
                <p role="status">{gt`Draft available only while this editor stays open.`}</p>
              )}
              {storageKey &&
                !saveFailed &&
                !submitting &&
                (draft.marks.length > 0 || draft.note) && (
                  <Button variant="outline" size="sm" onClick={onClose}>{gt`Keep draft`}</Button>
                )}
              <Button
                size="sm"
                variant="outline"
                type="button"
                data-testid="annotate-cancel-btn"
                disabled={submitting}
                onClick={handleCancel}
              >
                {gt`Cancel`}
              </Button>
              <Button
                size="sm"
                variant="default"
                type="button"
                data-testid="annotate-submit-btn"
                disabled={submitting || !image || image === "failed" || draft.marks.length === 0}
                onClick={() => void handleSubmit()}
              >
                {submitting ? gt`Sending…` : gt`Submit (${{ count: draft.marks.length }})`}
              </Button>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}

/**
 * Port of `damage-control/web/src/review/AnnotateScreen.tsx`: modal screenshot markup editor
 * bound strictly to `(artifactId, artifactSha256, headSha, buildId, criterionId, intentRevision)`,
 * retaining local drafts per user and binding and rendering per-mark dispositions.
 */
export function AnnotateScreenshotModal(props: AnnotateScreenshotModalProps) {
  const { open, userId, binding, earlierAnnotations = [], onSubmit, onClose } = props;
  if (!open) return null;
  const storageKey = annotateDraftStorageKey(userId, binding);
  return (
    <AnnotateScreenshotModalBody
      key={JSON.stringify([storageKey, binding.imageUrl])}
      storageKey={userId.trim() && userId !== "anonymous" ? storageKey : null}
      binding={binding}
      earlierAnnotations={earlierAnnotations}
      onSubmit={onSubmit}
      onClose={onClose}
    />
  );
}
