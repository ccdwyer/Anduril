import { TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowDefinitionSummary } from "@t3tools/contracts/factoryAuthoring";
import type { FactoryIdeationScenarioCriterionView } from "@t3tools/contracts/factoryIdeation";
import {
  FactoryIntakeError,
  FactoryIntakeSubmitManualPushInput,
  type FactoryIntakeSubmitManualPushResult,
  type IntakeSeverity,
} from "@t3tools/contracts/factoryIntake";
import {
  approvedFields,
  approvedSubmissionId,
  parseTargetPlatforms,
} from "@t3tools/shared/factoryApprovedSubmission";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { randomUUID } from "../../lib/utils";

export interface ManualPushComposerProps {
  readonly approval?: { refresh: () => void } & (
    | { message: ReactNode }
    | { revision: number; hash: string; criteria: readonly FactoryIdeationScenarioCriterionView[] }
  );
  readonly draftKey?: string;
  readonly quick?: {
    sessionId: string;
    editingBrief?: boolean;
    beforeQueue?: ReactNode;
    findReceipt: (
      id: string,
    ) =>
      | { workItemId: string; issue: ReactNode; progress?: string | null; action?: ReactNode }
      | undefined;
    statusUnavailable: boolean;
    statusPending: boolean;
    statusUnanswered: boolean;
    refresh: () => void;
    /** "Accept and queue" already tried this submission: show why it did not queue. */
    queueFailure?: FactoryIntakeError | "unknown" | undefined;
  };
  readonly renderSetupHelp?: (error: FactoryIntakeError) => ReactNode;
  readonly workflows?: readonly WorkflowDefinitionSummary[];
  readonly workflowError?: string | null;
  readonly refreshWorkflows?: () => void;
  readonly projectId: ProjectId;
  readonly defaultOpen?: boolean;
  readonly onSubmitManualPush: (
    input: FactoryIntakeSubmitManualPushInput,
  ) =>
    | FactoryIntakeSubmitManualPushResult
    | Promise<FactoryIntakeSubmitManualPushResult | void>
    | void;
}

const isFactoryIntakeError = Schema.is(FactoryIntakeError);
const readWorkflowPin = Schema.decodeUnknownOption(
  Schema.fromJsonString(FactoryIntakeSubmitManualPushInput.fields.workflow),
);
const SEVERITY_OPTIONS: ReadonlyArray<IntakeSeverity> = [
  "critical",
  "high",
  "medium",
  "low",
  "info",
];

interface ManualDraft {
  title: string;
  summary: string;
  severity: IntakeSeverity;
  platformsRaw: string;
  submissionId: string;
  pendingAttempt?: string | null;
  approvalKey?: string;
  // Store all three fields together. A revision change must never retarget a retry.
  workflowKey?: string;
}

function newDraft(): ManualDraft {
  return {
    title: "",
    summary: "",
    severity: "medium",
    platformsRaw: "web",
    submissionId: randomUUID(),
  };
}

// A failed write can leave an older submission in session storage. Prefer the latest
// in-tab edit until the next successful write, including a cleared draft after acceptance.
const unsavedDrafts = new Map<string, ManualDraft | null>();

function writeDraft(key: string, next: ManualDraft | null) {
  unsavedDrafts.delete(key);
  try {
    if (next === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(next));
  } catch {
    if (unsavedDrafts.size >= 32) unsavedDrafts.delete(unsavedDrafts.keys().next().value!);
    unsavedDrafts.set(key, next);
  }
}

function readDraft(key: string | undefined): ManualDraft {
  if (key) {
    const unsaved = unsavedDrafts.get(key);
    if (unsaved !== undefined) return unsaved ?? newDraft();
    try {
      const raw = window.sessionStorage.getItem(key);
      if (raw) {
        const draft = JSON.parse(raw) as ManualDraft;
        if (
          typeof draft.title === "string" &&
          typeof draft.summary === "string" &&
          typeof draft.platformsRaw === "string" &&
          SEVERITY_OPTIONS.includes(draft.severity) &&
          typeof draft.submissionId === "string" &&
          draft.submissionId.trim() === draft.submissionId &&
          draft.submissionId.length > 0
        )
          return draft;
      }
    } catch {
      // Unavailable storage still permits an in-memory draft.
    }
  }
  return newDraft();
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
  const [manualDraft, setDraft] = useState(() => readDraft(props.draftKey));
  const options = (props.workflows ?? []).flatMap(
    ({ projectId: owner, workflowId, name, activeVersion, latestVersion, canonicalSha256 }) => {
      if (
        owner !== projectId ||
        !activeVersion ||
        !Number.isSafeInteger(activeVersion) ||
        activeVersion < 1 ||
        activeVersion > latestVersion ||
        !canonicalSha256 ||
        !/^[a-f0-9]{64}$/.test(canonicalSha256)
      )
        return [];
      const workflow = { workflowId, version: activeVersion, canonicalSha256 };
      return [{ name, key: JSON.stringify(workflow), workflow }];
    },
  );
  const approval = props.approval;
  const brief = approval && "criteria" in approval ? approval : null;
  const fields = brief
    ? approvedFields(brief)
    : { approvalKey: "", title: "", summary: "", platformsRaw: "" };
  const { approvalKey, platformsRaw: approvedPlatforms } = fields;
  // A quick submission belongs to this frozen session, even after a lost response or reload.
  const draft: ManualDraft = props.quick
    ? {
        ...fields,
        severity: "medium",
        submissionId: approvedSubmissionId(approvalKey, props.quick.sessionId),
      }
    : manualDraft;
  const { title, summary, severity, platformsRaw, submissionId, workflowKey = "" } = draft;
  const incidentKey = brief ? `${approvalKey}:${submissionId}` : submissionId;
  const published = options.find((option) => option.key === workflowKey)?.workflow;
  const workflowRequired = props.workflows !== undefined;
  // Only approved chat retries have a durable receipt pinned to the original publication.
  const pendingPin =
    brief && workflowRequired && !published && workflowKey && draft.pendingAttempt
      ? Option.getOrUndefined(readWorkflowPin(workflowKey))
      : undefined;
  const retryPin =
    pendingPin &&
    !options.some(
      ({ workflow }) =>
        workflow.workflowId === pendingPin.workflowId && workflow.version === pendingPin.version,
    )
      ? pendingPin
      : undefined;
  const selected = published ?? retryPin;
  const stale = workflowKey !== "" && !selected;
  const needsBrief =
    approval !== undefined &&
    (!brief || draft.approvalKey !== approvalKey || platformsRaw !== approvedPlatforms);
  const retryingDefault = !!draft.pendingAttempt && workflowKey === "";
  const blocked =
    props.quick?.editingBrief ||
    needsBrief ||
    stale ||
    (!retryingDefault && !retryPin && (!!props.workflowError || (workflowRequired && !selected)));
  const saveDraft = (next: ManualDraft) => {
    if (props.draftKey) writeDraft(props.draftKey, next);
  };
  const editDraft = (changes: Partial<ManualDraft>) => {
    const edited = { ...draft, ...changes };
    // A retry must keep its ID when only formatting stripped by handleSubmit changed.
    if (
      draft.pendingAttempt &&
      edited.title.trim() === title.trim() &&
      edited.summary.trim() === summary.trim() &&
      edited.severity === severity &&
      edited.workflowKey === draft.workflowKey &&
      edited.approvalKey === draft.approvalKey &&
      parseTargetPlatforms(edited.platformsRaw).join(",") ===
        parseTargetPlatforms(platformsRaw).join(",")
    ) {
      setDraft(edited);
      saveDraft(edited);
      return;
    }
    const next = { ...edited, submissionId: randomUUID(), pendingAttempt: null };
    setDraft(next);
    setFailure(null);
    setLastReceipt(null);
    saveDraft(next);
  };
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  if (refreshing && !props.quick?.statusPending) setRefreshing(false);
  // The quick path has no fields to edit and no queue view; its retry reuses the same submission ID.
  const unknownOutcome = props.quick
    ? gt`The brief is accepted, but we couldn't confirm it was queued. It may or may not be queued. Pressing Queue this work again is safe: it never queues it twice.`
    : gt`We couldn't confirm this was queued. It may or may not be queued. Check the queue, or submit again without editing: that never queues it twice. Edits start a new submission.`;
  const [failure, setFailure] = useState<string | FactoryIntakeError | null>(() => {
    const tried = props.quick?.queueFailure;
    if (tried) return tried === "unknown" ? unknownOutcome : tried;
    return draft.pendingAttempt ? unknownOutcome : null;
  });
  const errorMessage =
    failure === null || typeof failure === "string"
      ? failure
      : needsBrief
        ? null
        : (props.renderSetupHelp?.(failure) ?? failure.message);
  const [savedReceipt, setLastReceipt] = useState<{
    readonly approvalKey: string;
    readonly workflow: string | null;
    readonly workItemId: string;
    readonly deduplicated: boolean;
  } | null>(null);
  const lastReceipt = savedReceipt?.approvalKey === approvalKey ? savedReceipt : null;
  const [confirmed, setConfirmed] = useState<{ incident: string; id: string } | null>(null);

  const handleSubmit = async () => {
    if (blocked || submitting) return;
    const trimmedTitle = title.trim();
    const trimmedSummary = summary.trim();
    if (trimmedTitle.length === 0) {
      setFailure(gt`Title is required.`);
      return;
    }
    if (trimmedSummary.length === 0) {
      setFailure(gt`Summary is required.`);
      return;
    }
    if (trimmedSummary.length > 2_048) {
      setFailure(gt`Summary must be 2,048 characters or fewer.`);
      return;
    }

    setFailure(null);
    setSubmitting(true);
    // Navigation can interrupt the RPC before it returns any acknowledgement.
    const pending = { ...draft, pendingAttempt: randomUUID() };
    saveDraft(pending);
    try {
      const clientSubmissionId = TrimmedNonEmptyString.make(incidentKey);
      const result = await onSubmitManualPush({
        projectId,
        title: TrimmedNonEmptyString.make(trimmedTitle),
        summary: trimmedSummary,
        severity,
        targetPlatforms: parseTargetPlatforms(platformsRaw),
        clientSubmissionId,
        ...(selected ? { workflow: selected } : {}),
      });
      if (!result) {
        setDraft(pending);
        setFailure(unknownOutcome);
        return;
      }
      // A delayed reply must never erase a newer edit in a remounted composer.
      if (props.draftKey && readDraft(props.draftKey).submissionId === submissionId) {
        writeDraft(props.draftKey, null);
      }
      setDraft(newDraft());
      setLastReceipt({
        approvalKey,
        workflow: selected
          ? `${selected.workflowId} · v${selected.version} · ${selected.canonicalSha256.slice(0, 8)}`
          : null,
        workItemId: result.workItem.workItemId,
        deduplicated: result.deduplicated,
      });
    } catch (err) {
      if (props.draftKey && readDraft(props.draftKey).pendingAttempt === pending.pendingAttempt) {
        saveDraft(draft);
      }
      setFailure(
        isFactoryIntakeError(err) ? err : err instanceof Error ? err.message : unknownOutcome,
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (props.quick && approval) {
    if ("message" in approval)
      return (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status">{approval.message}</p>
          <Button
            size="compact"
            type="button"
            variant="outline"
            onClick={approval.refresh}
          >{gt`Refresh brief`}</Button>
        </div>
      );
    const receipt = props.quick.findReceipt(incidentKey);
    const confirmedId = confirmed?.incident === incidentKey ? confirmed.id : null;
    // Keep the accepted ticket across refresh failures without retaining its old status or actions.
    if (receipt && receipt.workItemId !== confirmedId) {
      setConfirmed({ incident: incidentKey, id: receipt.workItemId });
    }
    const workItemId = lastReceipt?.workItemId ?? receipt?.workItemId ?? confirmedId;
    const refresh = (
      <Button
        type="button"
        variant="outline"
        size="compact"
        data-testid="refresh-approved-work"
        disabled={props.quick.statusUnanswered && !refreshing}
        // Disabling the pressed button would drop keyboard focus.
        aria-disabled={refreshing || undefined}
        onClick={() => {
          if (refreshing) return;
          setRefreshing(true);
          props.quick?.refresh();
        }}
      >{gt`Refresh`}</Button>
    );
    const current = receipt?.workItemId === workItemId ? receipt : null;
    const unavailable =
      props.quick.statusUnavailable || (confirmedId && !current) ? gt`Status unavailable` : null;
    // A refetch keeps the last known status on screen; only a ticket with none shows loading.
    const loading = props.quick.statusPending && !current;
    const issue = loading ? null : (unavailable ?? current?.issue);
    const progress = loading ? gt`Loading history…` : current?.progress;
    if (workItemId)
      return (
        <div className="flex flex-wrap items-center gap-2">
          <p
            role="status"
            data-testid="approved-work-receipt"
            className={
              issue
                ? "wrap-anywhere text-warning-foreground"
                : progress
                  ? "wrap-anywhere text-foreground"
                  : "wrap-anywhere text-success"
            }
          >
            {issue || progress ? (
              <>
                {issue ?? progress}
                {unavailable && !loading ? (
                  <>
                    {" "}
                    ·{" "}
                    {gt`If status stays unavailable, ask a project operator to check this request on the board.`}
                  </>
                ) : null}
              </>
            ) : lastReceipt?.deduplicated ? (
              gt`Already queued. This matches an earlier submission.`
            ) : (
              gt`Queued for a build.`
            )}
          </p>
          {!loading && current?.action}
          {refresh}
        </div>
      );
    return (
      <div className="space-y-1">
        {unavailable && (
          <p role="status">
            {unavailable} · {gt`Queuing again never adds a second work item.`} {refresh}
          </p>
        )}
        {errorMessage && (
          <p role="alert" className="text-destructive">
            {errorMessage}
          </p>
        )}
        {!errorMessage && props.quick.beforeQueue}
        {props.quick.editingBrief && (
          <p role="status">{gt`Finish or cancel the correction before queuing this work.`}</p>
        )}
        <Button
          type="button"
          size="compact"
          data-testid="queue-approved-work"
          disabled={submitting || blocked}
          onClick={() => void handleSubmit()}
        >
          {submitting ? gt`Submitting…` : gt`Queue this work`}
        </Button>
      </div>
    );
  }

  return (
    <section
      aria-label={gt`Manual PM work-item push`}
      data-testid="manual-push-composer"
      className="space-y-2 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground">{gt`Queue approved work`}</span>
        <Button
          size="compact"
          variant="outline"
          type="button"
          aria-expanded={open}
          data-testid="manual-push-toggle"
          onClick={() => setOpen((prev) => !prev)}
        >
          {open ? gt`Hide composer` : gt`New work item`}
        </Button>
      </div>

      {lastReceipt !== null ? (
        <div
          role="status"
          data-testid="manual-push-receipt"
          className="wrap-anywhere rounded border border-success/35 bg-success/10 px-2 py-1 text-2xs text-success"
        >
          {lastReceipt.deduplicated
            ? gt`Matched existing work item ${{ workItemId: lastReceipt.workItemId }} (deduplicated).`
            : gt`Queued work item ${{ workItemId: lastReceipt.workItemId }}.`}
          {lastReceipt.workflow && <div className="wrap-anywhere">{lastReceipt.workflow}</div>}
        </div>
      ) : null}

      {open ? (
        <div data-testid="manual-push-form" className="space-y-2 pt-1">
          {errorMessage !== null ? (
            <p
              role="alert"
              data-testid="manual-push-error"
              className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-2xs text-destructive"
            >
              {errorMessage}
            </p>
          ) : null}
          {draft.pendingAttempt && (
            <p className="font-mono text-2xs wrap-anywhere text-muted-foreground">
              {gt`Incident:`}{" "}
              {draft.approvalKey ? `${draft.approvalKey}:${submissionId}` : submissionId}
            </p>
          )}

          {approval ? (
            <div className="space-y-2 rounded-md bg-muted/50 p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p role="status" className="font-medium">
                  {"message" in approval
                    ? approval.message
                    : gt`Approved brief · revision ${{ revision: approval.revision }} · ${{ digest: approval.hash.slice(0, 8) }}`}
                </p>
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  disabled={submitting}
                  onClick={approval.refresh}
                >{gt`Refresh brief`}</Button>
              </div>
              {brief && (
                <>
                  <ul className="list-disc space-y-1 pl-4 wrap-anywhere">
                    {brief.criteria.map((c) => (
                      <li key={c.criterionId}>
                        {c.title} · {c.expectedObservations.join(" · ")}
                      </li>
                    ))}
                  </ul>
                  {needsBrief ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="compact"
                        data-testid="manual-use-brief"
                        disabled={submitting}
                        onClick={() => editDraft(fields)}
                      >
                        {title || summary
                          ? gt`Replace fields with approved brief`
                          : gt`Use approved brief`}
                      </Button>
                      {draft.approvalKey && (
                        <span role="alert">{gt`The brief changed. Review it before starting a new submission.`}</span>
                      )}
                    </div>
                  ) : (
                    <p className="text-muted-foreground">{gt`Edits below describe the queue item. Revise the brief in chat to change what gets built.`}</p>
                  )}
                </>
              )}
            </div>
          ) : null}
          {(!workflowRequired || retryingDefault) && !stale && brief && (
            <p>{gt`The server selects the published default workflow when it accepts this item.`}</p>
          )}
          {(props.workflows || stale) && (!approval || brief) ? (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-end gap-2">
                <label className="min-w-0 flex-1 space-y-1">
                  <span className="text-2xs text-muted-foreground">{gt`Workflow`}</span>
                  <select
                    data-testid="manual-push-workflow"
                    className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                    value={workflowKey}
                    disabled={submitting || !!props.workflowError}
                    onChange={(event) => editDraft({ workflowKey: event.currentTarget.value })}
                  >
                    <option disabled value="">
                      {retryingDefault ? gt`Project default` : gt`Choose a published version`}
                    </option>
                    {retryPin ? (
                      <option disabled value={workflowKey}>
                        {retryPin.workflowId} · v{retryPin.version} ·{" "}
                        {retryPin.canonicalSha256.slice(0, 8)}
                      </option>
                    ) : stale ? (
                      <option disabled value={workflowKey}>
                        {props.workflowError ?? gt`Previously selected version unavailable`}
                      </option>
                    ) : null}
                    {options.map(({ name, key, workflow }) => (
                      <option key={key} value={key}>
                        {name ? name + " · " : ""}
                        {workflow.workflowId} · v{workflow.version} ·{" "}
                        {workflow.canonicalSha256.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                </label>
                {props.refreshWorkflows ? (
                  <Button
                    size="compact"
                    variant="outline"
                    type="button"
                    disabled={submitting}
                    onClick={props.refreshWorkflows}
                  >{gt`Refresh workflows`}</Button>
                ) : null}
              </div>
              {props.workflows && !props.workflowError && !retryPin && !options.length ? (
                <p className="text-xs text-muted-foreground">{gt`No published versions available. Publish a workflow in Designer, then refresh here.`}</p>
              ) : null}
              {props.workflowError ? (
                <p role="alert" className="text-destructive">
                  {props.workflowError}
                </p>
              ) : null}
              {stale && !workflowRequired && brief && (
                <Button
                  size="compact"
                  type="button"
                  variant="outline"
                  disabled={submitting}
                  onClick={() => editDraft({ workflowKey: "" })}
                >
                  {gt`Start over with the project default`}
                </Button>
              )}
              {stale && !props.workflowError ? (
                <p
                  role="alert"
                  className="text-warning"
                >{gt`The saved version is unavailable. Refresh or ask a project owner to restore access. Selecting another version starts a new submission.`}</p>
              ) : null}
            </div>
          ) : null}

          {!needsBrief && (
            <>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-2xs text-muted-foreground">{gt`Title`}</span>
                  <Input
                    size="compact"
                    type="text"
                    data-testid="manual-push-title-input"
                    value={title}
                    disabled={submitting}
                    onChange={(e) => editDraft({ title: e.target.value })}
                    placeholder={gt`Short title for the work item`}
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-2xs text-muted-foreground">{gt`Severity`}</span>
                  <select
                    data-testid="manual-push-severity-select"
                    value={severity}
                    disabled={submitting}
                    onChange={(e) => editDraft({ severity: e.target.value as IntakeSeverity })}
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
                <Textarea
                  size="sm"
                  data-testid="manual-push-summary-input"
                  rows={2}
                  value={summary}
                  disabled={submitting}
                  onChange={(e) => editDraft({ summary: e.target.value })}
                  placeholder={gt`Describe the expected user-facing change or bug reproduction`}
                />
              </label>

              <div className="flex flex-wrap items-end justify-between gap-2">
                <label className="min-w-40 flex-1 space-y-1">
                  <span className="text-2xs text-muted-foreground">
                    {gt`Target platforms (comma-separated)`}
                  </span>
                  <Input
                    size="compact"
                    type="text"
                    data-testid="manual-push-platforms-input"
                    value={platformsRaw}
                    disabled={submitting || !!brief}
                    onChange={(e) => editDraft({ platformsRaw: e.target.value })}
                  />
                </label>

                <Button
                  size="compact"
                  type="button"
                  data-testid="manual-push-submit-button"
                  disabled={submitting || blocked}
                  onClick={() => {
                    void handleSubmit();
                  }}
                >
                  {submitting ? gt`Submitting…` : retryPin ? gt`Retry` : gt`Queue work item`}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
