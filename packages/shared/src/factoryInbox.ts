import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import type {
  FactoryEvidenceGetRunReportResult,
  VerdictRecord,
  VerificationArtifact,
} from "@t3tools/contracts/factoryEvidence";
import type { FactoryExecutionGetCandidateManifestResult } from "@t3tools/contracts/factoryExecution";
import { LOOK_WAITS } from "@t3tools/contracts/factoryIdeation";
import { FactoryNeedsYou, type FactorySlaReading } from "@t3tools/contracts/factoryInbox";
import type {
  FactoryCheckComparison,
  FactoryFeatureProgress,
  FactoryIntakeListWorkItemsResult,
  FactoryUnprovenChange,
  FactoryWorkItem,
  FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";
import { needsUpdate, updateDetail } from "./factoryInboxCount.ts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { part, plural, type GT as Translate } from "gt-i18n";
import {
  restoredApproval,
  type BoardLane,
  requestProgress,
  type RequestProgress,
  featureBlocker,
  classifyOperation as classify,
  ticketOperation,
} from "./factoryBoardStatus.ts";

// Match the ledger precision so positive charges remain visible.
export const requestCost = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

export type Ticket = {
  item: FactoryWorkItem;
  operation: FactoryWorkItemOperation | null;
  lane: BoardLane;
  reason: ReturnType<typeof classify>["reason"];
};

/** The one line lists show for a request. An older server sends no name. */
export const itemName = (item: FactoryWorkItem) =>
  item.name || item.redactedSummary || item.incidentKey;

/** The stored text for a request's details, when its name does not already say it all. */
export const itemText = (item: FactoryWorkItem) =>
  item.redactedSummary === itemName(item) ? null : item.redactedSummary || null;

export function projectTickets(
  data: FactoryIntakeListWorkItemsResult,
  projectId: ProjectId | undefined,
): Ticket[] {
  const ops = new Map<string, FactoryWorkItemOperation | null>();
  for (const row of data.operations ?? []) {
    if (projectId !== undefined && row.projectId !== projectId) continue;
    ops.set(row.workItemId, ops.has(row.workItemId) ? null : row);
  }
  const tickets: Ticket[] = [];
  const seen = new Set<string>();
  for (const item of data.workItems) {
    if ((projectId !== undefined && item.projectId !== projectId) || seen.has(item.workItemId))
      continue;
    seen.add(item.workItemId);
    const operation = ticketOperation(item, ops.get(item.workItemId) ?? null);
    tickets.push({ item, operation, ...classify(operation) });
  }
  return tickets;
}

export const PAGE = 200;
export type Row = Ticket & { readonly needsYou: FactoryNeedsYou };

// Intake adds `needsYou` to the operation; until then, or from an older server, there is none.
const isNeedsYou = Schema.is(FactoryNeedsYou);
const needsYouOf = (op: Ticket["operation"]) => {
  const value: unknown = op ? (op as { readonly needsYou?: unknown }).needsYou : undefined;
  return isNeedsYou(value) ? value : null;
};

// Rows with a recorded start first, oldest first; the server orders them the same way.
export const bySince = (a: Row, b: Row) =>
  (a.needsYou.sinceMs ?? Infinity) - (b.needsYou.sinceMs ?? Infinity) || 0;

export function inboxRows(data: FactoryIntakeListWorkItemsResult) {
  return projectTickets(data, undefined)
    .flatMap((ticket): Row[] => {
      if (needsUpdate(ticket.item) || needsUpdate(ticket.operation)) {
        const needsYou = {
          kind: "status",
          sinceMs: null,
          also: [],
          owner: null,
          reason: "unknown",
          sla: { state: "unknown", ageMs: null, dueAtMs: null, changesAtMs: null },
          factoryUpdateRequired: updateDetail(ticket.operation) ?? "",
        } as const;
        return [{ ...ticket, operation: null, reason: "unknown", lane: "unknown", needsYou }];
      }
      const needsYou = needsYouOf(ticket.operation);
      return needsYou ? [{ ...ticket, needsYou }] : [];
    })
    .sort(bySince);
}
export function checkReportedProof(
  report: FactoryEvidenceGetRunReportResult,
  artifacts: ReadonlyArray<VerificationArtifact> | undefined,
) {
  // The artifact list can return a newer invalidation than the server-checked report.
  const proofById =
    artifacts && new Map(artifacts.map((artifact) => [artifact.artifactId, artifact]));
  let changed = false;
  const verdicts = report.verdicts.map((record) => {
    if (record.verdict === "blocked") return record;
    let blockedCause = record.blockedCause;
    if (!record.valid || record.invalidatedAtMs !== null) blockedCause = "invalidated";
    else if (!record.executed && record.verdict !== "exception") blockedCause = "no_check_executed";
    else if (
      (!record.artifactIds.length && record.verdict !== "exception") ||
      (proofById &&
        record.artifactIds.some((id) => {
          const proof = proofById.get(id);
          return (
            !proof?.valid ||
            proof.invalidatedAtMs !== null ||
            proof.requestId !== record.requestId ||
            proof.runId !== record.runId ||
            proof.binding.intentRevision !== record.intentRevision ||
            proof.binding.attemptId !== record.attemptId ||
            proof.binding.criterionId !== record.criterionId ||
            proof.binding.headRevision !== record.headRevision ||
            proof.binding.buildId !== record.buildId
          );
        }))
    )
      blockedCause = "missing_artifact";
    if (!blockedCause) return record;
    changed = true;
    return { ...record, verdict: "blocked" as const, blockedCause, observedSummary: "" };
  });
  if (!changed) return report;
  const accounting = {
    ...report.accounting,
    passed: verdicts.filter((record) => record.verdict === "pass").length,
    failed: verdicts.filter((record) => record.verdict === "fail").length,
    excepted: verdicts.filter((record) => record.verdict === "exception").length,
    executed: verdicts.filter(
      (record) => record.valid && record.invalidatedAtMs === null && record.executed,
    ).length,
    blocked: Math.max(
      report.accounting.blocked,
      verdicts.filter((record) => record.verdict === "blocked").length,
    ),
  };
  return { ...report, verdicts, accounting };
}

/** The report as its page check left it, once a person's look is all that is still missing. */
export function pageCheckReport(report: FactoryEvidenceGetRunReportResult) {
  const { blockingReasons } = report.acceptance;
  return blockingReasons.length === 1 && blockingReasons[0] === LOOK_WAITS
    ? { ...report, acceptance: { ...report.acceptance, accepted: true, blockingReasons: [] } }
    : report;
}

/** One run's report can still hold the results of an earlier attempt after a new build is committed. */
export const isResultOfBuild = (
  record: Pick<VerdictRecord, "attemptId" | "headRevision" | "buildId">,
  build: Pick<
    FactoryExecutionGetCandidateManifestResult["manifest"],
    "attemptId" | "headSha" | "buildId"
  >,
) =>
  record.attemptId === build.attemptId &&
  record.headRevision === build.headSha &&
  record.buildId === build.buildId;

/** Leaves out the results of other builds, so their checks count as not run for this one. */
export function withResultsOfBuild(
  report: FactoryEvidenceGetRunReportResult,
  build: Parameters<typeof isResultOfBuild>[1],
): FactoryEvidenceGetRunReportResult {
  const verdicts = report.verdicts.filter((record) => isResultOfBuild(record, build));
  if (verdicts.length === report.verdicts.length) return report;
  const count = (verdict: VerdictRecord["verdict"]) =>
    verdicts.filter((record) => record.verdict === verdict).length;
  const missing = report.criteria.filter(
    ({ criterionId }) => !verdicts.some((record) => record.criterionId === criterionId),
  ).length;
  return {
    ...report,
    verdicts,
    // The server's reasons can describe a result that was left out.
    acceptance: { ...report.acceptance, blockingReasons: [] },
    accounting: {
      ...report.accounting,
      passed: count("pass"),
      failed: count("fail"),
      excepted: count("exception"),
      blocked: count("blocked") + missing,
      executed: verdicts.filter((record) => record.executed).length,
    },
  };
}

export function matchesAcceptedChecks({
  criteria,
  verdicts,
  acceptance,
  accounting,
}: FactoryEvidenceGetRunReportResult) {
  const reviewed = new Set(verdicts.map((record) => record.criterionId));
  const passed = verdicts.filter((record) => record.verdict === "pass").length;
  const executed = verdicts.filter((record) => record.executed).length;
  return (
    acceptance.blockingReasons.length === 0 &&
    reviewed.size > 0 &&
    reviewed.size === verdicts.length &&
    reviewed.size === criteria.length &&
    criteria.every(
      (criterion) =>
        criterion.requestId === acceptance.requestId &&
        criterion.intentRevision === acceptance.intentRevision &&
        reviewed.delete(criterion.criterionId),
    ) &&
    [accounting, acceptance.accounting ?? accounting].every(
      (counts) =>
        counts.total === verdicts.length &&
        counts.failed === 0 &&
        counts.blocked === 0 &&
        counts.executed === executed &&
        counts.passed === passed &&
        counts.excepted === verdicts.length - passed,
    )
  );
}

export function inboxTitle(row: Row, gt: Translate) {
  if (needsUpdate(row.needsYou)) return gt`Update required`;
  switch (row.needsYou.kind) {
    case "hold":
      return gt`Hold`;
    case "blocked":
      return gt`Blocked command`;
    case "stop":
      return gt`Work restarted after Stop`;
    case "approval":
      return gt`Approval requested`;
    case "reconcile":
      return deliveryStop({ ...row, reason: "reconcile" }, gt)?.label ?? gt`Reconcile`;
    case "budget":
      return row.operation?.budgetHold ? budgetStopLabel(row.operation, gt) : gt`Budget reached`;
    case "status":
      return statusText(row, gt);
    case "charge":
      return gt`Budget charge pending`;
  }
}
export function inboxQueue(row: Row, gt: Translate) {
  if (row.reason === "settled") return settledBuildText(gt);
  return row.reason === "unknown"
    ? gt`Status unavailable`
    : (runProgress(row, gt) ?? deliveryStop(row, gt)?.label);
}

export function featureGuidance(feature: FactoryFeatureProgress, gt: Translate) {
  const title = (id: string) => feature.tickets.find((t) => t.id === id)?.title ?? id;
  const notice = feature.notice;
  const names = (notice?.tickets ?? []).map(title).join(", ");
  const ticket = title(notice?.ticket ?? "");
  const check = notice?.check ?? "";
  switch (notice?.code) {
    case "builds_off":
      return gt`Ask an owner to turn builds on.`;
    case "paused":
      return gt`Waiting for dispatch. This server is finishing its current step and starts no new build until it is resumed.`;
    case "settings":
      return gt`Ask an owner to review ${{ names }} in Project setup.`;
    case "check":
      return gt`The combined change failed “${{ check }}”. Rebuild ${{ ticket }}.`;
    case "base":
      return gt`The changes conflict. Rebuild ${{ ticket }}.`;
    case "conflict": {
      const shared = [names, ticket].filter(Boolean).join(", ");
      return (
        gt`These tickets changed the same files: ${{ names: shared }}. Review them together.` +
        " " +
        gt`The changes conflict. Rebuild ${{ ticket }}.`
      );
    }
    case "prerequisites":
      return check
        ? gt`The combined change failed “${{ check }}”. Rebuild ${{ ticket: names }}.`
        : gt`The changes conflict. Rebuild ${{ ticket: names }}.`;
    case "overlap":
      return gt`These tickets changed the same files: ${{ names }}. Review them together.`;
    case "proof":
      return gt`The evidence for ${{ ticket }} is out of date. Rebuild this ticket.`;
    case "verification":
      return gt`The combined build failed verification. Rebuild the affected ticket.`;
    case "checking":
      return gt`Checking the combined build.`;
    case "branch":
      return gt`The combined build changed. Ask an owner to check the project branch.`;
    case "repository":
    case "plan":
      return gt`Refresh the board. If status stays unavailable, ask a project operator to check this request on the board.`;
  }
  return null;
}
export function ticketStatus(
  t: FactoryFeatureProgress["tickets"][number],
  feature: FactoryFeatureProgress,
  gt: Translate,
) {
  const title = (id: string) => feature.tickets.find((t) => t.id === id)?.title ?? id;
  const step = t.waitingFor?.map(title).join(", ") ?? "";

  switch (t.state) {
    case "waiting":
      return gt`Waiting for ${{ step }}`;
    case "shared":
      return gt`Waiting for ${{ step }} to finish editing the same files.`;
    case "verified":
      return t.checks?.some((check) => check.comparison?.state === "already_true")
        ? // Its check says below that it shows no change, so the ticket never reads as verified.
          gt`Checked`
        : gt`Verified`;
    case "queued":
      return gt`Queued`;
    case "building":
      if (t.checkingResult) return gt`Checking build`;
      return t.restartAttemptId
        ? gt`Building again after the interruption. This may incur charges.`
        : gt`Building`;
    case "budget":
      return gt`Ask the project owner to review the request spend and budget limit before resuming.`;
    case "unknown":
      return gt`Start unconfirmed. Refresh the board before trying again.`;
    case "proof":
      return gt`The evidence for ${{ ticket: t.title }} is out of date. Rebuild this ticket.`;
    case "failed":
      if (t.restartStopped) return gt`Stopped`;
      if (t.workflowChangedFrom)
        return gt`The workflow changed after this feature started. In Designer, roll back to version ${{ version: t.workflowChangedFrom }}, then rebuild this ticket. Or stop the feature and submit it again.`;
      return gt`Build failed. Rebuild this ticket.`;
  }
}

function featureProgress(feature: FactoryFeatureProgress, gt: Translate) {
  const blocker = featureBlocker(feature);
  if (blocker && "state" in blocker)
    return blocker.title + " · " + ticketStatus(blocker, feature, gt);
  if (blocker) return featureGuidance(feature, gt);
  if (!feature.tickets.length) return gt`Building tickets`;
  const verified = feature.tickets.filter((t) => t.state === "verified").length;
  return (
    (feature.notice?.code === "checking"
      ? gt`Checking the combined build.`
      : gt`Building tickets`) +
    " · " +
    verified +
    "/" +
    feature.tickets.length +
    " " +
    gt`Verified`
  );
}

export function budgetStopLabel(operation: FactoryWorkItemOperation, gt: Translate) {
  const scope =
    operation.budgetHoldScope === "member"
      ? gt`Member limit`
      : operation.budgetHoldScope === "project"
        ? gt`Project budget`
        : gt`Request cap`;
  if (operation.budgetHold === "owner_required") return gt`Request owner required`;
  if (operation.budgetHold === "max_cost_usd" && operation.budgetHoldScope !== "member")
    return operation.budgetHoldScope === "project"
      ? gt`Project spending limit reached`
      : gt`Request spending limit reached`;
  if (operation.budgetHold === "settlement_pending")
    return scope + " · " + gt`Budget charge pending`;
  if (operation.budgetHold === "reserved") return scope + " · " + gt`Budget reserved`;
  const reason =
    operation.budgetHold === "max_turns"
      ? gt`Turn limit reached`
      : operation.budgetHold === "max_duration_ms"
        ? gt`Time limit reached`
        : operation.budgetHold === "max_cost_usd"
          ? gt`Cost limit reached`
          : gt`Budget reached`;
  return scope + " · " + reason;
}

export const workerPausedStop = (gt: Translate) => ({
  label: gt`Paused on this server`,
  action: gt`A project owner or operator can choose Resume in Connections → Workers → This server. Queued builds then start on their own. You do not need to submit again.`,
});

export function deliveryStop(ticket: Ticket, gt: Translate) {
  const correction = ticket.operation?.prCorrections
    ? gt`One correction has already been published. Resolve the feedback on this build or start a new request for further changes.`
    : null;
  const remote = remoteOutcome(ticket.operation, gt);
  if (remote) return remote;
  switch (ticket.reason) {
    case "paused": {
      if (ticket.operation?.checkPause?.waiting)
        return checkPauseText(ticket.operation.checkPause, gt);
      if (!ticket.operation?.controlHold && ticket.operation?.workerPaused)
        return workerPausedStop(gt);
      const label =
        ticket.operation?.controlHold === "freeze" ? gt`Factory frozen` : gt`New requests paused`;
      return {
        label: ticket.operation?.budgetHold
          ? label + " · " + budgetStopLabel(ticket.operation, gt)
          : label,
        action: gt`A global operator resumes Factory for every project on this server. This work then starts on its own. You do not need to submit again.`,
      };
    }
    case "reconcile":
      if (ticket.operation?.dispatchHold === "review_builds")
        return {
          label: gt`Second review on hold`,
          action: gt`Check the builds switch in Project setup. Factory could not read it.`,
        };
      if (ticket.operation?.dispatchHold === "review_started")
        return {
          label: gt`Second review on hold`,
          action: gt`The second review may already have started. Check Run detail and resolve any pending charge before this build continues.`,
        };
      if (ticket.operation?.dispatchHold === "second_review")
        return {
          label: gt`Second review on hold`,
          action: gt`Check the pinned Claude model, sign-in and price under Project setup. Changing the reviewer applies only to new requests.`,
        };
      return {
        label:
          ticket.operation?.dispatchHold === "debit_pending"
            ? gt`Budget charge pending`
            : ticket.operation?.dispatchHold === "outcome_unknown"
              ? gt`Build result unknown`
              : gt`Could not resume after review`,
        action:
          ticket.operation?.dispatchHold === "outcome_unknown"
            ? gt`Factory lost contact with the provider, so the result is unknown. It may already have been charged. A project owner can open Run detail, accept the estimated cost, then start again. Starting again can cost a second time.`
            : gt`Ask a project operator to check the run and provider receipts before retrying.`,
      };
    case "prChanges":
      return {
        label: "GitHub · " + gt`Changes requested`,
        action:
          correction ??
          gt`A reviewer requested changes on GitHub, or a review conversation is still open. Once the reviewer approves or dismisses the request and the conversations are resolved, check the pull request again.`,
      };
    case "prCiFailed":
      return {
        label: "GitHub · " + gt`Checks failed`,
        action:
          correction ??
          gt`A GitHub check failed on this pull request. Fix it or run it again on GitHub, then check the pull request again.`,
      };
    case "prConflict":
      return {
        label: gt`Resolve conflicts`,
        action:
          correction ??
          gt`Resolve conflicts on this pull request, then verify and approve the new build.`,
      };
    case "prClosed":
      return {
        label: gt`Closed`,
        action: gt`Reopen this pull request on GitHub before retrying delivery.`,
      };
    case "prBlocked":
    case "remote":
      return {
        label: ticket.reason === "remote" ? gt`Remote state unconfirmed` : gt`Blocked`,
        action: gt`Confirm the remote branch and pull request state before retrying delivery.`,
      };
    case "rollback":
      // No in-app retry exists for a conflicting revert.
      if (ticket.operation?.rollback === "conflict_parked")
        return {
          label: gt`Rollback` + " · " + gt`Stopped by a conflict`,
          action: gt`Revert it by hand in a separate pull request and resolve the conflicting files with the branch owner.`,
        };
      // The server ends this attempt with its reason, and the revert panel offers a fresh one.
      if (ticket.operation?.rollback === "failed" && ticket.operation.revertPrNumber == null)
        return {
          label: gt`Rollback` + " · " + gt`No pull request opened`,
          action: gt`Nothing was published. Fix the cause, then choose Review retry in the build review.`,
        };
      if (ticket.operation?.rollback === "pr_opened")
        return {
          label: gt`Rollback` + " · " + gt`Pull request open`,
          action: gt`Check again when GitHub review and CI finish.`,
        };
      return {
        label:
          ticket.operation?.rollback === "remote_unknown_parked"
            ? gt`Rollback` + " · " + gt`Remote outcome unconfirmed`
            : ticket.operation?.rollback === "merged"
              ? gt`Rollback` + " · " + gt`Merge recorded · verification pending`
              : gt`Rollback needs attention`,
        action: gt`Have an operator verify the target branch and rollback result before retrying.`,
      };
    default:
      return null;
  }
}

export function remoteOutcome(
  op: Pick<FactoryWorkItemOperation, "buildNotice" | "dispatchHold"> | null | undefined,
  gt: Translate,
) {
  if (op?.buildNotice !== "remote_unknown") return null;
  return op.dispatchHold === "outcome_unknown"
    ? {
        settle: true,
        label: gt`Build result unknown`,
        action: gt`The computer building this lost contact, so the result is unknown. It may already have been charged. Nothing new was started, and reconnecting won’t continue it. A project owner can open Run detail, accept the estimated cost, then start again. Starting again can cost a second time.`,
      }
    : { settle: false, label: gt`Result unknown`, action: remoteUnknownText(gt) };
}

export function remoteUnknownText(gt: Translate) {
  return gt`Result unknown. Work may already have run. Ask the server owner to check what happened before starting again.`;
}

/** What stopped a paused check on that computer, and what its owner does about it. */
function checkProblem({ reason, program }: CheckPause, gt: Translate) {
  switch (reason) {
    case "check_changed":
      return {
        problem: gt`The check’s file on that computer is missing, changed or can’t be read.`,
        fix: gt`Restore it, or remove that worker in Connections → Workers and add it again. Then run the check again.`,
      };
    case "source_unavailable":
      return {
        problem: gt`That computer could not get this version of the project.`,
        fix: gt`Check its Git, its access to the repository and its free disk space, then run the check again.`,
      };
    case "check_not_started":
      return {
        problem: program
          ? gt`The program that starts the check, “${{ program }}”, is missing on that computer or can’t be started, or the check’s file is for another kind of computer.`
          : gt`The program that starts the check is missing on that computer or can’t be started, or the check’s file is for another kind of computer.`,
        fix: gt`Install or repair it there, or pause that worker in Connections → Workers so another computer takes the check. Then run the check again.`,
      };
    case "check_tool_missing":
      return {
        problem: program
          ? gt`The program “${{ program }}” is missing on that computer or can’t be started.`
          : gt`A program the check needs is missing on that computer or can’t be started.`,
        fix: gt`Install or repair it there, then run the check again.`,
      };
    default:
      return {
        problem: gt`That computer could not prepare the check, or took too long.`,
        fix: gt`Check its free disk space and permissions, then run the check again.`,
      };
  }
}

type CheckPause = NonNullable<FactoryWorkItemOperation["checkPause"]>;
export const checkDidNotRunLabel = (gt: Translate) => gt`Check couldn’t run`;
export const checkApprovalWaitsText = (gt: Translate) =>
  gt`There is nothing to approve yet. The approval opens after this check has passed.`;

/** Stands in for "verified": the build's own checks come before the check that still has to run. */
export const earlierChecksPassedText = (gt: Translate) =>
  gt`The build’s own checks passed. A later check has not run yet.`;

/**
 * A website build whose page opens while a person judges the change. It never reads as verified.
 * `judgedBy` is an account id, named the way the caller names other people.
 */
export function personLookText(
  { judgedBy }: NonNullable<FactoryWorkItemOperation["personLook"]>,
  gt: Translate,
  name?: (actorId: string) => string | null | undefined,
) {
  if (!judgedBy) return gt`The page opens without errors. Nobody has checked the change yet.`;
  const judge = name?.(judgedBy);
  // An unresolved account id is not a name.
  return judge && judge !== judgedBy ? gt`Judged by ${{ judge }}` : gt`Judged by a person`;
}

/** Stands in for "verified" while the passed checks don't show what the build changed. */
export function unprovenChangeText(
  change: FactoryUnprovenChange,
  gt: Translate,
  name?: (actorId: string) => string | null | undefined,
) {
  if (change.judgedBy) return personLookText({ judgedBy: change.judgedBy }, gt, name);
  return change.checks.some((check) => check.alreadyTrue)
    ? alreadyTrueText(gt)
    : stillComparingText(gt);
}
export const alreadyTrueText = (gt: Translate) =>
  gt`The check passed, but this was already true before the build.`;
export const stillComparingText = (gt: Translate) =>
  gt`The check passed. Factory is still checking whether this was already true before the build.`;

/** Phones can't show a build, so they say where a person looks at it, or that waiting helps too. */
export const lookOnWebText = (change: FactoryUnprovenChange | undefined, gt: Translate) =>
  change && change.checks.every((check) => !check.alreadyTrue)
    ? gt`Factory is still checking whether this was already true before the build. Wait a few minutes, or open the web app, look at this build and tick what you see.`
    : gt`Open the web app to look at this build. You can tick what you see and approve it there.`;

/** No approval of a run can be given while a check of that run has not run. */
export const approvalWaitsForCheck = (
  waiting: boolean,
  decision: Pick<DecisionRecordView, "decisionId" | "state">,
) => waiting && decision.state === "open" && decision.decisionId.startsWith("gate:");

/** A build that waits because a worker could not run its check, or runs that check again. */
export function checkPauseText(pause: CheckPause, gt: Translate) {
  const { check, hostName, note } = pause;
  if (!pause.waiting)
    return {
      label: gt`Waiting for a computer to run the check again`,
      action: gt`The check “${{ check }}” starts when a computer that can run it is free.`,
    };
  const until = DateTime.toDateUtc(DateTime.makeUnsafe(pause.endsAtMs)).toLocaleString(undefined, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const { problem, fix } = checkProblem(pause, gt);
  const over = pause.pressesLeft === 0;
  const again = pause.canRerun && !over;
  const main = [
    hostName
      ? gt`The check “${{ check }}” could not run on ${{ computer: hostName }}, so it has not checked your code yet.`
      : gt`The check “${{ check }}” could not run, so it has not checked your code yet.`,
    problem,
    again
      ? fix
      : over
        ? gt`That was the last try, so the build ends.`
        : gt`A project owner can fix this and run the check again.`,
    over ? null : gt`It uses the same build and costs nothing.`,
    note ? gt`The last try did not start: ${{ note }}` : null,
    pause.approvalWaiting ? checkApprovalWaitsText(gt) : null,
    pause.presses > 0
      ? gt`Tried again: ${{ count: pause.presses }} of ${{ max: pause.presses + pause.pressesLeft }}.`
      : null,
    over ? null : gt`The build waits until ${{ time: until }} and then ends.`,
  ]
    .filter((text) => text !== null)
    .join(" ");
  // The one case where another try can't help. It has its own line, so the usual way reads in one go.
  const removed =
    again && pause.reason === "check_tool_missing"
      ? gt`If this request removed the program from the project, that won’t help: settle this build and start a new one.`
      : null;
  return {
    label: checkDidNotRunLabel(gt),
    action: removed ? `${main}\n${removed}` : main,
  };
}

export function remoteCheckText(
  worker: string,
  updatedAtMs: number,
  quiet: boolean,
  gt: Translate,
) {
  const time = DateTime.toDateUtc(DateTime.makeUnsafe(updatedAtMs)).toLocaleString();
  const waiting = gt`Waiting for the check result from ${{ worker }}. Last seen ${{ time }}.`;
  return quiet ? waiting + " " + gt`No recent response.` : waiting;
}

export function remoteProofText(
  op:
    | Pick<FactoryWorkItemOperation, "buildNotice" | "personLook" | "unprovenChange">
    | null
    | undefined,
  gt: Translate,
) {
  const notice = op?.buildNotice;
  if (!notice || typeof notice === "string" || notice[0] !== "locations") return null;
  const [, builder, checks] = notice;
  const worker = builder ?? gt`this server`;
  const summary =
    op.personLook || op.unprovenChange
      ? gt`Built on ${{ worker }}. Checked on this server.`
      : gt`Built on ${{ worker }}. Verified on this server.`;
  return checks.length
    ? summary + " " + gt`Extra checks on ${{ workers: checks.join(", ") }}.`
    : summary;
}

export function builderMismatchText(
  computer: string,
  requiredModel: string,
  builderModel: string,
  gt: Translate,
) {
  return gt`This project requires ${{ requiredModel }}. ${{ computer }} uses Codex with ${{ builderModel }} and default effort. Match these settings under Board → Project setup → Default model, or choose another computer in Connections → Workers.`;
}

/** The server limits this to builds it would accept a review of; the project has none of them yet. */
export function checkFailedText(op: FactoryWorkItemOperation | null | undefined, gt: Translate) {
  const count = op?.fixesRequested ?? 0;
  return [
    count
      ? gt`${plural({ count }, { one: part`A check failed after ${{ count }} requested fix.`, other: part`A check failed after ${{ count }} requested fixes.` })}`
      : gt`A check failed.`,
    gt`Your project wasn’t changed.`,
    !op?.reviewOpen
      ? gt`Open Review build to see what’s wrong.`
      : count
        ? gt`Open Review build to see what’s wrong and ask for another fix.`
        : gt`Open Review build to see what’s wrong and ask for a fix.`,
  ].join(" ");
}

export function buildReadyText(op: FactoryWorkItemOperation | null | undefined, gt: Translate) {
  if (!op?.reviewOpen)
    return gt`Check the run evidence and latest build before deciding. The listed owner routes the review.`;
  return op.fixesRequested
    ? gt`The updated build is ready. Open Review build, try it, then approve it or send it back with a note.`
    : gt`The build is ready. Open Review build, try it, then approve it or send it back with a note.`;
}

export function buildNoticeText(
  op:
    | Pick<
        FactoryWorkItemOperation,
        | "buildNotice"
        | "costAccepted"
        | "dispatchHold"
        | "finishing"
        | "reviewStopped"
        | "spendUsd"
        | "waitingForBuilder"
      >
    | null
    | undefined,
  gt: Translate,
) {
  const notice = op?.buildNotice;
  if (notice && typeof notice !== "string" && notice[0] === "remote_check")
    return remoteCheckText(notice[1], notice[2], notice[3], gt);
  switch (op?.buildNotice) {
    case "remote_unknown":
      return remoteOutcome(op, gt)?.action ?? null;
    case "result_frozen":
      return gt`Build finished. Factory will collect the result when it reopens.`;
    case "checks_frozen":
      return gt`Build finished. Checks wait until Factory reopens.`;
    case "checks_restarting":
      return gt`Checks were interrupted. They’ll restart automatically.`;
    case "restart_limit": {
      const cost = op.spendUsd == null ? gt`Unknown` : requestCost.format(op.spendUsd);
      return gt`Factory restarted too often and stopped trying to continue. Estimated cost so far: ${{ cost }}. Starting again costs another turn.`;
    }
    default: {
      if (op?.finishing) return gt`Finishing up…`;
      if (op?.costAccepted)
        return gt`Cost accepted. A project owner can start this again in a moment.`;
      if (op?.reviewStopped) return gt`Stopped after review`;
      const wait = op?.waitingForBuilder;
      if (!wait) return null;
      const computer = wait.name;
      switch (wait.reason) {
        case "away":
          return gt`Waiting for ${{ computer }} to reconnect. To switch computers, open Connections → Workers.`;
        case "setup":
          return gt`Waiting for ${{ computer }}. Check setup and confirm the computer in Connections → Workers.`;
        case "model":
          if (wait.requiredModel && wait.builderModel)
            return builderMismatchText(computer, wait.requiredModel, wait.builderModel, gt);
          return gt`Waiting for ${{ computer }}. This project now uses a different model. Change it back on the Board, or choose another computer in Connections → Workers.`;
        case "removed":
          return gt`${{ computer }} was removed. Builds wait until you choose a computer in Connections → Workers.`;
      }
    }
  }
}

export function runProgress(
  ticket: Ticket | undefined,
  gt: Translate,
  name?: (actorId: string) => string | null | undefined,
) {
  if (restoredApproval(ticket?.operation)) return gt`Waiting for approval`;
  const notice = buildNoticeText(ticket?.operation, gt);
  if (notice) return notice;
  const text = requestProgressText(
    requestProgress(ticket?.operation ?? null),
    gt,
    ticket?.operation?.feature,
  );
  if (text) return text;
  switch (ticket?.reason) {
    case "tickets":
    case "ticketBlocked":
      return ticket.operation?.feature ? featureProgress(ticket.operation.feature, gt) : null;
    case "running":
      if (ticket.operation?.checkPause)
        return checkPauseText(ticket.operation.checkPause, gt).label;
      // Step ids are workflow-authored; only the bundled ones have a worded state.
      switch (ticket.operation?.currentNode) {
        case "build":
          return gt`Building`;
        case "verify":
          return gt`Verifying build`;
        case "spec_review":
          return gt`Reviewing spec`;
        default:
          return gt`Working on it`;
      }
    case "checking":
      return ticket.operation?.verification === "pending"
        ? gt`Verification queued`
        : gt`Checking build`;
    case "verified":
      return ticket.operation?.unprovenChange
        ? unprovenChangeText(ticket.operation.unprovenChange, gt, name)
        : gt`Verified build`;
    case "answered":
      return gt`Review submitted`;
    case "pr":
      return gt`Pull request open`;
    case "restored": {
      if (ticket.operation?.rollbackCheck !== "skipped") return gt`Rollback verified`;
      const skippedBy = ticket.operation.checkSkippedBy;
      const owner = skippedBy ? name?.(skippedBy) : null;
      // An unresolved account id is not a name.
      return owner && owner !== skippedBy
        ? gt`Rollback merged with the build check skipped by ${{ owner }}`
        : gt`Rollback merged with the build check skipped`;
    }
    case "reverting":
      return gt`Rollback in progress`;
    case "completed":
      return ticket.operation?.releaseAction === "approve" &&
        ticket.operation.head &&
        (ticket.operation.verification === "verified" || ticket.operation.personLook?.judgedBy) &&
        ticket.operation.prNumber == null
        ? ticket.operation.deliveryTarget === "local"
          ? gt`Approved · not yet added to your project`
          : ticket.operation.deliveryTarget === "github"
            ? gt`Approved · not yet merged on GitHub`
            : gt`Approved`
        : gt({ context: "a build whose workflow has ended" })`Finished`;
    case "merged":
      return gt`Merged`;
    case "prPendingReview":
      return "GitHub · " + gt`Awaiting review`;
    case "prPendingChecks":
      return "GitHub · " + gt`Checks pending`;
    default:
      return null;
  }
}

/** A verified build the review would send back for verifying again, in the review's words. */
export const needsVerifyAgain = (operation: Ticket["operation"] | undefined) =>
  operation?.reverify === "proof_lost" || operation?.reverify === "settings_changed";

export function queueWaitText(wait: FactoryWorkItemOperation["queueWait"], gt: Translate) {
  if (!wait) return null;
  if ("building" in wait && wait.question)
    return gt`“${{ title: wait.building }}” is waiting for an answer to its builder’s question. This waits its turn and starts automatically.`;
  if ("building" in wait)
    return gt`“${{ title: wait.building }}” is building in this project. This waits its turn and starts automatically.`;
  if (wait.workerSlotsFull)
    return gt`All worker slots on this computer are in use (${{ count: wait.running }}). This request starts automatically when one is free.`;
  return gt`This computer is already running ${{ count: wait.running }} builds. This waits its turn and starts automatically.`;
}

export const answerText = (gt: Translate) =>
  gt({ context: "verb, opens the builder's question to answer it" })`Answer`;

/**
 * Working time stops while the builder waits, but the wait for an answer has its own limit. Some
 * builders work on while their question is open, so the text doesn't say that the build waits.
 * Null for people who may not answer; they get no Answer button either.
 * `ahead` names the asking build where the reader looks at a request that waits for it.
 */
export function answerDeadlineText(
  question: NonNullable<FactoryWorkItemOperation["question"]>,
  canAnswer: boolean,
  gt: Translate,
  formatTime: (atMs: number) => string,
  ahead?: string,
) {
  if (!canAnswer) return null;
  if (ahead !== undefined)
    return question.answerByMs === undefined
      ? null
      : gt`Answer by ${{ time: formatTime(question.answerByMs) }}. After that, “${{ title: ahead }}” stops if it still waits for the answer.`;
  if (question.answerByMs === undefined)
    return gt`Answer while the builder is still working. After that the question closes.`;
  return gt`Answer by ${{ time: formatTime(question.answerByMs) }}. After that, this build stops if it still waits for the answer.`;
}

export const questionLapsedText = (gt: Translate) =>
  gt`This build stopped before the builder’s question was answered. It is too late to answer here: a message sent now does not reach the build. Open the Factory board to start the build again.`;

export function statusText(
  ticket: Ticket,
  gt: Translate,
  name?: (actorId: string) => string | null | undefined,
) {
  if (restoredApproval(ticket.operation)) return gt`Waiting for approval`;
  if (ticket.operation?.question) return gt`The builder has a question`;
  const notice = buildNoticeText(ticket?.operation, gt);
  if (notice) return notice;
  const text = requestProgressText(
    requestProgress(ticket.operation),
    gt,
    ticket.operation?.feature,
  );
  if (text) return text;
  switch (ticket.reason) {
    case "unknown":
      return gt`Status unavailable`;
    case "queued":
      return queueWaitText(ticket.operation?.queueWait, gt) ?? gt`Waiting to start`;
    case "deferred": {
      const untilMs = ticket.operation?.deferral?.untilMs;
      return untilMs == null
        ? gt`Deferred until someone resumes it.`
        : gt`Deferred until ${{ time: DateTime.toDateUtc(DateTime.makeUnsafe(untilMs)).toLocaleString() }}. It starts by itself then.`;
    }
    case "settled":
      return gt`Build settled`;
    case "briefChanged":
      return gt`Build superseded`;
    case "repository":
      return gt`Project folder and branch`;
    case "quarantined":
      return gt`Activity paused`;
    case "dispatching":
      return gt`Starting`;
    case "approval":
      return gt`Approval needed`;
    case "waiting":
      return gt`Waiting for approval`;
    case "superseded":
      return gt`Replaced by a later run`;
    case "cancelled":
      return gt`Cancelled`;
    case "stale":
      return gt`Build superseded`;
    case "failed":
      return ticket.operation?.checkNotRun ? checkDidNotRunLabel(gt) : gt`Workflow failed`;
    case "budget":
      return ticket.operation?.budgetHold
        ? budgetStopLabel(ticket.operation, gt)
        : gt`Budget reached`;
    case "retry":
      return gt`Start failed, retry pending`;
    case "intake":
      return gt`Failed to start`;
    case "verification":
      return needsVerifyAgain(ticket.operation) ? gt`Verify again` : gt`Verification blocked`;
    case "verificationFailed":
      return gt`Verification failed`;
    default:
      return (
        runProgress(ticket, gt, name) ?? deliveryStop(ticket, gt)?.label ?? gt`Status unavailable`
      );
  }
}

/** How long a request has waited. `long` once the server's deadlines for a first look have passed. */
export function waitText({ state, ageMs }: FactorySlaReading, gt: Translate) {
  if (ageMs === null) return { long: false, text: gt`Waiting time unknown` };
  const minutes = Math.floor(ageMs / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  return {
    long: state === "due_soon" || state === "overdue",
    text:
      days > 0
        ? gt`Waiting ${{ days }}d`
        : hours > 0
          ? gt`Waiting ${{ hours }}h`
          : minutes > 0
            ? gt`Waiting ${{ minutes }}m`
            : gt`Just now`,
  };
}

export function skippedTicketReview(gt: Translate) {
  return gt`No second review was started because the ticket check had not passed yet.`;
}

export function reviewMessage(
  review: NonNullable<FactoryExecutionGetCandidateManifestResult["secondReviews"]>[number],
  gt: Translate,
) {
  switch (review.status) {
    case "opinion":
      return review.text;
    case "missing":
      return gt`No second review was recorded for this change.`;
    case "skipped":
      if (
        review.text === "No second review was started because the ticket check had not passed yet."
      )
        return skippedTicketReview(gt);
      return gt`This change is too large for the second review`;
    case "unknown":
      return gt`The second review may have been charged. Its cost is still being checked.`;
    case "estimated":
      return gt`A project owner settled this turn at its estimated cost.`;
    case "failed":
      switch (review.text) {
        case "The second review could not start. Nothing was charged.":
          return gt`The second review could not start. Nothing was charged.`;
        case "Claude's usage limit was reached.":
          return gt`Claude's usage limit was reached.`;
        case "Claude refused the sign-in.":
          return gt`Claude refused the sign-in.`;
        case "Claude was too busy.":
          return gt`Claude was too busy.`;
        case "Claude declined the second review. Nothing was charged.":
          return gt`Claude declined the second review. Nothing was charged.`;
        case "The recorded change could not be read for the second review.":
          return gt`The recorded change could not be read for the second review.`;
        default:
          return gt`Claude did not return a usable second review.`;
      }
  }
}

export function comparisonFor(operation: FactoryWorkItemOperation | undefined, id: string) {
  const feature = operation?.feature;
  const ticket = feature?.tickets.flatMap((t) => t.checks ?? []).find((c) => c.criterionId === id);
  return ticket ? ticket.comparison : operation?.comparisons?.find((c) => c.criterionId === id);
}

/** `canOpen`: this person can open the build here, so looking at it is something they can do. */
export function comparisonMessage(result: FactoryCheckComparison, gt: Translate, canOpen = false) {
  if (result.state === "not_already_true") return null;
  if (result.state === "already_true")
    return canOpen
      ? gt`The check passed, but this was already true before the build. Look at the build yourself before you decide.`
      : alreadyTrueText(gt);
  return result.state === "comparing"
    ? gt`Comparing with the starting version…`
    : result.reason === "build"
      ? gt`Not compared. The starting version couldn’t be built.`
      : result.reason === "page"
        ? gt`Not compared. The page couldn’t be opened in the starting version.`
        : result.reason === "timeout"
          ? gt`Not compared. The comparison took too long.`
          : result.reason === "phone"
            ? gt`Not compared. Phone builds aren’t compared yet.`
            : gt`Not compared. The check couldn’t run on the starting version.`;
}

export function settledBuildText(gt: Translate) {
  return gt`Build settled. A project owner can choose Reopen build on the Board.`;
}

export function requestProgressText(
  progress: RequestProgress | undefined,
  gt: Translate,
  feature?: FactoryFeatureProgress,
) {
  switch (progress) {
    case "syncing":
      return gt`Refreshing…`;
    case "resuming": {
      const resumed = feature?.tickets.filter((t) => t.state === "building" && t.restartAttemptId);
      if (feature && resumed?.length)
        return (
          resumed.map((t) => t.title).join(", ") + " · " + ticketStatus(resumed[0]!, feature, gt)
        );
      return gt`Picking up where it left off, up to 5 minutes.`;
    }
    case "revising":
      return gt`Updating the build after the review note`;
    case "added":
      return gt`Added to your project`;
    case "undone":
      return gt`Undone in your project`;
    default:
      return null;
  }
}

export function reviewTicket(fix: DecisionRecordView["sendBack"], selected?: string) {
  return fix?.tickets.length === 1
    ? fix.tickets[0]
    : fix?.tickets.find((ticket) => ticket.id === selected);
}

/** Only approving a build that passed every check works without a note; the server decides. */
export const needsDecisionNote = (
  decision: Pick<DecisionRecordView, "approvalNoteOptional">,
  action: string,
) => action !== "approve" || !decision.approvalNoteOptional;

export function reviewDecisionText(gt: Translate) {
  return {
    sent: gt`Sent back`,
    rejected: gt`Rejected`,
    send: gt`Send back with a note`,
    stop: gt`Stop here`,
    approve: gt`Approve this build`,
    cost: gt`Send back starts another build with your note. Checks run again and you’ll review the result. Cost is unknown and counts toward this request’s budget.`,
    end: gt`Stop here ends this request. Nothing is added to your project and no new build starts.`,
  };
}
