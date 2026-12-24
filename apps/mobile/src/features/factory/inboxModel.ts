import { needsUpdate, updateDetail, personalWait } from "@t3tools/shared/factoryInboxCount";
import type {
  DecisionRecordView,
  FactoryDecisionsDecideInput,
} from "@t3tools/contracts/factoryDecisionsRpc";
import type {
  FactoryEvidenceGetRunReportResult,
  FactoryEvidenceListArtifactsResult,
} from "@t3tools/contracts/factoryEvidence";
import type {
  FactoryExecutionGetCandidateManifestResult,
  FactoryExecutionCorrelationView,
} from "@t3tools/contracts/factoryExecution";
import type { FactoryPreviewListByRequestResult } from "@t3tools/contracts/factoryPreview";
import {
  chatReleaseDecisionId,
  isChatReleaseDecisionId,
  type ProjectPrincipal,
  type FactoryRolesListProjectMembersResult,
} from "@t3tools/contracts/factoryRoles";
import {
  needsDecisionNote,
  reviewTicket,
  checkReportedProof,
  isResultOfBuild,
  matchesAcceptedChecks,
  type Row,
} from "@t3tools/shared/factoryInbox";
import type { useGT } from "gt-react-native";

/** `passed` replaces "Passed" where a passing page check doesn't show the change. */
export function checkResultText(
  record: FactoryEvidenceGetRunReportResult["verdicts"][number] | undefined,
  build: Review["candidate"]["manifest"],
  gt: ReturnType<typeof useGT>,
  passed = gt`Passed`,
) {
  if (needsUpdate(record)) return gt`Update required`;
  if (!record) return gt`Status unavailable`;
  if (!isResultOfBuild(record, build)) return gt`Earlier result`;
  return {
    pass: passed,
    fail: gt`Failed`,
    blocked: gt`Blocked`,
    exception: gt`Exception`,
  }[record.verdict];
}

export function inboxAccess(principal: ProjectPrincipal) {
  return (
    needsUpdate(principal) ||
    principal.globalOperator ||
    Object.values(principal.rolesByProject).some((roles) => roles.length > 0)
  );
}

export function homeInboxCount(
  answers: readonly (string | { rows: readonly Row[]; more: boolean })[],
) {
  let count = 0;
  let partial = false;
  let uncertain = false;
  for (const answer of answers) {
    if (typeof answer === "string") {
      partial = true;
    } else {
      count += answer.rows.length;
      partial ||= answer.more;
      uncertain ||= answer.rows.some((row) => needsUpdate(row.needsYou));
    }
  }
  return count ? { count, partial, ...(uncertain && { uncertain: true }) } : null;
}

export function serverState(connected: boolean, failure: unknown, updateRequired = false) {
  if (updateRequired) return "update";
  const detail = failure instanceof Error ? failure.message : failure;
  if (typeof detail === "string" && detail.includes("Unknown request tag: factory."))
    return "hidden";
  if (
    failure &&
    typeof failure === "object" &&
    "reason" in failure &&
    (failure.reason === "not_permitted" ||
      failure.reason === "unimplemented" ||
      (failure.reason === "not_found" && "_tag" in failure && failure._tag === "FactoryRolesError"))
  )
    return "hidden";
  if (!connected) return "offline";
  return failure ? "unknown" : "loading";
}

export interface Review {
  row: Row;
  principal: ProjectPrincipal;
  access: FactoryRolesListProjectMembersResult;
  correlation: FactoryExecutionCorrelationView;
  candidate: FactoryExecutionGetCandidateManifestResult;
  decisions: readonly DecisionRecordView[];
  incompleteDecisions?: boolean;
  report: FactoryEvidenceGetRunReportResult | null;
  artifacts: FactoryEvidenceListArtifactsResult;
  previews: FactoryPreviewListByRequestResult;
}

export function knownServers(
  states: ReadonlyMap<string, string | ProjectPrincipal>,
  previous: readonly string[],
) {
  return [...states].flatMap(([id, state]) =>
    typeof state !== "string" || (state !== "hidden" && previous.includes(id)) ? [id] : [],
  );
}

export function displayableProof(mimeType: string) {
  return /^image\/(png|jpeg|webp)$/i.test(mimeType);
}

function isOpenDecision(d: DecisionRecordView) {
  return d.state === "open" && !d.action && !d.supersededBy;
}

export function reviewForActor(review: Review | null, actor: ProjectPrincipal["actorId"]) {
  return review?.principal.actorId === actor ? review : null;
}

export function draftDecisionChanged(previous: Review | null | undefined, next: Review | null) {
  const id = previous?.decisions.find(isOpenDecision)?.decisionId;
  return !!id && next?.decisions.find(isOpenDecision)?.decisionId !== id;
}

export function reviewUpdate(review: Review) {
  if (review.incompleteDecisions) return "";
  return [
    review.row.needsYou,
    review.row.operation,
    review.row.item,
    review.principal,
    review.access,
    review.correlation,
    review.candidate,
    review.report,
    review.artifacts,
    review.previews,
  ]
    .map(updateDetail)
    .find((detail) => detail !== undefined);
}

export function reviewActions(review: Review) {
  if (reviewUpdate(review) !== undefined) return null;
  const { row, principal, access, correlation, candidate, decisions, report, artifacts, previews } =
    review;
  const { projectId } = row.item;
  const op = row.operation;
  const build = candidate.manifest;
  const roles = principal.rolesByProject[projectId] ?? [];
  const setup = access.readiness;
  const owner =
    principal.globalOperator ||
    (roles.includes("owner") &&
      access.members.some(
        (m) =>
          m.actorId === principal.actorId && m.projectId === projectId && m.roles.includes("owner"),
      ));
  const pending = decisions.filter(isOpenDecision);
  const d = pending[0];
  if (
    !op?.requestId ||
    !op.runId ||
    op.pendingApprovals !== 1 ||
    !personalWait(row.needsYou, principal, projectId) ||
    !setup?.actions ||
    setup.actorId !== principal.actorId ||
    setup.projectId !== projectId ||
    (access.requestAccess?.approve ?? setup.actions.deliverPr) !== "allowed" ||
    !(owner || roles.includes("pm") || roles.includes("gate_approver")) ||
    pending.length !== 1 ||
    !d ||
    d.decisionId.startsWith("waiver-") ||
    !d.build ||
    !d.headRevision ||
    d.project !== projectId ||
    d.requestId !== op.requestId ||
    d.intentRevision !== correlation.intentRevision ||
    (isChatReleaseDecisionId(d.decisionId) &&
      (d.decisionId !== chatReleaseDecisionId(op.runId) ||
        (String(d.sourceThreadId) === String(d.requestId) && !owner))) ||
    correlation.requestId !== d.requestId ||
    correlation.projectId !== projectId ||
    correlation.interpretedRunId !== op.runId ||
    ["cancelled", "failed", "timed_out", "budget_exceeded", "superseded"].includes(
      correlation.status,
    ) ||
    candidate.verification?.status === "stale" ||
    build.status !== "committed" ||
    build.correlationId !== correlation.correlationId ||
    build.requestId !== d.requestId ||
    build.runId !== op.runId ||
    build.projectId !== projectId ||
    build.buildId !== d.build ||
    build.headSha !== d.headRevision ||
    (op.head && op.head !== d.headRevision)
  )
    return null;
  const proof = report && checkReportedProof(report, artifacts.artifacts);
  const approved =
    (!op.comparisonCandidateId || op.comparisonCandidateId === build.candidateId) &&
    !candidate.projectJudgment &&
    // The server wants a person's tick for these, and this app can't show them the build.
    !op.unprovenChange &&
    !candidate.verification?.bugfixProof &&
    !op.reverify &&
    !candidate.verification?.reverify &&
    candidate.verification?.status === "verified" &&
    proof?.acceptance.accepted &&
    matchesAcceptedChecks(proof) &&
    proof.acceptance.runId === build.runId &&
    proof.acceptance.intentRevision === d.intentRevision &&
    proof.acceptance.requestId === d.requestId &&
    proof.verdicts.every(
      (v) =>
        v.runId === build.runId &&
        v.requestId === d.requestId &&
        v.attemptId === build.attemptId &&
        v.intentRevision === d.intentRevision &&
        v.headRevision === d.headRevision &&
        v.buildId === d.build &&
        v.executed &&
        v.verdict === "pass" &&
        v.artifactIds.some((id) =>
          artifacts.artifacts.some((a) => a.artifactId === id && displayableProof(a.mimeType)),
        ) &&
        v.artifactIds.every((id) => !artifacts.unavailableArtifactIds?.includes(id)),
    ) &&
    !previews.cards.some(
      (c) =>
        c.runId === build.runId && c.state === "blocked" && c.blockedReason === "proof_unavailable",
    );
  return {
    decision: d,
    approve: !!approved && d.permittedActions.includes("approve"),
    reject: d.permittedActions.includes("reject"),
    sendBack:
      d.permittedActions.includes("reject") && d.sendBack?.candidateId === build.candidateId
        ? d.sendBack
        : undefined,
  };
}

// Time passing changes the SLA, not what the reviewer saw. Keep the rest of the evidence,
// including warnings and the complete decision binding, pinned through confirmation.
function reviewKey({ row, access, previews, ...review }: Review) {
  const { needsYou, ...op } = row.operation ?? {};
  // The name only repeats the request, and one failed read on the server leaves it out.
  const { name: _, ...item } = row.item;
  return JSON.stringify([
    item,
    op,
    needsYou?.kind,
    needsYou?.sinceMs,
    needsYou?.owner,
    needsYou?.deciders,
    review,
    access.requestAccess,
    access.readiness?.actions,
    previews.cards.map((c) => [c.runId, c.state, c.blockedReason, c.buildId, c.testedHead]),
  ]);
}

export function matchesReceipt(
  input: FactoryDecisionsDecideInput,
  actor: ProjectPrincipal["actorId"],
  response: DecisionRecordView | null,
) {
  return (
    response?.state === "closed" &&
    response.decisionId === input.decisionId &&
    response.commandId === input.commandId &&
    response.decidedBy === actor &&
    (input.action === "send_back"
      ? response.action === "superseded" && response.sentBackNote === input.rationale
      : response.action === input.action) &&
    response.headRevision === input.seenBinding.headRevision &&
    response.build === input.seenBinding.build &&
    response.intentRevision === input.seenBinding.intentRevision
  );
}

export function answered(decision: DecisionRecordView | null) {
  return (
    decision?.state === "closed" &&
    (decision.action === "approve" ||
      decision.action === "reject" ||
      (decision.action === "superseded" && !!decision.sentBackNote))
  );
}

export function receiptStatus(
  input: FactoryDecisionsDecideInput,
  actor: ProjectPrincipal["actorId"],
  decision: DecisionRecordView | null,
) {
  if (matchesReceipt(input, actor, decision)) return "sent";
  if (
    decision?.state === "open" &&
    !decision.supersededBy &&
    !decision.action &&
    decision.decisionId === input.decisionId &&
    decision.build === input.seenBinding.build &&
    decision.headRevision === input.seenBinding.headRevision &&
    decision.intentRevision === input.seenBinding.intentRevision
  )
    return "ready";
  if (
    decision?.state === "closed" &&
    decision.decisionId === input.decisionId &&
    decision.commandId !== input.commandId &&
    answered(decision)
  )
    return "elsewhere";
  return decision ? "changed" : "unknown";
}

function offeredCorrection(fix: DecisionRecordView["sendBack"], ticketId?: string) {
  const ticket = reviewTicket(fix, ticketId);
  if (!fix || fix.blocked !== null || (fix.tickets.length && !ticket)) return null;
  return { candidateId: fix.candidateId, ...(ticket ? { ticketId: ticket.id } : {}) };
}

function stillOffered(
  actions: NonNullable<ReturnType<typeof reviewActions>>,
  input: FactoryDecisionsDecideInput,
) {
  if (input.action !== "send_back") return actions[input.action];
  const correction = offeredCorrection(actions.sendBack, input.correction?.ticketId);
  return (
    !!correction &&
    correction.candidateId === input.correction?.candidateId &&
    correction.ticketId === input.correction.ticketId
  );
}

export function decisionAttempt(previous?: FactoryDecisionsDecideInput) {
  let busy = false;
  let done = false;
  return async (
    opened: Review,
    action: FactoryDecisionsDecideInput["action"],
    note: string,
    read: () => Promise<Review | null>,
    commandId: () => FactoryDecisionsDecideInput["commandId"],
    send: (input: FactoryDecisionsDecideInput) => Promise<boolean>,
    ticketId?: string,
  ) => {
    const missingNote = (actions: ReturnType<typeof reviewActions>) =>
      !note.trim() && (!actions || needsDecisionNote(actions.decision, action));
    if (
      busy ||
      done ||
      missingNote(reviewActions(opened)) ||
      (action === "send_back" && note.length > 1000)
    )
      return "ignored";
    busy = true;
    try {
      const fresh = await read();
      const actions = fresh && reviewActions(fresh);
      if (!fresh || !actions || missingNote(actions) || reviewKey(opened) !== reviewKey(fresh))
        return "changed";
      const correction =
        action === "send_back" ? offeredCorrection(actions.sendBack, ticketId) : undefined;
      if (action === "send_back" ? !correction : !actions[action]) return "changed";
      const { decisionId, intentRevision, headRevision, build } = actions.decision;
      const seenBinding = { intentRevision, headRevision, build };
      if (
        previous &&
        (previous.decisionId !== decisionId ||
          JSON.stringify(previous.seenBinding) !== JSON.stringify(seenBinding) ||
          previous.action !== action ||
          previous.correction?.candidateId !== correction?.candidateId ||
          previous.correction?.ticketId !== correction?.ticketId ||
          previous.rationale !== note.trim())
      )
        return "changed";
      previous ??= {
        commandId: commandId(),
        decisionId,
        action,
        ...(correction ? { correction } : {}),
        seenBinding,
        rationale: note.trim(),
        alternativesConsidered: [],
      };
      done = await send(previous);
      return done ? "sent" : "unknown";
    } finally {
      busy = false;
    }
  };
}

export function reviewHeader(opened: Row, current: Review | null | undefined) {
  return current?.row ?? opened;
}

export function listStatus(result: { readonly _tag: "Failure" | "Initial" }) {
  return result._tag === "Failure" ? "unknown" : "loading";
}

export function proofStatus(loaded: ReadonlySet<string>, id: string, ready: boolean) {
  const next = new Set(loaded);
  if (ready) next.add(id);
  else next.delete(id);
  return next;
}

export function reviewChanged(previous: Review | null | undefined, next: Review | null) {
  return !!previous && (!next || reviewKey(previous) !== reviewKey(next));
}

export interface Submission {
  input: FactoryDecisionsDecideInput;
  local: boolean;
}

export function submissionKey(environmentId: string, actor: string, row: Row) {
  return JSON.stringify([
    environmentId,
    actor,
    row.item.projectId,
    row.item.workItemId,
    row.item.requestId,
    row.operation?.runId,
  ]);
}

// Keep only the bound command, never the proof or the review, across screen lifetimes.
const submissions = new Map<string, Submission>();

export function rememberSubmission(key: string, submission: Submission) {
  submissions.set(key, submission);
}

export async function resumeReview(
  key: string,
  actor: ProjectPrincipal["actorId"],
  lookup: (input: FactoryDecisionsDecideInput) => Promise<DecisionRecordView | null>,
  read: () => Promise<Review | null>,
) {
  const saved = submissions.get(key);
  if (saved) {
    const receipt = await lookup(saved.input);
    const status = receipt?.supersededBy ? "changed" : receiptStatus(saved.input, actor, receipt);
    if (status === "unknown") return { status, saved } as const;
    // A confirmed command can outlive its gate. Only a later personal wait displaces it.
    const review = status === "sent" ? await read().catch(() => null) : await read();
    const newDecision =
      !!receipt?.supersededBy ||
      !!review?.decisions.some((d) => isOpenDecision(d) && d.decisionId !== saved.input.decisionId);
    if (status === "sent" && !newDecision) return { status, saved } as const;
    if (status === "ready") {
      const actions = review && reviewActions(review);
      if (!actions) return { status: "unknown", saved } as const;
      if (
        receiptStatus(saved.input, actor, actions.decision) === "ready" &&
        stillOffered(actions, saved.input)
      )
        return { status: "ready", review, saved } as const;
    }
    if (submissions.get(key) === saved) submissions.delete(key);
    const clearNote = newDecision || status === "elsewhere";
    return {
      status: status === "elsewhere" ? "elsewhere" : "changed",
      review,
      clearNote,
      ...(status === "ready" && !clearNote ? { draft: saved.input.rationale } : {}),
    } as const;
  }
  return { status: "ready", review: await read() } as const;
}
