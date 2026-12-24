import { restoredBuildReason } from "@t3tools/shared/factoryBoardStatus";
import {
  checkApprovalWaitsText,
  earlierChecksPassedText,
  requestProgressText,
} from "@t3tools/shared/factoryInbox";
import { missingMergeDetails, type RequestProgress } from "@t3tools/shared/factoryBoardStatus";
import { TechnicalDetails } from "../TechnicalDetails";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  APPROVED_WITHOUT_NOTE,
  type DecisionRecordView,
} from "@t3tools/contracts/factoryDecisionsRpc";
import {
  FactoryExecutionError,
  isPersonLook,
  type FactoryExecutionCandidateManifestView,
  type FactoryExecutionCorrelationView,
  type FactoryExecutionPrDeliveryView,
} from "@t3tools/contracts/factoryExecution";
import {
  CHAT_RELEASE_STEP_ID,
  chatReleaseDecisionId,
  decisionGateRole,
  isReleaseGateRole,
  meetsGateRole,
} from "@t3tools/contracts/factoryRoles";
import type { SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { type ReactNode, type Ref, useContext, useRef, useState } from "react";

import { BuildDecision, type FillCorrection } from "../decisions/BuildDecision";
import {
  DecisionRecordDrawer,
  type DecisionRecordDrawerProps,
  isPending,
  recordedReason,
} from "../decisions/DecisionRecordDrawer";
import { Button } from "../../components/ui/button";
import { randomUUID } from "../../lib/utils";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { memberDisplayName } from "../org/memberName";
import { factoryPreviewEnvironment, publishFactoryPreview } from "../preview/previewRpc";
import { ProjectCheckResults } from "./ProjectCheckResults";
import { BugfixProofPanel } from "./BugfixProofPanel";
import { LocalDeliveryAction, LocalUndoAction, RebuildLocalChange } from "./LocalDeliveryAction";
import { RevertDelivery } from "./RevertDelivery";
import {
  addFactoryLocal,
  checkFactoryPr,
  deliverFactoryPr,
  factoryExecutionEnvironment,
  openFactoryPr,
  rerunFactoryCandidateVerification,
} from "./executionRpc";

const isExecutionError = Schema.is(FactoryExecutionError);

interface CandidateReviewProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
  /** The request in the person's own words. */
  request?: string | null | undefined;
  drawer: DecisionRecordDrawerProps;
  fillCorrection: Ref<FillCorrection>;
  visibleDecisions?: DecisionRecordDrawerProps["decisions"];
  /** Checks waived for this build, once it is accepted. */
  waived: number;
  /** Records that could not be loaded. */
  alerts: ReactNode;
  previews: ReactNode;
  renderEvidence: (approved: boolean, open: boolean) => ReactNode;
  opinion: ReactNode;
  /** What a person confirms before approving. Approve stays away until `drawer.canDecide` allows it. */
  confirmations: ReactNode;
  /** What is known about a website build that a person judges. */
  lookStatus: string;
  /** Replaces "Verified" while the passed checks don't show what this build changed. */
  changeStatus?: ReactNode;
  /** The server approves this verified build only with a person's ticks. */
  needsTick?: boolean;
  /** Whether this viewer may judge that build now. */
  canTick: boolean;
  location?: string | null;
  /** The trial steps, with the button that publishes a preview among them. */
  renderTryBuild?: ((publish: ReactNode) => ReactNode) | null;
  /** Who a published preview reaches; absent when previews aren't set up. */
  previewHost?: "local" | "external" | "invalid" | undefined;
  readOnly: boolean;
  building: boolean;
  notice?: string | null | undefined;
  /** A later check of this run still has to run. */
  waitsForCheck?: boolean | undefined;
  progress?: RequestProgress;
  canOpen: boolean;
  approvalAccess: "loading" | "failed" | "ready";
  canDeliverFor: (role: "owner" | "gate_approver") => boolean;
  isOwner: boolean;
  canPublish: boolean;
  canRevert: boolean;
  /** The viewer may steer this request, which is what a rerun of its checks needs. */
  canRerun: boolean;
  proofBlock: (
    candidate: FactoryExecutionCandidateManifestView,
    revision: number,
  ) => {
    status?: "blocked" | "failed";
    detail: string;
    /** The server could not produce this build's proof for the viewer; a rerun may restore it. */
    proofUnavailable?: true;
  } | null;
  refreshReview: () => void;
  /** Proof has not been reread since the job last changed, so a proof block may be stale. */
  proofRefreshing: boolean;
}

// The reason becomes the commit and pull request text, so an approval without one uses the title.
const deliverySummary = ({ title, rationale }: DecisionRecordView) =>
  rationale === APPROVED_WITHOUT_NOTE ? title : rationale?.trim() || title;

export function CandidateReview({
  environmentId,
  projectId,
  requestId,
  request,
  drawer,
  fillCorrection,
  visibleDecisions: visible,
  waived,
  alerts,
  previews,
  renderEvidence,
  opinion,
  confirmations,
  lookStatus,
  changeStatus,
  needsTick = false,
  canTick,
  location,
  renderTryBuild,
  previewHost,
  building,
  readOnly,
  notice,
  waitsForCheck,
  progress,
  canOpen,
  approvalAccess,
  canDeliverFor,
  isOwner,
  canPublish,
  canRevert,
  canRerun,
  proofBlock,
  refreshReview,
  proofRefreshing,
}: CandidateReviewProps) {
  const gt = useGT();
  const { decisions } = drawer;
  const visibleDecisions = visible ?? decisions;
  const focusDecision = useRef<(id: SteeringDecisionId) => void>(null);
  const localAction = useRef<HTMLButtonElement>(null);
  const renderDrawer = (shown: DecisionRecordDrawerProps["decisions"], decided?: string) =>
    shown.length ? (
      <DecisionRecordDrawer
        key={decided}
        {...drawer}
        decisions={shown}
        defaultOpen={shown.some(isPending)}
        focusDecision={focusDecision}
      />
    ) : null;
  const m = useMessages();
  // Verification reports some blocks as bare reason codes; the owner reads why and what to do.
  const recordMissing = gt`The record of this build is missing or no longer matches its request, so it cannot be verified. Rebuild from the current request, then verify again.`;
  const noWorker = gt`No worker was free to verify this build. Verify again when a worker is available.`;
  const lostWorker = gt`Verification lost its worker before it finished. Verify again on an active worker.`;
  const serverError = gt`Verification could not start because of a server error. Verify again; if it keeps happening, check the server logs.`;
  const blockedReasons: Readonly<Record<string, string>> = {
    missing_frozen_criteria: gt`This request has no checks to run, so the build cannot be verified. Add acceptance criteria to the request, or reject this build.`,
    no_enabled_verifier_bindings: gt`No verifier is turned on for this project, so the build cannot be verified. Ask a project owner to turn one on in Project setup, then verify again.`,
    unsupported_scenario: gt`The available verifiers cannot run this request's checks, so the build cannot be verified. Change the checks or the verifier preset, or reject this build.`,
    driver_unavailable: gt`The verifier this build needs is not available on any worker. Start a worker that has it, then verify again.`,
    missing_candidate_manifest: recordMissing,
    missing_candidate_build: recordMissing,
    candidate_scope_mismatch: recordMissing,
    missing_correlation: recordMissing,
    lease_conflict: noWorker,
    worker_draining: noWorker,
    not_found: lostWorker,
    stale_fence: lostWorker,
    lease_expired: lostWorker,
    worker_revoked: lostWorker,
    invalid_input: serverError,
    store: serverError,
    builds_disabled: gt`Builds are switched off for this project, so this build was not verified. Project setup shows why and who can switch them on; then verify again.`,
  };
  const blockedDetail = (detail: string) =>
    !/^[a-z][a-z0-9_]*$/.test(detail)
      ? detail
      : Object.hasOwn(blockedReasons, detail)
        ? blockedReasons[detail]
        : gt`Verification stopped for a reason this version does not recognize. Verify again, or reject this build.`;
  const registry = useContext(RegistryContext);
  const localAllowed = useAtomValue(
    factoryExecutionEnvironment.addLocal.permissionAtom(environmentId),
  );
  const checkAllowed = useAtomValue(
    factoryExecutionEnvironment.checkPr.permissionAtom(environmentId),
  );
  const rerunAllowed =
    useAtomValue(
      factoryExecutionEnvironment.rerunCandidateVerification.permissionAtom(environmentId),
    ) && canRerun;
  const rerunCommand = useRef<{ candidateId: string; commandId: string } | null>(null);
  const [rerunError, setRerunError] = useState<{ candidateId: string; message: string } | null>(
    null,
  );
  const publishAllowed =
    useAtomValue(factoryPreviewEnvironment.publish.permissionAtom(environmentId)) && canPublish;
  const runs = useEnvironmentQuery(
    factoryExecutionEnvironment.getCorrelation({ environmentId, input: { requestId } }),
  );
  const run = runs.data?.correlation;
  const roster = useEnvironmentQuery(
    factoryRolesEnvironment.listProjectMembers({ environmentId, input: { projectId } }),
  );
  const pm = roster.error
    ? undefined
    : roster.data?.members?.find(
        (member) => member.projectId === projectId && member.actorId === run?.pmActorId,
      );
  const pmName =
    (pm && memberDisplayName(pm)) ??
    (pm?.roles?.includes("owner") ? gt`Project owner` : gt`Project manager`);
  const matches = run?.requestId === requestId && run.projectId === projectId;
  const manifest = readOnly
    ? factoryExecutionEnvironment.getStoppedCandidate
    : factoryExecutionEnvironment.getCandidateManifest;
  const candidates = useEnvironmentQuery(
    matches ? manifest({ environmentId, input: { correlationId: run.correlationId } }) : null,
  );
  const candidate = candidates.data?.manifest;
  const [activity, setActivity] = useState<"busy" | "checking" | null>(null);
  const busy = activity !== null;
  const [confirmation, setConfirmation] = useState<{
    key: string;
    action: "open" | "merge";
    opened: FactoryExecutionCorrelationView | undefined;
  } | null>(null);
  const [result, setResult] = useState<{
    key: string;
    updatedAtMs: number;
    error?: string;
    opened?: FactoryExecutionCorrelationView;
    checked?: boolean;
    savedKey?: string;
    delivery?: FactoryExecutionPrDeliveryView;
    retry?: boolean;
    held?: boolean;
  } | null>(null);
  // The hold a failed delivery saves refreshes the run, which retires the receipt holding its reason.
  const [deliveryError, setDeliveryError] = useState<{
    candidateId: string;
    message: string;
    held: boolean;
    detail?: string;
  } | null>(null);
  const refresh = () => {
    setConfirmation(null);
    runs.refresh();
    if (matches) candidates.refresh();
    refreshReview();
  };
  const refreshButton = (
    <Button
      size="compact"
      variant="outline"
      disabled={busy}
      onClick={refresh}
    >{gt`Refresh`}</Button>
  );
  const stopped =
    !matches || runs.error
      ? null
      : run.status === "cancelled"
        ? gt`Cancelled`
        : run.status === "superseded"
          ? gt`Build superseded`
          : run.status === "budget_exceeded"
            ? gt`Budget reached`
            : run.status === "failed" || run.status === "timed_out"
              ? (notice ?? gt`Workflow failed`)
              : null;
  const unconfirmed =
    matches &&
    !runs.error &&
    (progress === "unconfirmed" ||
      run.pendingDelivery ||
      run.status === "remote_unknown_parked" ||
      missingMergeDetails(run)) ? (
      <p>
        <strong>GitHub · {gt`Remote outcome unconfirmed`}</strong>{" "}
        {gt`Confirm the remote branch and pull request state before retrying delivery.`}
      </p>
    ) : null;
  const stoppedNotice =
    stopped &&
    run &&
    progress !== "stopped" &&
    progress !== "unconfirmed" &&
    progress !== "pullRequest" ? (
      <div role="status">
        <strong>{stopped}</strong> · {gt`Owner`} · <bdi>{pmName}</bdi>
        <p>
          {run.status === "budget_exceeded"
            ? gt`Ask the project owner to review the request spend and budget limit before resuming.`
            : run.status === "failed" || run.status === "timed_out"
              ? gt`Check the failed step and its evidence before retrying.`
              : gt`This build is no longer current. Refresh to load its replacement.`}
        </p>
        {unconfirmed}
      </div>
    ) : null;
  if (
    !matches ||
    !candidate ||
    candidate.projectId !== projectId ||
    candidate.requestId !== requestId ||
    candidate.correlationId !== run.correlationId ||
    (run.interpretedRunId && run.interpretedRunId !== candidate.runId) ||
    runs.error ||
    candidates.error
  ) {
    if (confirmation) setConfirmation(null);
    return (
      <>
        <div
          className="flex items-center gap-2 text-xs"
          role={stoppedNotice ? undefined : "status"}
        >
          {refreshButton}
          {stoppedNotice ??
            (unconfirmed ? (
              <div>
                {unconfirmed}
                {gt`Owner`} · <bdi>{pmName}</bdi>
                {candidates.error ? <TechnicalDetails>{candidates.error}</TechnicalDetails> : null}
              </div>
            ) : notice ? (
              notice
            ) : progress === "queued" ? (
              gt`Queued`
            ) : progress === "resuming" ? (
              requestProgressText("resuming", gt)
            ) : progress === "startFailed" ? (
              gt`Failed to start`
            ) : progress === "rebuild" ? (
              gt`Build failed. Rebuild this ticket.`
            ) : progress === "revising" ? (
              requestProgressText("revising", gt)
            ) : progress === "blocked" ? (
              gt`See the request for its outcome.`
            ) : building ? (
              gt`The build is still running. Check results will appear here when they are ready.`
            ) : candidates.error ? (
              <>
                <span>{gt`Could not load the build details. Try again.`}</span>
                <TechnicalDetails>{candidates.error}</TechnicalDetails>
              </>
            ) : (
              (runs.error ?? gt`Waiting for a build for this request.`)
            ))}
        </div>
        {alerts}
        {renderEvidence(false, false)}
        {previews}
        {opinion}
        {renderDrawer(visibleDecisions)}
      </>
    );
  }
  const pinnedGate = run.prHeadSha === candidate.headSha ? run.prDecisionId : null;
  // Mirrors the server: the latest gate this run opened for the build that needs a release role
  // decides delivery. A waiver or a weaker gate never does.
  const runGates = decisions.filter(
    (d) =>
      d.requestId === requestId &&
      d.stepId.startsWith("step:") &&
      d.decisionId.startsWith(`gate:${candidate.runId}:${d.stepId.slice(5)}:`) &&
      d.headRevision === candidate.headSha &&
      d.build === candidate.buildId,
  );
  const weakGateApproved = runGates.some(
    (d) =>
      !isReleaseGateRole(decisionGateRole(d)) &&
      d.state === "closed" &&
      d.action === "approve" &&
      d.approvalValid,
  );
  const isApproved = (d: DecisionRecordView) =>
    d.state === "closed" && d.action === "approve" && d.approvalValid;
  // Any live release gate awaiting a decision blocks; the latest one decides. A superseded or
  // invalidated one neither blocks nor counts. Same-millisecond cards order by id.
  const liveGates = runGates.filter(
    (d) =>
      isReleaseGateRole(decisionGateRole(d)) &&
      !d.supersededBy &&
      !(d.state === "closed" && d.action === "approve" && !d.approvalValid),
  );
  const releaseGate = liveGates.reduce<DecisionRecordView | undefined>(
    (latest, d) =>
      !latest ||
      d.openedAtMs > latest.openedAtMs ||
      (d.openedAtMs === latest.openedAtMs && d.decisionId > latest.decisionId)
        ? d
        : latest,
    undefined,
  );
  // A PR opened under an earlier release gate keeps it once the latest one is approved.
  const approvalId =
    releaseGate && liveGates.every(isApproved) ? (pinnedGate ?? releaseGate.decisionId) : undefined;
  const approval = decisions.find(
    (d) =>
      d.requestId === requestId &&
      d.project === projectId &&
      d.decisionId === approvalId &&
      (d.decisionId === releaseGate?.decisionId ||
        runGates.some(
          (g) =>
            g.decisionId === d.decisionId &&
            isReleaseGateRole(decisionGateRole(g)) &&
            !!releaseGate &&
            (g.openedAtMs < releaseGate.openedAtMs ||
              (g.openedAtMs === releaseGate.openedAtMs && g.decisionId < releaseGate.decisionId)),
        )) &&
      (!run.prDecisionId ||
        (pinnedGate ? d.decisionId === pinnedGate : d.decisionId !== run.prDecisionId)) &&
      (!run.pmThreadId ||
        (run.interpretedRunId === candidate.runId &&
          d.stepId === CHAT_RELEASE_STEP_ID &&
          d.sourceThreadId === run.pmThreadId &&
          d.decisionId === chatReleaseDecisionId(candidate.runId))) &&
      d.permittedActions.includes("approve") &&
      d.state === "closed" &&
      d.action === "approve" &&
      d.approvalValid &&
      !d.supersededBy &&
      d.headRevision === candidate.headSha &&
      d.build === candidate.buildId &&
      d.intentRevision === run.intentRevision,
  );
  const canApprove = canDeliverFor(
    approval && decisionGateRole(approval) === "owner" ? "owner" : "gate_approver",
  );
  const job = candidates.data?.verification;
  if (job?.detail === restoredBuildReason && run.status !== "merged")
    return (
      <>
        <p className="text-xs">{job.detail}</p>
        {alerts}
        {renderEvidence(false, false)}
      </>
    );
  const judgment = candidates.data?.projectJudgment;
  const look = !!judgment && isPersonLook(judgment);
  const projectPassed =
    job?.status === "project_checks_passed" &&
    !!judgment &&
    (look ||
      (judgment.commands.length > 0 && judgment.commands.every((c) => c.status === "passed")));
  // A website a person judges has the same page proof as a verified build.
  const proven = job?.status === "verified" || (look && projectPassed);
  // Approved builds keep their approval when verifier settings change later; only lost proof blocks them.
  const reverify =
    job && proven && (!approval || job.reverify === "proof_lost") ? job.reverify : undefined;
  const proofIssue = reverify
    ? {
        status: "blocked" as const,
        detail: {
          proof_lost: gt`Proof for this build is missing or changed since it was verified. Verify the build again before approving.`,
          settings_changed: gt`Verifier settings changed since this build was verified. Verify the build again before approving.`,
          verifier_off: gt`Verification this build needs is turned off for this project. Ask a project owner to turn it on in Project setup, then verify the build again.`,
        }[reverify],
      }
    : judgment && !look
      ? null
      : proofBlock(candidate, run.intentRevision);
  // Proof read before the job finished may still describe the previous run.
  const proofStale = !reverify && proven && proofIssue?.status === "blocked" && proofRefreshing;
  const issue = proofStale ? null : proofIssue;
  const verification = proofStale
    ? { status: "running", detail: null }
    : (issue?.status && proven) || (issue?.status === "blocked" && job?.status === "failed")
      ? issue
      : job;
  const keyFor = (saved: FactoryExecutionCorrelationView) =>
    JSON.stringify([
      environmentId,
      projectId,
      candidate.runId,
      candidate.branchName,
      candidate.baseSha,
      candidate.buildDigest,
      approval?.title,
      approval?.rationale,
      approval?.decidedAt,
      requestId,
      saved.correlationId,
      candidate.candidateId,
      candidate.headSha,
      candidate.buildId,
      saved.intentRevision,
      saved.repo,
      saved.prHost,
      saved.baseBranch,
      saved.status,
      saved.prNumber,
      saved.prUrl,
      saved.prBranch,
      saved.prHeadSha,
      saved.prDecisionId,
      saved.pendingDelivery,
      saved.mergeCommitSha,
      saved.mergeMethod,
      saved.repairHeadSha,
      saved.repairReason,
      approval?.decisionId,
      canOpen,
      canApprove,
    ]);
  const key = keyFor(run);
  // A check saves the run it returns; its receipt stays current once the refreshed run matches it.
  const receipt =
    (result?.key === key || result?.savedKey === key) && result.updatedAtMs >= run.updatedAtMs
      ? result
      : null;
  const lastPr = {
    key,
    updatedAtMs: receipt?.updatedAtMs ?? run.updatedAtMs,
    ...(receipt?.opened ? { opened: receipt.opened } : {}),
  };
  const prUrl = receipt?.delivery?.prUrl ?? receipt?.opened?.prUrl ?? run.prUrl;
  const prNumber = receipt?.delivery?.prNumber ?? receipt?.opened?.prNumber ?? run.prNumber;
  const repository =
    run.repo?.split("/").length === 2 ? (run.prHost ?? "github.com") + "/" + run.repo : run.repo;
  const matchesPr = (number: number | null, url: string | null) =>
    repository &&
    number !== null &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    (prNumber == null || prNumber === number) &&
    (!prUrl || prUrl.toLowerCase() === url?.toLowerCase()) &&
    url?.toLowerCase() === `https://${repository.toLowerCase()}/pull/${number}`;
  const confirming = confirmation?.key === key && confirmation.opened === receipt?.opened;
  const opening = confirming && confirmation.action === "open";
  const remote = receipt?.delivery
    ? { ...receipt.delivery, prHeadSha: receipt.delivery.headSha, status: "merged" }
    : (receipt?.opened ?? run);
  const parked = remote.status === "remote_unknown_parked";
  const incompleteMerge = missingMergeDetails(remote);
  const blocked = remote.status === "pr_blocked" || incompleteMerge;
  const closed = remote.status === "pr_closed";
  const conflict = remote.status === "pr_conflict";
  const waiting =
    remote.status === "pr_pending_review"
      ? gt`Awaiting review`
      : remote.status === "pr_pending_checks"
        ? gt`Checks pending`
        : null;
  const merged = remote.status === "merged" && !incompleteMerge ? remote.mergeCommitSha : null;
  const repairing =
    !merged &&
    run.repairHeadSha &&
    run.repairHeadSha === run.prHeadSha &&
    run.prNumber &&
    run.prUrl &&
    run.prBranch === candidate.branchName;
  const needsUpdate = repairing && run.prHeadSha !== candidate.headSha && !receipt?.opened;
  const prepareLabel = needsUpdate ? gt`Update pull request` : gt`Open a pull request`;
  const pendingCreate = parked && run.pendingDelivery === "create" && prNumber == null;
  const pendingMerge = parked && run.pendingDelivery === "merge";
  const recordedMerge = parked && !!run.mergeCommitSha && !!prNumber && !!pinnedGate;
  const stale =
    candidate.status !== "committed" ||
    verification?.status === "stale" ||
    verification?.status === "superseded";
  const checkOnly = pendingCreate || pendingMerge || recordedMerge || (stale && parked);
  const canPrepare = !incompleteMerge && !checkOnly && canOpen && (!prNumber || needsUpdate);
  const canCheck =
    checkAllowed &&
    (canOpen || canApprove) &&
    (!!prNumber || pendingCreate) &&
    (!needsUpdate || (parked && !!run.prDecisionId));
  const canDeliver =
    !incompleteMerge && !checkOnly && canApprove && (canOpen || (!!prNumber && !needsUpdate));
  const trustedLink = matchesPr(prNumber, prUrl);
  const invalidLink = (prNumber != null || prUrl != null) && !trustedLink;
  const conflictingPr =
    invalidLink ||
    (!repairing && remote.prHeadSha && remote.prHeadSha !== candidate.headSha) ||
    (remote.prBranch && remote.prBranch !== candidate.branchName);
  const restartStatus = candidates.data?.movedBase?.restartStatus;
  const ready =
    !restartStatus &&
    !readOnly &&
    !stale &&
    (verification?.status === "verified" ||
      (projectPassed && (!approval || !!judgment?.confirmed))) &&
    !issue &&
    !merged &&
    !stopped;
  const target =
    run.repo && run.baseBranch
      ? (run.prHost ? repository : run.repo) + " → " + run.baseBranch
      : null;
  const localBuild = !run.repo && !!run.baseBranch && !prNumber;
  const localReady =
    localBuild &&
    canApprove &&
    localAllowed &&
    !!approval &&
    !conflictingPr &&
    !checkOnly &&
    !incompleteMerge &&
    !!candidate.branchName?.trim() &&
    candidate.branchName !== run.baseBranch;
  const needsPermission = !incompleteMerge && !canPrepare && !canDeliver && !canCheck;
  const pending = liveGates.find(
    (d) =>
      d.state === "open" &&
      d.action === null &&
      d.permittedActions.includes("approve") &&
      drawer.onDecide &&
      drawer.canDecide?.(d, "approve"),
  );
  const may = (d: DecisionRecordView, action: "approve" | "reject") =>
    d.permittedActions.includes(action) &&
    !!drawer.onDecide &&
    (drawer.canDecide?.(d, action) ?? true);
  // A decision this viewer can't answer stays in the list below; the text here says who can.
  const answerable = visibleDecisions.filter(
    (d) =>
      isPending(d) &&
      d.headRevision === candidate.headSha &&
      d.build === candidate.buildId &&
      (d.sendBack?.candidateId === candidate.candidateId || runGates.includes(d)) &&
      (may(d, "approve") || may(d, "reject")),
  );
  // Answered by somebody else: a note this viewer had not sent yet is offered back there.
  const answered = [...liveGates, ...runGates].find((d) => !isPending(d));
  const releases = answerable.filter((d) => liveGates.includes(d));
  const main =
    releases.find((d) => may(d, "approve")) ??
    answerable.find((d) => may(d, "approve")) ??
    answerable.find((d) => d.sendBack) ??
    releases[0] ??
    answerable[0];
  const otherDecisions = visibleDecisions.filter(
    (d) => isPending(d) && d !== main && d !== releaseGate,
  );
  // One approval needs no name. With several steps, the same two buttons come back for the next one.
  const severalSteps =
    !!main &&
    (main !== releaseGate ||
      runGates.some((d) => d.stepId !== main.stepId) ||
      otherDecisions.some(
        (d) => d.headRevision === candidate.headSha && d.build === candidate.buildId,
      ));
  const approvers =
    releaseGate && !roster.error
      ? (roster.data?.members ?? []).flatMap((member) => {
          const needed = decisionGateRole(releaseGate) === "owner" ? "owner" : "gate_approver";
          const name = memberDisplayName(member);
          return name && member.projectId === projectId && meetsGateRole(member.roles, needed)
            ? [name]
            : [];
        })
      : [];
  const approvalPrompt = localBuild
    ? gt`Approve this build in Decisions before adding it.`
    : gt`Approve this build in Decisions before merging.`;
  const prompt = waitsForCheck
    ? checkApprovalWaitsText(gt)
    : approvalAccess === "loading"
      ? gt`Checking permissions…`
      : approvalAccess === "failed"
        ? gt`Could not check approval access. Refresh to try again.`
        : pending
          ? approvalPrompt
          : releaseGate && decisionGateRole(releaseGate) === "owner"
            ? gt`Waiting for the project owner to approve this build.`
            : !drawer.onDecide || releaseGate?.state === "open"
              ? gt`Waiting for a project approver to approve this build.`
              : approvalPrompt;
  const localPermission = gt`Approved. Ask a project approver to add it to your project.`;
  const deliveryHold = () => {
    if (invalidLink)
      return gt`The saved pull request link is missing or inconsistent. Check the repository and pull request number.`;
    if (conflictingPr)
      return gt`The recorded pull request belongs to a different change. Reconcile it before delivery.`;
    if (!candidate.branchName?.trim() || candidate.branchName === run.baseBranch)
      return gt`Build on a separate branch before opening a pull request.`;
    if (localBuild) {
      if (!approval) return prompt;
      if (!canApprove || !localAllowed) return localPermission;
      return localReady
        ? null
        : gt`Approval is on hold. Resolve the outstanding review before continuing.`;
    }
    if (!target) return gt`Set a repository and target branch in project settings.`;
    if (!approval && pinnedGate)
      return gt`Approval is on hold. Resolve the outstanding review before continuing.`;
    if (!approval && !releaseGate && weakGateApproved)
      return gt`This build was approved at a step that does not need a gate approver or the owner, so it cannot merge. Publish a workflow version whose step after the build needs one of them, then run it again.`;
    if (!approval && pending) return prompt;
    if (needsPermission)
      return canApprove
        ? gt`Ask a project owner to grant this permission.`
        : gt`A project approver must deliver this build.`;
    return approval ? null : prompt;
  };
  const hold = deliveryHold();
  if (confirmation && (!ready || hold || !confirming)) setConfirmation(null);
  const holdOwner = (
    <>
      {" "}
      · {gt`Owner`} · <bdi>{ready && !target && !conflictingPr ? gt`Project owner` : pmName}</bdi>
    </>
  );
  // A newly opened PR has had no delivery attempt yet; a repair follows a failed review or CI run.
  const retry =
    receipt?.retry || parked || blocked || closed || conflict || waiting || !!run.repairReason;
  // The status shown for a hold GitHub reported already says what to do next.
  const explained =
    waiting ||
    closed ||
    ((conflict || !!run.repairReason) &&
      !!run.repairHeadSha &&
      !receipt?.opened &&
      !parked &&
      !blocked);
  const undo = runs.data?.localUndo;
  const shownError = receipt?.error
    ? receipt.held && explained
      ? null
      : receipt.error
    : deliveryError &&
        !(deliveryError.held && explained) &&
        deliveryError.candidateId === candidate.candidateId &&
        (!merged || (run.localDelivery && !undo?.completed)) &&
        (parked ||
          blocked ||
          closed ||
          conflict ||
          waiting ||
          !!run.repairReason ||
          (prNumber == null && !run.pendingDelivery))
      ? deliveryError.message
      : null;
  const movedBase =
    localBuild && !merged && !run.localDelivery && approval
      ? (candidates.data?.movedBase ??
        (shownError?.includes("The project branch changed.")
          ? { title: null, workItemId: undefined }
          : null))
      : null;
  const technical =
    shownError &&
    deliveryError?.candidateId === candidate.candidateId &&
    deliveryError.message === shownError
      ? deliveryError.detail
      : null;
  const observation =
    !conflictingPr &&
    trustedLink &&
    run.prHeadSha === candidate.headSha &&
    run.prNumber === prNumber &&
    run.status === remote.status
      ? run.githubObservation
      : undefined;
  const landing = observation?.landing;
  const commandFailed = judgment?.commands.some(
    ({ status }) => status === "failed" || status === "missing",
  );
  const canVerifyAgain =
    !commandFailed &&
    rerunAllowed &&
    !stale &&
    !stopped &&
    (job?.status === "blocked" ||
      (proven &&
        (!!issue?.proofUnavailable ||
          reverify === "proof_lost" ||
          reverify === "settings_changed")));
  const verifyAgain = async () => {
    if (!canVerifyAgain || busy) return;
    // A retry after an unanswered attempt reuses its command, so the server queues one rerun.
    if (rerunCommand.current?.candidateId !== candidate.candidateId)
      rerunCommand.current = {
        candidateId: candidate.candidateId,
        commandId: `rerun:${randomUUID()}`,
      };
    setActivity("busy");
    setRerunError(null);
    const { commandId } = rerunCommand.current;
    const submit = async () => {
      const response = await rerunFactoryCandidateVerification(registry, environmentId, {
        candidateId: candidate.candidateId,
        commandId,
      });
      if (AsyncResult.isSuccess(response)) {
        rerunCommand.current = null;
        // A delivery refused for this build's old proof no longer applies once it is verified again.
        if (receipt?.error) setResult(lastPr);
        setDeliveryError(null);
      } else
        setRerunError({
          candidateId: candidate.candidateId,
          message: AsyncResult.isFailure(response)
            ? formatEnvironmentQueryError(response.cause, m)
            : gt`Action failed`,
        });
    };
    await submit()
      .catch((error: unknown) => {
        setRerunError({
          candidateId: candidate.candidateId,
          message: error instanceof Error ? error.message : gt`Action failed`,
        });
      })
      .finally(() => {
        candidates.refresh();
        refreshReview();
        setActivity(null);
      });
  };
  const publish = async () => {
    if (!ready || busy || !publishAllowed || (judgment && !look)) return;
    setActivity("busy");
    setConfirmation(null);
    const submit = async () => {
      const response = await publishFactoryPreview(registry, environmentId, {
        requestId,
        verifiedCandidateId: TrimmedNonEmptyString.make(candidate.candidateId),
      });
      if (AsyncResult.isSuccess(response)) {
        if (receipt?.error) setResult(lastPr);
      } else {
        setResult({
          ...lastPr,
          error: AsyncResult.isFailure(response)
            ? formatEnvironmentQueryError(response.cause, m)
            : gt`Action failed`,
        });
      }
    };
    await submit()
      .catch((error: unknown) => {
        setResult({ ...lastPr, error: error instanceof Error ? error.message : gt`Action failed` });
      })
      .finally(() => {
        refreshReview();
        setActivity(null);
      });
  };
  const reach =
    previewHost === "local"
      ? gt`Opens only on the server computer, for 24 hours.`
      : previewHost === "external"
        ? gt`Anyone who can open its web address can see it. Anduril doesn’t ask them to sign in.`
        : null;
  const trial =
    !merged &&
    !stale &&
    (verification?.status === "verified" ||
      (look && verification?.status === "project_checks_passed")) &&
    renderTryBuild?.(
      ready && publishAllowed && (!judgment || look) && reach ? (
        <div className="space-y-1">
          <Button
            size="compact"
            variant="outline"
            aria-describedby={`preview-reach-${candidate.buildId}`}
            disabled={busy}
            onClick={publish}
          >{gt`Publish preview`}</Button>
          <p id={`preview-reach-${candidate.buildId}`} className="text-muted-foreground">
            {reach}
          </p>
        </div>
      ) : null,
    );
  const deliveredLabel = undo?.completed
    ? requestProgressText("undone", gt)
    : run.localDelivery
      ? requestProgressText("added", gt)
      : gt`Merged`;
  const addLocal = async (undoPaths?: readonly string[]) => {
    if (
      (undoPaths ? !run.localDelivery : !ready) ||
      !localReady ||
      busy ||
      !approval ||
      !run.baseBranch
    )
      return;
    setActivity("busy");
    setDeliveryError(null);
    try {
      const result = await addFactoryLocal(registry, environmentId, {
        ...(undoPaths ? { undoPaths } : {}),
        correlationId: run.correlationId,
        baseBranch: run.baseBranch,
        title: approval.title,
        summary: deliverySummary(approval),
        decisionId: approval.decisionId,
        expectedHeadSha: candidate.headSha,
        expectedBuildId: candidate.buildId,
        expectedIntentRevision: approval.intentRevision,
      });
      if (AsyncResult.isFailure(result))
        setDeliveryError({
          candidateId: candidate.candidateId,
          message: formatEnvironmentQueryError(result.cause, m),
          held: false,
        });
    } catch {
      setDeliveryError({
        candidateId: candidate.candidateId,
        message: undoPaths
          ? gt`Refresh the project to check whether the change was undone.`
          : gt`Refresh the project to check whether the build was added.`,
        held: false,
      });
    }
    refresh();
    setActivity(null);
  };
  const deliver = async (action: "check" | "confirm") => {
    const checking = action === "check";
    if (
      !ready ||
      busy ||
      hold ||
      !approval ||
      (checking ? !canCheck : !confirming || !(opening ? canPrepare : canDeliver)) ||
      !run.repo ||
      !run.baseBranch
    )
      return;
    setConfirmation(null);
    setActivity(checking ? "checking" : "busy");
    setDeliveryError(null);
    const fail = (error: string, held = false, detail?: string) => {
      setResult({ ...lastPr, retry: true, error, held });
      setDeliveryError({
        candidateId: candidate.candidateId,
        message: error,
        held,
        ...(detail ? { detail } : {}),
      });
    };
    const { repo, baseBranch } = run;
    const submit = async () => {
      const input = {
        correlationId: run.correlationId,
        repo,
        expectedPrHost: repository!.split("/")[0]!,
        ...(prNumber != null ? { expectedPrNumber: prNumber } : {}),
        baseBranch,
        title: approval.title,
        summary: deliverySummary(approval),
        decisionId: approval.decisionId,
        expectedHeadSha: candidate.headSha,
        expectedBuildId: candidate.buildId,
        expectedIntentRevision: approval.intentRevision,
      };
      const response = checking
        ? await checkFactoryPr(registry, environmentId, { ...input, expectedPrNumber: prNumber })
        : opening
          ? await openFactoryPr(registry, environmentId, input)
          : await deliverFactoryPr(registry, environmentId, input);
      if (response._tag === "Success") {
        if ("correlation" in response.value) {
          const opened = response.value.correlation;
          if (
            opened.correlationId !== run.correlationId ||
            opened.projectId !== projectId ||
            opened.requestId !== requestId ||
            opened.intentRevision !== run.intentRevision ||
            opened.repo !== run.repo ||
            opened.baseBranch !== run.baseBranch ||
            opened.prHeadSha !== candidate.headSha ||
            opened.prBranch !== candidate.branchName ||
            opened.prDecisionId !== approval.decisionId ||
            (run.mergeCommitSha && opened.mergeCommitSha !== run.mergeCommitSha) ||
            (run.mergeMethod && opened.mergeMethod !== run.mergeMethod) ||
            !matchesPr(opened.prNumber, opened.prUrl) ||
            (opened.status === "pr_opened"
              ? // A check clears a merge hold once GitHub shows the PR open with nothing landing.
                (pendingMerge && !(checking && opened.pendingDelivery === null)) ||
                !!opened.mergeCommitSha
              : !(
                  (checking || opening) &&
                  opened.status === "merged" &&
                  opened.mergeCommitSha?.trim() &&
                  opened.mergeMethod
                ))
          ) {
            setResult({
              ...lastPr,
              error: gt`Confirm the remote branch and pull request state before retrying delivery.`,
            });
          } else
            setResult({
              key,
              savedKey: keyFor(opened),
              opened,
              updatedAtMs: opened.updatedAtMs,
              checked: checking && !pendingCreate && opened.status === "pr_opened",
            });
          return;
        }
        const delivery = response.value.delivery;
        if (
          delivery.correlationId !== run.correlationId ||
          delivery.headSha !== candidate.headSha ||
          delivery.prBranch !== candidate.branchName ||
          (run.mergeCommitSha && delivery.mergeCommitSha !== run.mergeCommitSha) ||
          (run.mergeMethod && delivery.mergeMethod !== run.mergeMethod) ||
          !matchesPr(delivery.prNumber, delivery.prUrl) ||
          !delivery.mergeCommitSha.trim()
        ) {
          setResult({
            ...lastPr,
            error: gt`The merge receipt does not match this build. Refresh and reconcile the pull request.`,
          });
        } else setResult({ key, delivery, updatedAtMs: run.updatedAtMs });
      } else {
        const failure = response._tag === "Failure" ? Cause.squash(response.cause) : null;
        if (isExecutionError(failure) && failure.githubIssue) {
          const { kind, detail } = failure.githubIssue;
          const help = {
            tool: gt`Install GitHub CLI (gh) on the computer running Anduril. Restart Anduril and try again.`,
            login: gt`On the computer running Anduril, run gh auth login in a terminal. Sign in to GitHub and try again.`,
            push: gt`GitHub refused the upload. Ask the project owner for write access for the Git account on the computer running Anduril.`,
            create: gt`GitHub refused the pull request. Ask the owner to let the GitHub account or token on the computer running Anduril open pull requests.`,
            branch: gt`This branch name is already in use. Ask the owner to check that branch on GitHub before trying again on the computer running Anduril.`,
          };
          fail(help[kind], false, detail);
          return;
        }
        const refusal = isExecutionError(failure) ? failure.reviewRequirement : undefined;
        fail(
          refusal
            ? refusal.live === null
              ? gt`The branch required ${{ required: refusal.required }} approvals when this pull request opened, and its review rules can no longer be read. Restore the rule or Factory’s access to it on GitHub, then retry delivery.`
              : gt`The branch required ${{ required: refusal.required }} approvals when this pull request opened and now requires ${{ live: refusal.live }}. Restore the review rule on GitHub, then retry delivery.`
            : response._tag === "Failure"
              ? formatEnvironmentQueryError(response.cause, m)
              : gt`Action failed`,
          !refusal && isExecutionError(failure) && failure.reason === "execution_failed",
        );
      }
    };
    await submit()
      .catch((error: unknown) => {
        fail(error instanceof Error ? error.message : gt`Action failed`);
      })
      .finally(() => {
        refresh();
        setActivity(null);
      });
  };
  const sensitive = new Set(candidate.sensitivePaths);
  const problem =
    !stale &&
    !merged &&
    (!!issue ||
      !!commandFailed ||
      verification?.status === "failed" ||
      verification?.status === "blocked");
  const evidence = renderEvidence(!!approval, problem);
  // The person confirms each result there before approving, so it stays above the decision.
  const evidenceFirst = problem || (!!judgment && !look);
  const projectChecksFailed = candidates.data?.projectChecks?.some((c) => c.status !== "passed");
  const projectChecks = !!candidates.data?.projectChecks?.length && (
    <ProjectCheckResults
      key={candidate.candidateId}
      checks={candidates.data.projectChecks}
      environmentId={environmentId}
      candidateId={candidate.candidateId}
      isOwner={isOwner && !readOnly}
      refresh={candidates.refresh}
    />
  );
  const bugfixProof = job?.bugfixProof && <BugfixProofPanel proof={job.bugfixProof} />;
  const bugfixProven = job?.bugfixProof?.outcome === "proven";
  const holdLine = hold && (
    <>
      {hold}
      {!conflictingPr && !approval && pinnedGate ? (
        <>
          {" "}
          · <code>{pinnedGate}</code>
        </>
      ) : null}
      {!conflictingPr && hold === prompt && approvers.length > 0 ? (
        <> {gt`Can approve: ${{ names: approvers.join(", ") }}`}</>
      ) : conflictingPr || !target || !needsPermission ? (
        holdOwner
      ) : null}
    </>
  );
  const deliveryStep = () => {
    if (merged && !conflictingPr) return deliveredLabel;
    if (!ready) return null;
    if (movedBase) return gt`This approval applies only to the earlier build.`;
    if (hold) return holdLine;
    if (localReady) return gt`Approved. Add it to your project next.`;
    const githubAction = canPrepare
      ? needsUpdate
        ? prepareLabel
        : gt`Approved. Open a pull request on GitHub next.`
      : canDeliver
        ? retry
          ? gt`Retry delivery`
          : gt`Review delivery`
        : canCheck
          ? gt`Check pull request`
          : null;
    return canApprove ? (
      githubAction
    ) : (
      <>
        {githubAction} {gt`A project approver must deliver this build.`}
      </>
    );
  };
  const next = approval && deliveryStep();
  // The decision place already says it, or offers the button for it.
  const holdShown = !movedBase && !!hold && (!!next || (!!main && hold === prompt));
  const delivery = (
    <>
      {trustedLink && prUrl ? (
        <a href={prUrl} target="_blank" rel="noreferrer" className="underline">
          {gt`Pull request`} #{prNumber}
        </a>
      ) : null}
      {!merged &&
      !stopped &&
      !stale &&
      !receipt?.opened &&
      !parked &&
      !blocked &&
      !closed &&
      (conflict || run.repairReason) &&
      run.repairHeadSha ? (
        <div role="status">
          <strong>
            GitHub ·{" "}
            {conflict
              ? gt`Resolve conflicts`
              : run.repairReason === "ci_failed"
                ? gt`Checks failed`
                : gt`Changes requested`}
          </strong>
          <p>
            {gt`Owner`} · <bdi>{pmName}</bdi> · <code>{run.prHeadSha ?? run.repairHeadSha}</code>
          </p>
          <p>
            {run.prHeadSha && run.prHeadSha !== run.repairHeadSha
              ? gt`One correction has already been published. Resolve the feedback on this build or start a new request for further changes.`
              : conflict
                ? gt`Resolve conflicts on this pull request, then verify and approve the new build.`
                : run.prHeadSha === candidate.headSha
                  ? run.repairReason === "ci_failed"
                    ? gt`A GitHub check failed on this pull request. Fix it or run it again on GitHub, then check the pull request again.`
                    : gt`A reviewer requested changes on GitHub, or a review conversation is still open. Once the reviewer approves or dismisses the request and the conversations are resolved, check the pull request again.`
                  : gt`Confirm the remote branch and pull request state before retrying delivery.`}
          </p>
        </div>
      ) : null}
      {landing && !merged ? (
        <div role="status">
          <strong>{gt`Merged on GitHub, delivery unconfirmed`}</strong>
          <p>
            {landing === "history"
              ? gt`The GitHub history does not match the approved build. Ask the owner to compare the changes before trying again.`
              : gt`Anduril could not read the merged changes. Check GitHub access on the computer running Anduril and check again.`}
          </p>
        </div>
      ) : !technical &&
        (parked || incompleteMerge || (!stale && (blocked || closed || waiting))) ? (
        <div role="status">
          {checkOnly ? (
            <strong>GitHub · {gt`Remote outcome unconfirmed`}</strong>
          ) : blocked || closed || waiting ? (
            <strong>GitHub · {waiting ?? (closed ? gt`Closed` : gt`Blocked`)}</strong>
          ) : null}
          <p>
            {gt`Owner`} · <bdi>{pmName}</bdi>
          </p>
          <p>
            {waiting
              ? gt`This build needs an approving review and a successful automated check. Check again after both finish on GitHub.`
              : closed
                ? gt`Reopen this pull request on GitHub before retrying delivery.`
                : blocked || checkOnly
                  ? gt`Confirm the remote branch and pull request state before retrying delivery.`
                  : prNumber == null
                    ? gt`GitHub has not confirmed the result, and no pull request is recorded for this build. Open a pull request to try again.`
                    : gt`GitHub has not confirmed the result. Check the pull request before retrying. A retry can merge it.`}
          </p>
        </div>
      ) : null}
      {!merged &&
      !stale &&
      !conflictingPr &&
      trustedLink &&
      (waiting || blocked || parked || observation?.failed) ? (
        <div className="space-y-1 wrap-anywhere">
          {observation?.checks.length ? (
            <p>
              {gt`Pending checks`} · <bdi>{observation.checks.join(", ")}</bdi>
            </p>
          ) : null}
          {observation?.reviewers.length ? (
            <p>
              {gt`Requested reviewers`} · <bdi>{observation.reviewers.join(", ")}</bdi>
            </p>
          ) : null}
          {observation?.checkedAt != null ? (
            <p>
              {gt`Last successful check of GitHub`} ·{" "}
              {new Date(observation.checkedAt).toLocaleString()}
            </p>
          ) : (
            <p>{gt`No successful check since the server restarted.`}</p>
          )}
          {observation?.failed ? (
            <p>{gt`The latest check could not confirm the result. Check again.`}</p>
          ) : null}
        </div>
      ) : null}
      {merged && conflictingPr ? (
        <p role="alert">
          {hold}
          {holdOwner}
        </p>
      ) : merged && !next ? (
        <p role="status">{deliveredLabel}</p>
      ) : null}
      {merged && localReady && run.localDelivery && undo ? (
        <LocalUndoAction
          key={candidate.candidateId}
          undo={undo}
          busy={busy}
          onUndo={() => void addLocal(undo.paths)}
        />
      ) : null}
      {merged && !conflictingPr && canRevert && run.repo && run.baseBranch ? (
        <RevertDelivery
          projectId={projectId}
          prHost={run.prHost ?? null}
          prUrl={prUrl}
          environmentId={environmentId}
          correlationId={run.correlationId}
          repo={run.repo}
          baseBranch={run.baseBranch}
          mergeSha={merged}
          persisted={runs.data?.revert ?? null}
        />
      ) : null}
      {!restartStatus && !movedBase && ((!landing && shownError) || run.localDeliveryIssue) ? (
        <p role="alert" className="wrap-anywhere text-destructive">
          {shownError ?? run.localDeliveryIssue}
        </p>
      ) : null}
      {!restartStatus && technical ? (
        <details>
          <summary>{gt`Error details`}</summary>
          <code className="wrap-anywhere">{technical}</code>
        </details>
      ) : null}
      {ready && receipt?.checked ? (
        <p role="status">{gt`Checks and reviews passed for this build.`}</p>
      ) : null}
      {ready && !holdShown ? (
        <div className="flex flex-wrap items-center gap-2">
          {movedBase ? (
            <RebuildLocalChange
              key={candidate.candidateId}
              environmentId={environmentId}
              projectId={projectId}
              candidateId={candidate.candidateId}
              workItemId={movedBase.workItemId}
              canRestart={!!canDeliverFor("owner")}
              title={movedBase.title}
              refresh={refresh}
            />
          ) : localReady && run.baseBranch ? (
            <>
              {judgment?.confirmed && !look && (
                <p>
                  {gt`Project checks passed`} · {judgment.commands.map((c) => c.command).join(", ")}
                  . {gt`A person judged each criterion.`}
                </p>
              )}
              <LocalDeliveryAction
                buttonRef={localAction}
                branch={run.baseBranch}
                folder={candidates.data?.checkoutFolder}
                count={candidate.changedPaths.length}
                busy={busy}
                onAdd={() => void addLocal()}
              />
            </>
          ) : hold ? (
            <p className="min-w-0 wrap-anywhere">{holdLine}</p>
          ) : approval ? (
            confirming ? (
              <div className="space-y-2">
                <p>
                  {prNumber ? (
                    <>
                      {needsUpdate ? prepareLabel : gt`Pull request`} #{prNumber}
                      {opening ? null : (
                        <>
                          {" "}
                          ·{" "}
                          {gt`Factory will request a squash merge only if GitHub review and CI have passed.`}
                        </>
                      )}
                    </>
                  ) : opening ? (
                    prepareLabel
                  ) : (
                    gt`This will create or reuse a pull request and request a squash merge after GitHub review and CI pass.`
                  )}
                </p>
                <p className="font-mono">{target}</p>
                <p>
                  {approval.title} · {recordedReason(approval.rationale, gt)}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button size="compact" disabled={busy} onClick={() => deliver("confirm")}>
                    {opening ? gt`Confirm` : gt`Confirm merge`}
                  </Button>
                  <Button
                    size="compact"
                    variant="outline"
                    onClick={() => setConfirmation(null)}
                  >{gt`Cancel`}</Button>
                </div>
              </div>
            ) : (
              <>
                {canPrepare ? (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      setConfirmation({ key, action: "open", opened: receipt?.opened })
                    }
                  >
                    {prepareLabel}
                  </Button>
                ) : null}
                {canCheck ? (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={busy}
                    onClick={() => deliver("check")}
                  >
                    {activity === "checking" ? gt`Checking…` : gt`Check pull request`}
                  </Button>
                ) : null}
                {canDeliver ? (
                  <Button
                    size="compact"
                    disabled={busy}
                    onClick={() =>
                      setConfirmation({ key, action: "merge", opened: receipt?.opened })
                    }
                  >
                    {retry ? gt`Retry delivery` : gt`Review delivery`}
                  </Button>
                ) : null}
              </>
            )
          ) : null}
        </div>
      ) : null}
    </>
  );
  const stoppedOrRestarted = !!restartStatus || (!merged && !!stoppedNotice) || readOnly;
  const showsDecision =
    !stoppedOrRestarted || !!main || !!approval || !!merged || !!prNumber || parked || !!shownError;
  // The one place that says why this build can't be approved yet.
  const reason = (
    <>
      {!merged && !ready && !stoppedOrRestarted ? (
        <p>
          {stale
            ? gt`This build is no longer current. Refresh to load its replacement.`
            : commandFailed || verification?.status === "failed"
              ? decisions.some((d) => d.sendBack)
                ? gt`Read what happened above. Then send the build back or stop this request.`
                : gt`Review the failed checks above before deciding what to do.`
              : judgment && verification?.status !== "blocked"
                ? look
                  ? gt`Somebody who can approve has to open this build and tick what they see.`
                  : gt`Review the project commands and their results before delivery.`
                : verification?.status === "verified" && issue
                  ? issue.detail
                  : verification?.status === "blocked"
                    ? reverify === "verifier_off"
                      ? gt`Verification is off for this project. A project owner can turn it on in Project setup.`
                      : job?.status !== "blocked" || canVerifyAgain
                        ? gt`Resolve the verification failure and verify again before delivery.`
                        : gt`Verification is blocked. A project manager or developer can verify this build again.`
                    : gt`Check results will appear here automatically.`}
          {verification?.status !== "pending" && verification?.status !== "running" && holdOwner}
        </p>
      ) : ready && (look || needsTick) ? (
        !approval &&
        !canTick && (
          <p>{gt`Somebody who can approve has to open this build and tick what they see.`}</p>
        )
      ) : ready && main && !may(main, "approve") && judgment ? (
        <p className="font-medium">{gt`Review the change and confirm each result before approving.`}</p>
      ) : null}
      {!restartStatus && !readOnly && !merged && canVerifyAgain ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="compact"
            variant="outline"
            disabled={busy}
            onClick={verifyAgain}
          >{gt`Verify again`}</Button>
          {rerunError && rerunError.candidateId === candidate.candidateId ? (
            <span role="alert">{rerunError.message}</span>
          ) : null}
        </div>
      ) : null}
    </>
  );
  const panel = (
    <section
      className="space-y-3 rounded-lg border border-border p-3 text-xs break-words"
      data-testid="candidate-review"
    >
      {request && (
        <div className="space-y-1 wrap-anywhere">
          <p className="text-muted-foreground">{gt`You asked for`}</p>
          <p dir="auto" className="max-h-40 overflow-auto text-sm font-medium whitespace-pre-wrap">
            {request}
          </p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {(!judgment || look) && <strong>{gt`Verification`}</strong>}
        <span role="status">
          {stale
            ? gt`Build superseded`
            : judgment && !look && verification?.status === "blocked"
              ? gt`Project checks did not pass`
              : look && verification?.status === "project_checks_passed"
                ? lookStatus
                : waitsForCheck && (projectPassed || verification?.status === "verified")
                  ? earlierChecksPassedText(gt)
                  : projectPassed && !look
                    ? gt`Project checks passed`
                    : verification?.status === "failed"
                      ? gt`Failed`
                      : verification?.status === "blocked"
                        ? gt`Blocked`
                        : notice &&
                            (verification?.status === "pending" ||
                              verification?.status === "running")
                          ? notice
                          : verification?.status === "pending"
                            ? progress === "resuming"
                              ? requestProgressText("resuming", gt)
                              : gt`Queued for verification`
                            : verification?.status === "running"
                              ? gt`Verifying`
                              : verification?.status === "verified"
                                ? (changeStatus ?? gt`Verified`)
                                : gt`Unknown`}{" "}
          {!stale && verification?.status === "verified" && waived > 0 && (
            <>· {gt`Checks passed, ${{ waived }} waived`} </>
          )}
          {(!judgment || (look && verification?.status === "blocked")) &&
            verification?.detail &&
            blockedDetail(verification.detail)}
        </span>
        {refreshButton}
      </div>
      {!stale && verification?.status === "verified" && location && (
        <p className="wrap-anywhere">{location}</p>
      )}
      {alerts}
      {restartStatus ? (
        <p role="status">
          {restartStatus === "settled"
            ? gt`This request is settled. Reopen it on the Board first.`
            : restartStatus === "start_failed" || progress === "startFailed"
              ? gt`The new build failed to start. Ask a project owner to try starting again on the Board.`
              : gt`New build queued. Follow it on the Board.`}
        </p>
      ) : !merged && stoppedNotice ? (
        stoppedNotice
      ) : readOnly ? (
        unconfirmed
      ) : null}
      {sensitive.size > 0 || candidate.sensitiveClearedBy === "yolo" ? (
        <p className="font-medium">
          {gt`Sensitive files`} ({sensitive.size}) ·{" "}
          {candidate.sensitiveClearedBy === "engineer"
            ? gt`Engineer reviewed`
            : candidate.sensitiveClearedBy === "yolo"
              ? gt`YOLO clearance without engineer review`
              : gt`No clearance recorded`}
        </p>
      ) : null}
      {projectChecksFailed && projectChecks}
      {!bugfixProven && bugfixProof}
      {evidenceFirst && evidence}
      {otherDecisions.map((d) => (
        <p key={d.decisionId} className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{gt`Another decision is open: ${{ title: d.title }}`}</span>
          <Button
            size="compact"
            variant="outline"
            onClick={() => focusDecision.current?.(d.decisionId)}
          >{gt`Go to this decision`}</Button>
        </p>
      ))}
      {trial}
      {showsDecision && (
        <BuildDecision
          // The trial steps above already say which checks can't show a change.
          rules={trial ? { ...drawer, approvalNote: () => null } : drawer}
          decision={main ?? approval ?? answered}
          title={severalSteps ? main.title : null}
          fillCorrection={fillCorrection}
          goToDecision={(id) => focusDecision.current?.(id)}
          confirmations={confirmations}
          reason={reason}
          next={next || null}
          nextAction={localAction}
        >
          {delivery}
        </BuildDecision>
      )}
      {!evidenceFirst && evidence}
      {previews}
      {!projectChecksFailed && projectChecks}
      {bugfixProven && bugfixProof}
      <div className="space-y-1 rounded-md bg-muted/50 p-2 [overflow-wrap:anywhere]">
        <p className="font-medium">
          {target ??
            (localBuild ? gt`Review build & approvals` : gt`Missing repository or target branch.`)}
        </p>
        <TechnicalDetails>
          <p>
            {gt`Source`} <code>{candidate.branchName}</code> · {gt`Build`}{" "}
            <code>{candidate.buildId}</code> · {gt`Intent revision`} {run.intentRevision}
          </p>
          <p>
            {gt`Base`} <code>{candidate.baseSha}</code>
          </p>
          <p>
            {gt`Head`} <code>{candidate.headSha}</code>
          </p>
          {merged && !run.localDelivery && (
            <p>
              {gt`Merged`} <code>{merged}</code>
            </p>
          )}
          {approval && <p>{approval.decisionId}</p>}
        </TechnicalDetails>
      </div>
      <details>
        <summary className="cursor-pointer">
          {gt`Changed files`} ({candidate.changedPaths.length})
        </summary>
        <ul className="max-h-48 overflow-auto py-1 [overflow-wrap:anywhere]">
          {candidate.changedPaths.map((path) => (
            <li key={path} className="font-mono">
              {sensitive.has(path) ? <strong>{gt`Sensitive`} · </strong> : null}
              <bdi>{path}</bdi>
            </li>
          ))}
        </ul>
        <p>
          {gt`Build digest`} <code className="break-all">{candidate.buildDigest}</code>
        </p>
      </details>
    </section>
  );
  return (
    <>
      {panel}
      {opinion}
      {renderDrawer(
        main ? visibleDecisions.filter((d) => d !== main) : visibleDecisions,
        main?.decisionId,
      )}
    </>
  );
}
