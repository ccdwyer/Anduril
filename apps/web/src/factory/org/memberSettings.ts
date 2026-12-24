import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryMemberCapChange } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { fetchFactoryHttp } from "../factoryHttp";

// Notify other open setup panels without putting private preferences into a shared cache.
const changes = new EventTarget();
const topic = (environmentId: EnvironmentId, projectId: ProjectId) =>
  JSON.stringify([environmentId, projectId]);

const selection = Schema.NullOr(
  Schema.Struct({ instanceId: ProviderInstanceId, model: Schema.String }),
);
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    projectId: ProjectId,
    actorId: SteeringAuthorId,
    canManage: Schema.Boolean,
    personal: selection,
    shared: selection,
    organization: Schema.optionalKey(selection),
    canManageOrganization: Schema.optionalKey(Schema.Boolean),
    members: Schema.Array(
      Schema.Struct({
        actorId: SteeringAuthorId,
        displayName: Schema.String,
        spentUsd: Schema.Finite,
        turns: Schema.Int,
        pending: Schema.Int,
        maxCostUsd: Schema.NullOr(Schema.Finite),
      }),
    ),
  }),
);
export type MemberSettings = ReturnType<typeof decode>;
export type MemberChange =
  | { action: "personal" | "shared" | "organization"; selection: typeof selection.Type }
  | FactoryMemberCapChange;
export async function requestMemberSettings(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  change: MemberChange | { action: "read" },
  expectedActor: SteeringAuthorId,
  signal?: AbortSignal,
) {
  const response = await fetchFactoryHttp(environmentId, "/api/factory/member-settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId, expectedActor, ...change }),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
      : AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Member settings unavailable");
  const result = decode(await response.json());
  if (result.projectId !== projectId || result.actorId !== expectedActor)
    throw new Error("Unexpected project");
  if (change.action === "organization")
    changes.dispatchEvent(new Event(JSON.stringify([environmentId])));
  else if (change.action !== "read")
    changes.dispatchEvent(new Event(topic(environmentId, projectId)));
  return result;
}

export function useMemberSettings(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  enabled = true,
  rosterKey?: string,
) {
  const who = useEnvironmentQuery(
    enabled ? factoryRolesEnvironment.whoami({ environmentId, input: {} }) : null,
  );
  const principal = who.error ? undefined : who.data?.principal;
  const actor = principal?.actorId;
  const accessKey = JSON.stringify([
    environmentId,
    projectId,
    enabled,
    actor,
    principal?.globalOperator,
    principal?.rolesByProject?.[projectId]?.toSorted(),
  ]);
  const key = rosterKey ? JSON.stringify([accessKey, rosterKey]) : accessKey;
  const [generation, reload] = useState(0);
  const [snapshot, set] = useState<{
    key: string;
    generation: number;
    data: MemberSettings | null;
  }>();
  if (snapshot && snapshot.key !== key) set(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind the authenticated member snapshot to this project and discard superseded requests.
  useEffect(() => {
    if (!enabled || !actor) return;
    const controller = new AbortController();
    changes.addEventListener(JSON.stringify([environmentId]), () => reload((n) => n + 1), {
      signal: controller.signal,
    });
    changes.addEventListener(topic(environmentId, projectId), () => reload((n) => n + 1), {
      signal: controller.signal,
    });
    void requestMemberSettings(
      environmentId,
      projectId,
      { action: "read" },
      actor,
      controller.signal,
    ).then(
      (data) => {
        if (!controller.signal.aborted) set({ key, generation, data });
      },
      () => {
        if (!controller.signal.aborted) set({ key, generation, data: null });
      },
    );
    return () => controller.abort();
  }, [environmentId, projectId, enabled, actor, key, generation]);
  return {
    actor,
    accessKey,
    data:
      !actor && !who.isPending
        ? null
        : snapshot?.key === key && snapshot.generation === generation
          ? snapshot.data
          : undefined,
    refresh: () => {
      who.refresh();
      reload((n) => n + 1);
    },
  };
}
