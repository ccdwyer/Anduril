import { Link, useLocation } from "@tanstack/react-router";
import {
  approvalWaitsForCheck,
  buildNoticeText,
  buildReadyText,
  checkApprovalWaitsText,
  checkDidNotRunLabel,
  checkPauseText,
  remoteOutcome,
  settledBuildText,
  requestProgressText,
  statusText,
  unprovenChangeText,
} from "@t3tools/shared/factoryInbox";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import { isChatReleaseDecisionId, type ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { isBuilderThread } from "@t3tools/client-runtime/state/thread-requests";
import * as Schema from "effect/Schema";
import { part, plural, useGT } from "gt-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import {
  canDecide,
  FactoryActivityPanel,
  useFactoryRequestActivity,
} from "./activity/FactoryActivityPanel";
import { requestProgress } from "@t3tools/shared/factoryBoardStatus";
import { FeatureTickets, TicketStop } from "./workspace/FeatureTickets";
import { BUDGETS_HASH, factoryLocation, REVIEW_BUILD_HASH } from "./workspace/factoryLocation";
import { projectTickets, sourceLink } from "./workspace/operationsModel";
import { factoryIntakeEnvironment } from "./intake/intakeRpc";
import { FactoryB2Slot } from "./b2/FactoryB2Slot";
import { FactoryC1Slot } from "./c1/FactoryC1Slot";
import { FactoryC2Slot } from "./c2/FactoryC2Slot";
import { RequestCollaboration } from "./collaboration/RequestCollaboration";
import { factoryDecisionEnvironment } from "./decisions/decisionRpc";
import { FactoryESlot } from "./e/FactoryESlot";
import { factoryExecutionEnvironment } from "./execution/executionRpc";
import { factoryRolesEnvironment } from "./fleet/fleetRpc";
import { FactoryFSlot } from "./f/FactoryFSlot";
import { FactoryIdeationSlot } from "./ideation/FactoryIdeationSlot";
import { FactoryLiveViewingSlot } from "./liveViewing/FactoryLiveViewingSlot";
import { AnswerAhead, BuilderQuestionStatus } from "./steering/BuilderQuestion";
import type { FactoryComposerConnection } from "./steering/FactoryComposerSlot";
import { ChatProjectSetup, FactoryEntry } from "./workspace/FactoryEntry";

interface Props {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  projectName: string;
  requestId: FactoryRequestId;
  activeThreadId: ThreadId;
  principal: ProjectPrincipal;
  composerConnection: FactoryComposerConnection | "checking" | null;
  planning: boolean;
  offline: boolean;
}

const REVIEW_BUTTON = '[data-testid="factory-review-build"]';
const PROGRESS_CARD = '[data-testid="factory-activity-panel"]';

export function RemoteChatNotice({
  environmentId,
  projectId,
  requestId,
  operation,
}: Pick<Props, "environmentId" | "projectId" | "requestId"> & {
  operation: Pick<FactoryWorkItemOperation, "buildNotice" | "dispatchHold" | "spendUsd">;
}) {
  const gt = useGT();
  const outcome = remoteOutcome(operation, gt);
  const text = outcome?.action ?? buildNoticeText(operation, gt);
  if (!text) return null;
  return (
    <span className="wrap-anywhere">
      {text}{" "}
      <Link
        {...(outcome?.settle
          ? factoryLocation(environmentId, projectId, "run", requestId)
          : factoryLocation(environmentId, projectId, "connections"))}
        className="text-info underline"
      >
        {outcome?.settle ? gt`Run detail` : gt`Connections`}
      </Link>
    </span>
  );
}

export function FactoryChatTools(props: Props) {
  const gt = useGT();
  const { environmentId, projectId, requestId, principal, composerConnection } = props;
  const scope = { environmentId, projectId, requestId };
  const id = useId();
  const [saved, save] = useLocalStorage("factory.chat.tools", false, Schema.Boolean);
  const [direct, setDirect] = useState<boolean>();
  const open = saved || direct === true;
  // What shows on its own while the other tools stay closed.
  const [view, setView] = useState<"progress" | "review">();
  // The New request page shows only setup steps and the request box until the request is queued.
  const planning = props.planning && !open && direct === undefined && !view;
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const writable = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const roles = principal.rolesByProject[projectId] ?? [];
  const owner = roles.includes("owner");
  const canPlan = owner || roles.includes("pm");
  // The server's rule for changing a spending limit.
  const canRaiseLimit =
    writable && (owner || roles.includes("operator") || principal.globalOperator);
  const activity = useFactoryRequestActivity({ environmentId, requestId, waitForBinding: true });
  const projection = activity.error ? null : activity.data?.projection;
  const snapshot =
    composerConnection && composerConnection !== "checking" ? composerConnection.snapshot : null;
  const work = !!projection?.cursor || !!snapshot?.active;
  const input = { environmentId, input: { requestId } };
  const runs = useEnvironmentQuery(work ? factoryExecutionEnvironment.getCorrelation(input) : null);
  const run = runs.error ? null : runs.data?.correlation;
  const status = run?.projectId === projectId && run.requestId === requestId ? run.status : null;
  const board = useEnvironmentQuery(
    principal.globalOperator || roles.length
      ? factoryIntakeEnvironment.listWorkItems({
          environmentId,
          input: { projectId, requestId, includeOperations: true, controlsFor: principal.actorId },
        })
      : null,
  );
  const tickets =
    board.data &&
    !board.error &&
    (!board.data.controls || board.data.controls.actorId === principal.actorId)
      ? projectTickets(board.data, projectId).filter(
          (t) => t.operation?.requestId === requestId && t.operation.intake !== "brief_changed",
        )
      : [];
  const ticket =
    tickets.find((t) => t.operation?.runId && t.operation.runId === run?.interpretedRunId) ??
    tickets[0];
  if (planning && ticket) setView("progress");
  const operation = ticket?.operation ?? null;
  const question = props.offline ? undefined : operation?.question;
  const current = requestProgress(operation, status ? run : null, runs.data?.localUndo?.completed);
  const progress = current === "rebuild" && !writable ? "blocked" : current;
  const checkPause = operation?.checkPause;
  const notice =
    ticket?.reason === "settled"
      ? settledBuildText(gt)
      : (buildNoticeText(operation, gt) ??
        (checkPause
          ? checkPauseText(checkPause, gt).label
          : operation?.checkNotRun
            ? checkDidNotRunLabel(gt)
            : null));
  const decisions = useEnvironmentQuery(
    work ? factoryDecisionEnvironment.listForRequest(input) : null,
  );
  const refreshConnection = useEffectEvent(() => {
    board.refresh();
    if (work) {
      runs.refresh();
      decisions.refresh();
    }
  });
  const disconnected = useRef(props.offline);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A server restart can end a turn without sending the last activity event.
  useEffect(() => {
    if (disconnected.current && !props.offline) refreshConnection();
    disconnected.current = props.offline;
  }, [props.offline]);
  const mismatch =
    !props.offline &&
    status &&
    operation?.runId &&
    run?.interpretedRunId &&
    operation.runId !== run.interpretedRunId
      ? JSON.stringify([environmentId, projectId, requestId, operation.runId, run.interpretedRunId])
      : null;
  const [expired, setExpired] = useState<string | null>(null);
  if (expired && expired !== mismatch) setExpired(null);
  const refreshRuns = () => {
    board.refresh();
    runs.refresh();
  };
  const retrySync = useEffectEvent(refreshRuns);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The replacement may still be pending on the first read, with no further activity event.
  useEffect(() => {
    if (!mismatch) return;
    retrySync();
    const retries = [750, 2000, 4000].map((delay) => window.setTimeout(retrySync, delay));
    const timeout = window.setTimeout(() => setExpired(mismatch), 5500);
    return () => {
      window.clearTimeout(timeout);
      retries.forEach((timer) => window.clearTimeout(timer));
    };
  }, [mismatch]);
  const pending = decisions.error
    ? []
    : (decisions.data?.decisions.filter(
        (d) =>
          d.state === "open" &&
          d.project === projectId &&
          d.requestId === requestId &&
          !approvalWaitsForCheck(!!checkPause, d) &&
          ((!d.build && !isChatReleaseDecisionId(d.decisionId)) ||
            (progress === "approval" &&
              operation?.pendingApprovals &&
              d.headRevision === operation.head)),
      ) ?? []);
  const access = useEnvironmentQuery(
    pending.length
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, readinessFor: principal.actorId },
        })
      : null,
  );
  const setup = access.error ? null : access.data?.readiness;
  const approve =
    setup?.projectId === projectId &&
    setup.actorId === principal.actorId &&
    (access.data?.requestAccess?.approve ?? setup.actions?.deliverPr) === "allowed";
  const mine = pending.filter(
    (d) =>
      writable &&
      ((!d.build && !isChatReleaseDecisionId(d.decisionId)) || approve) &&
      canDecide(principal, d),
  );
  // Only a checked build that waits for this person, not one routed to somebody else.
  const decidable =
    progress === "approval" &&
    operation?.verification === "verified" &&
    mine.some((d) => !!d.build && (d.owner.startsWith("role:") || d.owner === principal.actorId));
  const blocked = Object.values(projection?.blocked ?? {});
  const waiting = progress ? [] : Object.values(projection?.needsYou ?? {});
  const sameRun = !operation || (!!operation.runId && operation.runId === run?.interpretedRunId);
  const limit = sameRun && status === "budget_exceeded";
  const stopped =
    progress === "blocked" ||
    progress === "startFailed" ||
    progress === "rebuild" ||
    limit ||
    progress === "stopped" ||
    (sameRun && (status === "failed" || status === "cancelled" || status === "timed_out")) ||
    blocked.length > 0 ||
    !!snapshot?.stopHolds.some((h) => h.state !== "released") ||
    !!snapshot?.failedStops.length;
  const checking =
    progress === "checking" ||
    status === "verifying" ||
    status === "checking" ||
    Object.values(projection?.openWaits ?? {}).some(
      (wait) => wait.waitClass === "test_run" || wait.waitClass === "lint",
    );
  const running =
    checking ||
    !!snapshot?.active ||
    !!Object.keys(projection?.activeTurns ?? {}).length ||
    progress === "building" ||
    (!progress && status === "running");
  // The progress card says it all while nothing waits for this person.
  const quiet =
    !stopped &&
    !mine.length &&
    (running || (progress === "queued" && !operation?.queueWait)) &&
    !mismatch;
  const target = snapshot?.targets.find((t) => t.role === "child") ?? snapshot?.targets[0];
  const show = (selector?: string, focusReceipt = false) => {
    if (selector === REVIEW_BUTTON) setView("review");
    else if (selector === PROGRESS_CARD) setView("progress");
    else setDirect(true);
    requestAnimationFrame(() => {
      const root = panel.current;
      if (!root) return;
      const element = (selector && root.querySelector<HTMLElement>(selector)) || toggle.current;
      if (!element) return;
      if (element === toggle.current) {
        element.focus();
        return;
      }
      const details = element.closest("details");
      if (details) details.open = true;
      if (element.getAttribute("aria-expanded") === "false") element.click();
      if (selector === '[data-testid="factory-org-toggle-panels"]') {
        requestAnimationFrame(() =>
          root.querySelector<HTMLButtonElement>('[data-testid="org-tab-budgets"]')?.click(),
        );
      }
      if (element.tabIndex < 0 && !element.hasAttribute("tabindex")) element.tabIndex = -1;
      element.focus({ preventScroll: true });
      if (focusReceipt) {
        requestAnimationFrame(() => {
          const receipt = root.querySelector<HTMLElement>('[data-testid="approved-work-receipt"]');
          (receipt ?? element).scrollIntoView({ block: receipt ? "center" : "start" });
        });
      } else element.scrollIntoView({ block: "nearest" });
    });
  };
  const hash = useLocation({ select: (location) => location.hash });
  const openLinked = useEffectEvent((target: string) => {
    if (target === REVIEW_BUILD_HASH) show(REVIEW_BUTTON);
    if (target === BUDGETS_HASH) show('[data-testid="factory-org-toggle-panels"]');
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A Board link names the panel to open; the panels exist only after this mounts.
  useEffect(() => {
    const frame = requestAnimationFrame(() => openLinked(hash));
    return () => cancelAnimationFrame(frame);
  }, [hash]);
  const retryLink =
    operation?.restartable === "run" && writable ? (
      <button
        type="button"
        className="mr-2 text-info underline"
        onClick={() => show('[data-testid="factory-ideation-toggle"]', true)}
      >
        {gt`View retry options`}
      </button>
    ) : null;
  const summary = (step?: { id: string; label: string; responsible?: string | undefined }) => {
    const count =
      Number(stopped) + mine.length + Number(running && !stopped && !progress) + Number(!!step);
    const more = count - 1;
    const action = (label: string, selector?: string) => (
      <button
        type="button"
        className="text-left text-info underline wrap-anywhere"
        onClick={() => show(selector)}
      >
        {label}
      </button>
    );
    const review = action(gt`Review build`, REVIEW_BUTTON);
    const resolution = () => {
      const pr = ticket?.reason.startsWith("pr") && sourceLink(operation?.prUrl ?? null);
      if (pr)
        return (
          <a
            className="text-info underline"
            href={pr.href}
            target="_blank"
            rel="noreferrer"
          >{gt`Pull request`}</a>
        );
      if (checkPause?.waiting)
        return action(
          checkPause.canRerun && writable ? gt`See how to fix it` : gt`View progress`,
          '[data-testid="approved-work-receipt"]',
        );
      if (ticket?.reason === "paused" && operation?.workerPaused && !operation.controlHold)
        return (
          <Link
            {...factoryLocation(environmentId, projectId, "connections")}
            className="text-info underline"
          >{gt`Connections`}</Link>
        );
      if (ticket?.reason === "budget" && canRaiseLimit)
        return action(gt`Budgets & Outcomes`, '[data-testid="factory-org-toggle-panels"]');
      const verifier = operation?.mobileVerifierHold
        ? operation.mobileVerifierPlatform
        : operation?.webVerifierHold
          ? "web"
          : null;
      const hash =
        ticket?.reason === "repository"
          ? "factory-repository"
          : ticket?.reason === "verification" && verifier
            ? `factory-${verifier}-verifier`
            : undefined;
      if (hash)
        return (
          <Link
            {...factoryLocation(environmentId, projectId)}
            hash={hash}
            className="text-info underline"
          >{gt`Project setup`}</Link>
        );
      if (
        ticket?.reason === "verificationFailed" ||
        ticket?.reason === "verification" ||
        ticket?.reason === "stale"
      )
        return review;
      return (
        <Link
          {...factoryLocation(environmentId, projectId, "board", requestId)}
          className="text-info underline"
        >{gt`Factory board`}</Link>
      );
    };
    const problem = limit ? gt`Budget exceeded` : (blocked[0] ?? gt`Build stopped`);
    const progressText = requestProgressText(progress, gt, operation?.feature);
    const next = props.offline ? (
      gt`You are offline`
    ) : ticket?.reason === "settled" ? (
      <>
        {notice}{" "}
        <Link
          {...factoryLocation(environmentId, projectId, "board", requestId)}
          className="text-info underline"
        >{gt`Factory board`}</Link>
      </>
    ) : activity.error ? (
      gt`Live updates unavailable`
    ) : notice &&
      (operation?.waitingForBuilder ||
        operation?.buildNotice === "remote_unknown" ||
        operation?.buildNotice?.[0] === "remote_check") &&
      !mismatch ? (
      <RemoteChatNotice {...scope} operation={operation} />
    ) : progress === "unconfirmed" ? (
      <>
        {gt`Remote outcome unconfirmed`} · {review}
      </>
    ) : progress === "stopped" ? (
      <>
        {notice ?? gt`Build stopped`} · {retryLink ?? review}
      </>
    ) : progress === "blocked" && ticket ? (
      <>
        {statusText(ticket, gt)} · {resolution()}
      </>
    ) : progress === "syncing" && expired ? (
      <>
        {gt`Status unavailable`} ·{" "}
        <button
          type="button"
          className="text-info underline"
          onClick={refreshRuns}
        >{gt`Refresh`}</button>
      </>
    ) : progress === "resuming" && operation?.feature && writable ? (
      <span className="inline-flex flex-wrap items-center gap-2">
        {progressText}
        {operation.feature.tickets.map(
          (ticket) =>
            ticket.restartAttemptId && (
              <TicketStop
                key={ticket.id}
                ticket={ticket}
                environmentId={environmentId}
                refresh={board.refresh}
              />
            ),
        )}
      </span>
    ) : notice && progress === "checking" ? (
      notice
    ) : progressText ? (
      progressText
    ) : progress === "merged" ? (
      gt`Merged`
    ) : progress === "pullRequest" ? (
      gt`Pull request open`
    ) : progress === "queued" ? (
      ticket?.operation?.queueWait ? (
        <span className="wrap-anywhere">
          {statusText(ticket, gt)}
          <AnswerAhead environmentId={environmentId} wait={ticket.operation.queueWait} />
        </span>
      ) : (
        gt`Queued`
      )
    ) : progress === "checking" ? (
      ticket ? (
        statusText(ticket, gt)
      ) : (
        gt`Checking build`
      )
    ) : progress === "rebuild" ? (
      action(gt`Rebuild ticket`, '[data-testid="factory-rebuild-ticket"]')
    ) : progress === "startFailed" ? (
      <>
        {notice ?? gt`Failed to start`} ·{" "}
        {action(gt`View progress`, '[data-testid="approved-work-receipt"]')}
      </>
    ) : stopped && writable && (owner || (!limit && roles.includes("pm"))) ? (
      <>
        {problem} ·{" "}
        {limit
          ? action(gt`Budgets & Outcomes`, '[data-testid="factory-org-toggle-panels"]')
          : review}
      </>
    ) : mine.length ? (
      <>
        {mine[0] && (mine[0].build || isChatReleaseDecisionId(mine[0].decisionId))
          ? gt`A build is ready`
          : mine[0]?.title}{" "}
        · {review}
      </>
    ) : stopped ? (
      <>
        {problem} · {gt`Project owner`}
      </>
    ) : pending.length ? (
      <>{gt`Waiting on the assigned approver: ${{ detail: pending[0]?.title ?? "" }}`}</>
    ) : waiting.length ? (
      <>
        {waiting[0]} {action(gt`View progress`)}
      </>
    ) : progress === "waiting" ? (
      gt`Waiting for review`
    ) : running ? (
      <>
        {checking ? gt`Checking` : gt`Building`}
        {target?.role === "child" && !isBuilderThread(target.threadId) && (
          <> · {target.label}</>
        )} ·{" "}
        {action(gt`View progress`, PROGRESS_CARD)}
      </>
    ) : step ? (
      !step.id ? (
        step.label
      ) : step.responsible || !writable ? (
        <>
          {step.label} · {step.responsible ?? gt`Project owner`}
        </>
      ) : (
        <>
          {gt`Project setup`} · {action(gt`Next: ${{ step: step.label }}`, "#" + step.id)}
        </>
      )
    ) : canPlan && writable ? (
      <>
        {gt`Ready to build`} ·{" "}
        {action(gt`Plan a change`, '[data-testid="factory-ideation-toggle"]')}
      </>
    ) : (
      gt`Ask a project owner for intake access.`
    );
    return (
      <span className="min-w-0 wrap-anywhere" role="status">
        {next}
        {more > 0 && (
          <>
            {" "}
            ·{" "}
            {action(
              gt`${plural(
                { more },
                {
                  one: part`${{ more }} more`,
                  other: part`${{ more }} more`,
                },
              )}`,
            )}
          </>
        )}
      </span>
    );
  };
  const reviewing = view === "review";
  const showsProgress =
    open ||
    view === "progress" ||
    (reviewing && (quiet || progress === "stopped" || progress === "rebuild"));
  const showsReview = open || reviewing || (view === "progress" && decidable);
  const tools = (
    <button
      type="button"
      ref={toggle}
      aria-controls={view ? id : `${id}-build ${id}`}
      aria-expanded={open}
      className="text-left font-medium text-muted-foreground hover:text-foreground"
      onClick={() => {
        setDirect(ticket ? false : undefined);
        if (open && view === "progress") setView(undefined);
        save(!open);
        requestAnimationFrame(() => toggle.current?.focus());
      }}
    >
      {gt`More factory tools`} <span aria-hidden="true">{open ? "▴" : "▾"}</span>
    </button>
  );
  return (
    <div className="min-w-0 text-xs" ref={panel}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-1">
        {question ? (
          <BuilderQuestionStatus
            environmentId={environmentId}
            question={question}
            viewedThreadId={props.activeThreadId}
          />
        ) : (
          !open &&
          !planning &&
          !reviewing &&
          !(view === "progress" && (quiet || decidable)) &&
          (canPlan ? (
            <ChatProjectSetup
              environmentId={environmentId}
              projectId={projectId}
              actorId={principal.actorId}
              compact={summary}
            />
          ) : (
            summary()
          ))
        )}
        {!view && tools}
      </div>
      <div id={`${id}-build`} hidden={!open && !view} className="space-y-2 pb-2">
        <div hidden={!showsProgress} className="space-y-2">
          <FactoryActivityPanel
            notice={
              notice ??
              (ticket?.reason === "verificationFailed" && progress === "blocked"
                ? statusText(ticket, gt)
                : decidable && operation?.unprovenChange
                  ? unprovenChangeText(operation.unprovenChange, gt) +
                    " " +
                    buildReadyText(operation, gt)
                  : decidable
                    ? gt`Your change is built and passed its checks. Try it, then approve it or send it back.`
                    : null)
            }
            progress={progress}
            environmentId={environmentId}
            requestId={requestId}
            waitForBinding
          />
          {progress === "stopped" &&
            operation?.buildNotice !== "remote_unknown" &&
            (retryLink ?? <p>{gt`Check the failed step and its evidence before retrying.`}</p>)}
          {progress === "rebuild" && operation && writable && (
            <details className="w-full">
              <summary
                className="cursor-pointer text-info underline"
                data-testid="factory-rebuild-ticket"
              >{gt`Rebuild ticket`}</summary>
              <FeatureTickets
                key={operation.workItemId}
                operation={operation}
                environmentId={environmentId}
                refresh={board.refresh}
              />
            </details>
          )}
          {checkPause?.approvalWaiting && <p>{checkApprovalWaitsText(gt)}</p>}
        </div>
        <div hidden={!showsReview} className="space-y-2">
          <FactoryB2Slot
            waitsForCheck={!!checkPause}
            decidable={decidable}
            request={ticket?.item.redactedSummary}
            buttonOnly={!open}
            onReviewToggle={(reviewOpen) => {
              setView(reviewOpen ? "review" : undefined);
              if (!reviewOpen && !open) requestAnimationFrame(() => toggle.current?.focus());
            }}
            notice={notice}
            progress={progress}
            offline={props.offline}
            expectedRunId={operation?.runId}
            refreshProgress={board.refresh}
            {...scope}
            activeThreadId={props.activeThreadId}
            composerConnection={composerConnection}
          />
        </div>
      </div>
      {view && <div className="py-1">{tools}</div>}
      <div id={id} hidden={!open && !planning} className="space-y-2 pb-2">
        <FactoryEntry {...scope} />
        <FactoryIdeationSlot {...scope} />
        <div hidden={!open} className="space-y-2">
          <FactoryC2Slot {...scope} />
          <FactoryC1Slot {...scope} />
          <div className="space-y-2 border-t pt-2">
            <h3 className="font-medium">{gt`Team and settings`}</h3>
            <RequestCollaboration {...scope} expectedActorId={principal.actorId} />
            <FactoryLiveViewingSlot {...scope} />
            <FactoryESlot
              environmentId={environmentId}
              projectId={projectId}
              requestId={requestId}
              projectName={props.projectName}
            />
            <FactoryFSlot environmentId={environmentId} projectId={projectId} />
          </div>
        </div>
      </div>
    </div>
  );
}
