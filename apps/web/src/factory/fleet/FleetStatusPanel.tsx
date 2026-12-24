import {
  FLEET_CHECK_IN_TIMEOUT_MS,
  LOCAL_COORDINATOR_WORKER_ID,
} from "@t3tools/contracts/factoryFleet";
import type { CheckpointManifest } from "@t3tools/contracts/factoryCheckpoints";
import type {
  FactoryFleetGetSchedulerStateResult,
  LeaseRecord,
  WorkerDescriptor,
  WorkerIsolationMode,
  WorkerStatus,
} from "@t3tools/contracts/factoryFleet";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { formatFullTimestamp } from "../../timestampFormat";
import { WorkerCopy } from "./WorkerCopy";

type Translate = ReturnType<typeof useGT>;

export interface FleetStatusPanelProps {
  readonly collapseDetails?: boolean;
  readonly canManageFleet?: boolean;
  readonly timestampFormat?: TimestampFormat;
  readonly workers: ReadonlyArray<WorkerDescriptor>;
  readonly schedulerState: FactoryFleetGetSchedulerStateResult | null;
  readonly expired?: boolean;
  readonly snapshotAtMs: number;
  readonly serverOffsetMs?: number;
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
      return gt`Ready`;
    case "draining":
      return gt`Paused`;
    case "revoked":
      return gt`Removed`;
    case "offline":
      return gt`offline`;
  }
}

function isolationModeLabel(mode: WorkerIsolationMode, gt: Translate): string {
  return mode === "os_user_and_exclusive_slot"
    ? gt`OS user + exclusive slot`
    : gt`One worker per project`;
}

function checkInDeadline(worker: WorkerDescriptor, offset: number, includeDraining = false) {
  return (worker.status === "active" || (includeDraining && worker.status === "draining")) &&
    worker.lastCheckInAtMs !== null
    ? worker.lastCheckInAtMs + FLEET_CHECK_IN_TIMEOUT_MS + 1 - offset
    : null;
}

function SavedWorkerCommands({
  launcher,
  worker,
}: {
  launcher: string | undefined;
  worker: WorkerDescriptor;
}) {
  const gt = useGT();
  const command = "node " + (launcher ?? "scripts/factory/distributed/worker.mjs") + " --list";
  return (
    <span className="block text-muted-foreground">
      {launcher
        ? gt`To find saved restart commands, run this from any directory on this machine.`
        : gt`To find saved restart commands, run this in the Factory checkout on the worker.`}{" "}
      <WorkerCopy
        key={command}
        text={command}
        subject={worker.hostName + " · " + worker.workerId}
      />
    </span>
  );
}

function WipeStatus({
  worker,
  offset,
  admin,
  launcher,
}: {
  worker: WorkerDescriptor;
  offset: number;
  admin: boolean;
  launcher: string | undefined;
}) {
  const gt = useGT();
  const wipe = worker.workspaceWipe;
  const overdue = useDeadlinePassed(
    wipe?.verifiedClean === null && !wipe.setupCancelled
      ? wipe.requestedAtMs + FLEET_CHECK_IN_TIMEOUT_MS - offset
      : null,
  );
  if (wipe?.setupCancelled) return gt`Setup cancelled. No worker credential was issued.`;
  if (wipe?.verifiedClean) return gt`Wipe confirmed by the worker`;
  if (wipe?.verifiedClean === null && !overdue)
    return gt`Wipe requested. The worker deletes its saved credential and temporary checkout at its next check-in.`;
  if (admin && wipe?.verifiedClean === null && worker.labels.dispatch === "distributed") {
    return (
      <>
        {gt`Wipe could not be confirmed. If the worker stopped, run the saved restart command for this worker ID to let it clean up. Access stays revoked. Check the host and delete its temporary checkout and its file in ~/.anduril-workers.`}
        <SavedWorkerCommands launcher={launcher} worker={worker} />
      </>
    );
  }
  return gt`Wipe could not be confirmed. Check the host and delete any remaining temporary checkout and worker credentials.`;
}

export function WorkerHealth({
  collapseRecovery,
  worker,
  launcher,
  snapshotAtMs,
  timestampFormat = "locale",
  serverOffsetMs = 0,
  expired,
  admin,
}: {
  readonly worker: WorkerDescriptor;
  readonly launcher?: string | undefined;
  readonly snapshotAtMs: number | undefined;
  readonly timestampFormat?: TimestampFormat;
  readonly serverOffsetMs: number | undefined;
  readonly expired: boolean;
  readonly admin?: boolean;
  readonly collapseRecovery?: boolean;
}) {
  const gt = useGT();
  const last = worker.lastCheckInAtMs;
  // This server runs its own steps in-process, so it has no check-ins to wait for.
  const thisServer = worker.workerId === LOCAL_COORDINATOR_WORKER_ID;
  const ran = thisServer
    ? worker.lastLeaseAtMs === undefined
      ? gt`Runs steps on this server`
      : gt`Last ran · ${formatFullTimestamp(new Date(worker.lastLeaseAtMs).toISOString(), timestampFormat)}`
    : null;
  const snapshot = snapshotAtMs === undefined ? null : snapshotAtMs + serverOffsetMs;
  const distributed = worker.labels.dispatch === "distributed";
  const stale = useDeadlinePassed(checkInDeadline(worker, serverOffsetMs, distributed));
  const offline = distributed && stale && !expired;
  const setupExpired = useDeadlinePassed(
    worker.setup ? worker.setup.expiresAtMs - serverOffsetMs : null,
  );
  const setupAction = worker.setup?.used
    ? worker.labels.dispatch === "distributed"
      ? gt`Finish setup in the worker terminal. If it exited, use the restart command printed there.`
      : gt`The setup command only saves credentials. Start your interactive agent with the private settings file shown in the terminal.`
    : worker.setup
      ? setupExpired
        ? gt`Setup command expired. Choose Show a new command in Worker administration.`
        : gt`Paste the copied command in the worker terminal. If you lost it, choose Show a new command in Worker administration.`
      : null;
  const uncertain =
    worker.status === "active" &&
    (expired ||
      (!thisServer &&
        (last === null ||
          stale ||
          (snapshot !== null &&
            (last > snapshot || snapshot - last > FLEET_CHECK_IN_TIMEOUT_MS)))));
  const blocked =
    worker.status === "active" && !uncertain
      ? worker.blockedPools?.filter((pool) => worker[`${pool}SlotsTotal`] > 0)
      : undefined;
  const needsCheck = uncertain || !!blocked?.length;
  const poolLabel =
    blocked?.length === 1
      ? blocked[0] === "interactive"
        ? gt`Interactive:`
        : gt`Headless:`
      : null;
  const label = offline ? (
    <>
      {worker.status === "draining" && <>{workerStatusLabel(worker.status, gt)} · </>}
      {gt`offline`}
    </>
  ) : needsCheck ? (
    last === null && !thisServer ? (
      gt`Waiting for first check-in`
    ) : (
      <>
        {poolLabel && `${poolLabel} `}
        {gt`Check health`}
      </>
    )
  ) : (
    workerStatusLabel(worker.status, gt)
  );
  if (worker.status === "revoked") {
    return (
      <>
        {!admin && (
          <span className="font-semibold">
            {worker.hostName} · {worker.workerId}{" "}
          </span>
        )}
        <span
          data-testid={admin ? undefined : `fleet-worker-status-${worker.workerId}`}
          className="text-muted-foreground"
        >
          {label}
        </span>
        {(admin || worker.workspaceWipe) && (
          <span role="status">
            {" "}
            ·{" "}
            <WipeStatus
              worker={worker}
              offset={serverOffsetMs}
              admin={!!admin}
              launcher={launcher}
            />
          </span>
        )}
      </>
    );
  }
  const commands =
    admin && worker.labels.dispatch === "distributed" && (stale || worker.setup?.used) ? (
      <SavedWorkerCommands launcher={launcher} worker={worker} />
    ) : null;
  const recovery =
    commands && collapseRecovery ? (
      <details>
        <summary className="cursor-pointer">{gt`Worker details`}</summary>
        {commands}
      </details>
    ) : (
      commands
    );
  if (admin && offline)
    return (
      <>
        {label} ·{" "}
        {gt`No recent check-in. Check the connection. If the worker stopped, run the restart command printed during setup.`}
        {recovery}
      </>
    );
  if (admin)
    return setupAction ? (
      <>
        {label} · {setupAction}
        {recovery}
      </>
    ) : ran ? (
      <>
        {label} · {ran}
      </>
    ) : (
      label
    );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono font-semibold text-foreground">{worker.workerId}</span>
          <span className="text-2xs text-muted-foreground">
            ({thisServer ? gt`This server` : worker.hostName})
          </span>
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
            className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${workerStatusBadgeClass(needsCheck ? "offline" : worker.status)}`}
          >
            {label}
          </span>
        </div>
      </div>

      <p className="text-muted-foreground">
        {ran ??
          (last === null
            ? gt`No check-in recorded`
            : gt`Last check-in · ${formatFullTimestamp(new Date(last).toISOString(), timestampFormat)}`)}
        {setupAction ? (
          <> · {setupAction}</>
        ) : worker.status === "draining" && !offline ? (
          gt` · No new work starts. Running jobs can finish.`
        ) : !thisServer && (offline || worker.status === "offline" || needsCheck) ? (
          gt` · Check the worker terminal and connection.`
        ) : null}
      </p>
    </>
  );
}

function WorkerDetails({
  collapsible,
  children,
}: {
  collapsible: boolean;
  children: React.ReactNode;
}) {
  const gt = useGT();
  if (!collapsible) return children;
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer font-medium">{gt`Worker details`}</summary>
      {children}
    </details>
  );
}

type WorkerLeases = { count: number; nextExpiry: number };

export function projectChecksByWorker(
  checks: FactoryFleetGetSchedulerStateResult["projectCheckLeases"],
  offset: number,
) {
  return new Map(
    checks?.map(({ workerId, count, nextExpiryAtMs }) => [
      workerId,
      { count, nextExpiry: nextExpiryAtMs - offset },
    ]),
  );
}

export function ProjectLeaseCount({ leases }: { readonly leases: WorkerLeases | undefined }) {
  const gt = useGT();
  const stale = useDeadlinePassed(leases?.nextExpiry ?? null);
  // A worker may already have renewed the lease since the last snapshot.
  return stale ? gt`Unknown` : (leases?.count ?? 0);
}

/**
 * C1-1 / C1-2 / C1-4 PM & Operator UI: live worker pool occupancy (separate interactive vs
 * headless pools), per-worker status badges, isolation mode, active lease count, and
 * secret-free cross-host checkpoint list.
 */
export function FleetStatusPanel(props: FleetStatusPanelProps) {
  const gt = useGT();
  const { workers, schedulerState, leases = [], checkpoints = [] } = props;

  const offset = props.serverOffsetMs ?? 0;
  let nextExpiry: number | null = null;
  for (const worker of workers) {
    const deadline = checkInDeadline(worker, offset);
    if (
      deadline !== null &&
      deadline > props.snapshotAtMs &&
      (nextExpiry === null || deadline < nextExpiry)
    ) {
      nextExpiry = deadline;
    }
  }
  const leasesByWorker = projectChecksByWorker(schedulerState?.projectCheckLeases, offset);
  for (const { nextExpiry: deadline } of leasesByWorker.values()) {
    if (nextExpiry === null || deadline < nextExpiry) nextExpiry = deadline;
  }
  for (const lease of leases) {
    if (lease.revokedAtMs !== null || lease.releasedAtMs !== null) continue;
    const deadline = lease.expiresAtMs - offset;
    const prior = leasesByWorker.get(lease.workerId);
    leasesByWorker.set(lease.workerId, {
      count: (prior?.count ?? 0) + 1,
      nextExpiry: Math.min(prior?.nextExpiry ?? deadline, deadline),
    });
    if (nextExpiry === null || deadline < nextExpiry) nextExpiry = deadline;
  }
  const capacityExpired = useDeadlinePassed(nextExpiry);

  return (
    <section
      aria-label={gt`Fleet status`}
      data-testid="fleet-status-panel"
      className="space-y-3 [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Machine fleet`}</span>
          <span
            data-testid="fleet-worker-count"
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
          >
            {workers.filter((worker) => worker.status !== "revoked").length}
          </span>
        </div>

        {schedulerState !== null && !props.expired && !capacityExpired ? (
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
          {props.canManageFleet
            ? gt`No workers available to this project. An operator can enroll a host below.`
            : gt`No workers are listed for this project. Ask a fleet operator to add one in Connections → Workers.`}
        </p>
      ) : (
        <WorkerDetails collapsible={!!props.collapseDetails}>
          <ul className="space-y-2" data-testid="fleet-worker-list">
            {workers.map((worker) => {
              const activeLeases = leasesByWorker.get(worker.workerId);
              return (
                <li
                  key={worker.workerId}
                  data-testid={`fleet-worker-${worker.workerId}`}
                  className="space-y-1.5 rounded-md border border-border bg-muted/25 p-2"
                >
                  <WorkerHealth
                    worker={worker}
                    snapshotAtMs={props.snapshotAtMs}
                    timestampFormat={props.timestampFormat ?? "locale"}
                    serverOffsetMs={offset}
                    expired={!!props.expired}
                  />
                  {worker.status !== "revoked" && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                      <span>
                        {gt`Slots:`}{" "}
                        <span className="font-mono text-foreground">
                          {gt`${worker.interactiveSlotsTotal} interactive / ${worker.headlessSlotsTotal} headless`}
                        </span>
                        {" · "}
                        {gt`Project leases:`}{" "}
                        <span className="font-mono text-foreground">
                          {props.expired ||
                          props.leases === undefined ||
                          (worker.labels.dispatch === "distributed" &&
                            !schedulerState?.projectCheckLeases) ? (
                            gt`Unknown`
                          ) : (
                            <ProjectLeaseCount leases={activeLeases} />
                          )}
                        </span>
                      </span>
                      {worker.clockOffsetMs !== null ? (
                        <span className="font-mono text-3xs">
                          {gt`Clock offset:`} {`${worker.clockOffsetMs}ms`}
                        </span>
                      ) : null}
                    </div>
                  )}

                  {worker.status !== "revoked" && worker.capabilities.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {[...new Set(worker.capabilities)].map((cap) => (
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
        </WorkerDetails>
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
                    {gt`Secret scan passed`}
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
