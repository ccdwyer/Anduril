import { REVIEW_EDIT_WARNING } from "@t3tools/shared/factoryWorkflowProposals";
import { PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  DryRunReport,
  WorkflowDefId,
  WorkflowExportFormat,
  WorkflowValidationResult,
} from "@t3tools/contracts/factoryAuthoring";
import { useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";

export interface VersionPublishBarProps {
  readonly workflowId: WorkflowDefId;
  readonly activeVersion: number | null;
  readonly baseVersion: number;
  readonly draftRevision?: number;
  readonly publishedVersions: ReadonlyArray<number>;
  readonly dirty: boolean;
  readonly templateDirty?: boolean;
  readonly busyAction?: string | null;
  readonly validationResult?: WorkflowValidationResult | null;
  readonly dryRunReport?: DryRunReport | null;
  readonly exportedPreview?: {
    readonly format: WorkflowExportFormat;
    readonly content: string;
  } | null;
  readonly onSaveDraft?: () => void | Promise<void>;
  readonly onValidate?: () => void | Promise<void>;
  readonly onDryRun?: () => void | Promise<void>;
  readonly onPublish?: () => void | Promise<void>;
  readonly onRollback?: (targetVersion: number, reason: string) => void | Promise<void>;
  readonly onExport?: (format: WorkflowExportFormat) => void | Promise<void>;
}

/**
 * D-8 / D-9 Version & Publish control bar providing Save Draft, Validate, sandboxed Dry Run,
 * Publish vN, active-pointer Rollback (preserving in-flight pinned runs), and canonical JSON/YAML
 * export controls.
 */
export function VersionPublishBar(props: VersionPublishBarProps) {
  const gt = useGT();
  const {
    workflowId,
    activeVersion,
    baseVersion,
    draftRevision,
    publishedVersions,
    dirty,
    busyAction = null,
    validationResult = null,
    dryRunReport = null,
    exportedPreview = null,
    onSaveDraft,
    onValidate,
    onDryRun,
    onPublish,
    onRollback,
    onExport,
  } = props;

  const rollbackCandidates = publishedVersions.filter((version) => version !== activeVersion);
  const [rollbackTarget, setRollbackTarget] = useState<number>(
    rollbackCandidates[0] ?? activeVersion ?? 1,
  );
  const [rollbackReason, setRollbackReason] = useState("rollback_from_canvas");
  const nextPublishVersion =
    Math.max(baseVersion, ...(publishedVersions.length > 0 ? publishedVersions : [0])) + 1;

  const stale = baseVersion < nextPublishVersion - 1;
  const [review, setReview] = useState<string | null>(null);
  const invalid = validationResult?.valid === false;
  const needsDryRun =
    onDryRun !== undefined &&
    (dryRunReport?.status !== "passed" ||
      !dryRunReport.sandboxIsolationVerified ||
      !dryRunReport.canonicalSha256);
  const publication = JSON.stringify([
    dryRunReport?.dryRunId,
    workflowId,
    draftRevision,
    activeVersion,
    nextPublishVersion,
  ]);
  const isBusy = busyAction !== null;
  const dryRunStatus = dryRunReport?.status === "passed" ? gt`Passed` : gt`Failed`;

  return (
    <div
      data-testid="version-publish-bar"
      className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="publish-bar-workflow-id"
            className="font-mono font-semibold text-foreground"
          >
            {workflowId}
          </span>
          <span
            data-testid="publish-bar-active-version"
            className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs text-foreground"
          >
            {activeVersion !== null ? gt`Active: v${{ version: activeVersion }}` : gt`Unpublished`}
          </span>
          <span
            data-testid="publish-bar-base-version"
            className="font-mono text-3xs text-muted-foreground"
          >
            {draftRevision !== undefined
              ? gt`Base v${{ version: baseVersion }} · rev ${{ revision: draftRevision }}`
              : gt`Base v${{ version: baseVersion }}`}
          </span>
          {dirty ? (
            <span
              data-testid="publish-bar-dirty-badge"
              className="rounded border border-warning/40 bg-warning-surface px-1.5 py-0.5 text-3xs text-warning-foreground"
            >
              {gt`Unsaved changes`}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {onSaveDraft ? (
            <button
              type="button"
              data-testid="publish-bar-save-draft"
              disabled={isBusy || props.templateDirty}
              onClick={() => {
                void onSaveDraft();
              }}
              className="rounded border border-border bg-background px-2 py-1 text-2xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              {busyAction === "save" ? gt`Saving…` : stale ? gt`Save as new draft` : gt`Save draft`}
            </button>
          ) : null}

          {onValidate ? (
            <button
              type="button"
              data-testid="publish-bar-validate"
              disabled={isBusy}
              onClick={() => {
                setReview(null);
                void onValidate();
              }}
              className="rounded border border-border bg-background px-2 py-1 text-2xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              {busyAction === "validate" ? gt`Validating…` : gt`Validate`}
            </button>
          ) : null}

          {onDryRun ? (
            <button
              type="button"
              data-testid="publish-bar-dry-run"
              disabled={isBusy || dirty}
              onClick={() => {
                void onDryRun();
              }}
              className="rounded border border-info/40 bg-info/10 px-2 py-1 text-2xs font-medium text-info hover:bg-info/20 disabled:opacity-50"
            >
              {busyAction === "dry_run" ? gt`Running dry run…` : gt`Dry run`}
            </button>
          ) : null}

          {onPublish ? (
            <button
              type="button"
              data-testid="publish-bar-publish"
              disabled={
                isBusy || dirty || stale || invalid || needsDryRun || review === publication
              }
              onClick={() => {
                if (draftRevision !== undefined) setReview(publication);
                else void onPublish();
              }}
              className="rounded border border-success/40 bg-success/15 px-2.5 py-1 text-2xs font-semibold text-success hover:bg-success/25 disabled:opacity-50"
            >
              {busyAction === "publish"
                ? gt`Publishing…`
                : gt`Publish v${{ version: nextPublishVersion }}`}
            </button>
          ) : null}

          {onExport ? (
            <>
              <button
                type="button"
                data-testid="publish-bar-export-json"
                disabled={isBusy}
                onClick={() => {
                  void onExport("json");
                }}
                className="rounded border border-border bg-background px-2 py-1 font-mono text-3xs text-muted-foreground hover:bg-muted disabled:opacity-50"
              >
                {gt`Export JSON`}
              </button>
              <button
                type="button"
                data-testid="publish-bar-export-yaml"
                disabled={isBusy}
                onClick={() => {
                  void onExport("yaml");
                }}
                className="rounded border border-border bg-background px-2 py-1 font-mono text-3xs text-muted-foreground hover:bg-muted disabled:opacity-50"
              >
                {gt`Export YAML`}
              </button>
            </>
          ) : null}
        </div>
      </div>

      {onPublish && needsDryRun && !dirty && !stale ? (
        <p className="text-muted-foreground">{gt`Run a successful dry run on this saved revision before publishing.`}</p>
      ) : null}
      {onPublish &&
      draftRevision !== undefined &&
      review === publication &&
      !stale &&
      !invalid &&
      !needsDryRun ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
          <p className="flex-1 basis-60" role="status">
            {dirty
              ? gt`Save your edits before publishing.`
              : gt`Publish revision ${{ revision: draftRevision }} as v${{ version: nextPublishVersion }}? New runs will use this version. Existing runs keep their pinned version.`}
          </p>
          <Button
            size="compact"
            variant="outline"
            disabled={isBusy}
            onClick={() => setReview(null)}
          >{gt`Cancel`}</Button>
          <Button
            size="compact"
            disabled={isBusy || dirty}
            onClick={() => {
              setReview(null);
              void onPublish();
            }}
          >{gt`Confirm publish v${{ version: nextPublishVersion }}`}</Button>
        </div>
      ) : null}
      {onRollback && rollbackCandidates.length > 0 ? (
        <div
          data-testid="publish-bar-rollback-controls"
          className="flex flex-wrap items-center gap-2 border-t border-border pt-2"
        >
          <span className="text-3xs font-medium text-muted-foreground">{gt`Rollback pointer:`}</span>
          <select
            data-testid="publish-bar-rollback-select"
            value={
              rollbackCandidates.includes(PositiveInt.make(rollbackTarget))
                ? rollbackTarget
                : rollbackCandidates[0]
            }
            onChange={(event) => setRollbackTarget(Number(event.target.value))}
            className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs"
          >
            {rollbackCandidates.map((version) => (
              <option key={version} value={version}>
                {`v${version}`}
              </option>
            ))}
          </select>
          <input
            type="text"
            data-testid="publish-bar-rollback-reason"
            value={rollbackReason}
            onChange={(event) => setRollbackReason(event.target.value)}
            placeholder={gt`Rollback reason`}
            className="min-w-40 flex-1 rounded border border-border bg-background px-2 py-0.5 text-3xs"
          />
          <button
            type="button"
            data-testid="publish-bar-rollback-button"
            disabled={isBusy || props.templateDirty}
            onClick={() => {
              const target = rollbackCandidates.includes(PositiveInt.make(rollbackTarget))
                ? PositiveInt.make(rollbackTarget)
                : rollbackCandidates[0]!;
              const trimmedReason = rollbackReason.trim() || "rollback_from_canvas";
              void onRollback(target, TrimmedNonEmptyString.make(trimmedReason));
            }}
            className="rounded border border-warning/40 bg-warning-surface px-2 py-0.5 text-3xs font-medium text-warning-foreground hover:bg-warning/20 disabled:opacity-50"
          >
            {busyAction === "rollback" ? gt`Rolling back…` : gt`Rollback`}
          </button>
        </div>
      ) : null}

      {validationResult !== null ? (
        <div
          data-testid="publish-bar-validation-result"
          className={`space-y-1 rounded border p-2 text-3xs ${
            validationResult.valid
              ? "border-success/40 bg-success/10 text-success"
              : "border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          <div className="font-semibold">
            {validationResult.valid
              ? gt`Validation passed (${{ count: validationResult.issues.length }} notices)`
              : gt`Validation failed (${{ count: validationResult.issues.length }} issues)`}
          </div>
          {validationResult.issues.length > 0 ? (
            <ul className="space-y-0.5 font-mono">
              {validationResult.issues.map((issue) => (
                <li
                  key={`${issue.severity}:${issue.code}:${issue.nodeId ?? ""}:${issue.edgeId ?? ""}:${issue.message}`}
                >
                  {issue.message === REVIEW_EDIT_WARNING
                    ? gt`Turn off the second review before customizing this workflow.`
                    : `[${issue.severity}] ${issue.code}: ${issue.message}`}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {dryRunReport !== null ? (
        <div
          data-testid="publish-bar-dry-run-result"
          className={`space-y-1 rounded border p-2 text-3xs ${
            dryRunReport.status === "passed"
              ? "border-info/40 bg-info/10 text-info"
              : "border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
            <span>
              {gt`Dry run ${{ dryRunId: dryRunReport.dryRunId }}: ${{ status: dryRunStatus }} (${{ count: dryRunReport.stepTraces.length }} steps)`}
            </span>
            <span className="font-mono">
              {dryRunReport.sandboxIsolationVerified
                ? gt`Sandbox isolated · ${{ count: dryRunReport.blockedEgressAttempts }} blocked egress`
                : gt`Sandbox isolation unverified`}
            </span>
          </div>
          {dryRunReport.failureMessage ? (
            <div className="font-mono text-destructive">{dryRunReport.failureMessage}</div>
          ) : null}
          {dryRunReport.canonicalSha256 && (
            <p className="text-muted-foreground">
              {gt`SHA-256`}{" "}
              <code className="select-all break-all">{dryRunReport.canonicalSha256}</code>
            </p>
          )}
          {dryRunReport.stepTraces.length > 0 && (
            <details className="text-foreground">
              <summary className="cursor-pointer">{gt`Workflow steps`}</summary>
              <ol className="mt-2 max-h-48 space-y-1 overflow-y-auto [overflow-wrap:anywhere]">
                {dryRunReport.stepTraces.map((step) => (
                  <li key={step.seq}>
                    <code>
                      {step.seq} · {step.nodeId} · {step.status}
                    </code>
                    <p className="text-muted-foreground">{step.summary}</p>
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>
      ) : null}

      {exportedPreview !== null ? (
        <div
          data-testid="publish-bar-export-preview"
          className="space-y-1 rounded border border-border bg-background p-2"
        >
          <div className="font-mono text-3xs font-semibold uppercase text-muted-foreground">
            {gt`Exported ${{ format: exportedPreview.format }}`}
          </div>
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap font-mono text-3xs text-foreground">
            {exportedPreview.content}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
