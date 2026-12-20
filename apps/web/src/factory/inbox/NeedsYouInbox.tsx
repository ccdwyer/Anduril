import type {
  EnvironmentId,
  FactoryNeedsYou,
  FactoryNeedsYouRole,
  FactoryProjectRole,
  FactoryRequestId,
  FactorySlaState,
  ProjectId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import { FactoryNeedsYou as NeedsYouSchema, PositiveInt } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { mobileVerifierFix } from "../intake/MobileVerifierNotice";
import { deliveryStop, runProgress } from "../intake/WorkItemQueuePanel";
import { memberName } from "../org/memberName";
import { statusText } from "../workspace/OperationsBoard";
import { projectTickets, requestCost, type Ticket } from "../workspace/operationsModel";
import { factoryInboxEnvironment } from "./inboxRpc";

type Translate = ReturnType<typeof useGT>;
const PAGE = 200;
type Row = Ticket & { readonly needsYou: FactoryNeedsYou };

export interface NeedsYouInboxProps {
  hideEmpty?: boolean;
  environmentId: EnvironmentId;
  actorId: SteeringAuthorId;
  projectNames?: ReadonlyMap<ProjectId, string>;
  onInspect: (requestId: FactoryRequestId, projectId?: ProjectId) => void;
  onOpenChat: (requestId: FactoryRequestId, projectId?: ProjectId) => void;
}

// Intake adds `needsYou` to the operation; until then, or from an older server, there is none.
const isNeedsYou = Schema.is(NeedsYouSchema);
const needsYouOf = (op: Ticket["operation"]) => {
  const value: unknown = op ? (op as { readonly needsYou?: unknown }).needsYou : undefined;
  return isNeedsYou(value) ? value : null;
};

// Rows with a recorded start first, oldest first; the server orders them the same way.
const bySince = (a: Row, b: Row) =>
  (a.needsYou.sinceMs ?? Infinity) - (b.needsYou.sinceMs ?? Infinity) || 0;

const slaVariant = {
  overdue: "error",
  due_soon: "warning",
  on_track: "secondary",
  unknown: "outline",
} as const;

function slaLabel(state: FactorySlaState, gt: Translate) {
  switch (state) {
    case "overdue":
      return gt`Overdue`;
    case "due_soon":
      return gt`Due soon`;
    case "on_track":
      return gt`On track`;
    case "unknown":
      return gt`Unknown`;
  }
}

function kindLabel(row: Row, gt: Translate) {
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
      return gt`Budget hold`;
    case "status":
      return statusText(row, gt);
    case "charge":
      return gt`Budget charge pending`;
  }
}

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

function waited(ageMs: number | null, gt: Translate) {
  if (ageMs === null) return null;
  const minutes = Math.floor(ageMs / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return gt`${{ days }}d ago`;
  if (hours > 0) return gt`${{ hours }}h ago`;
  return minutes > 0 ? gt`${{ minutes }}m ago` : gt`Just now`;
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
  const named = (id: string) => {
    const member = members?.find((m) => m.projectId === projectId && m.actorId === id);
    return member ? memberName(member, gt) : undefined;
  };
  // A gate waits on its role; only people still in the project's roster are named.
  if (deciders && deciderRole) {
    const names = deciders.flatMap((id) => named(id) ?? []);
    const label = gateRoleLabel(deciderRole, gt);
    return <span>{names.length ? `${label}: ${names.join(", ")}` : label}</span>;
  }
  if (!actorId) return <span>{roleLabel(role, gt)}</span>;
  return <span>{named(actorId) ?? actorId}</span>;
}

/** M5-1: everything across projects that waits on a person, longest wait first. */
export function NeedsYouInbox({
  hideEmpty,
  environmentId,
  actorId,
  projectNames,
  onInspect,
  onOpenChat,
}: NeedsYouInboxProps) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    factoryInboxEnvironment.list({
      environmentId,
      input: { inboxActorId: actorId, includeOperations: true, limit: PositiveInt.make(PAGE + 1) },
    }),
  );
  const rows = (query.data && !query.error ? projectTickets(query.data, undefined) : [])
    .flatMap((ticket): Row[] => {
      const needsYou = needsYouOf(ticket.operation);
      return needsYou ? [{ ...ticket, needsYou }] : [];
    })
    .toSorted(bySince);
  // Rows held for their owner's quiet hours still show; they just don't count as alerts yet.
  const isHeld = (row: Row) => row.needsYou.heldUntilMs !== undefined;
  const count = (state: FactorySlaState) =>
    rows.filter((row) => !isHeld(row) && row.needsYou.sla.state === state).length;
  const held = rows.filter(isHeld).length;
  // Holds, decisions, budget and reconcile waits are read before quiet work, so only more than a page
  // of them leaves one out; other blocked builds are found only within the page the server read.
  const truncated = rows.length > PAGE;
  const pastPage = !truncated && (query.data?.workItems.length ?? 0) > PAGE;
  if (hideEmpty && query.data && !query.error && !pastPage && rows.length === 0) return null;
  return (
    <section data-testid="needs-you-inbox" className="space-y-2 rounded-xl border p-3 text-sm">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="font-medium">{gt`Needs you`}</h2>
        {rows.length > 0 && (
          <span className="text-muted-foreground">
            {count("overdue")} {gt`Overdue`} · {count("due_soon")} {gt`Due soon`} ·{" "}
            {held > 0 && (
              <>
                {held} {gt`Held`} ·{" "}
              </>
            )}
            {gt`Oldest first`}
          </span>
        )}
      </header>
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
            const title = kindLabel(row, gt);
            const queue =
              row.reason === "unknown"
                ? gt`Status unavailable`
                : (runProgress(row, gt) ?? deliveryStop(row, gt)?.label);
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
                  <p className="truncate">{item.redactedSummary}</p>
                  {op?.mobileVerifierPlatform && op.mobileVerifierHold && (
                    <p>{mobileVerifierFix(op.mobileVerifierPlatform, op.mobileVerifierHold, gt)}</p>
                  )}
                  <p className="flex flex-wrap gap-x-3 text-muted-foreground">
                    <span>
                      {gt`Waiting on`}{" "}
                      <Owner
                        environmentId={environmentId}
                        projectId={item.projectId}
                        needsYou={needsYou}
                      />
                    </span>
                    {waited(needsYou.sla.ageMs, gt) && (
                      <span>{waited(needsYou.sla.ageMs, gt)}</span>
                    )}
                    {queue && queue !== title && <span>{queue}</span>}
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
                      {(!op?.feature || op.runId) && (
                        <Button
                          size="compact"
                          variant="outline"
                          onClick={() => onInspect(requestId, item.projectId)}
                        >
                          {gt`Inspect run`}
                        </Button>
                      )}
                      <Button size="compact" onClick={() => onOpenChat(requestId, item.projectId)}>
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
