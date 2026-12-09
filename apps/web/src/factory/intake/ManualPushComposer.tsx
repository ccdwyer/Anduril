import {
  TrimmedNonEmptyString,
  type FactoryIntakeSubmitManualPushInput,
  type FactoryIntakeSubmitManualPushResult,
  type IntakeSeverity,
  type ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

export interface ManualPushComposerProps {
  readonly projectId: ProjectId;
  readonly defaultOpen?: boolean;
  readonly onSubmitManualPush: (
    input: FactoryIntakeSubmitManualPushInput,
  ) =>
    | FactoryIntakeSubmitManualPushResult
    | Promise<FactoryIntakeSubmitManualPushResult | void>
    | void;
}

const SEVERITY_OPTIONS: ReadonlyArray<IntakeSeverity> = [
  "critical",
  "high",
  "medium",
  "low",
  "info",
];

function parseTargetPlatforms(raw: string): Array<string> {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => TrimmedNonEmptyString.make(part));
}

function buildSubmissionId(seq: number, title: string): string {
  const slug = title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 32);
  return TrimmedNonEmptyString.make(`pm-push-${seq}-${slug || "item"}`);
}

/**
 * C2-2 PM Manual Push Composer: submits a manual feature/bug work item through the unified
 * `FactoryWorkItem` contract (`factory.intake.submitManualPush`), displaying confirmation and
 * deduplication status.
 */
export function ManualPushComposer(props: ManualPushComposerProps) {
  const gt = useGT();
  const { projectId, defaultOpen = false, onSubmitManualPush } = props;

  const [open, setOpen] = useState(defaultOpen);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [severity, setSeverity] = useState<IntakeSeverity>("medium");
  const [platformsRaw, setPlatformsRaw] = useState("web");
  const [submissionSeq, setSubmissionSeq] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<{
    readonly workItemId: string;
    readonly deduplicated: boolean;
  } | null>(null);

  const handleSubmit = async () => {
    const trimmedTitle = title.trim();
    const trimmedSummary = summary.trim();
    if (trimmedTitle.length === 0) {
      setErrorMessage(gt`Title is required.`);
      return;
    }
    if (trimmedSummary.length === 0) {
      setErrorMessage(gt`Summary is required.`);
      return;
    }
    if (trimmedSummary.length > 2_048) {
      setErrorMessage(gt`Summary must be 2,048 characters or fewer.`);
      return;
    }

    setErrorMessage(null);
    setSubmitting(true);
    const clientSubmissionId = buildSubmissionId(submissionSeq, trimmedTitle);

    try {
      const result = await onSubmitManualPush({
        projectId,
        title: TrimmedNonEmptyString.make(trimmedTitle),
        summary: trimmedSummary,
        severity,
        targetPlatforms: parseTargetPlatforms(platformsRaw),
        clientSubmissionId,
      });
      setSubmissionSeq((prev) => prev + 1);
      setTitle("");
      setSummary("");
      if (result !== undefined && result !== null) {
        setLastReceipt({
          workItemId: result.workItem.workItemId,
          deduplicated: result.deduplicated,
        });
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : gt`Failed to submit work item.`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      aria-label={gt`Manual PM work-item push`}
      data-testid="manual-push-composer"
      className="space-y-2 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground">{gt`Manual PM push`}</span>
        <button
          type="button"
          data-testid="manual-push-toggle"
          onClick={() => setOpen((prev) => !prev)}
          className="rounded border border-border bg-muted px-2 py-0.5 text-2xs font-medium text-foreground hover:bg-muted/80"
        >
          {open ? gt`Hide composer` : gt`New work item`}
        </button>
      </div>

      {lastReceipt !== null ? (
        <div
          data-testid="manual-push-receipt"
          className="rounded border border-success/35 bg-success/10 px-2 py-1 text-2xs text-success"
        >
          {lastReceipt.deduplicated
            ? gt`Matched existing work item ${lastReceipt.workItemId} (deduplicated).`
            : gt`Queued work item ${lastReceipt.workItemId}.`}
        </div>
      ) : null}

      {open ? (
        <div data-testid="manual-push-form" className="space-y-2 pt-1">
          {errorMessage !== null ? (
            <p
              data-testid="manual-push-error"
              className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-2xs text-destructive"
            >
              {errorMessage}
            </p>
          ) : null}

          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-2xs text-muted-foreground">{gt`Title`}</span>
              <input
                type="text"
                data-testid="manual-push-title-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={gt`Short title for the work item`}
                className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>

            <label className="space-y-1">
              <span className="text-2xs text-muted-foreground">{gt`Severity`}</span>
              <select
                data-testid="manual-push-severity-select"
                value={severity}
                onChange={(e) => setSeverity(e.target.value as IntakeSeverity)}
                className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              >
                {SEVERITY_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-2xs text-muted-foreground">{gt`Summary`}</span>
            <textarea
              data-testid="manual-push-summary-input"
              rows={2}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder={gt`Describe the expected user-facing change or bug reproduction`}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
            />
          </label>

          <div className="flex flex-wrap items-end justify-between gap-2">
            <label className="min-w-40 flex-1 space-y-1">
              <span className="text-2xs text-muted-foreground">
                {gt`Target platforms (comma-separated)`}
              </span>
              <input
                type="text"
                data-testid="manual-push-platforms-input"
                value={platformsRaw}
                onChange={(e) => setPlatformsRaw(e.target.value)}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs text-foreground"
              />
            </label>

            <button
              type="button"
              data-testid="manual-push-submit-button"
              disabled={submitting}
              onClick={() => {
                void handleSubmit();
              }}
              className="rounded border border-foreground bg-foreground px-3 py-1 text-xs font-medium text-background disabled:opacity-50"
            >
              {submitting ? gt`Submitting…` : gt`Queue work item`}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
