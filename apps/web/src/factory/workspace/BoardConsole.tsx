import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { restartIntakeWorkItem } from "../intake/intakeRpc";
import { ticketBuildRenderer } from "../preview/TryBuild";
import { FeatureTickets } from "./FeatureTickets";
import { useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { admissionGuidance } from "../intake/WorkItemQueuePanel";
import {
  hasEscalation,
  itemName,
  itemText,
  lastUpdate,
  needsAttention,
  type Ticket,
} from "./operationsModel";

export function HoldNotice({ operation }: { operation: Ticket["operation"] }) {
  const gt = useGT();
  if (!operation || !hasEscalation(operation)) return null;
  return (
    <p className="text-xs text-warning-foreground">
      {operation.blockedEscalationAtMs != null && (
        <span className="block">{gt`Blocked command escalated at ${{ time: new Date(operation.blockedEscalationAtMs).toLocaleString() }}. Review it in chat.`}</span>
      )}
      {operation.stopEscalationAtMs != null && (
        <span className="block">{gt`Work restarted after a Stop. Escalated at ${{ time: new Date(operation.stopEscalationAtMs).toLocaleString() }}. Check the step in chat.`}</span>
      )}
      {operation.holdSinceMs != null &&
        gt`Hold escalated to you. Review the request in chat. Held since ${{ time: new Date(operation.holdSinceMs).toLocaleString() }}.`}
      {operation.ownerEscalationDueAtMs != null && (
        <span className="block">
          {gt`Owner escalation due`} · {new Date(operation.ownerEscalationDueAtMs).toLocaleString()}
        </span>
      )}
    </p>
  );
}

export function BoardConsole({
  tickets,
  environmentId,
  refresh,
  restart,
  describe,
  open,
}: {
  tickets: Ticket[];
  environmentId?: EnvironmentId;
  refresh?: () => void;
  restart?: typeof restartIntakeWorkItem;
  describe: (ticket: Ticket) => string;
  open: (ticket: Ticket) => void;
}) {
  const gt = useGT();
  const ranked = tickets.toSorted((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)));
  const ids = ranked.map((t) => t.item.workItemId);
  const [pinned, setPinned] = useState(ids);
  const [cursor, setCursor] = useState(ids[0]);
  const byId = new Map(tickets.map((t) => [t.item.workItemId, t]));
  const known = new Set(pinned);
  const order = [...pinned.filter((id) => byId.has(id)), ...ids.filter((id) => !known.has(id))];
  if (order.length !== pinned.length || order.some((id, i) => id !== pinned[i])) setPinned(order);
  const changed = order.some((id, i) => id !== ids[i]);
  const index = cursor ? Math.max(0, order.indexOf(cursor)) : 0;
  if (cursor !== order[index]) setCursor(order[index]);
  const current = byId.get(order[index]!);
  if (!current) return null;
  const op = current.operation;
  return (
    <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-[minmax(15rem,2fr)_3fr]">
      <section className="flex min-h-0 min-w-0 flex-col gap-2">
        <header className="flex items-center justify-between gap-2 text-xs">
          <span>{changed ? gt`Priority changed` : gt`Priority queue`}</span>
          <Button
            size="compact"
            variant="outline"
            disabled={!changed}
            onClick={() => setPinned(ids)}
          >{gt`Re-sort`}</Button>
        </header>
        <div
          className="min-h-0 space-y-1 overflow-auto"
          role="listbox"
          aria-label={gt`Triage queue`}
          onKeyDown={(event) => {
            if (event.metaKey || event.altKey || event.ctrlKey) return;
            const key = event.key;
            if (key === "Enter") {
              event.preventDefault();
              open(current);
              return;
            }
            const next =
              key === "Home"
                ? 0
                : key === "End"
                  ? order.length - 1
                  : key === "ArrowDown"
                    ? index + 1
                    : key === "ArrowUp"
                      ? index - 1
                      : null;
            if (next === null) return;
            event.preventDefault();
            if (order[next])
              event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')[next]?.focus();
          }}
        >
          {order.map((id, i) => {
            const row = byId.get(id)!;
            return (
              <button
                key={id}
                type="button"
                role="option"
                aria-selected={i === index}
                tabIndex={i === index ? 0 : -1}
                onFocus={() => setCursor(id)}
                onClick={() => setCursor(id)}
                className="block w-full rounded-lg border border-transparent p-2 text-left text-xs hover:bg-muted aria-selected:border-info/50 aria-selected:bg-info/10"
              >
                <span className="flex justify-between gap-2 text-2xs text-muted-foreground">
                  <span className="truncate">{describe(row)}</span>
                  <span>{row.item.severity}</span>
                </span>
                <span className="block truncate font-medium">{itemName(row.item)}</span>
              </button>
            );
          })}
        </div>
      </section>
      <article
        aria-live="polite"
        className="min-w-0 space-y-4 overflow-auto rounded-xl border p-5 text-xs"
      >
        <div className="flex flex-wrap justify-between gap-2 text-muted-foreground">
          <span>
            {current.item.source} · {current.item.severity}
          </span>
          <span>{new Date(lastUpdate(current)).toLocaleString()}</span>
        </div>
        <h3 className="text-base font-semibold wrap-anywhere">{describe(current)}</h3>
        <p className="font-medium wrap-anywhere">{itemName(current.item)}</p>
        {itemText(current.item) && (
          <p className="whitespace-pre-wrap wrap-anywhere">{itemText(current.item)}</p>
        )}
        <p className="wrap-anywhere">
          {gt`Ticket`} · {current.item.workItemId}
        </p>
        {op?.feature && (
          <FeatureTickets
            key={op.feature.id + ":" + op.feature.generation}
            operation={op}
            renderBuild={ticketBuildRenderer(environmentId)}
            environmentId={environmentId}
            refresh={refresh}
            restart={restart}
          />
        )}
        {current.reason === "unknown" ? (
          <p role="status">
            {gt`Refresh the board. If status stays unavailable, give the ticket ID to a project operator.`}
          </p>
        ) : current.reason === "stale" ? (
          <p role="status">
            {gt`Find the latest request revision and check its build before reviewing.`}
          </p>
        ) : current.reason === "waiting" ? (
          <p role="status">
            {gt`No decision is listed for you. Ask a project owner to check who can review this run.`}
          </p>
        ) : null}
        <HoldNotice operation={op} />
        {(op?.stoppedStartAction ||
          op?.repositoryHold ||
          op?.webVerifierHold ||
          op?.mobileVerifierHold ||
          op?.budgetHold) && <p role="status">{admissionGuidance(op, gt)}</p>}
        {(op?.pendingCharges ?? 0) > 0 && (
          <p role="status">{gt`A budget charge is pending. Ask a project operator to check the dispatch before retrying.`}</p>
        )}
        {op?.approver ? (
          <p>
            {gt`Waiting on`} · {op.approver}
          </p>
        ) : null}
        {op?.assignee ? (
          <p className="wrap-anywhere">
            {gt`Assigned to`} · {op.assignee}
          </p>
        ) : null}
        <p className="wrap-anywhere text-muted-foreground">
          {[op?.workflow, op?.currentNode, !op?.assignee && op?.requester]
            .filter(Boolean)
            .join(" / ")}
        </p>
        <Button size="sm" onClick={() => open(current)}>{gt`Ticket details`}</Button>
      </article>
    </div>
  );
}
