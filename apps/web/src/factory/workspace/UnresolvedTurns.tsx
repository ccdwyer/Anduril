import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryExecutionError,
  type FactoryExecutionGetRunTraceResult as RunTrace,
  type FactoryExecutionSettleRefusal,
} from "@t3tools/contracts/factoryExecution";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useId, useState } from "react";

import { Button } from "../../components/ui/button";
import { Label } from "../../components/ui/label";
import { Textarea } from "../../components/ui/textarea";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { formatFullTimestamp } from "../../timestampFormat";
import {
  factoryExecutionEnvironment,
  settleFactoryUnresolvedDispatch,
} from "../execution/executionRpc";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { memberDisplayName, memberName } from "../org/memberName";
import { requestCost } from "./operationsModel";

type Dispatch = RunTrace["dispatches"][number];

const isExecutionError = Schema.is(FactoryExecutionError);

export function UnresolvedTurns({
  environmentId,
  projectId,
  dispatches,
  refresh,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  dispatches: readonly Dispatch[];
  refresh: () => void;
}) {
  const gt = useGT();
  const clock = useClientSettings((settings) => settings.timestampFormat);
  const caller = useEnvironmentQuery(factoryRolesEnvironment.whoami({ environmentId, input: {} }));
  const roster = useEnvironmentQuery(
    factoryRolesEnvironment.listProjectMembers({ environmentId, input: { projectId } }),
  );
  // The server settles for a project owner only; a global operator is not enough.
  const owner = !!caller.data?.principal?.rolesByProject[projectId]?.includes("owner");
  const members = (roster.error ? undefined : roster.data?.members)?.filter(
    (member) => member.projectId === projectId,
  );
  const name = (actorId: string) => {
    const member = members?.find((candidate) => candidate.actorId === actorId);
    return member ? memberName(member, gt) : actorId;
  };
  const owners = members
    ?.filter((member) => member.roles.includes("owner"))
    .flatMap((member) => memberDisplayName(member) ?? []);
  // A released reservation leaves the trace, so only this view can say what happened to it.
  const [released, setReleased] = useState<readonly string[]>([]);
  const open = dispatches.filter((d) => d.unconfirmedDispatchId);
  const settled = dispatches.filter((d) => d.resolution?.outcome === "settled_estimate");
  if (!open.length && !settled.length && !released.length) return null;
  return (
    <div className="space-y-2 border-b px-3 py-2">
      {open.map((d) => (
        <Unresolved
          key={d.unconfirmedDispatchId}
          dispatchId={d.unconfirmedDispatchId!}
          estimate={d.estimatedCostUsd}
          reserved={d.status === "reserved"}
          onReleased={() => setReleased((ids) => [...ids, d.unconfirmedDispatchId!])}
          owner={owner}
          owners={owners}
          environmentId={environmentId}
          projectId={projectId}
          refresh={refresh}
        />
      ))}
      {settled.map(({ attemptId, resolution }) => {
        if (!resolution) return null;
        const who = name(resolution.actorId);
        const when = formatFullTimestamp(new Date(resolution.createdAtMs).toJSON(), clock);
        const cost = requestCost.format(resolution.costUsd);
        return (
          <p key={attemptId} role="status" className="text-muted-foreground">
            {gt`Settled by ${{ who }} on ${{ when }} at an estimated ${{ cost }}.`}
          </p>
        );
      })}
      {released.map((id) => (
        <p key={id} role="status" className="text-muted-foreground">
          {gt`Released. The provider never received this turn, so nothing was charged.`}
        </p>
      ))}
    </div>
  );
}

function refusalText(refusal: FactoryExecutionSettleRefusal, gt: ReturnType<typeof useGT>) {
  switch (refusal) {
    case "active":
      return gt`Still running on this server.`;
    case "readback_available":
      return gt`The provider still has this turn: it is running or its result is being read. It cannot be settled yet.`;
    case "not_unresolved":
      return gt`This turn no longer needs settling. Refresh to see how it ended.`;
    case "pricing_unknown":
      return gt`No price estimate is set for this model, so the turn cannot be settled at an estimate. Ask the server administrator to add a tariff for it.`;
  }
}

function Unresolved({
  dispatchId,
  estimate,
  reserved,
  onReleased,
  owner,
  owners,
  environmentId,
  projectId,
  refresh,
}: {
  dispatchId: string;
  estimate: number | null | undefined;
  reserved: boolean;
  onReleased: () => void;
  owner: boolean;
  owners: readonly string[] | undefined;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  refresh: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const reasonId = useId();
  const allowed = useAtomValue(
    factoryExecutionEnvironment.settleUnresolvedDispatch.permissionAtom(environmentId),
  );
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const priced = typeof estimate === "number" && Number.isFinite(estimate) && estimate >= 0;
  const amount = priced ? requestCost.format(estimate) : null;
  async function settle() {
    if (busy || !reason.trim()) return;
    setBusy(true);
    try {
      const result = await settleFactoryUnresolvedDispatch(registry, environmentId, {
        projectId,
        dispatchId,
        reason: reason.trim(),
      });
      if (AsyncResult.isSuccess(result)) {
        setProblem(null);
        setConfirming(false);
        if (result.value.resolution.outcome === "released") onReleased();
        refresh();
        return;
      }
      const failure = AsyncResult.isFailure(result) ? Cause.squash(result.cause) : null;
      const refusal = isExecutionError(failure) ? failure.settleRefusal : undefined;
      const stillRunning = isExecutionError(failure) && failure.settleDetail === "still_running";
      setProblem(
        stillRunning
          ? gt`The provider reports this turn is still running. It cannot be settled until it finishes.`
          : refusal
            ? refusalText(refusal, gt)
            : isExecutionError(failure) && failure.reason === "not_permitted"
              ? gt`Only a project owner can accept the estimated cost.`
              : gt`Could not settle this turn. Refresh and try again.`,
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div role="status" className="space-y-2 text-warning">
      <p>{gt`The result and cost of this turn are unknown. It may already have been charged. Accepting the estimated cost lets this build be started again, which can cost a second time.`}</p>
      <p className="break-all font-mono text-2xs">{dispatchId}</p>
      {amount && (
        <p>
          {reserved
            ? gt`Estimated charge: up to ${{ amount }}.`
            : gt`Estimated charge: ${{ amount }}.`}
        </p>
      )}
      {!owner ? (
        <p className="text-muted-foreground">
          {owners?.length
            ? gt`Only a project owner can accept the estimated cost: ${{ names: owners.join(", ") }}.`
            : gt`Only a project owner can accept the estimated cost.`}
        </p>
      ) : estimate === null ? (
        <p className="text-muted-foreground">{refusalText("pricing_unknown", gt)}</p>
      ) : !amount ? (
        <p className="text-muted-foreground">{gt`The estimated price is not available yet. Refresh to try again.`}</p>
      ) : !confirming ? (
        <Button
          size="compact"
          variant="outline"
          disabled={!allowed}
          onClick={() => setConfirming(true)}
        >
          {gt`Accept estimated cost`}
        </Button>
      ) : (
        <div className="space-y-2 rounded-md border bg-background p-2 text-foreground">
          <p>
            {reserved
              ? gt`This charges up to ${{ amount }} to the request, or nothing if the provider confirms it never received the turn. The amount is an estimate from the pinned price, not a provider receipt.`
              : gt`This charges ${{ amount }} to the request. The amount is an estimate from the pinned price, not a provider receipt.`}
          </p>
          <Label htmlFor={reasonId}>{gt`Reason`}</Label>
          <Textarea
            id={reasonId}
            value={reason}
            onChange={(event) => setReason(event.currentTarget.value)}
            maxLength={500}
          />
          <div className="flex flex-wrap gap-2">
            <Button size="compact" disabled={!allowed || busy || !reason.trim()} onClick={settle}>
              {gt`Accept ${{ amount }} (estimate)`}
            </Button>
            <Button size="compact" variant="outline" onClick={() => setConfirming(false)}>
              {gt`Cancel`}
            </Button>
          </div>
        </div>
      )}
      {problem && (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}
