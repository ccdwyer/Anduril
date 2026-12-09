import type {
  CheckpointManifest,
  FactoryFleetGetSchedulerStateResult,
  LeaseRecord,
  WorkerDescriptor,
  WorkerIsolationMode,
  WorkerStatus,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

type Translate = ReturnType<typeof useGT>;

export interface FleetStatusPanelProps {
  readonly workers: ReadonlyArray<WorkerDescriptor>;
  readonly schedulerState: FactoryFleetGetSchedulerStateResult | null;
  readonly leases?: ReadonlyArray<LeaseRecord>;
  readonly checkpoints?: ReadonlyArray<CheckpointManifest>;
}

function workerStatusBadgeClass(status: WorkerStatus): string {
  switch (status) {
    case "active":
      return "border-success/35 bg-success/12 text-success";
    case "draining":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
    case "revoked":
      return "border-destructive/40 bg-destructive/12 text-destructive";
    case "offline":
      return "border-border bg-muted text-muted-foreground";
  }
}

function workerStatusLabel(status: WorkerStatus, gt: Translate): string {
  switch (status) {
    case "active":
      return gt`active`;
    case "draining":
      return gt`draining`;
    case "revoked":
      return gt`revoked`;
    case "offline":
      return gt`offline`;
  }
}

function isolationModeLabel(mode: WorkerIsolationMode, gt: Translate): string {
  return mode === "os_user_and_exclusive_slot"
    ? gt`OS user + exclusive slot`
    : gt`One worker per project`;
}

/**
 * C1-1 / C1-2 / C1-4 PM & Operator UI: live worker pool occupancy (separate interactive vs
 * headless pools), per-worker status badges, isolation mode, active lease count, and
 * secret-free cross-host checkpoint list.
 */
export function FleetStatusPanel(props: FleetStatusPanelProps) {
  const gt = useGT();
  const { workers, schedulerState, leases = [], checkpoints = [] } = props;

  const activeLeaseCountByWorker = new Map<string, number>();
  for (const lease of leases) {
    if (lease.revokedAtMs === null && lease.releasedAtMs === null) {
      activeLeaseCountByWorker.set(
        lease.workerId,
        (activeLeaseCountByWorker.get(lease.workerId) ?? 0) + 1,
      );
    }
  }

  return (
    <section
      aria-label={gt`Fleet status`}
      data-testid="fleet-status-panel"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Machine fleet`}</span>
          <span
            data-testid="fleet-worker-count"
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
          >
            {workers.length}
          </span>
        </div>

        {schedulerState !== null ? (
          <div className="flex flex-wrap items-center gap-2 text-2xs">
            <span
              data-testid="fleet-interactive-occupancy"
              className="rounded border border-info/35 bg-info/10 px-1.5 py-0.5 font-mono text-info"
            >
              {gt`Interactive:`}{" "}
              {`${schedulerState.interactiveOccupied}/${schedulerState.interactiveTotal}`}
            </span>
            <span
              data-testid="fleet-headless-occupancy"
              className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-foreground"
            >
              {gt`Headless:`} {`${schedulerState.headlessOccupied}/${schedulerState.headlessTotal}`}
            </span>
          </div>
        ) : null}
      </div>

      {workers.length === 0 ? (
        <p data-testid="fleet-empty-workers" className="text-2xs text-muted-foreground">
          {gt`No workers enrolled yet.`}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="fleet-worker-list">
          {workers.map((worker) => {
            const activeLeases = activeLeaseCountByWorker.get(worker.workerId) ?? 0;
            return (
              <li
                key={worker.workerId}
                data-testid={`fleet-worker-${worker.workerId}`}
                className="space-y-1.5 rounded-md border border-border bg-muted/25 p-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-semibold text-foreground">
                      {worker.workerId}
                    </span>
                    <span className="text-2xs text-muted-foreground">({worker.hostName})</span>
                    <span
                      data-testid={`fleet-worker-os-${worker.workerId}`}
                      className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs uppercase text-muted-foreground"
                    >
                      {worker.os}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      data-testid={`fleet-worker-isolation-${worker.workerId}`}
                      className="rounded border border-border bg-background px-1.5 py-0.5 text-3xs text-muted-foreground"
                    >
                      {isolationModeLabel(worker.isolationMode, gt)}
                    </span>
                    <span
                      data-testid={`fleet-worker-status-${worker.workerId}`}
                      className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${workerStatusBadgeClass(worker.status)}`}
                    >
                      {workerStatusLabel(worker.status, gt)}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                  <span>
                    {gt`Slots:`}{" "}
                    <span className="font-mono text-foreground">
                      {gt`${worker.interactiveSlotsTotal} interactive / ${worker.headlessSlotsTotal} headless`}
                    </span>
                    {" · "}
                    {gt`Active leases:`}{" "}
                    <span className="font-mono text-foreground">{activeLeases}</span>
                  </span>
                  {worker.clockOffsetMs !== null ? (
                    <span className="font-mono text-3xs">
                      {gt`Clock offset:`} {`${worker.clockOffsetMs}ms`}
                    </span>
                  ) : null}
                </div>

                {worker.capabilities.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {worker.capabilities.map((cap) => (
                      <span
                        key={cap}
                        className="rounded border border-border bg-background px-1 py-0.5 font-mono text-3xs text-muted-foreground"
                      >
                        {cap}
                      </span>
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {checkpoints.length > 0 ? (
        <div
          data-testid="fleet-checkpoints-section"
          className="space-y-1.5 border-t border-border pt-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-foreground">{gt`Cross-host checkpoints`}</span>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
              {checkpoints.length}
            </span>
          </div>
          <ul className="space-y-1">
            {checkpoints.map((ckpt) => (
              <li
                key={ckpt.checkpointId}
                data-testid={`fleet-checkpoint-${ckpt.checkpointId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-muted/20 px-2 py-1 text-2xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-medium text-foreground">{ckpt.checkpointId}</span>
                  <span className="text-muted-foreground">
                    {gt`from`} <span className="font-mono">{ckpt.sourceWorkerId}</span>
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {ckpt.sourceCommit.slice(0, 10)}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-muted-foreground">
                    {`${ckpt.uncommittedDiffBytes} B`}
                  </span>
                  <span className="rounded border border-success/35 bg-success/12 px-1 py-0.5 text-3xs text-success">
                    {gt`secret-free`}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
