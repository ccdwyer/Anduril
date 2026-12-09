import type {
  AffinityReassignmentReason,
  RequestPlacementView,
  SlotPoolKind,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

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
      return gt`preferred worker draining`;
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

/**
 * C1-2 / C1-8 PM UI: displays the request's assigned worker, strict pool kind
 * (`interactive` vs `headless`), affinity reassignment reason, and live scheduler queue waits
 * (e.g., `"Waiting for an iOS simulator. Both Mac slots are occupied."`).
 */
export function PlacementBadge(props: PlacementBadgeProps) {
  const gt = useGT();
  const { placement } = props;

  return (
    <section
      aria-label={gt`Worker placement`}
      data-testid="fleet-placement-badge"
      className="space-y-2 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Placement`}</span>
          {placement.activeWorkerId !== null ? (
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

          {placement.activePoolKind !== null ? (
            <span
              data-testid="placement-pool-kind"
              className={`rounded border px-1.5 py-0.5 font-mono text-2xs ${poolKindBadgeClass(placement.activePoolKind)}`}
            >
              {poolKindLabel(placement.activePoolKind, gt)}
            </span>
          ) : null}

          {placement.activeSlotId !== null ? (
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
            {gt`Affinity:`}{" "}
            <span className="font-mono text-foreground">{placement.preferredWorkerId}</span>
          </span>
        ) : null}
      </div>

      {placement.lastReassignmentReason !== null ? (
        <div
          data-testid="placement-reassignment-banner"
          className="rounded-md border border-info/35 bg-info/10 px-2.5 py-1.5 text-info"
        >
          <span className="font-semibold">
            {gt`Host move`}{" "}
            <span className="font-mono text-2xs">
              ({reassignmentReasonLabel(placement.lastReassignmentReason, gt)})
            </span>
            {": "}
          </span>
          <span>
            {placement.lastReassignmentMessage ??
              reassignmentReasonLabel(placement.lastReassignmentReason, gt)}
          </span>
        </div>
      ) : null}

      {placement.queueWait !== null ? (
        <div
          data-testid="placement-queue-wait"
          className="rounded-md border border-warning/40 bg-warning-surface px-2.5 py-1.5 text-warning-foreground"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span data-testid="placement-waiting-reason" className="font-medium">
              {placement.queueWait.waitingReason}
            </span>
            <span
              data-testid="placement-queue-occupancy"
              className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-2xs"
            >
              {placement.queueWait.requiredPool}{" "}
              {`${placement.queueWait.occupiedCount}/${placement.queueWait.totalMatchingSlots}`}
            </span>
          </div>
          {placement.queueWait.requiredCapabilities.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {placement.queueWait.requiredCapabilities.map((cap) => (
                <span
                  key={cap}
                  className="rounded border border-warning/35 bg-background/60 px-1 py-0.5 font-mono text-3xs"
                >
                  {cap}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
