import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type FactoryNeedsYou,
  type FactoryNeedsYouRole,
  type FactoryProjectRole,
  type FactoryRequestId,
  type FactorySlaState,
  type ProjectId,
  type ProjectPrincipal,
} from "@t3tools/contracts";
import { InboxBadge, useInboxRows } from "./InboxBadge";
import {
  checkPauseText,
  slaLabel,
  waited,
  inboxTitle,
  inboxQueue,
  PAGE,
  type Row,
} from "@t3tools/shared/factoryInbox";
import { useGT } from "gt-react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { RerunCheck } from "../intake/RerunCheck";
import { mobileVerifierFix } from "../intake/MobileVerifierNotice";
import { memberDisplayName, memberName } from "../org/memberName";
import { AnswerButton, AnswerDeadline } from "../steering/BuilderQuestion";
import {
  budgetNextStep,
  failedRunNextStep,
  startFailureNextStep,
} from "../intake/WorkItemQueuePanel";
import { BUDGETS_HASH } from "../workspace/factoryLocation";
import { requestCost } from "../workspace/operationsModel";

type Translate = ReturnType<typeof useGT>;
export interface NeedsYouInboxProps {
  hideEmpty?: boolean;
  environmentId: EnvironmentId;
  principal: ProjectPrincipal;
  projectNames?: ReadonlyMap<ProjectId, string>;
  onInspect: (requestId: FactoryRequestId, projectId?: ProjectId) => void;
  onOpenChat: (requestId: FactoryRequestId, projectId?: ProjectId, hash?: string) => void;
}

const slaVariant = {
  overdue: "error",
  due_soon: "warning",
  on_track: "secondary",
  unknown: "outline",
} as const;

function roleLabel(role: FactoryNeedsYouRole | undefined, gt: Translate) {
  switch (role) {
    case "project_owner":
      return gt`Project owner`;
    case "operator":
      return gt`Operator`;
    case "server_administrator":
      return gt`Server administrator`;
    case "project_manager":
      return gt`Project manager`;
    case "approver":
      return gt`Approver`;
    case "assignee":
      return gt`Assignee`;
    case "requester":
      return gt`Requester`;
    case undefined:
      return gt`Unassigned`;
  }
}

function gateRoleLabel(role: FactoryProjectRole, gt: Translate) {
  switch (role) {
    case "pm":
      return gt`Project manager`;
    case "developer":
      return gt`Developer`;
    case "workflow_admin":
      return gt`Workflow admin`;
    case "operator":
      return gt`Operator`;
    case "gate_approver":
      return gt`Gate approver`;
    case "owner":
      return gt`Project owner`;
  }
}

function Owner({
  environmentId,
  projectId,
  needsYou: { owner: actorId, role, deciders, deciderRole },
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  needsYou: FactoryNeedsYou;
}) {
  const gt = useGT();
  const roster = useEnvironmentQuery(
    actorId || deciders
      ? factoryRolesEnvironment.listProjectMembers({ environmentId, input: { projectId } })
      : null,
  );
  const members = roster.error ? undefined : roster.data?.members;
  const waiting = (label: string) => (
    <span>
      {gt`Waiting on`} {label}
    </span>
  );
  const named = (id: string) => {
    const member = members?.find((m) => m.projectId === projectId && m.actorId === id);
    return member ? memberName(member, gt) : undefined;
  };
  // A gate waits on its role; only people still in the project's roster are named.
  if (deciders && deciderRole) {
    const eligible =
      members?.filter(
        (m) => m.projectId === projectId && m.actorId && deciders.includes(m.actorId),
      ) ?? [];
    const names = [...new Set(eligible.flatMap((m) => memberDisplayName(m) ?? []))];
    const count = eligible.length;
    if (count > 1 && names.length !== count) {
      return (
        <span>
          {deciderRole === "owner"
            ? gt`Any of ${{ count }} project owners`
            : gt`Any of ${{ count }} eligible reviewers`}
        </span>
      );
    }
    const label = gateRoleLabel(deciderRole, gt);
    return waiting(names.length ? `${label}: ${names.join(", ")}` : label);
  }
  return waiting(actorId ? (named(actorId) ?? actorId) : roleLabel(role, gt));
}

/** M5-1: everything across projects that waits on a person, longest wait first. */
export function NeedsYouInbox({
  hideEmpty,
  environmentId,
  principal,
  projectNames,
  onInspect,
  onOpenChat,
}: NeedsYouInboxProps) {
  const gt = useGT();
  const writable = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  // The server's rule for changing a spending limit.
  const canRaiseLimit = (projectId: ProjectId) =>
    writable &&
    (principal.globalOperator ||
      principal.rolesByProject[projectId]?.some((role) => role === "owner" || role === "operator"));
  const { query, rows, total } = useInboxRows(environmentId, principal);
  // Rows held for their owner's quiet hours still show; they just don't count as alerts yet.
  const isHeld = (row: Row) => row.needsYou.heldUntilMs !== undefined;
  const slaCount = (state: FactorySlaState) =>
    rows.filter((row) => !isHeld(row) && row.needsYou.sla.state === state).length;
  const held = rows.filter(isHeld).length;
  // Holds, decisions, budget and reconcile waits are read before quiet work, so only more than a page
  // of them leaves one out; other blocked builds are found only within the page the server read.
  const truncated = rows.length > PAGE;
  const pastPage = !truncated && total.partial;
  if (hideEmpty && query.data && !query.error && !pastPage && rows.length === 0) return null;
  return (
    <section data-testid="needs-you-inbox" className="space-y-2 rounded-xl border p-3 text-sm">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="inline-flex items-center gap-2 font-medium">
          {gt`Needs you`}
          <InboxBadge total={total} />
        </h2>
        {rows.length > 0 && (
          <span className="text-muted-foreground">
            {slaCount("overdue")} {gt`Overdue`} · {slaCount("due_soon")} {gt`Due soon`} ·{" "}
            {held > 0 && (
              <>
                {held} {gt`Held`} ·{" "}
              </>
            )}
            {gt`Oldest first`}
          </span>
        )}
      </header>
      {rows.some(
        ({ item, operation, needsYou }) =>
          needsYou.kind === "approval" && (operation?.requestId ?? item.requestId),
      ) && (
        <p className="text-xs text-muted-foreground">{gt`Open chat to review the build and approve it.`}</p>
      )}
      {truncated && (
        <p className="text-warning">{gt`More than 200 requests are waiting. Some are not listed.`}</p>
      )}
      {pastPage && (
        <p className="text-warning">
          {gt`More than 200 open requests. Blocked builds past the first 200 are not listed.`}
        </p>
      )}
      {query.error ? (
        <p className="text-muted-foreground">{gt`Status unavailable`}</p>
      ) : rows.length === 0 ? (
        query.data && !pastPage ? (
          <p className="text-muted-foreground">{gt`No open alerts.`}</p>
        ) : null
      ) : (
        <ul className="divide-y">
          {rows.map((row) => {
            const { item, operation: op, needsYou } = row;
            const requestId = op?.requestId ?? item.requestId;
            const title = inboxTitle(row, gt);
            const queue = inboxQueue(row, gt);
            const failed = needsYou.reason === "failed" ? op?.restartable : null;
            const raiseLimit =
              op?.chatId &&
              op.budgetHold === "max_cost_usd" &&
              op.budgetHoldScope !== "member" &&
              canRaiseLimit(item.projectId);
            return (
              <li
                key={item.workItemId}
                data-testid={`needs-you-${item.workItemId}`}
                className="grid gap-1 py-2 sm:grid-cols-[1fr_auto] sm:items-center"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={slaVariant[needsYou.sla.state]}>
                      {slaLabel(needsYou.sla.state, gt)}
                    </Badge>
                    {isHeld(row) && (
                      <Badge variant="outline">
                        {gt`Held`} · {gt`Quiet hours`}
                      </Badge>
                    )}
                    <span className="font-medium">{title}</span>
                    <span className="truncate text-muted-foreground">
                      {projectNames?.get(item.projectId) ?? item.projectId}
                    </span>
                  </div>
                  <p className="line-clamp-2 wrap-anywhere">{item.redactedSummary}</p>
                  {op?.question && (
                    <p>
                      <AnswerDeadline environmentId={environmentId} question={op.question} />
                    </p>
                  )}
                  {needsYou.kind === "budget" && op?.budgetHold && <p>{budgetNextStep(op, gt)}</p>}
                  {op?.checkPause?.waiting && (
                    <p className="whitespace-pre-line">
                      {checkPauseText(op.checkPause, gt).action}
                    </p>
                  )}
                  {op && failed === "run" && <p>{failedRunNextStep(op, gt)}</p>}
                  {op && failed === "start" && <p>{startFailureNextStep(op, gt)}</p>}
                  {op?.mobileVerifierPlatform && op.mobileVerifierHold && (
                    <p>{mobileVerifierFix(op.mobileVerifierPlatform, op.mobileVerifierHold, gt)}</p>
                  )}
                  <p className="flex flex-wrap gap-x-3 text-muted-foreground">
                    <span>
                      <Owner
                        environmentId={environmentId}
                        projectId={item.projectId}
                        needsYou={needsYou}
                      />
                    </span>
                    {waited(needsYou.sla.ageMs, gt) && (
                      <span>{waited(needsYou.sla.ageMs, gt)}</span>
                    )}
                    {queue && queue !== title && !op?.question && <span>{queue}</span>}
                    {op?.spendUsd != null && (
                      <span>
                        {gt`Request spend`} {requestCost.format(op.spendUsd)}
                      </span>
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {op?.prUrl && (
                    <a className="text-info" href={op.prUrl} target="_blank" rel="noreferrer">
                      {gt`Pull request`}
                    </a>
                  )}
                  {requestId && (
                    <>
                      {op?.question && (
                        <AnswerButton
                          environmentId={environmentId}
                          question={op.question}
                          size="compact"
                        />
                      )}
                      <RerunCheck
                        environmentId={environmentId}
                        operation={op}
                        refresh={query.refresh}
                      />
                      {raiseLimit && (
                        <Button
                          size="compact"
                          onClick={() => onOpenChat(requestId, item.projectId, BUDGETS_HASH)}
                        >
                          {gt`Budgets & Outcomes`}
                        </Button>
                      )}
                      {(!op?.feature || op.runId) && (
                        <Button
                          size="compact"
                          variant="outline"
                          onClick={() => onInspect(requestId, item.projectId)}
                        >
                          {gt`Inspect run`}
                        </Button>
                      )}
                      <Button
                        size="compact"
                        variant={
                          op?.question || raiseLimit || op?.checkPause?.canRerun
                            ? "outline"
                            : "default"
                        }
                        onClick={() => onOpenChat(requestId, item.projectId)}
                      >
                        {gt`Open chat`}
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
