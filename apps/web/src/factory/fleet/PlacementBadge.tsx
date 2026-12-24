import type {
  AffinityReassignmentReason,
  RequestPlacementView,
  SlotPoolKind,
} from "@t3tools/contracts/factoryFleet";
import { T, useGT } from "gt-react";

type Translate = ReturnType<typeof useGT>;

export interface PlacementBadgeProps {
  readonly placement: RequestPlacementView;
}

function poolKindLabel(poolKind: SlotPoolKind, gt: Translate): string {
  return poolKind === "interactive" ? gt`interactive` : gt`headless`;
}

function poolKindBadgeClass(poolKind: SlotPoolKind): string {
  return poolKind === "interactive"
    ? "border-info/35 bg-info/12 text-info"
    : "border-border bg-muted text-muted-foreground";
}

function reassignmentReasonLabel(reason: AffinityReassignmentReason, gt: Translate): string {
  switch (reason) {
    case "preferred_worker_draining":
      return gt`preferred worker paused`;
    case "preferred_worker_revoked":
      return gt`preferred worker revoked`;
    case "preferred_worker_offline":
      return gt`preferred worker offline`;
    case "slot_occupied_timeout":
      return gt`slot occupied timeout`;
    case "capability_mismatch":
      return gt`capability mismatch`;
    case "lease_expired":
      return gt`lease expired`;
    case "operator_override":
      return gt`operator override`;
  }
}

export function PlacementBadge(props: PlacementBadgeProps) {
  const gt = useGT();
  const { placement } = props;
  const assigned = placement.activeWorkerId !== null;
  const previousPlacement = assigned ? undefined : placement.history.at(-1);
  const wait = placement.queueWait;
  const queuedAt = wait === null ? null : new Date(wait.enqueuedAtMs);

  return (
    <section
      aria-label={gt`Worker placement`}
      data-testid="fleet-placement-badge"
      className="min-w-0 space-y-2 [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Placement`}</span>
          {assigned ? (
            <span
              data-testid="placement-active-worker"
              className="rounded border border-success/35 bg-success/12 px-1.5 py-0.5 font-mono text-2xs text-success"
            >
              {placement.activeWorkerId}
            </span>
          ) : (
            <span
              data-testid="placement-unassigned"
              className="rounded border border-border bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground"
            >
              {gt`Unassigned`}
            </span>
          )}

          {assigned && placement.activePoolKind !== null ? (
            <span
              data-testid="placement-pool-kind"
              className={`rounded border px-1.5 py-0.5 font-mono text-2xs ${poolKindBadgeClass(placement.activePoolKind)}`}
            >
              {poolKindLabel(placement.activePoolKind, gt)}
            </span>
          ) : null}

          {assigned && placement.activeSlotId !== null ? (
            <span
              data-testid="placement-slot-id"
              className="font-mono text-2xs text-muted-foreground"
            >
              {placement.activeSlotId}
            </span>
          ) : null}
        </div>

        {placement.preferredWorkerId !== null ? (
          <span data-testid="placement-preferred-worker" className="text-2xs text-muted-foreground">
            {gt`Preferred worker`}{" "}
            <span className="font-mono text-foreground">{placement.preferredWorkerId}</span>
          </span>
        ) : null}
      </div>

      {previousPlacement ? (
        <p className="text-muted-foreground">
          <T>Previous worker</T> <span className="font-mono">{previousPlacement.workerId}</span>
        </p>
      ) : null}

      {placement.lastReassignmentReason !== null ? (
        <div
          data-testid="placement-reassignment-banner"
          className="rounded-md border border-info/35 bg-info/10 px-2.5 py-1.5 text-info"
        >
          <span className="font-semibold">
            <T>Last move</T>
          </span>
          {" · "}
          <span>
            {placement.lastReassignmentMessage ??
              reassignmentReasonLabel(placement.lastReassignmentReason, gt)}
          </span>
        </div>
      ) : null}

      {wait !== null ? (
        <div
          data-testid="placement-queue-wait"
          className="space-y-1.5 rounded-md border border-warning/40 bg-warning-surface px-2.5 py-2 text-warning-foreground"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <span className="font-semibold">
              <T>Queued</T>
            </span>
            {queuedAt !== null && Number.isFinite(queuedAt.getTime()) ? (
              <time className="text-2xs tabular-nums" dateTime={queuedAt.toISOString()}>
                {queuedAt.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
              </time>
            ) : null}
          </div>
          <p role="status" data-testid="placement-waiting-reason" className="font-medium">
            {wait.waitingReason}
          </p>
          <div className="flex flex-wrap items-center gap-1">
            <span
              data-testid="placement-queue-occupancy"
              className="rounded bg-background/70 px-1.5 py-0.5 text-2xs tabular-nums"
            >
              {poolKindLabel(wait.requiredPool, gt)}{" "}
              {wait.totalMatchingSlots === 0 ? (
                <T>· No matching slots</T>
              ) : (
                <>
                  {wait.occupiedCount}/{wait.totalMatchingSlots} <T>occupied at last check</T>
                </>
              )}
            </span>
            {Array.from(new Set(wait.requiredCapabilities)).map((cap) => (
              <span
                key={cap}
                className="rounded border border-warning/35 bg-background/60 px-1 py-0.5 font-mono text-2xs"
              >
                {cap}
              </span>
            ))}
          </div>
          <p>
            {wait.totalMatchingSlots === 0 ? (
              <T>
                Ask a fleet admin to check worker availability, project access and required
                capabilities.
              </T>
            ) : wait.occupiedCount === wait.totalMatchingSlots ? (
              <T>Wait for a slot to free up or ask a fleet admin to add capacity.</T>
            ) : (
              <T>
                Open slots may be reserved for earlier requests or a preferred worker. Check the
                queue before retrying.
              </T>
            )}
          </p>
        </div>
      ) : null}
    </section>
  );
}
