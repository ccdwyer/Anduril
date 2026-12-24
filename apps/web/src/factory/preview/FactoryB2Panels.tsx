import { TechnicalDetails } from "../TechnicalDetails";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import type { RequestProgress } from "@t3tools/shared/factoryBoardStatus";
import { ComparisonNote, comparisonFor, SteadyText } from "../evidence/ComparisonNote";
import { factoryIntakeEnvironment } from "../intake/intakeRpc";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { type FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import {
  type CriterionId,
  waiverCommandId,
  type VerificationArtifact,
} from "@t3tools/contracts/factoryEvidence";
import { FactoryExecutionError, isPersonLook } from "@t3tools/contracts/factoryExecution";
import { parsePersonLook } from "@t3tools/contracts/factoryIdeation";
import type { PreviewCardId } from "@t3tools/contracts/factoryPreview";
import {
  chatReleaseDecisionId,
  isChatReleaseDecisionId,
  meetsGateRole,
} from "@t3tools/contracts/factoryRoles";
import { FactorySnapshotError } from "@t3tools/contracts/factorySnapshots";
import {
  approvalWaitsForCheck,
  remoteProofText,
  checkReportedProof,
  isResultOfBuild,
  withResultsOfBuild,
  matchesAcceptedChecks,
  pageCheckReport,
  alreadyTrueText,
  comparisonMessage,
  personLookText,
  stillComparingText,
  unprovenChangeText,
  requestProgressText,
} from "@t3tools/shared/factoryInbox";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { type ReactNode, useContext, useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { clientHostEnvironmentAtom } from "../../state/clientHostEnvironment";
import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import {
  DecisionRecordDrawer,
  type DecisionActionDraft,
  type DecisionRecordDrawerProps,
  recordedReason,
} from "../decisions/DecisionRecordDrawer";
import type { FillCorrection } from "../decisions/BuildDecision";
import { decideFactoryDecision, factoryDecisionEnvironment } from "../decisions/decisionRpc";
import { memberDisplayName } from "../org/memberName";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { factoryExecutionEnvironment } from "../execution/executionRpc";
import { ProjectCheckDetail } from "../execution/ProjectCheckResults";
import { SecondReview } from "../execution/SecondReview";
import { CandidateReview } from "../execution/CandidateReview";
import { AmbientSnapshotsStrip } from "../evidence/AmbientSnapshotsStrip";
import {
  factoryEvidenceEnvironment,
  factorySnapshotEnvironment,
  grantEvidenceException,
  openEvidenceWaiver,
  setSnapshotProjectConfig,
} from "../evidence/evidenceRpc";
import { VerdictSummaryTable, type GrantExceptionDraft } from "../evidence/VerdictSummaryTable";
import { VerificationArtifactViewer } from "../evidence/VerificationArtifactViewer";
import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";
import { TryBuild, TryCommands } from "./TryBuild";
import { PreviewCardList, type PreviewRevisionContext } from "./PreviewCardList";
import { factoryPreviewEnvironment, reconcileFactoryPreview } from "./previewRpc";

const isExecutionError = Schema.is(FactoryExecutionError);
const isSnapshotError = Schema.is(FactorySnapshotError);
const isUnavailable = Schema.is(
  Schema.TaggedStruct("RemoteEnvironmentAuthUndeclaredStatusError", {
    status: Schema.Literal(503),
  }),
);

function reviewLookupState(input: {
  active: boolean;
  resuming: boolean;
  expected: boolean;
  temporary: boolean;
  error: boolean;
  expired: boolean;
}) {
  if (input.error && !input.temporary) return "error";
  if (!input.expected && !input.temporary) return "ready";
  if (input.resuming) return "resuming";
  if (!input.expired) return "waiting";
  return input.active ? "retrying" : "error";
}

export interface FactoryB2PanelsProps {
  readonly offline?: boolean | undefined;
  readonly expectedRunId?: string | null | undefined;
  readonly notice?: string | null | undefined;
  /** A check of this run has not run, so none of its approvals can be given. */
  readonly waitsForCheck?: boolean | undefined;
  readonly progress?: RequestProgress;
  readonly refreshProgress?: (() => void) | undefined;
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly activeThreadId: ThreadId;
  readonly composerConnection: FactoryComposerConnection | "checking" | null;
  readonly reviewOpen?: boolean;
  readonly runId?: FactoryRunId | null;
  readonly projectId?: ProjectId | null;
  /** The request in the person's own words. */
  readonly request?: string | null | undefined;
  readonly onRequestRevision?: (context: PreviewRevisionContext, prefix: string) => void;
  readonly renderScreenshotAnnotator?: (
    artifact: VerificationArtifact,
    userId: string,
    onClose: () => void,
  ) => ReactNode;
}

/** A ticket reads "[web] words: checks". A check is titled with the person's own words. */
const requested = (
  ticket: string | null | undefined,
  checks: ReadonlyArray<{ readonly title: string }> | undefined,
) => {
  const text = ticket?.replace(/^\[(?:(?:web|ios|android)(?:, )?)+\] /, "");
  return checks?.find(({ title }) => title.trim() && text?.startsWith(`${title}: `))?.title ?? text;
};

/**
 * Composite Milestone B2 PM UI container dropped directly into Wave 2's `FactoryB2Slot.tsx`.
 * Connects `PreviewCardList`, `VerdictSummaryTable`, `VerificationArtifactViewer`,
 * `AmbientSnapshotsStrip`, and `DecisionRecordDrawer` to the Wave 0 WS RPCs and pre-populates
 * the existing `FactoryComposerSlot` draft when the PM clicks "Request revision".
 */
export function FactoryB2Panels(props: FactoryB2PanelsProps) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const {
    environmentId,
    requestId,
    activeThreadId,
    composerConnection,
    runId = null,
    projectId = null,
    onRequestRevision,
    renderScreenshotAnnotator,
  } = props;

  const setPrompt = useComposerDraftStore((state) => state.setPrompt);
  const revisionContext = useRef<{ key: string; prefix: string } | null>(null);
  const waiverRequests = useRef(new Map<string, CommandId>());
  const fillCorrection = useRef<FillCorrection | null>(null);
  const lastDecision = useRef<{ key: string; commandId: CommandId } | null>(null);

  const localHost = useAtomValue(clientHostEnvironmentAtom(environmentId));
  const reconcileAllowed = useAtomValue(
    factoryPreviewEnvironment.reconcile.permissionAtom(environmentId),
  );
  const previewsQuery = useEnvironmentQuery(
    factoryPreviewEnvironment.listByRequest({
      environmentId,
      input: { requestId },
    }),
  );

  const decisionsQuery = useEnvironmentQuery(
    factoryDecisionEnvironment.listForRequest({
      environmentId,
      input: { requestId },
    }),
  );

  const hasDecision =
    projectId !== null &&
    decisionsQuery.data?.decisions.some(
      (d) => d.state === "open" && d.requestId === requestId && d.project === projectId,
    );
  const currentReview = props.reviewOpen && projectId !== null;
  const runs = useEnvironmentQuery(
    currentReview || hasDecision
      ? factoryExecutionEnvironment.getCorrelation({ environmentId, input: { requestId } })
      : null,
  );
  const correlation = runs.error ? null : runs.data?.correlation;
  const matchesRequest =
    correlation?.requestId === requestId && correlation.projectId === projectId;
  const progress = props.progress ?? null;
  const wrongRun =
    !!props.expectedRunId && matchesRequest && props.expectedRunId !== correlation.interpretedRunId;
  const waitsForCheck = !wrongRun && props.waitsForCheck;
  const readOnly =
    progress === "stopped" ||
    (!wrongRun &&
      matchesRequest &&
      ["failed", "timed_out", "cancelled"].includes(correlation.status));
  const manifest = readOnly
    ? factoryExecutionEnvironment.getStoppedCandidate
    : factoryExecutionEnvironment.getCandidateManifest;
  const candidates = useEnvironmentQuery(
    matchesRequest
      ? manifest({
          environmentId,
          input: { correlationId: correlation.correlationId },
        })
      : null,
  );
  const candidate = candidates.error ? null : candidates.data?.manifest;
  const [sentCandidate, setSentCandidate] = useState<string | null>(null);
  const currentGate =
    matchesRequest && correlation.interpretedRunId
      ? chatReleaseDecisionId(correlation.interpretedRunId)
      : null;
  const earlierReviews = decisionsQuery.error
    ? []
    : (decisionsQuery.data?.decisions.filter(
        (d) =>
          d.project === projectId &&
          d.requestId === requestId &&
          d.state === "closed" &&
          (d.sentBackNote ||
            (currentReview &&
              currentGate &&
              d.action === "approve" &&
              isChatReleaseDecisionId(d.decisionId) &&
              d.decisionId !== currentGate)),
      ) ?? []);
  const replaced = earlierReviews.filter((d) => d.sentBackNote);
  const sentBack =
    candidate &&
    (candidate.candidateId === sentCandidate ||
      replaced.some(
        (d) =>
          d.decisionId === chatReleaseDecisionId(candidate.runId) &&
          d.build === candidate.buildId &&
          d.headRevision === candidate.headSha,
      ));
  const active =
    matchesRequest &&
    (correlation.status === "running" || correlation.status === "waiting_approval");
  const awaitingReplacement =
    currentReview &&
    !readOnly &&
    (wrongRun ||
      (sentBack && matchesRequest && correlation.status === "superseded") ||
      (active &&
        (sentBack ||
          (replaced.length > 0 && (!candidate || progress === "revising")) ||
          (candidate && candidate.runId !== correlation.interpretedRunId))));
  const absentManifest =
    isExecutionError(candidates.failure) && candidates.failure.reason === "not_found";
  const building =
    (progress === null || progress === "building") &&
    matchesRequest &&
    correlation.status === "running" &&
    !correlation.pendingDelivery &&
    (!candidate || candidate.runId !== correlation.interpretedRunId) &&
    (!candidates.error || absentManifest);
  const selectedRun =
    runId ??
    (matchesRequest && correlation.interpretedRunId
      ? FactoryRunId.make(correlation.interpretedRunId)
      : null);
  const awaitingRun = currentReview && selectedRun === null;
  const artifactsQuery = useEnvironmentQuery(
    awaitingRun
      ? null
      : factoryEvidenceEnvironment.listArtifacts({
          environmentId,
          input: selectedRun === null ? { requestId } : { requestId, runId: selectedRun },
        }),
  );

  const history = useEnvironmentQuery(
    currentReview && earlierReviews.length > 0
      ? factoryEvidenceEnvironment.listArtifacts({ environmentId, input: { requestId } })
      : null,
  );
  const cards =
    previewsQuery.error || awaitingRun
      ? []
      : (previewsQuery.data?.cards.filter(
          (card) =>
            card.requestId === requestId && (selectedRun === null || card.runId === selectedRun),
        ) ?? []);
  const artifacts =
    artifactsQuery.error || awaitingRun
      ? []
      : (artifactsQuery.data?.artifacts.filter(
          (artifact) =>
            artifact.requestId === requestId &&
            (selectedRun === null || artifact.runId === selectedRun),
        ) ?? []);
  const effectiveRunId: FactoryRunId | null =
    selectedRun ?? cards.at(-1)?.runId ?? artifacts.at(-1)?.runId ?? null;

  const reportQuery = useEnvironmentQuery(
    effectiveRunId === null
      ? null
      : factoryEvidenceEnvironment.getRunReport({
          environmentId,
          input: { requestId, runId: effectiveRunId },
        }),
  );
  const verificationJob = candidates.data?.verification;
  const job = verificationJob?.status;
  // A rerun can finish between polls, leaving only its cleared reason or detail as the change.
  const proofKey =
    candidate && verificationJob
      ? JSON.stringify([
          candidate.candidateId,
          job,
          verificationJob.reverify ?? null,
          verificationJob.detail,
        ])
      : null;
  const proofFetching = reportQuery.isPending || artifactsQuery.isPending;
  // Checks a person was asked to judge stay listed when a comparison answers one while they read.
  const [asked, setAsked] = useState<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const [answers, setAnswers] = useState<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const [proofRead, setProofRead] = useState<{ requested: string | null; read: string | null }>({
    requested: null,
    read: null,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- No stream announces a finished verification, so proof is reread when the polled job changes.
  useEffect(() => {
    if (proofKey === null) return;
    if (proofRead.requested !== proofKey) {
      // oxlint-disable-next-line react/set-state-in-effect -- Records the reread this effect starts next.
      setProofRead({ requested: proofKey, read: proofRead.read });
      artifactsQuery.refresh();
      decisionsQuery.refresh();
      reportQuery.refresh();
    } else if (proofRead.read !== proofKey && !proofFetching)
      setProofRead({ requested: proofKey, read: proofKey });
  }, [proofKey, proofRead, proofFetching, artifactsQuery, reportQuery, decisionsQuery]);
  const proofSettling = proofKey !== null && proofRead.read !== proofKey;

  const snapshotsQuery = useEnvironmentQuery(
    effectiveRunId === null
      ? null
      : factorySnapshotEnvironment.listByRun({
          environmentId,
          input:
            projectId === null ? { runId: effectiveRunId } : { runId: effectiveRunId, projectId },
        }),
  );

  const actor = useEnvironmentQuery(
    props.reviewOpen || snapshotsQuery.data || decisionsQuery.data?.decisions.length
      ? factoryRolesEnvironment.whoami({ environmentId, input: {} })
      : null,
  );
  const viewer = actor.error ? null : actor.data?.principal;
  const principal = props.reviewOpen || hasDecision ? viewer : null;
  const snapshotAllowed = useAtomValue(
    factorySnapshotEnvironment.setProjectConfig.permissionAtom(environmentId),
  );
  const roles = projectId ? (principal?.rolesByProject[projectId] ?? []) : [];
  const projectAccess = useEnvironmentQuery(
    projectId && principal?.actorId
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, readinessFor: principal.actorId },
        })
      : null,
  );
  const setup = projectAccess.error ? null : projectAccess.data?.readiness;
  const permissions =
    setup && setup.actorId === principal?.actorId && setup.projectId === projectId
      ? (setup.actions ?? null)
      : null;
  const openAllowed = useAtomValue(
    factoryExecutionEnvironment.openPr.permissionAtom(environmentId),
  );
  const operateAllowed = useAtomValue(
    factoryExecutionEnvironment.deliverMergedPr.permissionAtom(environmentId),
  );
  const canApprove =
    operateAllowed &&
    permissions !== null &&
    (projectAccess.data?.requestAccess?.approve ?? permissions.deliverPr) === "allowed" &&
    // An org policy lets a global operator approve without a project role; requestAccess still gates it.
    (principal?.globalOperator ||
      roles.includes("pm") ||
      roles.includes("gate_approver") ||
      roles.includes("owner"));

  const reviewOwner =
    principal?.globalOperator ||
    (roles.includes("owner") &&
      projectAccess.data?.members?.some(
        (member) =>
          member.actorId === principal?.actorId &&
          member.projectId === projectId &&
          member.roles.includes("owner"),
      ));

  const releaseOwner = props.reviewOpen && reviewOwner;
  // Snapshots someone may not read are left out rather than offered for retry.
  const snapshotsRefused =
    isSnapshotError(snapshotsQuery.failure) && snapshotsQuery.failure.reason === "not_permitted";
  const failedQueries = [
    artifactsQuery,
    reportQuery,
    ...(snapshotsRefused ? [] : [snapshotsQuery]),
    decisionsQuery,
    actor,
    projectAccess,
    history,
  ].filter((query) => query.error);
  const source =
    !reportQuery.error &&
    reportQuery.data?.acceptance.requestId === requestId &&
    reportQuery.data.acceptance.runId === effectiveRunId
      ? reportQuery.data
      : null;
  const proofUnavailable = (
    run: string,
    revision: number,
    head: string | null | undefined,
    build: string | null | undefined,
  ) =>
    cards.some(
      (card) =>
        card.state === "blocked" &&
        card.blockedReason === "proof_unavailable" &&
        card.runId === run &&
        card.intentRevision === revision &&
        card.testedHead === head &&
        card.buildId === build,
    );
  const proofAction = gt`Ask the project owner to check access to this build’s proof or run verification again.`;
  const boundCandidate =
    !wrongRun &&
    !sentBack &&
    matchesRequest &&
    correlation.interpretedRunId === effectiveRunId &&
    !!candidate &&
    candidate.correlationId === correlation.correlationId &&
    candidate.requestId === requestId &&
    candidate.projectId === projectId &&
    candidate.runId === effectiveRunId;
  const currentCandidate =
    boundCandidate &&
    !readOnly &&
    candidate.status === "committed" &&
    !["budget_exceeded", "superseded"].includes(correlation.status);
  const stoppedCandidate = readOnly && boundCandidate;
  const boundJudgment = boundCandidate ? candidates.data?.projectJudgment : undefined;
  const look = !!boundJudgment && isPersonLook(boundJudgment);
  const lookPassed = look && job === "project_checks_passed";
  const memberNamed = (id: string) => {
    const member = projectAccess.data?.members.find(({ actorId }) => actorId === id);
    return member && memberDisplayName(member);
  };
  const lookStatus = personLookText(
    boundJudgment?.confirmed ? { judgedBy: boundJudgment.confirmed.actor } : {},
    gt,
    memberNamed,
  );
  const recorded =
    source &&
    checkReportedProof(
      lookPassed ? pageCheckReport(source) : source,
      artifactsQuery.error ? [] : artifactsQuery.data?.artifacts,
    );
  const verifiedReport =
    (currentCandidate || stoppedCandidate) &&
    correlation.intentRevision === recorded?.acceptance.intentRevision &&
    (job === "verified" || lookPassed) &&
    recorded?.verdicts.every((record) => isResultOfBuild(record, candidate));
  const reportedBuild = currentCandidate || stoppedCandidate ? candidate : null;
  const ownResults = reportedBuild
    ? recorded?.verdicts.filter((record) => isResultOfBuild(record, reportedBuild))
    : recorded?.verdicts;
  const earlierBuild = !!recorded?.verdicts.length && !ownResults?.length;
  const earlierSettings =
    boundCandidate &&
    (verificationJob?.reverify === "settings_changed" ||
      verificationJob?.reverify === "verifier_off");
  const proofWithdrawn =
    recorded?.acceptance.accepted &&
    ((currentReview && runs.error) ||
      !matchesAcceptedChecks(recorded) ||
      recorded.verdicts.some(
        (record) =>
          record.requestId !== requestId ||
          record.runId !== effectiveRunId ||
          record.intentRevision !== recorded.acceptance.intentRevision ||
          !record.valid ||
          record.invalidatedAtMs !== null ||
          ((currentReview || record.verdict !== "exception") &&
            (!record.executed || record.artifactIds.length === 0)) ||
          (record.verdict !== "pass" && record.verdict !== "exception"),
      ) ||
      (correlation?.interpretedRunId && !verifiedReport) ||
      recorded.verdicts.some((record) =>
        proofUnavailable(record.runId, record.intentRevision, record.headRevision, record.buildId),
      ));
  const board = useEnvironmentQuery(
    currentReview && verifiedReport && projectId && !proofWithdrawn
      ? factoryIntakeEnvironment.listWorkItems({
          environmentId,
          input: { projectId, requestId, includeOperations: true },
        })
      : null,
  );
  const operation =
    !board.error && verifiedReport && !proofWithdrawn
      ? board.data?.operations?.find(
          (op) =>
            op.projectId === projectId &&
            op.requestId === requestId &&
            op.runId === candidate.runId &&
            (op.verification === "verified" || !!op.personLook) &&
            (!op.comparisonCandidateId || op.comparisonCandidateId === candidate.candidateId),
        )
      : undefined;
  const location = remoteProofText(operation, gt);
  const report = proofWithdrawn
    ? {
        ...recorded,
        acceptance: {
          ...recorded.acceptance,
          accepted: false,
          blockingReasons: [proofAction],
        },
      }
    : recorded;
  const acceptedBuild = (revision: number, head: string | null, build: string | null) =>
    report?.acceptance.accepted === true &&
    report.acceptance.requestId === requestId &&
    report.acceptance.runId === effectiveRunId &&
    report.acceptance.intentRevision === revision &&
    report.verdicts.length > 0 &&
    report.verdicts.every(
      (record) =>
        record.executed &&
        record.artifactIds.length > 0 &&
        record.headRevision === head &&
        record.buildId === build,
    );
  const reviewedCards = cards.map((card) =>
    card.state === "ready" &&
    card.artifactKind !== "ios_simulator_build" &&
    (card.runId !== effectiveRunId ||
      !report?.criteria.some(({ platform }) =>
        card.artifactKind === "web_preview" ? platform === "web" : platform === "ios",
      ) ||
      (currentReview &&
        card.artifactKind === "web_preview" &&
        card.stepId.startsWith("preview:") &&
        (!verifiedReport || card.stepId !== `preview:${candidate?.candidateId}`)) ||
      !acceptedBuild(card.intentRevision, card.testedHead, card.buildId))
      ? {
          ...card,
          state: "blocked" as const,
          previewUrl: null,
          edgeDetail: gt`Refresh previews to confirm the destination, build and expiry before opening.`,
        }
      : card,
  );
  const batch = snapshotsQuery.error ? null : snapshotsQuery.data;
  const snapshots =
    batch &&
    batch.usage.runId === effectiveRunId &&
    (projectId === null || batch.config.projectId === projectId) &&
    batch.snapshots.every((snapshot) => snapshot.requestId === requestId)
      ? batch
      : null;
  const snapshotRoles = snapshots ? viewer?.rolesByProject[snapshots.config.projectId] : undefined;
  const canManageCapture =
    snapshotAllowed &&
    (viewer?.globalOperator ||
      snapshotRoles?.includes("owner") ||
      snapshotRoles?.includes("operator"));
  const decisions = decisionsQuery.error
    ? []
    : (decisionsQuery.data?.decisions.filter(
        (decision) =>
          decision.requestId === requestId &&
          (projectId === null || decision.project === projectId),
      ) ?? []);

  const awaitingDecision =
    currentReview &&
    currentCandidate &&
    (job === "verified" || lookPassed) &&
    correlation.status === "waiting_approval" &&
    !decisions.some(
      (d) =>
        d.state === "open" &&
        d.decisionId.startsWith(`gate:${candidate.runId}:${d.stepId.slice(5)}:`) &&
        d.headRevision === candidate.headSha &&
        d.build === candidate.buildId,
    );
  const lookup = currentReview ? (runs.error ? runs : candidates.error ? candidates : null) : null;
  const lookupError = lookup?.error;
  const temporary =
    !!lookup &&
    !readOnly &&
    ((isExecutionError(lookup.failure) && lookup.failure.reason === "not_found") ||
      isUnavailable(lookup.failure));
  const knownOutcome =
    matchesRequest &&
    !awaitingReplacement &&
    lookup === candidates &&
    (absentManifest || temporary) &&
    (building ||
      correlation.pendingDelivery ||
      !["running", "waiting_approval"].includes(correlation.status) ||
      progress === "startFailed" ||
      progress === "queued" ||
      progress === "resuming" ||
      progress === "unconfirmed" ||
      progress === "blocked" ||
      progress === "rebuild");
  const expected = !!(
    currentReview &&
    !readOnly &&
    (awaitingDecision ||
      awaitingReplacement ||
      (!candidate && progress === "checking" && (!matchesRequest || active)))
  );
  const resuming = progress === "resuming" && !wrongRun && (!matchesRequest || active);
  const buildingReplacement =
    awaitingReplacement &&
    !lookupError &&
    !wrongRun &&
    matchesRequest &&
    correlation.status === "running" &&
    (progress === "revising" || progress === "building" || progress === "checking");
  const lookupKey =
    !props.offline && !knownOutcome && !resuming && !buildingReplacement && (temporary || expected)
      ? JSON.stringify([requestId, correlation?.interpretedRunId, awaitingDecision])
      : null;
  // Six five-second reads cover a restart and multiple Board refreshes without masking a broken lookup.
  const [grace, setGrace] = useState<{ key: string | null; until: number | null }>({
    key: null,
    until: null,
  });
  if (grace.key !== lookupKey)
    setGrace(() => ({ key: lookupKey, until: lookupKey ? Date.now() + 30_000 : null }));
  const expired = useDeadlinePassed(grace.until);
  const state = reviewLookupState({
    active,
    resuming,
    expected,
    temporary: temporary && !knownOutcome,
    error: !!lookupError && !knownOutcome,
    expired,
  });
  const waiting = state === "waiting" || state === "resuming";
  const poll = currentReview && !props.offline && (waiting || state === "retrying");
  const stoppedWithoutBuild = progress === "stopped" && !stoppedCandidate;
  const permanentFailure = failedQueries.find((query) => !isUnavailable(query.failure));
  const evidenceFailure = permanentFailure ?? failedQueries[0];
  const refreshQueries = () => {
    runs.refresh();
    if (matchesRequest) candidates.refresh();
    if (history.error) history.refresh();
    if (previewsQuery.error) previewsQuery.refresh();
    decisionsQuery.refresh();
    props.refreshProgress?.();
    if (effectiveRunId) {
      artifactsQuery.refresh();
      reportQuery.refresh();
    }
    for (const query of [actor, projectAccess, snapshotsQuery]) if (query.error) query.refresh();
  };
  const refreshReview = useEffectEvent(refreshQueries);
  const offline = useRef(props.offline);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconnect can miss both the new correlation and its final verification event.
  useEffect(() => {
    if (offline.current && !props.offline && currentReview) refreshReview();
    offline.current = props.offline;
  }, [props.offline, currentReview]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A replacement can leave a final manifest cached until the next build is committed.
  useEffect(() => {
    if (!poll) return;
    const timer = window.setInterval(refreshReview, 5000);
    return () => window.clearInterval(timer);
  }, [poll]);

  // Hide completely when no B2 data is present yet (keeps stock/B1 threads uncluttered).
  if (
    !props.reviewOpen &&
    failedQueries.length === 0 &&
    cards.length === 0 &&
    artifacts.length === 0 &&
    report === null &&
    snapshots === null &&
    decisions.length === 0
  ) {
    return null;
  }

  const handleRequestRevision = (context: PreviewRevisionContext) => {
    const target = scopeThreadRef(environmentId, activeThreadId);
    const prefix = `Revision for ${context.artifactKind} (${context.artifactIdentity}, head ${context.testedHead}, intent rev ${context.intentRevision}): `;
    const current = readComposerDraftPrompt(target);
    if (current === null) return;
    const key = scopedThreadKey(target);
    const previous = revisionContext.current;
    if (!current.startsWith(prefix)) {
      const draft =
        previous?.key === key && current.startsWith(previous.prefix)
          ? current.slice(previous.prefix.length)
          : current;
      setPrompt(target, prefix + draft);
      revisionContext.current = { key, prefix };
    }
    onRequestRevision?.(context, prefix);
  };

  const handleReconcile = async (cardId: PreviewCardId) => {
    const result = await reconcileFactoryPreview(registry, environmentId, { cardId }).finally(
      previewsQuery.refresh,
    );
    if (!AsyncResult.isSuccess(result)) throw new Error("Preview reconciliation failed");
  };

  const waiverFor = (criterionId: CriterionId) => {
    const record = source?.verdicts.find((item) => item.criterionId === criterionId);
    if (
      decisionsQuery.error ||
      reportQuery.error ||
      !decisionsQuery.data ||
      !record ||
      record.requestId !== requestId ||
      record.runId !== effectiveRunId ||
      record.intentRevision !== report?.acceptance.intentRevision ||
      !record.valid ||
      record.invalidatedAtMs !== null ||
      (record.verdict !== "fail" && record.verdict !== "blocked") ||
      record.headRevision === undefined ||
      record.buildId === undefined
    )
      return { status: "unavailable" } as const;
    let pending = false;
    for (const decision of decisions) {
      if (
        decision.requestId !== requestId ||
        (projectId && decision.project !== projectId) ||
        decision.intentRevision !== record.intentRevision ||
        decision.supersededBy !== null ||
        decision.headRevision !== record.headRevision ||
        decision.build !== record.buildId
      )
        continue;
      const commandId = waiverCommandId(record, decision.decisionId);
      if (!commandId) continue;
      if (decision.state === "closed" && decision.action === "approve" && decision.approvalValid)
        return { status: "approved", commandId, verdictId: record.verdictId } as const;
      if (decision.state === "open") pending = true;
    }
    return pending ? ({ status: "pending" } as const) : ({ status: "request", record } as const);
  };

  const handleRequestWaiver = async (criterionId: CriterionId) => {
    const target = waiverFor(criterionId);
    if (target.status !== "request") return;
    // An open may have committed even if its reply was lost. A rejected request can be renewed.
    const key = JSON.stringify([
      reviewerKey,
      activeThreadId,
      target.record.runId,
      criterionId,
      target.record.verdictId,
    ]);
    const previous = waiverRequests.current.get(key);
    const commandId =
      previous && !decisions.some((d) => waiverCommandId(target.record, d.decisionId) === previous)
        ? previous
        : CommandId.make(`request-waiver:${randomUUID()}`);
    waiverRequests.current.set(key, commandId);
    await openEvidenceWaiver(registry, environmentId, {
      commandId,
      verdictId: target.record.verdictId,
      requestId,
      criterionId,
      sourceThreadId: activeThreadId,
      runId: target.record.runId,
      headRevision: target.record.headRevision ?? null,
      build: target.record.buildId ?? null,
      ...(projectId ? { projectId } : {}),
    }).finally(decisionsQuery.refresh);
  };

  const handleGrantException = async (draft: GrantExceptionDraft) => {
    const target = waiverFor(draft.criterionId);
    if (effectiveRunId === null || target.status !== "approved")
      throw new Error("Approval unavailable");
    await grantEvidenceException(registry, environmentId, {
      commandId: target.commandId,
      verdictId: target.verdictId,
      requestId,
      runId: effectiveRunId,
      criterionId: draft.criterionId,
      rationale: TrimmedNonEmptyString.make(draft.rationale),
      alternativesConsidered: [...draft.alternativesConsidered],
    }).finally(() => {
      reportQuery.refresh();
      decisionsQuery.refresh();
    });
  };

  const handleToggleSnapshots = async (enabled: boolean) => {
    if (!snapshots || !canManageCapture) return;
    const result = await setSnapshotProjectConfig(registry, environmentId, {
      projectId: snapshots.config.projectId,
      enabled,
    }).finally(snapshotsQuery.refresh);
    if (!AsyncResult.isSuccess(result)) throw new Error("Snapshot change was not confirmed.");
  };

  const judgment = currentCandidate ? candidates.data?.projectJudgment : undefined;
  const { changed = [], changedCount = 0 } = judgment?.commands[0] ?? {};
  const judgmentKey = JSON.stringify([
    environmentId,
    projectId,
    requestId,
    principal?.actorId,
    candidate?.candidateId,
    candidate?.headSha,
    candidate?.buildId,
    correlation?.intentRevision,
  ]);
  const checked = answers.key === judgmentKey ? answers.ids : [];
  const change = operation?.unprovenChange;
  const unproven = change && change.candidateId === candidate?.candidateId ? change : undefined;
  // The page can know that the check passed before its Board entry does. Until then it can't tell
  // whether this build needs a tick.
  const boardBehind =
    !!currentCandidate &&
    !!verifiedReport &&
    job === "verified" &&
    (board.data
      ? !!board.data.operations?.some(
          (op) =>
            op.projectId === projectId &&
            op.requestId === requestId &&
            op.runId === candidate.runId &&
            [null, "pending", "running"].includes(op.verification),
        )
      : board.isPending);
  const askedBefore = asked.key === judgmentKey ? asked.ids : [];
  const newlyAsked =
    unproven?.checks.map((c) => c.criterionId).filter((id) => !askedBefore.includes(id)) ?? [];
  if (newlyAsked.length) setAsked({ key: judgmentKey, ids: [...askedBefore, ...newlyAsked] });
  const askedIds = [...askedBefore, ...newlyAsked];
  const projectPassed =
    job === "project_checks_passed" &&
    !!judgment &&
    (look ||
      (judgment.commands.length > 0 &&
        judgment.commands.every((command) => command.status === "passed")));
  const complete =
    projectPassed &&
    !!judgment?.criteria.length &&
    judgment.criteria.every((c) => checked.includes(c.id));
  const tick = (id: string, on: boolean) =>
    setAnswers({
      key: judgmentKey,
      ids: on ? [...checked, id] : checked.filter((value) => value !== id),
    });
  const handleDecide = async (draft: DecisionActionDraft) => {
    const confirmation =
      draft.action === "approve" &&
      currentCandidate &&
      complete &&
      (look || draft.decisionId === chatReleaseDecisionId(candidate.runId))
        ? { projectJudgment: { candidateId: candidate.candidateId, criterionIds: checked } }
        : draft.action === "approve" && currentCandidate && askedIds.length && checked.length
          ? { projectJudgment: { candidateId: candidate.candidateId, criterionIds: checked } }
          : {};
    const key = JSON.stringify([reviewerKey, draft, confirmation]);
    const commandId =
      lastDecision.current?.key === key
        ? lastDecision.current.commandId
        : CommandId.make(`decide:${randomUUID()}`);
    lastDecision.current = { key, commandId };
    const result = await decideFactoryDecision(registry, environmentId, {
      commandId,
      decisionId: draft.decisionId,
      ...confirmation,
      action: draft.action,
      ...(draft.correction ? { correction: draft.correction } : {}),
      seenBinding: draft.seenBinding,
      rationale: draft.rationale,
      alternativesConsidered: [...draft.alternativesConsidered],
    }).finally(() => {
      props.refreshProgress?.();
      decisionsQuery.refresh();
      reportQuery.refresh();
      if (draft.action === "send_back") runs.refresh();
      if (askedIds.length) board.refresh();
      if (
        judgment ||
        draft.action === "send_back" ||
        (draft.action === "approve" && !correlation?.repo)
      )
        candidates.refresh();
    });
    if (AsyncResult.isSuccess(result)) {
      if (draft.action === "send_back" && draft.correction)
        setSentCandidate(draft.correction.candidateId);
      return;
    }
    return {
      error: AsyncResult.isFailure(result)
        ? formatEnvironmentQueryError(result.cause, m)
        : gt`Action failed`,
    };
  };

  const canOperate =
    composerConnection !== null &&
    composerConnection !== "checking" &&
    composerConnection.author !== null;
  const reviewer = props.reviewOpen
    ? principal?.actorId
    : canOperate
      ? composerConnection.author
      : null;
  const reviewerKey = JSON.stringify([environmentId, projectId, requestId, reviewer]);
  const canPublish = permissions?.publishPreview === "allowed";
  const canReconcile = props.reviewOpen ? canPublish : canOperate;
  const canAnnotate =
    operateAllowed &&
    (props.reviewOpen
      ? permissions !== null && projectAccess.data?.requestAccess?.steer === "allowed"
      : canOperate);

  const checking =
    progress === "revising" ||
    progress === "resuming" ||
    progress === "checking" ||
    (currentCandidate && (job === "pending" || job === "running"));
  const visibleDecisions = readOnly
    ? decisions.filter((d) => d.state !== "open")
    : props.waitsForCheck
      ? decisions.filter((d) => !approvalWaitsForCheck(true, d))
      : checking || awaitingReplacement
        ? decisions.filter((d) => d.state !== "open" || !isChatReleaseDecisionId(d.decisionId))
        : decisions;
  const approvableBuild = (decision: DecisionRecordView) => {
    const namedRelease = isChatReleaseDecisionId(decision.decisionId);
    return (
      !!props.reviewOpen &&
      !earlierSettings &&
      !!verifiedReport &&
      decision.project === projectId &&
      decision.requestId === requestId &&
      effectiveRunId !== null &&
      (!decision.decisionId.startsWith("gate:") ||
        decision.decisionId.startsWith(`gate:${effectiveRunId}:${decision.stepId.slice(5)}:`)) &&
      (!namedRelease ||
        (decision.decisionId === chatReleaseDecisionId(effectiveRunId) &&
          (!look || (!!releaseOwner && String(decision.sourceThreadId) === String(requestId))))) &&
      acceptedBuild(decision.intentRevision, decision.headRevision, decision.build)
    );
  };
  const buildDecisionOpen = visibleDecisions.some(
    (d) =>
      d.state === "open" &&
      d.build !== null &&
      d.permittedActions.includes("approve") &&
      approvableBuild(d),
  );
  const canTick = !!(
    canApprove &&
    (askedIds.length
      ? buildDecisionOpen
      : projectPassed && !judgment?.confirmed && (look ? buildDecisionOpen : releaseOwner))
  );
  const showsAsked = askedIds.length > 0 && (!!unproven || buildDecisionOpen);
  // A result that went missing says nothing, so the page goes back to not knowing.
  const askedUnknown = !unproven && askedIds.some((id) => !comparisonFor(operation, id));
  const drawer: DecisionRecordDrawerProps = {
    approvalNote: (decision) =>
      candidate &&
      decision.build === candidate.buildId &&
      decision.headRevision === candidate.headSha &&
      recorded?.criteria.map((c) => {
        const comparison = comparisonFor(operation, c.criterionId);
        return (
          comparison?.state === "already_true" &&
          !(showsAsked && askedIds.includes(c.criterionId)) && (
            <p key={c.criterionId} className="text-sm wrap-anywhere">
              {c.expectationText}
              <ComparisonNote result={comparison} />
            </p>
          )
        );
      }),
    decisions,
    readOnlyNote: (decision) => {
      if (!viewer) return null;
      if (props.reviewOpen) return undefined;
      if (projectAccess.isPending || projectAccess.error) return null;
      if (!canApprove) return undefined;
      if (
        isChatReleaseDecisionId(decision.decisionId) &&
        String(decision.sourceThreadId) === String(decision.requestId) &&
        !reviewOwner
      )
        return undefined;
      if (
        currentCandidate &&
        job === "failed" &&
        decision.project === projectId &&
        decision.requestId === requestId &&
        (!isChatReleaseDecisionId(decision.decisionId) ||
          decision.decisionId === chatReleaseDecisionId(candidate.runId)) &&
        decision.intentRevision === correlation.intentRevision &&
        decision.build === candidate.buildId &&
        decision.headRevision === candidate.headSha &&
        decision.permittedActions.includes("reject")
      )
        return gt`Checks failed. Open Review build to see what failed or reject this build.`;
      return gt`Open Review build to see the checks and available actions.`;
    },
    // The server asks for a tick only for these.
    approvalWaits: (decision) =>
      !!currentCandidate &&
      !!verifiedReport &&
      job === "verified" &&
      decision.build === candidate.buildId &&
      !decision.decisionId.startsWith("waiver-") &&
      (boardBehind || !!unproven?.checks.some((check) => !checked.includes(check.criterionId))),
    canDecide: (decision, action) => {
      const namedRelease = isChatReleaseDecisionId(decision.decisionId);
      // Approving a card that binds a build approves that build; a waiver approves an exception.
      if (decision.decisionId.startsWith("waiver-") || (!namedRelease && decision.build === null))
        return true;
      // Only a PM-chat release is reserved for an owner.
      if (
        namedRelease &&
        String(decision.sourceThreadId) === String(decision.requestId) &&
        !releaseOwner
      )
        return false;
      if (action === "reject") return true;
      if (judgment && !look)
        return !!(
          props.reviewOpen &&
          currentCandidate &&
          releaseOwner &&
          complete &&
          !judgment.confirmed &&
          String(decision.sourceThreadId) === String(requestId) &&
          decision.decisionId === chatReleaseDecisionId(candidate.runId) &&
          decision.requestId === requestId &&
          decision.project === projectId &&
          decision.intentRevision === correlation.intentRevision &&
          decision.build === candidate.buildId &&
          decision.headRevision === candidate.headSha
        );
      return (
        approvableBuild(decision) && (!look || complete || (!namedRelease && !!judgment?.confirmed))
      );
    },
    ...(!readOnly && (props.reviewOpen ? canApprove : canOperate)
      ? { onDecide: handleDecide }
      : {}),
  };

  const target =
    props.reviewOpen && currentCandidate && canApprove
      ? decisions.find(
          (d) =>
            d.sendBack?.candidateId === candidate.candidateId &&
            d.permittedActions.includes("reject"),
        )
      : undefined;
  const askForFix = target
    ? (note: string, ticket?: string) => fillCorrection.current?.(target.decisionId, note, ticket)
    : undefined;

  // A previous pass can outlive its candidate in the report cache. Keep the decision inputs unchanged.
  const checkedReport =
    report && proofWithdrawn && !verifiedReport
      ? checkReportedProof(
          {
            ...report,
            verdicts: report.verdicts.map((record) =>
              record.verdict === "pass" ? { ...record, valid: false } : record,
            ),
          },
          undefined,
        )
      : report;
  const shownReport =
    checkedReport && reportedBuild && !earlierBuild
      ? withResultsOfBuild(checkedReport, reportedBuild)
      : checkedReport;
  const updating =
    building ||
    checking ||
    progress === "queued" ||
    progress === "building" ||
    (currentCandidate && proofSettling && !shownReport?.acceptance.accepted);
  const previousFailure = shownReport?.verdicts.some(
    (v) => v.verdict === "fail" || v.verdict === "blocked",
  );
  const reviews = currentCandidate ? candidates.data?.secondReviews : undefined;
  const trialCard =
    currentReview &&
    verifiedReport &&
    report?.acceptance.accepted &&
    !proofWithdrawn &&
    !previewsQuery.error &&
    candidate
      ? reviewedCards.find(
          (card) =>
            card.state === "ready" &&
            card.artifactKind === "web_preview" &&
            card.stepId === `preview:${candidate.candidateId}` &&
            card.testedHead === candidate.headSha &&
            card.buildId === candidate.buildId,
        )
      : undefined;
  const otherCards = reviewedCards.filter((card) => card !== trialCard);
  const renderPreviews = (items: typeof reviewedCards) => (
    <PreviewCardList
      key={JSON.stringify([reviewerKey, effectiveRunId])}
      cards={items}
      localHost={localHost}
      onRefresh={() => {
        if (currentReview) runs.refresh();
        if (matchesRequest) candidates.refresh();
        previewsQuery.refresh();
        artifactsQuery.refresh();
        reportQuery.refresh();
      }}
      onRequestRevision={handleRequestRevision}
      {...(canReconcile && reconcileAllowed ? { onReconcile: handleReconcile } : {})}
    />
  );
  const alerts = (
    <>
      {previewsQuery.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
          {gt`Preview access could not be confirmed. Links are hidden.`}
          <Button
            size="compact"
            variant="outline"
            onClick={() => previewsQuery.refresh()}
          >{gt`Retry`}</Button>
        </div>
      ) : null}

      {evidenceFailure ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
          {gt`Could not load the build details. Try again.`}
          <TechnicalDetails>{evidenceFailure.error}</TechnicalDetails>
          <Button
            size="compact"
            variant="outline"
            onClick={() => failedQueries.forEach((query) => query.refresh())}
          >{gt`Retry`}</Button>
        </div>
      ) : null}
    </>
  );
  const otherPreviews =
    !previewsQuery.error && !readOnly && otherCards.length > 0 ? renderPreviews(otherCards) : null;
  const showsReport =
    shownReport !== null &&
    !sentBack &&
    !awaitingReplacement &&
    !temporary &&
    (!readOnly || stoppedCandidate) &&
    !(replaced.length && !currentCandidate && !stoppedCandidate) &&
    progress !== "startFailed" &&
    progress !== "rebuild" &&
    !(projectId && !verifiedReport && shownReport.acceptance.accepted) &&
    (!updating ||
      (progress !== null &&
        !shownReport.acceptance.accepted &&
        (previousFailure ||
          (shownReport.accounting.blocked > 0 &&
            shownReport.verdicts.length < shownReport.criteria.length))));
  const showsArtifacts =
    artifacts.length > 0 &&
    !wrongRun &&
    !sentBack &&
    !awaitingReplacement &&
    !(replaced.length && !currentCandidate && !stoppedCandidate);
  const captures =
    snapshots !== null ? (
      <AmbientSnapshotsStrip
        key={JSON.stringify(["snapshots", reviewerKey, effectiveRunId])}
        snapshots={snapshots.snapshots}
        usage={snapshots.usage}
        config={snapshots.config}
        {...(!readOnly && canManageCapture ? { onToggleCapture: handleToggleSnapshots } : {})}
      />
    ) : null;
  const earlierProof = new Set(
    recorded?.verdicts
      .filter((record) => !ownResults?.includes(record))
      .flatMap((record) => record.artifactIds),
  );
  const renderEvidence = (approved = false) => (
    <>
      {earlierReviews.map((decision) => {
        const earlier = history.error
          ? []
          : history.data?.artifacts.filter(
              (a) =>
                a.requestId === requestId &&
                decision.decisionId === chatReleaseDecisionId(a.runId) &&
                a.binding.headRevision === decision.headRevision &&
                a.binding.buildId === decision.build,
            );
        return (
          <details key={decision.decisionId}>
            <summary className="cursor-pointer text-muted-foreground">{gt`Earlier version, replaced`}</summary>
            <p>{decision.sentBackNote ?? recordedReason(decision.rationale, gt)}</p>
            {earlier?.length ? (
              <VerificationArtifactViewer
                artifacts={earlier}
                currentArtifactIds={new Set()}
                unavailableArtifactIds={new Set(history.data?.unavailableArtifactIds)}
                canAnnotate={() => false}
              />
            ) : null}
          </details>
        );
      })}
      {showsReport ? (
        <VerdictSummaryTable
          earlierResult={
            earlierBuild ? "other_build" : earlierSettings && !approved ? "settings" : undefined
          }
          waitsForCheck={waitsForCheck}
          boardBehind={(boardBehind || (showsAsked && askedUnknown)) && !earlierBuild}
          progress={progress}
          key={JSON.stringify([reviewerKey, effectiveRunId, shownReport.acceptance.intentRevision])}
          operation={operation}
          criteria={shownReport.criteria}
          verdicts={shownReport.verdicts}
          accounting={shownReport.accounting}
          acceptance={shownReport.acceptance}
          lookStatus={lookPassed ? lookStatus : undefined}
          canGrantException={
            !readOnly && !earlierBuild && (props.reviewOpen ? canApprove : canOperate)
          }
          waiverStatus={(criterionId) => waiverFor(criterionId).status}
          onRequestWaiver={handleRequestWaiver}
          onAskForFix={earlierBuild ? undefined : askForFix}
          onGrantException={handleGrantException}
        />
      ) : null}

      {showsArtifacts ? (
        <VerificationArtifactViewer
          key={`artifacts:${reviewerKey}`}
          artifacts={artifacts}
          {...(earlierBuild || (earlierSettings && !approved)
            ? { currentArtifactIds: new Set<string>() }
            : artifactsQuery.data?.currentArtifactIds
              ? {
                  currentArtifactIds: new Set(
                    artifactsQuery.data.currentArtifactIds.filter((id) => !earlierProof.has(id)),
                  ),
                }
              : {})}
          unavailableArtifactIds={new Set(artifactsQuery.data?.unavailableArtifactIds)}
          canAnnotate={({ binding }) =>
            !currentReview ||
            (currentCandidate &&
              correlation.intentRevision === binding.intentRevision &&
              candidate.attemptId === binding.attemptId &&
              candidate.headSha === binding.headRevision &&
              candidate.buildId === binding.buildId)
          }
          {...(canAnnotate && renderScreenshotAnnotator
            ? {
                renderAnnotation: (artifact, close) =>
                  renderScreenshotAnnotator(
                    artifact,
                    reviewer?.trim() && reviewer !== "anonymous" ? reviewerKey : "anonymous",
                    close,
                  ),
              }
            : {})}
        />
      ) : null}
    </>
  );

  // The review shows proof on request; a failed or blocked check of this build opens it.
  const renderCheckDetails = (approved = false, open = false) =>
    showsReport || showsArtifacts || earlierReviews.length > 0 || captures ? (
      <details
        open={!earlierBuild && (open || (!approved && showsReport && previousFailure))}
        data-testid="check-details"
        className="text-xs"
      >
        <summary className="cursor-pointer font-medium">{gt`Check details`}</summary>
        <div className="space-y-2 pt-2">
          {renderEvidence(approved)}
          {captures && (
            <details>
              <summary className="cursor-pointer text-muted-foreground">{gt`Screen captures from the build`}</summary>
              {captures}
            </details>
          )}
        </div>
      </details>
    ) : null;
  const opinion = reviews && <SecondReview reviews={reviews} />;

  return (
    <div
      data-testid="factory-b2-panels"
      aria-label={gt`Verification and preview panels`}
      className="mb-2 space-y-2"
    >
      {currentReview &&
      (stoppedWithoutBuild ||
        awaitingReplacement ||
        runs.error ||
        (candidates.error && !knownOutcome) ||
        state === "resuming" ||
        state === "retrying" ||
        state === "error") ? (
        <>
          {(stoppedWithoutBuild && absentManifest) ||
          (temporary && permanentFailure) ? null : stoppedWithoutBuild &&
            (runs.isPending || candidates.isPending) ? (
            <p>{gt`Refreshing…`}</p>
          ) : waiting || props.offline ? (
            <p>
              {state === "resuming"
                ? requestProgressText("resuming", gt)
                : gt`Waiting for a build for this request.`}
            </p>
          ) : (
            <div role="alert">
              {gt`Could not load the build details. Try again.`}
              {lookupError && <TechnicalDetails>{lookupError}</TechnicalDetails>}
              <Button
                size="compact"
                variant="outline"
                onClick={() => {
                  setGrace({ key: null, until: null });
                  refreshQueries();
                }}
              >{gt`Refresh`}</Button>
            </div>
          )}
          {alerts}
          {renderCheckDetails()}
          {otherPreviews}
          {!waiting && visibleDecisions.length > 0 && (
            <DecisionRecordDrawer key={reviewerKey} {...drawer} decisions={visibleDecisions} />
          )}
        </>
      ) : props.reviewOpen && projectId ? (
        <CandidateReview
          location={location}
          notice={wrongRun ? null : props.notice}
          waitsForCheck={waitsForCheck}
          key={JSON.stringify([reviewerKey, effectiveRunId, target?.decisionId])}
          environmentId={environmentId}
          projectId={projectId}
          requestId={requestId}
          request={requested(props.request, judgment?.criteria ?? report?.criteria)}
          drawer={drawer}
          fillCorrection={fillCorrection}
          waived={report?.acceptance.accepted ? report.accounting.excepted : 0}
          alerts={alerts}
          previews={otherPreviews}
          opinion={opinion}
          visibleDecisions={visibleDecisions}
          previewHost={setup?.webPreview ? setup.previewHost : undefined}
          renderTryBuild={
            !readOnly &&
            verifiedReport &&
            report?.acceptance.accepted &&
            !proofWithdrawn &&
            candidate &&
            projectId
              ? (publish) => (
                  <TryBuild
                    onAskForFix={askForFix}
                    key={JSON.stringify([reviewerKey, candidate.candidateId])}
                    environmentId={environmentId}
                    projectId={projectId}
                    requestId={requestId}
                    candidate={candidate}
                    criteria={report.criteria}
                    warnedBelow={showsAsked ? askedIds : []}
                    preview={
                      <>
                        {trialCard && renderPreviews([trialCard])}
                        {publish}
                      </>
                    }
                  />
                )
              : null
          }
          renderEvidence={(approved, open) =>
            judgment && !look ? (
              <section
                className="space-y-3 rounded-lg border bg-background p-3 text-sm wrap-anywhere"
                aria-label={gt`Project checks`}
              >
                {projectPassed && (
                  <p className="font-semibold">{gt`The project’s own checks passed. Factory has not verified this build.`}</p>
                )}
                {projectPassed && candidate && correlation?.status !== "merged" && (
                  <TryCommands
                    key={judgmentKey}
                    candidate={candidate}
                    commands={judgment.commands}
                  />
                )}
                {judgment.commands.map(({ command, status, log }) => (
                  <div key={command} className="space-y-1">
                    <p>
                      <code>{command}</code> ·{" "}
                      {status === "passed"
                        ? gt`Passed on this build`
                        : status === "failed"
                          ? gt`Failed on this build`
                          : gt`Couldn’t run`}
                    </p>
                    {status !== "passed" && (
                      <ProjectCheckDetail status={status} log={log} expanded />
                    )}
                  </div>
                ))}
                <p className="text-muted-foreground">{gt`The commands run files from this build, so changed tests or scripts can change the result.`}</p>
                {changedCount > 0 && (
                  <details open>
                    <summary className="cursor-pointer font-medium">
                      {gt`Changed check files`} ({changedCount})
                    </summary>
                    <ul className="max-h-36 overflow-auto text-xs">
                      {changed.map((file) => (
                        <li key={file}>
                          <code>
                            <bdi>{file}</bdi>
                          </code>
                        </li>
                      ))}
                    </ul>
                    {changedCount > changed.length && (
                      <p>{gt`and ${{ count: changedCount - changed.length }} more`}</p>
                    )}
                  </details>
                )}
              </section>
            ) : (
              renderCheckDetails(approved, open)
            )
          }
          lookStatus={lookStatus}
          changeStatus={
            showsAsked ? (
              <SteadyText
                options={[stillComparingText(gt), alreadyTrueText(gt)]}
                shown={
                  unproven
                    ? unprovenChangeText(unproven, gt, memberNamed)
                    : askedUnknown
                      ? stillComparingText(gt)
                      : gt`Verified`
                }
              />
            ) : boardBehind ? (
              gt`Checking build`
            ) : undefined
          }
          needsTick={!!unproven && !unproven.judgedBy}
          canTick={canTick}
          confirmations={
            showsAsked ? (
              <div className="space-y-2" data-testid="unproven-change">
                {canTick && (
                  <p className="font-medium">
                    <SteadyText
                      options={[
                        gt`Look at this build and tick what you see. Then you can approve it.`,
                      ]}
                      shown={
                        unproven || askedUnknown
                          ? gt`Look at this build and tick what you see. Then you can approve it.`
                          : gt`You can approve this build now. A tick is optional.`
                      }
                    />
                  </p>
                )}
                {askedIds.map((id) => {
                  const comparison = comparisonFor(operation, id);
                  const criterion = recorded?.criteria.find((c) => c.criterionId === id);
                  const waiting = gt`Factory is still checking whether this was already true before the build. Wait a few minutes or tick it now.`;
                  const changed = gt`This wasn’t true before the build, so the check shows the change.`;
                  return (
                    <label key={id} className="flex items-start gap-2">
                      {canTick && (
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={checked.includes(id)}
                          onChange={(event) => tick(id, event.target.checked)}
                        />
                      )}
                      <span className="min-w-0">
                        {/* The check's own words prove nothing here, so the tick is for what was asked. */}
                        <span dir="auto">{criterion?.title}</span>
                        <span dir="auto" className="block text-muted-foreground">
                          {criterion?.expectationText}
                        </span>
                        <span className="block text-muted-foreground" aria-live="polite">
                          <SteadyText
                            options={[waiting, alreadyTrueText(gt), changed]}
                            shown={
                              !comparison ||
                              unproven?.checks.find((c) => c.criterionId === id)?.alreadyTrue ===
                                false
                                ? waiting
                                : (comparisonMessage(comparison, gt) ?? changed)
                            }
                          />
                        </span>
                      </span>
                    </label>
                  );
                })}
                {unproven?.judgedBy && <p>{unprovenChangeText(unproven, gt, memberNamed)}</p>}
              </div>
            ) : look ? (
              lookPassed && (
                <div className="space-y-2">
                  {canTick && (
                    <p className="font-medium">{gt`Look at this build and tick what you see. Then you can approve it.`}</p>
                  )}
                  {boundJudgment.criteria.map(({ id, expectation }) => (
                    <label key={id} className="flex items-start gap-2">
                      {canTick && (
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={checked.includes(id)}
                          onChange={(event) => tick(id, event.target.checked)}
                        />
                      )}
                      <span dir="auto">{parsePersonLook(expectation) ?? expectation}</span>
                    </label>
                  ))}
                  {boundJudgment.confirmed && (
                    <p>
                      {lookStatus} · {new Date(boundJudgment.confirmed.atMs).toLocaleString()}
                    </p>
                  )}
                </div>
              )
            ) : (
              judgment && (
                <>
                  {judgment.confirmed && (
                    <p>
                      {gt`A person judged each criterion.`} · <bdi>{judgment.confirmed.actor}</bdi>{" "}
                      · {new Date(judgment.confirmed.atMs).toLocaleString()}
                    </p>
                  )}
                  {judgment.criteria.map(({ id, title, expectation }) => (
                    <label key={id} className="flex items-start gap-2 border-t pt-2">
                      {canTick && (
                        <input
                          type="checkbox"
                          checked={checked.includes(id)}
                          onChange={(event) => tick(id, event.target.checked)}
                        />
                      )}
                      <span>
                        <strong>{title}</strong> ·{" "}
                        <span>
                          {judgment.confirmed
                            ? gt`Confirmed`
                            : projectPassed && checked.includes(id)
                              ? gt`Confirmed by you`
                              : gt`Not checked`}
                        </span>
                        <span className="block">{expectation}</span>
                      </span>
                    </label>
                  ))}
                </>
              )
            )
          }
          readOnly={readOnly}
          building={building}
          progress={progress}
          canOpen={openAllowed && permissions?.openPr === "allowed"}
          approvalAccess={
            actor.error || projectAccess.error
              ? "failed"
              : permissions === null
                ? "loading"
                : "ready"
          }
          canDeliverFor={(role) =>
            operateAllowed &&
            permissions?.deliverPr === "allowed" &&
            (projectAccess.data?.requestAccess?.approve ?? "allowed") === "allowed" &&
            (principal?.globalOperator || meetsGateRole(roles, role))
          }
          isOwner={roles.includes("owner")}
          canPublish={canPublish}
          proofBlock={(candidate, revision) => {
            if (effectiveRunId !== candidate.runId)
              return {
                detail: gt`The checks shown are from another run of this request. Refresh to see this build’s checks before deciding.`,
              };
            const checks = report?.verdicts.filter(
              (record) =>
                record.requestId === candidate.requestId &&
                record.runId === candidate.runId &&
                record.intentRevision === revision &&
                record.attemptId === candidate.attemptId,
            );
            if (proofUnavailable(candidate.runId, revision, candidate.headSha, candidate.buildId))
              return { status: "blocked", detail: proofAction, proofUnavailable: true };
            if (
              !report?.verdicts.length ||
              proofWithdrawn ||
              checks?.some(
                (record) =>
                  record.verdict === "blocked" && record.blockedCause === "missing_artifact",
              )
            )
              return { status: "blocked", detail: proofAction };
            if (
              checks?.some(
                (record) =>
                  record.verdict === "blocked" && record.blockedCause === "result_without_click",
              )
            )
              return {
                status: "blocked",
                detail: gt`This text appears without the click, so the check can't prove the button works. Send the build back or change the check.`,
              };
            if (checks?.some((record) => record.verdict === "blocked"))
              return {
                status: "blocked",
                detail: gt`Check the verifier setup.`,
              };
            if (
              checks?.some(
                (record) =>
                  record.verdict === "fail" &&
                  record.executed &&
                  record.valid &&
                  record.headRevision === candidate.headSha &&
                  record.buildId === candidate.buildId,
              )
            )
              return {
                status: "failed",
                detail: gt`Check the failed step and its evidence before retrying.`,
              };
            // A previous attempt or a cached pass cannot replace the current job's failure.
            if (!checks?.length || candidates.data?.verification?.status === "failed")
              return { detail: proofAction };
            if (!acceptedBuild(revision, candidate.headSha, candidate.buildId))
              return { status: "blocked", detail: proofAction };
            return null;
          }}
          canRevert={permissions?.revertRun === "allowed"}
          canRerun={permissions !== null && projectAccess.data?.requestAccess?.steer === "allowed"}
          refreshReview={() => {
            props.refreshProgress?.();
            actor.refresh();
            projectAccess.refresh();
            previewsQuery.refresh();
            decisionsQuery.refresh();
            artifactsQuery.refresh();
            reportQuery.refresh();
          }}
          proofRefreshing={proofSettling}
        />
      ) : (
        <>
          {otherPreviews}
          {alerts}
          {renderEvidence()}
          {captures}
          {visibleDecisions.length ? (
            <DecisionRecordDrawer key={reviewerKey} {...drawer} decisions={visibleDecisions} />
          ) : null}
        </>
      )}
    </div>
  );
}
