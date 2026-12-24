import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryFleetListWorkersResult } from "@t3tools/contracts/factoryFleet";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useEnvironmentQuery } from "../../state/query";
import { factoryFleetEnvironment } from "../fleet/fleetRpc";
import { factoryLocation } from "../workspace/factoryLocation";

type Translate = ReturnType<typeof useGT>;
type WireHealth = NonNullable<FactoryFleetListWorkersResult["health"]>;
interface HeldJobs {
  readonly workerId: string;
  readonly name: string | null;
  readonly jobs: number;
  /** This client's clock. */
  readonly untilMs: number;
}
export type ServerHealth = Omit<WireHealth, "held"> & { readonly held?: readonly HeldJobs[] };

/** `undefined` is unknown (an older server, a failed read, or still loading), never ready. */
export function useServerHealth(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ServerHealth | undefined {
  const workers = useEnvironmentQuery(
    factoryFleetEnvironment.listWorkers({ environmentId, input: { projectId } }),
  );
  const health = workers.error ? undefined : workers.data?.health;
  if (!health) return undefined;
  const { held, ...rest } = health;
  if (!held?.length) return rest;
  const offset = toServerClock(environmentId, 0);
  return {
    ...rest,
    held: held.map((hold) => ({
      workerId: hold.workerId,
      name: workers.data?.workers.find((w) => w.workerId === hold.workerId)?.hostName ?? null,
      jobs: hold.jobs,
      untilMs: hold.untilMs - offset,
    })),
  };
}

function HeldRemoteJobs({ hold, workers }: { hold: HeldJobs; workers: ReactNode | null }) {
  const gt = useGT();
  if (useDeadlinePassed(hold.untilMs)) return null;
  const until = new Date(hold.untilMs).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  return (
    <>
      {" "}
      {hold.name
        ? gt`${{ name: hold.name }} is paused. Queued remote jobs waiting for it: ${{ jobs: hold.jobs }}.`
        : gt`A paused worker has queued remote jobs waiting for it: ${{ jobs: hold.jobs }}.`}{" "}
      {workers ? (
        <>
          {gt`Choose Resume in`} {workers}. {gt`Otherwise they stop waiting at ${{ until }}.`}
        </>
      ) : (
        gt`A project owner or operator can choose Resume in Connections → Workers. Otherwise they stop waiting at ${{ until }}.`
      )}
    </>
  );
}

export function WorkersLink({
  environmentId,
  projectId,
  children,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  children: ReactNode;
}) {
  return (
    <Link
      className="underline"
      {...factoryLocation(environmentId, projectId, "connections")}
      hash="factory-workers"
    >
      {children}
    </Link>
  );
}

/** Before "Queue this work": only what is known to hold the build. */
export function healthBeforeQueue(
  health: ServerHealth | undefined,
  gt: Translate,
  workers: ReactNode | null,
) {
  if (!health) return null;
  const paused = health.thisServer !== "running";
  const checks = health.remoteChecks === "unavailable";
  if (!paused && !checks) return null;
  return (
    <>
      {paused && (
        <p role="status">
          {gt`This server is paused, so this work waits after you queue it.`}{" "}
          {workers ? (
            <>
              {gt`Choose Resume in`} {workers} → {gt`This server`}.
            </>
          ) : (
            gt`A project owner or operator can choose Resume in Connections → Workers → This server.`
          )}
        </p>
      )}
      {checks && (
        <p role="status">
          {gt`Remote checks are unavailable, so this build cannot be verified until a worker is back.`}{" "}
          {workers ? (
            <>
              {gt`Check`} {workers}.
            </>
          ) : (
            gt`Ask a project operator to check Connections → Workers.`
          )}
        </p>
      )}
    </>
  );
}

/** Why a queued build has not started, from what the server reports about its workers. */
export function waitingForDispatch(
  health: ServerHealth | undefined,
  gt: Translate,
  workers: ReactNode | null,
) {
  const check = workers ? (
    <>
      {gt`Check`} {workers}.
    </>
  ) : (
    gt`Ask a project owner to check Connections → Workers.`
  );
  if (!health)
    return (
      <>
        {gt`Waiting for dispatch. Worker status could not be read.`} {check}
      </>
    );
  const held = health.held?.map((hold) => (
    <HeldRemoteJobs key={hold.workerId} hold={hold} workers={workers} />
  ));
  if (health.thisServer !== "running")
    return (
      <>
        {health.thisServer === "paused"
          ? gt`Waiting for dispatch. This server is paused, so no new build starts.`
          : gt`Waiting for dispatch. This server is finishing its current step and starts no new build until it is resumed.`}{" "}
        {workers ? (
          <>
            {gt`Choose Resume in`} {workers} → {gt`This server`}.
          </>
        ) : (
          gt`A project owner or operator can choose Resume in Connections → Workers → This server.`
        )}
        {held}
      </>
    );
  return (
    <>
      {gt`Waiting for dispatch. This server is running and starts queued builds in order.`}{" "}
      {health.remoteChecks === "unavailable" &&
        gt`Remote checks are unavailable, so verification waits until a worker is back.`}{" "}
      {gt`If nothing starts within a few minutes:`} {check}
      {held}
    </>
  );
}
