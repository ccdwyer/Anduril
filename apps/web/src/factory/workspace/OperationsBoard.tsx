import {
  buildNoticeText,
  buildReadyText,
  checkFailedText,
  earlierChecksPassedText,
  personLookText,
  unprovenChangeText,
  remoteOutcome,
  statusText,
} from "@t3tools/shared/factoryInbox";
import { ticketBuildRenderer } from "../preview/TryBuild";
import { AnswerAhead, AnswerButton, AnswerDeadline } from "../steering/BuilderQuestion";
import { FeatureTickets } from "./FeatureTickets";
import { createWorkItemsQuery } from "../inbox/inboxRpc";
import { Link } from "@tanstack/react-router";
import { PositiveInt, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { QueuedBuildChange } from "@t3tools/contracts/factoryCollaboration";
import { MAX_HISTORY_SEARCH_LENGTH } from "@t3tools/contracts/factoryIntake";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { QueueWarning } from "../QueueWarning";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CircleAlertIcon,
  Columns3Icon,
  InboxIcon,
  ListIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  WorkflowIcon,
  SlidersHorizontalIcon,
  SquareTerminalIcon,
} from "lucide-react";
import { BoardConsole, HoldNotice } from "./BoardConsole";
import { factoryLocation, REVIEW_BUILD_HASH } from "./factoryLocation";
import { type ReactNode, useId, useState } from "react";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { Button } from "../../components/ui/button";
import { randomUUID } from "../../lib/utils";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { Input } from "../../components/ui/input";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "../../components/ui/sheet";

import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { Discussion } from "../collaboration/RequestCollaboration";
import { BugKindChoice, bugTicketLabel } from "../intake/BugKindChoice";
import { RerunCheck, rerunOffer } from "../intake/RerunCheck";
import { RestartBuild } from "../intake/RestartBuild";
import { VerifyHeadAction } from "../execution/VerifyHeadAction";
import { fetchFactoryHttp } from "../factoryHttp";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { memberDisplayName, memberName, waitingOnMember, waitingOnRole } from "../org/memberName";
import { StartFactoryRequestLink } from "../ideation/StartFactoryRequest";
import {
  admissionGuidance,
  budgetNextStep,
  budgetStopLabel,
  deliveryStop,
  needsVerifyAgain,
  reverifyGuidance,
  reopenGuidance,
  runProgress,
  failedRunNextStep,
  startFailureNextStep,
} from "../intake/WorkItemQueuePanel";
import { personalWait } from "@t3tools/shared/factoryInboxCount";
import { reasonRole, requestRole, restoredApproval } from "@t3tools/shared/factoryBoardStatus";
import { factorySteeringEnvironment } from "../steering/steeringRpc";
import { FactoryControlStatus } from "./FactoryControlStatus";
import {
  boardLanes,
  budgetStarterId,
  hasEscalation,
  itemName,
  itemText,
  lastUpdate,
  needsAttention,
  openDecisionCount,
  projectTickets,
  requestCost,
  severityOrder,
  sourceLink,
  totalSpend,
  type BoardLane,
  type Ticket,
} from "./operationsModel";

function workflowColumns(tickets: Ticket[], unassigned: string, idle: string) {
  const groups = new Map<string, { key: string; label: string; color: string; rows: Ticket[] }>();
  for (const ticket of tickets) {
    const workflow = ticket.operation?.workflow;
    const step = ticket.operation?.currentNode;
    const key = JSON.stringify([workflow, step]);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label: workflow ? workflow + " · " + (step ?? idle) : (step ?? unassigned),
        color: "bg-info",
        rows: [],
      };
      groups.set(key, group);
    }
    group.rows.push(ticket);
  }
  return Array.from(groups.values()).sort((a, b) => a.label.localeCompare(b.label));
}

export interface OperationsBoardProps {
  linked?: boolean;
  notices?: ReactNode;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  actorId?: SteeringAuthorId | undefined;
  startRequestId?: string | undefined;
  projectNames?: ReadonlyMap<ProjectId, string>;
  onInspect: (requestId: FactoryRequestId, projectId?: ProjectId) => void;
  onOpenChat: (requestId: FactoryRequestId, projectId?: ProjectId, hash?: string) => void;
}

const dot = {
  unknown: "bg-muted-foreground",
  queued: "bg-muted-foreground",
  active: "bg-info",
  verifying: "bg-violet-500",
  review: "bg-warning",
  blocked: "bg-destructive",
  done: "bg-success",
};
const severityStyle = {
  critical: "text-destructive",
  high: "text-warning-foreground",
  medium: "text-foreground",
  low: "text-muted-foreground",
  info: "text-muted-foreground",
};
type Translate = ReturnType<typeof useGT>;

// "manual" and the ordinary priorities say nothing a reader can use; the ticket's details keep them.
const sourceNames = new Map([
  ["manual", null],
  ["github_issues", "GitHub"],
  ["sentry", "Sentry"],
  ["bugsnag", "Bugsnag"],
  ["slack", "Slack"],
]);
const sourceLabel = (source: string) =>
  sourceNames.has(source) ? sourceNames.get(source) : source;

function severityLabel(severity: Ticket["item"]["severity"], gt: Translate) {
  if (severity === "critical") return gt`Critical`;
  return severity === "high" ? gt`High priority` : null;
}

function reportedSpend(op: Ticket["operation"], gt: Translate) {
  const value = op?.spendUsd ?? op?.spendAtLeastUsd;
  if (value == null || (!value && op?.pendingCharges)) return null;
  const amount = requestCost.format(value);
  const text = op?.spendUsd == null || op.pendingCharges ? gt`At least ${{ amount }}` : amount;
  return text + (op?.estimatedCharges ? gt` (includes estimates)` : "");
}

const requestSpend = (op: Ticket["operation"], gt: Translate) =>
  reportedSpend(op, gt) ?? gt`Unreported`;

const isPrDelivery = (op: Ticket["operation"]) =>
  op?.execution === "remote_unknown_parked" || op?.execution?.startsWith("pr_");

type ActorName = (actorId: string | null | undefined, role?: string) => string | null | undefined;

// Tickets carry account ids. The project roster names them the way Team does.
function useRoster(environmentId: EnvironmentId, projectId: ProjectId | null) {
  const gt = useGT();
  const roster = useEnvironmentQuery(
    projectId
      ? factoryRolesEnvironment.listProjectMembers({ environmentId, input: { projectId } })
      : null,
  );
  const members = roster.error ? undefined : roster.data?.members;
  const find = (actorId: string | null | undefined) =>
    actorId ? members?.find((m) => m.projectId === projectId && m.actorId === actorId) : undefined;
  const name: ActorName = (actorId, role) => {
    const member = find(actorId);
    return member ? memberName(member, gt) : actorId && role ? role : actorId ? gt`Account` : null;
  };
  return { find, name };
}
type Roster = ReturnType<typeof useRoster>;

// The server records "verified" only when every criterion passed; skipped or empty runs are "blocked".
function verificationLabel(
  operation: Ticket["operation"] | undefined,
  gt: Translate,
  roster: Roster,
) {
  const { verification, checkPause } = operation ?? {};
  const name = (id: string) => {
    const member = roster.find(id);
    return member && memberDisplayName(member);
  };
  if (operation?.personLook) return personLookText(operation.personLook, gt, name);
  if (checkPause && (verification === "verified" || verification === "project_checks_passed"))
    return earlierChecksPassedText(gt);
  switch (verification) {
    case null:
    case undefined:
      return null;
    case "project_checks_passed":
      return gt`Project checks passed`;
    case "verified":
      return operation?.unprovenChange
        ? unprovenChangeText(operation.unprovenChange, gt, name)
        : gt`Verified build`;
    case "pending":
      return buildNoticeText(operation, gt) ?? gt`Verification queued`;
    case "running":
      return buildNoticeText(operation, gt) ?? gt`Checking build`;
    case "failed":
      return gt`Failed`;
    case "blocked":
      return needsVerifyAgain(operation) ? gt`Verify again` : gt`Blocked`;
    case "superseded":
      return gt`Build superseded`;
    default:
      return gt`Status unavailable`;
  }
}

// The queue's own words, so the ticket and the card agree; a skipped build check never reads as verified.
// Read from the rollback itself, not the ticket's reason, which a higher-ranked hold can take.
function rollbackLabel(ticket: Ticket, gt: Translate, name: ActorName) {
  const rollback = ticket.operation?.rollback;
  if (!rollback) return null;
  if (rollback === "verified_restored")
    return runProgress({ ...ticket, reason: "restored" }, gt, name);
  if (
    rollback === "pr_opened" ||
    rollback === "merged" ||
    rollback === "remote_unknown_parked" ||
    rollback === "conflict_parked" ||
    rollback === "failed"
  )
    return deliveryStop({ ...ticket, reason: "rollback" }, gt)?.label ?? null;
  return runProgress({ ...ticket, reason: "reverting" }, gt, name);
}

// The same roles the server names in the Needs you inbox. `true` when the wait is on the reader.
function acting({ operation, reason }: Ticket) {
  const fixed = reasonRole(operation, reason);
  if (!fixed && hasEscalation(operation)) return true;
  return reason === "tickets" ? null : (fixed ?? requestRole(operation));
}

function isReader(ticket: Ticket, roster: Roster, actorId: SteeringAuthorId | undefined) {
  const next = acting(ticket);
  if (next === true) return true;
  const { projectId } = ticket.item;
  const roles = roster.find(actorId)?.roles ?? [];
  return (
    !!next &&
    !!actorId &&
    personalWait(
      { owner: next.actorId ?? null, role: next.role },
      { actorId, globalOperator: false, rolesByProject: { [projectId]: roles } },
      projectId,
    )
  );
}

function ticketOwner(ticket: Ticket, gt: Translate, name: ActorName) {
  const next = acting(ticket);
  if (next === true) return gt`You`;
  switch (next?.role) {
    case undefined:
      return null;
    case "project_owner":
      return gt`Project owner`;
    case "operator":
      return gt`Operator`;
    case "server_administrator":
      return gt`Server administrator`;
    case "project_manager":
      return gt`Project manager`;
    case "approver":
      return name(next.actorId, gt`Approver`);
    case "assignee":
      return name(next.actorId, gt`Assignee`);
    case "requester":
      return name(next.actorId, gt`Requester`);
  }
}

// Who the card names: the person or role it waits on, else the person the work belongs to.
function ownerText(
  ticket: Ticket,
  gt: Translate,
  roster: Roster,
  actorId: SteeringAuthorId | undefined,
) {
  const next = acting(ticket);
  if (!next) return null;
  if (next === true || (needsAttention(ticket) && isReader(ticket, roster, actorId)))
    return gt`Waiting on you`;
  const member = roster.find(next.actorId);
  if (!needsAttention(ticket)) return member && memberDisplayName(member);
  return next.actorId ? waitingOnMember(member, next.role, gt) : waitingOnRole(next.role, gt);
}

// Inbox cards span projects. Each reads its own project's roster: the inbox lists only
// projects the viewer may read requests in, which is what the roster requires.
function InboxOwner({
  ticket,
  environmentId,
  actorId,
  className,
}: {
  ticket: Ticket;
  environmentId: EnvironmentId;
  actorId: SteeringAuthorId | undefined;
  className: string;
}) {
  const gt = useGT();
  const roster = useRoster(environmentId, ticket.item.projectId);
  const owner = ownerText(ticket, gt, roster, actorId);
  return owner ? <span className={className}>{owner}</span> : null;
}

type KnownName = (actorId: string) => string | null | undefined;

// Only a roster name; an unresolved account id is not a name.
const knownName =
  (name: ActorName): KnownName =>
  (actorId) => {
    const shown = name(actorId);
    return shown === actorId ? null : shown;
  };

function attentionText(ticket: Ticket, gt: Translate, name?: KnownName) {
  const op = ticket.operation;
  if (op?.stopEscalationAtMs != null) return gt`Work restarted after Stop`;
  if (op?.blockedEscalationAtMs != null) return gt`Blocked command`;
  if (op?.holdSinceMs != null) return gt`Hold`;
  if (op?.pendingCharges) return gt`Budget charge pending`;
  return statusText(ticket, gt, name);
}

function age(at: number, now: number, gt: Translate) {
  const minutes = Math.max(0, Math.floor((now - at) / 60000));
  if (minutes === 0) return gt`Just now`;
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return gt`${{ days }}d ago`;
  if (hours > 0) return gt`${{ hours }}h ago`;
  return gt`${{ minutes }}m ago`;
}

function nextStep(ticket: Ticket, gt: Translate) {
  const remote = remoteOutcome(ticket.operation, gt);
  if (remote) return remote.action;
  switch (ticket.reason) {
    case "pr":
      return gt`A project approver must deliver this build.`;
    case "repository":
      return admissionGuidance(ticket.operation ?? undefined, gt);
    case "briefChanged":
      return gt`The brief changed. Review it before starting a new submission.`;
    case "settled":
      return reopenGuidance(ticket.operation, gt);
    case "unknown":
      return gt`Refresh the board. If status stays unavailable, give the ticket ID to a project operator.`;
    case "approval":
      return buildReadyText(ticket.operation, gt);
    case "waiting":
      return gt`No decision is listed for you. Ask a project owner to check who can review this run.`;
    case "budget":
      if (ticket.operation?.budgetHold) return budgetNextStep(ticket.operation, gt);
      return gt`Ask the project owner to review the request spend and budget limit before resuming.`;
    case "prPendingReview":
    case "prPendingChecks":
      return gt`Check again when GitHub review and CI finish.`;
    case "verification":
      if (ticket.operation?.webVerifierHold || ticket.operation?.mobileVerifierHold)
        return admissionGuidance(ticket.operation, gt);
      return (
        reverifyGuidance(ticket.operation, gt) ??
        gt`Open Review build to see why verification stopped and what to do next.`
      );
    case "verificationFailed":
      if (ticket.operation?.feature) return null;
      return checkFailedText(ticket.operation, gt);
    case "failed":
      return failedRunNextStep(ticket.operation, gt);
    case "stale":
      return gt`Find the latest request revision and check its build before reviewing.`;
    case "retry":
    case "intake":
      if (ticket.operation?.costAccepted) return null;
      return ticket.operation ? startFailureNextStep(ticket.operation, gt) : null;
    default:
      return deliveryStop(ticket, gt)?.action ?? null;
  }
}

/** Work that goes on by itself until the build is ready. After its approval nothing is announced. */
const buildsAlone = (ticket: Ticket) =>
  !needsAttention(ticket) &&
  ticket.operation?.reviewedAtMs == null &&
  (ticket.reason === "running" ||
    ticket.reason === "dispatching" ||
    ticket.reason === "checking" ||
    ticket.reason === "tickets");

function QueueAction({
  environmentId,
  change,
  refresh,
  started,
  finished,
  stepsLeftAfterPr,
}: {
  environmentId: EnvironmentId;
  change: QueuedBuildChange;
  refresh: () => void;
  finished: boolean;
  started: { pullRequest: boolean } | null;
  stepsLeftAfterPr: "review" | "merged" | undefined;
}) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // One id per shown action: a retry after a lost reply replays it instead of acting twice.
  const [mutationId] = useState(randomUUID);
  async function submit() {
    setPending(true);
    setProblem(null);
    try {
      const response = await fetchFactoryHttp(environmentId, "/api/factory/collaboration", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...change, mutationId }),
      });
      if (response.status !== 204) {
        setProblem(
          response.status === 423
            ? gt`Queue changes are paused. Ask the server administrator when normal operation will resume.`
            : response.status === 403
              ? gt`Ask a project owner to grant this permission.`
              : gt`Check the latest queue state before trying again.`,
        );
        if (response.status !== 409) setPending(false);
      }
    } catch {
      setProblem(gt`Check the latest queue state before trying again.`);
      setPending(false);
    }
    refresh();
  }
  return (
    <>
      <Button size="sm" variant="outline" disabled={pending} onClick={() => void submit()}>
        {finished
          ? gt`Mark as settled`
          : change.action === "settle"
            ? gt`Settle build`
            : gt`Reopen build`}
      </Button>
      {finished && (
        <p className="w-full text-xs text-muted-foreground">{gt`Settling the last build clears reminders for this request.`}</p>
      )}
      {started && change.action === "settle" && (
        <p className="w-full text-xs text-muted-foreground">
          {gt`Settling stops this build. A turn that is already running stops within seconds and is charged for what it used.`}
          {started.pullRequest && <> {gt`Its pull request stays as it is.`}</>}
        </p>
      )}
      {stepsLeftAfterPr && change.action === "reopen" && (
        <p className="w-full text-xs text-warning-foreground">
          {stepsLeftAfterPr === "merged" ? (
            <>{gt`This build was settled after its changes were merged, before its later workflow steps ran. Reopening keeps the merge as it is and starts no new run, so those steps will not run.`}</>
          ) : (
            <>{gt`This build was settled after it opened its pull request, before its later workflow steps ran. Reopening sends the pull request back to review, and those steps will not run again.`}</>
          )}
        </p>
      )}
      {problem && (
        <p className="w-full text-xs" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}

function Facts({ rows }: { rows: ReadonlyArray<readonly [string, ReactNode]> }) {
  return rows.map(([label, value]) =>
    value == null ? null : (
      <div
        key={label}
        className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 border-b border-border/50 py-2.5 last:border-0"
      >
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="wrap-anywhere font-medium tabular-nums">{value}</dd>
      </div>
    ),
  );
}

function TicketPanel({
  ticket,
  now,
  close,
  environmentId,
  actorId,
  refresh,
  onInspect,
  onOpenChat,
}: { ticket: Ticket; now: number; close: () => void; refresh: () => void } & Pick<
  OperationsBoardProps,
  "onInspect" | "onOpenChat" | "environmentId" | "actorId"
>) {
  const gt = useGT();
  const { item, operation: op } = ticket;
  const roster = useRoster(environmentId, item.projectId);
  const { name } = roster;
  const [detailsOpen, setDetailsOpen] = useLocalStorage(
    "factory.ticket.details",
    false,
    Schema.Boolean,
  );
  const request = op?.requestId;
  const chat = op?.chatId === request ? op?.chatId : null;
  const reviewChat = op?.reviewOpen ? chat : null;
  const url = sourceLink(item.sourceRecordUrl);
  const pr = sourceLink(op?.prUrl ?? null);
  // The server parks a rollback whose pull request address does not match the source repository.
  const revertPr =
    op?.rollback === "remote_unknown_parked" ? null : sourceLink(op?.revertPrUrl ?? null);
  const verifier = op?.mobileVerifierHold
    ? op.mobileVerifierPlatform
    : op?.webVerifierHold
      ? "web"
      : null;
  const guidance = restoredApproval(op)
    ? op?.runError
    : ticket.reason === "quarantined" && (!actorId || !request)
      ? gt`The activity record is unreadable. A project owner can rebuild it and apply queued updates.`
      : (nextStep(ticket, gt) ??
        (buildsAlone(ticket)
          ? gt`You don’t need to do anything now. When the build is ready, it shows under Needs you.`
          : null));
  const finished =
    op?.intake === "dispatched" &&
    (op.settlementMayStop === undefined
      ? ["completed", "failed", "cancelled", "timed_out", "budget_exceeded"].includes(
          op.run ?? "",
        ) || op.execution === "merged"
      : !op.settlementMayStop);
  const warnBeforeStop = op?.intake === "dispatched" && !finished;
  const requester = roster.find(op?.requester);
  const pullRequest =
    op?.prNumber && pr ? (
      <a href={pr.href} target="_blank" rel="noreferrer" className="underline">
        #{op.prNumber}
      </a>
    ) : op?.prNumber ? (
      "#" + op.prNumber
    ) : null;
  const facts = [
    [
      gt`Waiting on`,
      !needsAttention(ticket)
        ? null
        : isReader(ticket, roster, actorId)
          ? gt`You`
          : ticketOwner(ticket, gt, name),
    ],
    [gt`Requested by`, requester && memberDisplayName(requester)],
    [gt`Last activity`, age(lastUpdate(ticket), now, gt)],
    [gt`Pull request`, pullRequest],
    [gt`Request spend`, reportedSpend(op, gt)],
  ] as const;
  const details = [
    [gt`Ticket`, item.workItemId],
    [gt`Project`, item.projectId],
    [gt`Source`, item.source],
    [gt`Request`, request],
    [gt`Dispatch`, op?.intake],
    [gt`Workflow status`, restoredApproval(op) ? null : op?.run],
    [gt`Delivery`, op?.deliveryUndone ? gt`Undone` : restoredApproval(op) ? null : op?.execution],
    [gt`Priority`, item.severity],
    [gt`Occurrences`, item.occurrenceCount],
    [gt`Received`, new Date(item.createdAtMs).toLocaleString()],
    [gt`Last activity`, new Date(lastUpdate(ticket)).toLocaleString()],
    [gt`Requested by`, name(op?.requester)],
    [gt`Assigned to`, name(op?.assignee)],
    [gt`Workflow`, op?.workflow],
    [gt`Ticket type`, op?.bugTicket ? bugTicketLabel(op.bugTicket, gt) : null],
    [gt`Dispatch run`, item.workflowRunId ?? budgetStarterId(ticket)],
    [gt`Run`, op?.runId],
    [gt`Step`, op?.currentNode],
    [gt`Dispatch attempts`, op?.attempts],
    [gt`Build commit`, op?.head],
    [
      gt`Verification`,
      restoredApproval(op) || op?.deliveryUndone ? null : verificationLabel(op, gt, roster),
    ],
    [gt`Open decisions`, op?.pendingApprovals],
    [
      gt`Approval requested`,
      op?.pendingApprovals && op.approvalOpenedAtMs != null
        ? new Date(op.approvalOpenedAtMs).toLocaleString()
        : null,
    ],
    [
      gt`Waiting on`,
      ticket.reason === "quarantined" ||
      ticket.reason === "rollback" ||
      ticket.reason === "reconcile" ||
      ticket.reason === "paused" ||
      ticket.reason === "budget" ||
      isPrDelivery(op) ||
      op?.mobileVerifierHold ||
      op?.webVerifierHold ||
      op?.repositoryHold
        ? ticketOwner(ticket, gt, name)
        : name(op?.approver, gt`Approver`),
    ],
    [gt`Pull request`, pullRequest],
    [
      gt`Rollback` + " · " + gt`Pull request`,
      op?.revertPrNumber && revertPr ? (
        <a href={revertPr.href} target="_blank" rel="noreferrer" className="underline">
          #{op.revertPrNumber}
        </a>
      ) : op?.revertPrNumber ? (
        "#" + op.revertPrNumber
      ) : null,
    ],
    [gt`Request spend`, requestSpend(op, gt)],
    [gt`Request cap`, op?.capUsd != null ? requestCost.format(op.capUsd) : null],
    [gt`Budget hold`, op?.budgetHold ? budgetStopLabel(op, gt) : null],
    [gt`Rollback`, rollbackLabel(ticket, gt, name)],
    [
      gt`Rollback build check`,
      op?.rollbackCheck === "skipped" ? gt`Published without build check` : null,
    ],
  ] as const;
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetPopup data-testid="board-ticket">
        <SheetHeader>
          <SheetTitle className="mr-6 wrap-anywhere">
            <span className={`mr-2 inline-block size-2 rounded-full ${dot[ticket.lane]}`} />
            {remoteOutcome(op, gt)?.label ?? statusText(ticket, gt, knownName(name))}
          </SheetTitle>
          <SheetDescription className="max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere">
            <span className="font-medium text-foreground">{itemName(item)}</span>
            {itemText(item) && <span className="mt-1 block">{itemText(item)}</span>}
          </SheetDescription>
          {guidance ? <p className="text-xs leading-5 whitespace-pre-line">{guidance}</p> : null}
          {op?.question && (
            <p className="text-xs leading-5 font-medium text-warning-foreground empty:hidden">
              <AnswerDeadline environmentId={environmentId} question={op.question} />
            </p>
          )}
          {op?.queueWait && (
            <p className="text-xs leading-5 empty:hidden">
              <AnswerAhead environmentId={environmentId} wait={op.queueWait} />
            </p>
          )}
          <HoldNotice operation={op} />
          {(op?.pendingCharges ?? 0) > 0 && (
            <p className="text-xs leading-5">{gt`A budget charge is pending. Ask a project operator to check the dispatch before retrying.`}</p>
          )}
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-auto border-y px-6 py-2 text-xs">
          {op?.feature && (
            <FeatureTickets
              key={op.feature.id + ":" + op.feature.generation}
              renderBuild={ticketBuildRenderer(environmentId)}
              operation={op}
              environmentId={environmentId}
              refresh={refresh}
            />
          )}
          <dl>
            {ticket.reason === "quarantined" && actorId && request && (
              <div>
                <dt className="font-medium">{gt`Team workspace`}</dt>
                <dd>
                  <Discussion
                    key={JSON.stringify([item.projectId, request])}
                    environmentId={environmentId}
                    projectId={item.projectId}
                    requestId={request}
                    expectedActorId={actorId}
                    onInboxChange={refresh}
                  />
                </dd>
              </div>
            )}
            <Facts rows={facts} />
          </dl>
          <details
            open={detailsOpen}
            onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
          >
            <summary className="cursor-pointer py-2.5 font-medium">{gt`Details`}</summary>
            <dl>
              <Facts rows={details} />
            </dl>
            <BugKindChoice
              environmentId={environmentId}
              item={item}
              operation={op}
              refresh={refresh}
            />
          </details>
        </div>
        <div className="flex flex-wrap items-center gap-2 p-4">
          {op?.question && (
            <AnswerButton
              environmentId={environmentId}
              question={op.question}
              size="sm"
              onOpen={close}
            />
          )}
          {reviewChat && (
            <Button
              type="button"
              size="sm"
              variant={op?.question || rerunOffer(op) ? "outline" : "default"}
              onClick={() => {
                close();
                onOpenChat(reviewChat, item.projectId, REVIEW_BUILD_HASH);
              }}
            >
              {gt`Review build`}
            </Button>
          )}
          {verifier && (
            <Link
              {...factoryLocation(environmentId, item.projectId, "board")}
              hash={`factory-${verifier}-verifier`}
              onClick={close}
              className="text-xs text-info underline"
            >
              {gt`Project setup`}
            </Link>
          )}
          {op?.execution === "merged" && op.deliveryKind === "local" && !op.deliveryUndone && (
            <p className="w-full text-xs text-muted-foreground">{gt`The files stay in your project. To undo the change, open chat and choose “Undo this change” in Review build.`}</p>
          )}
          <RestartBuild
            environmentId={environmentId}
            operation={op}
            refresh={refresh}
            size="sm"
            primary={!op?.question && !reviewChat && !rerunOffer(op)}
          />
          <RerunCheck environmentId={environmentId} operation={op} refresh={refresh} size="sm" />
          {actorId &&
            request &&
            op?.settlementRevision != null &&
            (op.intake === "pending" ||
              op.intake === "dispatched" ||
              op.intake === "settled" ||
              op.intake === "quarantined") && (
              <QueueAction
                key={JSON.stringify([
                  item.workItemId,
                  op.settlementRevision,
                  op.intake,
                  warnBeforeStop,
                ])}
                environmentId={environmentId}
                refresh={refresh}
                finished={finished}
                started={warnBeforeStop ? { pullRequest: op.prNumber != null } : null}
                stepsLeftAfterPr={op.stepsLeftAfterPr}
                change={{
                  workItemId: item.workItemId,
                  requestId: request,
                  expectedActorId: actorId,
                  projectId: item.projectId,
                  action: op.intake === "settled" ? "reopen" : "settle",
                  revision: op.settlementRevision,
                  ...(op.intake === "settled" ? {} : { expectedStarted: warnBeforeStop }),
                }}
              />
            )}
          {request && op?.runId ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                close();
                onInspect(request);
              }}
            >
              <WorkflowIcon />
              {gt`Inspect run`}
            </Button>
          ) : null}
          {chat ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                close();
                onOpenChat(chat);
              }}
            >
              <MessageSquareIcon />
              {gt`Open chat`}
            </Button>
          ) : null}

          {url ? (
            <a
              href={url.href}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-w-0 items-center gap-1 text-xs wrap-anywhere underline"
            >
              {gt`Open source`} · {url.host}
              <ArrowUpRightIcon className="size-3" />
            </a>
          ) : null}
          {!(request && op?.runId) && !chat && !url ? (
            <p className="text-xs text-muted-foreground">{gt`No active run is linked to this ticket.`}</p>
          ) : null}
        </div>
      </SheetPopup>
    </Sheet>
  );
}

export function OperationsBoard(props: OperationsBoardProps) {
  return (
    <ProjectBoard
      key={JSON.stringify([props.environmentId, props.projectId, props.actorId])}
      {...props}
    />
  );
}

function EmptyBoardRequest({
  environmentId,
  projectId,
  actorId,
  startRequestId,
}: Pick<OperationsBoardProps, "environmentId" | "projectId" | "actorId" | "startRequestId">) {
  const gt = useGT();
  const control = useEnvironmentQuery(
    factorySteeringEnvironment.control({ environmentId, input: {} }),
  );
  const roster = useEnvironmentQuery(
    actorId
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, readinessFor: actorId },
        })
      : null,
  );
  if (control.data?.mode === "freeze" || control.data?.mode === "drain")
    return (
      <span>
        {control.data.canLift
          ? gt`Choose “Resume” above before starting a new request.`
          : gt`Wait until Factory resumes before starting a new request.`}
      </span>
    );
  const setup = roster.data?.readiness;
  const current = !roster.error && setup?.actorId === actorId && setup?.projectId === projectId;
  const access = current ? setup.actions?.queueBuild : undefined;
  const missingOwner =
    current &&
    !roster.data?.members.some((m) => m.projectId === projectId && m.roles.includes("owner"));
  if (missingOwner && roster.data?.canBecomeOwner)
    return (
      <a
        href="#factory-confirm-owner"
        className="text-info underline"
      >{gt`Confirm ownership first.`}</a>
    );
  const requestAccess = current && startRequestId ? roster.data?.requestAccess : undefined;
  if (requestAccess?.steer === "role_required" || requestAccess?.approve === "role_required")
    return (
      <Link
        {...factoryLocation(environmentId, projectId, "team")}
        hash="factory-request-permissions"
        className="text-info underline"
      >
        {gt`Team`} → {gt`Role Policies`}
      </Link>
    );
  if (startRequestId && actorId && access === "allowed")
    return (
      <span className="group-has-[[data-setup-required]]/workspace:hidden">
        <StartFactoryRequestLink startRequestId={startRequestId} />
      </span>
    );
  if (!startRequestId || !actorId || access === "role_required")
    return (
      <span>
        {missingOwner
          ? gt`Ask a global operator to assign a project owner.`
          : startRequestId && actorId
            ? gt`You can draft a brief. Ask a project owner for permission to submit work.`
            : gt`Ask a project owner for intake access.`}{" "}
        <Link
          {...factoryLocation(environmentId, projectId, "team")}
          hash="factory-submit-access"
          className="text-info underline"
        >
          {gt`Team`}
        </Link>
      </span>
    );
  return (
    <span role="status">
      {access === "read_only"
        ? gt`This is a read-only connection. Ask the administrator for permission to operate.`
        : roster.isPending
          ? gt`Checking project access…`
          : gt`Permission check unavailable. Refresh or contact the server administrator.`}
    </span>
  );
}

// Opening the workspace can mount the Board several times. Share the in-flight
// read across those mounts, but never share a viewer's decisions with another actor.
const boardLabel = "environment-data:factory:operations-board";
const boardQueries = Atom.family((_actor: SteeringAuthorId) =>
  createWorkItemsQuery(boardLabel, {
    idleTtlMs: 1_000,
    staleTimeMs: 1_000,
  }),
);

function ProjectBoard({
  environmentId,
  projectId,
  actorId,
  startRequestId,
  projectNames,
  linked,
  notices,
  onInspect,
  onOpenChat,
}: OperationsBoardProps) {
  const gt = useGT();
  const [boardQuery] = useState(() =>
    actorId ? boardQueries(actorId) : createWorkItemsQuery(boardLabel),
  );
  const [inbox, setInbox] = useState(false);
  const roster = useRoster(environmentId, inbox ? null : projectId);
  const { name } = roster;
  const [mode, setMode] = useState<"board" | "list" | "steps" | "console">("board");
  const [searchText, setSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  // On a phone the filters fold away so the work is on screen first.
  const folded = filtersOpen ? "" : "max-sm:hidden";
  const [source, setSource] = useState("");
  const [severity, setSeverity] = useState("");
  const [focus, setFocus] = useState<BoardLane | "attention" | "decisions" | null>(null);
  function clearFilters() {
    setSearch("");
    setSource("");
    setSeverity("");
    setFocus(null);
  }
  const [selected, setSelected] = useState<string | null>(null);
  const [limit, setLimit] = useState(200);
  const history = inbox && focus !== "attention";
  const search = history ? searchText.slice(0, MAX_HISTORY_SEARCH_LENGTH) : searchText;
  const historySearch = useDebouncedValue(history ? search.trim() : "", 250);
  const query = useEnvironmentQuery(
    boardQuery({
      environmentId,
      input: {
        ...(inbox && actorId
          ? history
            ? { historyActorId: actorId, ...(historySearch ? { historySearch } : {}) }
            : { inboxActorId: actorId }
          : { projectId }),
        includeOperations: true,
        limit: PositiveInt.make(limit + 1),
      },
    }),
  );
  const tickets =
    query.data && !query.error ? projectTickets(query.data, inbox ? undefined : projectId) : [];
  const [toolsOpen, setToolsOpen] = useLocalStorage("factory.board.tools", false, Schema.Boolean);
  const toolsId = useId();
  const empty = query.isSuccess && !inbox && tickets.length === 0;
  const quiet =
    empty && !linked && !selected && !focus && !search && !source && !severity && mode === "board";
  const collapsed = quiet && !toolsOpen;
  const page = tickets.slice(0, limit);
  const sources = [
    ...new Set([...page.map(({ item }) => item.source), ...(source ? [source] : [])]),
  ].toSorted();
  const terms = search.toLocaleLowerCase().match(/\S+/g);
  const labels: Record<BoardLane, string> = {
    unknown: gt`Status unavailable`,
    queued: gt`Queued`,
    active: gt`In progress`,
    verifying: gt`Verifying`,
    review: gt`Review`,
    blocked: gt`Blocked`,
    done: gt`Done`,
  };
  const filtered = page.filter((ticket) => {
    const { item, operation: op } = ticket;
    if (severity && severity !== item.severity) return false;
    if (source && source !== item.source) return false;
    if (!terms) return true;
    const searchable = [
      labels[ticket.lane],
      statusText(ticket, gt, knownName(name)),
      attentionText(ticket, gt, knownName(name)),
      op?.blockedEscalationAtMs != null ? gt`Blocked command` : null,
      item.workflowRunId ?? budgetStarterId(ticket),
      op?.prNumber ? "#" + op.prNumber : null,
      op?.revertPrNumber ? "#" + op.revertPrNumber : null,
      item.name,
      item.redactedSummary,
      item.incidentKey,
      item.workItemId,
      item.projectId,
      projectNames?.get(item.projectId),
      item.source,
      item.severity,
      op?.requestId,
      op?.runId,
      op?.workflow,
      op?.approver,
      op?.assignee,
      op?.requester,
      name(op?.approver),
      name(op?.assignee),
      name(op?.requester),
      op?.currentNode,
      op?.head,
    ]
      .join(" ")
      .toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
  const attentionTickets = filtered.filter(needsAttention);
  const decisions = filtered.filter((ticket) => ticket.operation?.pendingApprovals);
  const groups = new Map<BoardLane, Ticket[]>();
  for (const ticket of filtered) {
    const group = groups.get(ticket.lane);
    if (group) group.push(ticket);
    else groups.set(ticket.lane, [ticket]);
  }
  const focused =
    focus === "attention"
      ? attentionTickets
      : focus === "decisions"
        ? decisions
        : focus
          ? (groups.get(focus) ?? [])
          : filtered;
  const visible = focused.toSorted(
    history
      ? (a, b) => lastUpdate(b) - lastUpdate(a)
      : inbox
        ? (a, b) => a.item.createdAtMs - b.item.createdAtMs
        : (a, b) =>
            severityOrder.indexOf(a.item.severity) - severityOrder.indexOf(b.item.severity) ||
            lastUpdate(b) - lastUpdate(a),
  );
  const selectedTicket = visible.find((ticket) => ticket.item.workItemId === selected);
  if (selected && !selectedTicket) setSelected(null);
  const spend = totalSpend(visible);
  const selectClass = "h-7 max-w-40 rounded-md border border-input bg-background px-2 text-xs";
  const list = mode === "list";
  const lanes = boardLanes.map((lane) => ({
    key: lane,
    label: labels[lane],
    color: dot[lane],
    rows: visible.filter((t) => t.lane === lane),
  }));
  const populated = lanes.filter(({ rows }) => rows.length > 0);
  const columns =
    mode === "steps"
      ? workflowColumns(visible, gt`Awaiting assignment`, gt`No current step`)
      : focus || !toolsOpen
        ? populated
        : lanes.filter(({ key, rows }) => key !== "unknown" || rows.length > 0);
  const renderTicket = (ticket: Ticket) => {
    const { item, operation: op, lane } = ticket;
    const owner = ownerText(ticket, gt, roster, actorId);
    const origin = inbox
      ? (projectNames?.get(item.projectId) ?? item.projectId)
      : sourceLabel(item.source);
    const priority = severityLabel(item.severity, gt);
    const priorityTag = priority && (
      <span className={`shrink-0 text-2xs font-medium ${severityStyle[item.severity]}`}>
        {priority}
      </span>
    );
    const prNumber = op?.rollback && op.execution === "merged" ? op.revertPrNumber : op?.prNumber;
    return (
      <button
        type="button"
        key={item.workItemId}
        onClick={() => setSelected(item.workItemId)}
        data-testid={`board-item-${item.workItemId}`}
        className={`group w-full cursor-pointer rounded-lg border border-border bg-card p-3 text-left text-xs shadow-xs transition-colors hover:border-ring/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${list ? "grid items-center gap-2 sm:grid-cols-[8rem_minmax(12rem,1fr)_10rem_7rem]" : "flex min-h-32 flex-col gap-2.5"}`}
      >
        {(origin || list) && (
          // The list keeps this column so its rows line up.
          <span className="flex w-full min-w-0 items-center justify-between gap-2 text-2xs empty:max-sm:hidden">
            {origin && <span className="truncate text-muted-foreground">{origin}</span>}
            {priorityTag}
          </span>
        )}
        <span className="flex w-full min-w-0 items-baseline justify-between gap-2">
          <span className="line-clamp-3 min-w-0 font-medium wrap-anywhere leading-5">
            {itemName(item)}
          </span>
          {!origin && !list && priorityTag}
        </span>
        <span className="flex w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-2xs text-muted-foreground">
          <span className="min-w-0 wrap-anywhere">
            <span
              className={`mr-1.5 inline-block size-1.5 rounded-full align-middle ${dot[lane]}`}
            />
            {statusText(ticket, gt, knownName(name))}
          </span>
          {restoredApproval(op) && <span>{gt`A new paid build is required.`}</span>}
          {(op?.pendingCharges ?? 0) > 0 && <span>{gt`Budget charge pending`}</span>}
          {prNumber ? (
            <span className="inline-flex items-center gap-1">
              <PullRequestGlyph.pullRequest className="size-3" />#{prNumber}
            </span>
          ) : null}
          {inbox ? (
            <InboxOwner
              ticket={ticket}
              environmentId={environmentId}
              actorId={actorId}
              className="w-full truncate"
            />
          ) : owner ? (
            <span className="w-full truncate">{owner}</span>
          ) : null}
          {op?.blockedEscalationAtMs != null && (
            <span className="w-full wrap-anywhere">
              {gt`Blocked command`} · {age(op.blockedEscalationAtMs, query.dataUpdatedAt, gt)}
            </span>
          )}
          {op?.stopEscalationAtMs != null && (
            <span className="w-full wrap-anywhere">
              {gt`Work restarted after Stop`} ·{" "}
              {age(op.stopEscalationAtMs, query.dataUpdatedAt, gt)}
            </span>
          )}
          {op?.holdSinceMs != null && (
            <span className="w-full wrap-anywhere">
              {gt`Hold`} · {age(op.holdSinceMs, query.dataUpdatedAt, gt)}
              {op.ownerEscalationDueAtMs != null && (
                <span className="block">
                  {gt`Owner escalation due`} ·{" "}
                  {new Date(op.ownerEscalationDueAtMs).toLocaleString()}
                </span>
              )}
            </span>
          )}
          {op?.pendingApprovals && op.approvalOpenedAtMs != null ? (
            <span className="w-full wrap-anywhere">
              {gt`Approval requested`} · {age(op.approvalOpenedAtMs, query.dataUpdatedAt, gt)}
            </span>
          ) : null}
        </span>
        <span
          className={`flex w-full items-center justify-between gap-1.5 text-2xs text-muted-foreground tabular-nums ${list ? "" : "mt-auto border-t border-border/60 pt-2"}`}
        >
          <span>{requestSpend(op, gt)}</span>
          <span>
            {age(
              inbox && !history ? item.createdAtMs : lastUpdate(ticket),
              query.dataUpdatedAt,
              gt,
            )}
          </span>
        </span>
      </button>
    );
  };
  const board = (
    <section
      data-testid="factory-operations"
      aria-label={gt`Project operations`}
      className={`flex min-h-0 min-w-0 flex-col gap-3 text-sm ${collapsed ? "" : "h-full flex-1"}`}
    >
      <FactoryControlStatus environmentId={environmentId} hideOpen={collapsed} />
      <div hidden={collapsed} className="flex flex-wrap items-center gap-2">
        {actorId && (
          <Button
            size="sm"
            variant={inbox ? "default" : "outline"}
            aria-pressed={inbox}
            onClick={() => {
              setInbox(!inbox);
              setSelected(null);
              setLimit(200);
              setFocus(inbox ? null : "attention");
              setMode(inbox ? "board" : "list");
            }}
          >{gt`All projects`}</Button>
        )}
        <Button
          type="button"
          size="sm"
          variant={focus === "attention" ? "default" : "outline"}
          aria-pressed={focus === "attention"}
          onClick={() => setFocus(focus === "attention" ? null : "attention")}
        >
          <CircleAlertIcon />
          {gt`Needs attention`}{" "}
          <span className="rounded bg-current/10 px-1.5 tabular-nums">
            {attentionTickets.length}
          </span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant={filtersOpen ? "default" : "outline"}
          className="sm:hidden"
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen(!filtersOpen)}
        >
          <SlidersHorizontalIcon />
          {gt`Filters`}
          {(search || source || severity || focus) && (
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
          )}
        </Button>
        <div className={`min-w-36 flex-1 sm:max-w-80 ${folded}`}>
          <Input
            type="search"
            size="compact"
            aria-label={gt`Search tickets`}
            placeholder={gt`Search tickets, people or runs`}
            maxLength={history ? MAX_HISTORY_SEARCH_LENGTH : undefined}
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
        </div>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Refresh board`}
          disabled={query.isPending}
          onClick={query.refresh}
        >
          <RefreshCwIcon className={query.isPending ? "animate-spin" : ""} />
        </Button>
      </div>
      <Button
        className="-ms-2 self-start"
        variant="ghost"
        size="xs"
        aria-expanded={toolsOpen}
        aria-controls={toolsId}
        onClick={() => setToolsOpen(!toolsOpen)}
      >
        {gt`Board tools`} <span aria-hidden="true">{toolsOpen ? "▾" : "▸"}</span>
        {!toolsOpen && (source || severity) && (
          <span>{[source, severity].filter(Boolean).join(" · ")}</span>
        )}
      </Button>
      <div id={toolsId} hidden={!toolsOpen} className="flex flex-wrap items-center gap-2">
        <select
          className={selectClass}
          aria-label={gt`Filter by source`}
          value={source}
          onChange={(e) => setSource(e.target.value)}
        >
          <option value="">{gt`All sources`}</option>
          {sources.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <select
          className={selectClass}
          aria-label={gt`Filter by severity`}
          value={severity}
          onChange={(e) => setSeverity(e.target.value)}
        >
          <option value="">{gt`All severities`}</option>
          {severityOrder.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        {!inbox && <VerifyHeadAction environmentId={environmentId} projectId={projectId} />}
        <div className="ml-auto flex flex-wrap gap-1 rounded-md bg-muted p-0.5">
          <Button
            type="button"
            size="sm"
            aria-pressed={mode === "board"}
            variant={mode === "board" ? "outline" : "ghost"}
            onClick={() => setMode("board")}
          >
            <Columns3Icon />
            <span className="max-sm:sr-only">{gt`Board`}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            aria-pressed={mode === "steps"}
            variant={mode === "steps" ? "outline" : "ghost"}
            onClick={() => setMode("steps")}
          >
            <WorkflowIcon />
            <span className="max-sm:sr-only">{gt`Workflow steps`}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            aria-pressed={list}
            variant={list ? "outline" : "ghost"}
            onClick={() => setMode("list")}
          >
            <ListIcon />
            <span className="max-sm:sr-only">{gt`List`}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            aria-pressed={mode === "console"}
            variant={mode === "console" ? "outline" : "ghost"}
            onClick={() => setMode("console")}
          >
            <SquareTerminalIcon />
            <span className="max-sm:sr-only">{gt`Console`}</span>
          </Button>
        </div>
      </div>
      {!query.error && query.data?.queueUnavailable ? (
        <QueueWarning problem={query.data.queueUnavailable} />
      ) : null}
      {query.error ? (
        <p role="alert" className="text-destructive">
          {query.error}
        </p>
      ) : query.data === null ? (
        <p role="status">{gt`Loading work items…`}</p>
      ) : (
        <>
          <div
            role="group"
            hidden={collapsed}
            aria-label={gt`Filter by status`}
            className={`flex flex-wrap items-center gap-1 ${folded}`}
          >
            <Button
              size="xs"
              variant={focus === null ? "default" : "outline"}
              aria-pressed={focus === null}
              onClick={() => setFocus(null)}
            >
              {gt`All`} {filtered.length}
            </Button>
            {boardLanes.map((lane) =>
              lane === "unknown" && !groups.has(lane) && focus !== lane ? null : (
                <Button
                  key={lane}
                  size="xs"
                  variant={focus === lane ? "default" : "outline"}
                  aria-pressed={focus === lane}
                  onClick={() => setFocus(focus === lane ? null : lane)}
                >
                  <span className={`size-2 rounded-full ${dot[lane]}`} />
                  {labels[lane]} {groups.get(lane)?.length ?? 0}
                </Button>
              ),
            )}
            <Button
              size="xs"
              variant={focus === "decisions" ? "default" : "outline"}
              aria-pressed={focus === "decisions"}
              onClick={() => setFocus(focus === "decisions" ? null : "decisions")}
            >
              {gt`Open decisions`} {openDecisionCount(decisions)}
            </Button>
            {(focus || search || source || severity) && (
              <Button size="xs" variant="link" onClick={clearFilters}>{gt`Clear filters`}</Button>
            )}
          </div>
          <div
            hidden={collapsed}
            className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"
          >
            <span role="status">{gt`Showing ${{ shown: visible.length }} of ${{ loaded: page.length }} loaded tickets`}</span>
            {inbox && <span>{history ? gt`Newest first` : gt`Oldest first`}</span>}
            {tickets.length > limit && (
              <span>{gt`Counts and spend cover loaded tickets only.`}</span>
            )}
            {spend !== null ? (
              <span>
                {spend.incomplete
                  ? gt`At least ${{ amount: requestCost.format(spend.amount) }} reported spend`
                  : gt`${{ amount: requestCost.format(spend.amount) }} reported spend`}
                {spend.estimated && gt` (includes estimates)`}
              </span>
            ) : null}
            {tickets.length > limit ? (
              <Button size="xs" type="button" variant="link" onClick={() => setLimit(limit + 200)}>
                {inbox ? gt`Load more` : gt`Load older tickets`}
              </Button>
            ) : null}
            {query.data.operations === undefined ? (
              <span role="status">{gt`This environment only reports intake data.`}</span>
            ) : null}
          </div>
          {visible.length > 0 && (
            <details className="group max-h-56 shrink-0 overflow-auto rounded-lg border px-3 text-xs">
              <summary className="cursor-pointer py-2 font-medium">{gt`Board digest`}</summary>
              <div className="mb-2 flex h-2 overflow-hidden rounded bg-muted" aria-hidden>
                {populated.map(({ key, color, rows }) => (
                  <span
                    key={key}
                    className={color}
                    style={{ width: (100 * rows.length) / visible.length + "%" }}
                  />
                ))}
              </div>
              <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1">
                {populated.map(({ key, color, label, rows }) => (
                  <span key={key}>
                    <span className={`inline-block size-2 rounded-full ${color}`} /> {label} ·{" "}
                    {rows.length}
                  </span>
                ))}
              </div>
              {visible.filter(needsAttention).map((t) => (
                <button
                  type="button"
                  className="flex w-full gap-3 border-t py-2 text-left hover:text-info"
                  key={t.item.workItemId}
                  onClick={() => setSelected(t.item.workItemId)}
                >
                  <span className="w-1/3 max-w-48 truncate text-muted-foreground">
                    {attentionText(t, gt, knownName(name))}
                  </span>
                  <span className="flex-1 truncate">
                    {inbox && (projectNames?.get(t.item.projectId) ?? t.item.projectId) + " · "}
                    {itemName(t.item)}
                  </span>
                  {inbox ? (
                    <InboxOwner
                      ticket={t}
                      environmentId={environmentId}
                      actorId={actorId}
                      className="max-w-40 truncate"
                    />
                  ) : (
                    <span className="max-w-40 truncate">{ownerText(t, gt, roster, actorId)}</span>
                  )}
                </button>
              ))}
            </details>
          )}
          {visible.length === 0 ? (
            <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-6 text-center">
              <InboxIcon className="size-7 text-muted-foreground" />
              {page.length === 0 ? (
                <>
                  <p className="font-medium">
                    {inbox && !history
                      ? gt`No open tickets in projects you can read.`
                      : quiet
                        ? gt`No requests yet`
                        : gt`No tickets yet`}
                  </p>
                  {!inbox && (
                    <div className="flex flex-wrap items-center justify-center gap-3 text-xs">
                      <EmptyBoardRequest
                        environmentId={environmentId}
                        projectId={projectId}
                        actorId={actorId}
                        startRequestId={startRequestId}
                      />
                      {quiet ? null : (
                        <Link
                          className="text-info underline"
                          {...factoryLocation(environmentId, projectId, "connections")}
                        >
                          {gt`Connections`}
                        </Link>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p>{gt`No tickets match these filters.`}</p>
                </>
              )}
            </div>
          ) : mode === "console" ? (
            <BoardConsole
              environmentId={environmentId}
              refresh={query.refresh}
              tickets={visible}
              describe={(t) => {
                const status = statusText(t, gt, knownName(name));
                const alert = attentionText(t, gt, knownName(name));
                return [
                  inbox && (projectNames?.get(t.item.projectId) ?? t.item.projectId),
                  alert !== status && alert,
                  status,
                ]
                  .filter(Boolean)
                  .join(" · ");
              }}
              open={(t) => setSelected(t.item.workItemId)}
            />
          ) : list ? (
            <div className="min-h-0 space-y-1.5 overflow-auto p-0.5">
              {visible.map(renderTicket)}
            </div>
          ) : (
            <div
              className={`grid min-h-0 flex-1 grid-flow-col gap-2.5 overflow-auto pb-2 max-sm:snap-x max-sm:snap-mandatory max-sm:auto-cols-[85%] ${columns.length === 1 ? "auto-cols-[minmax(0,36rem)]" : "auto-cols-[minmax(13.5rem,1fr)]"}`}
            >
              {columns.map(({ key: lane, label, color, rows }) => {
                return (
                  <section
                    key={lane}
                    data-testid={`board-lane-${lane}`}
                    aria-label={label}
                    // On a phone, empty lanes would push the work off screen.
                    className={`min-h-48 snap-start rounded-xl bg-muted/40 px-2 pb-2 ${rows.length === 0 ? "max-sm:hidden" : ""}`}
                  >
                    <div className="sticky top-0 z-10 mb-1 flex items-center gap-2 bg-background/90 px-1 py-2.5 backdrop-blur-sm">
                      <span className={`size-2 rounded-full ${color}`} />
                      <h3 className="break-all text-xs font-medium">{label}</h3>
                      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                        {rows.length}
                      </span>
                    </div>
                    <div className="space-y-2 px-0.5">{rows.map(renderTicket)}</div>
                  </section>
                );
              })}
            </div>
          )}
          {selectedTicket ? (
            <TicketPanel
              ticket={selectedTicket}
              now={query.dataUpdatedAt}
              environmentId={environmentId}
              actorId={actorId}
              refresh={query.refresh}
              close={() => setSelected(null)}
              onInspect={inbox ? (id) => onInspect(id, selectedTicket.item.projectId) : onInspect}
              onOpenChat={
                inbox
                  ? (id, _project, hash) => onOpenChat(id, selectedTicket.item.projectId, hash)
                  : onOpenChat
              }
            />
          ) : null}
        </>
      )}
    </section>
  );
  return (
    <>
      {notices}
      {board}
    </>
  );
}
