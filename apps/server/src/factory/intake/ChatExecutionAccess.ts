import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import type { ExecutionCorrelationRecord } from "../execution/ExecutionLedgerStore.ts";
import { canSubmitWork } from "../roles/ProjectAccessGuard.ts";
import { isProjectRoot } from "../roles/RequestRoot.ts";

export const chatRequestAdmission = Effect.fn("Factory.chatRequestAdmission")(function* (
  sql: SqlClient.SqlClient,
  roles: ProjectRolePort["Service"],
  input: {
    readonly projectId: ProjectId;
    readonly pmThreadId: string;
    readonly pmActorId: string;
    readonly selected: boolean;
  },
) {
  const { projectId, pmThreadId, pmActorId, selected } = input;
  const binding = yield* roles.getProjectForRequest(FactoryRequestId.make(pmThreadId));
  if (
    Option.getOrUndefined(binding) !== projectId ||
    !(yield* isProjectRoot(sql, pmThreadId, projectId)) ||
    !(yield* canSubmitWork(roles, SteeringAuthorId.make(pmActorId), projectId))
  )
    return "denied" as const;
  // Drain refusals survive a later lift. The ingestor never admits these chats.
  const [admission] = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type='table'
      AND name IN ('factory_sql_migrations','factory_stock_threads') LIMIT 1
  `;
  if (admission) {
    const [stock] = yield* sql`SELECT 1 FROM factory_stock_threads WHERE thread_id=${pmThreadId}`;
    if (stock) return "excluded" as const;
  }
  if (selected) {
    const members = yield* roles.listProjectMembers(projectId);
    if (!members.some((member) => member.actorId === pmActorId && member.roles.includes("owner")))
      return "denied" as const;
  }
  return "allowed" as const;
});

export const canExecuteChatRequest = (...args: Parameters<typeof chatRequestAdmission>) =>
  chatRequestAdmission(...args).pipe(Effect.map((result) => result === "allowed"));

// A correction can replace the approved brief without changing the active run ID.
export const chatRunDenial = Effect.fn("Factory.chatRunDenial")(function* (
  sql: SqlClient.SqlClient,
  roles: ProjectRolePort["Service"],
  corr: ExecutionCorrelationRecord,
  pin: unknown,
) {
  const denied =
    "The originating chat or its author's project access changed. Review and submit again.";
  if (
    !Predicate.isObject(pin) ||
    !corr.pmActorId ||
    corr.pmThreadId !== corr.requestId ||
    pin.pmActorId !== corr.pmActorId ||
    pin.pmThreadId !== corr.pmThreadId
  )
    return denied;
  const revised =
    "The queued specification has changed. Submit a new build for the approved revision.";
  if (
    !corr.specId ||
    !corr.criteriaHash ||
    pin.intentRevision !== corr.intentRevision ||
    pin.specId !== corr.specId ||
    pin.criteriaHash !== corr.criteriaHash
  )
    return revised;
  const allowed = yield* canExecuteChatRequest(sql, roles, {
    projectId: ProjectId.make(corr.projectId),
    pmThreadId: corr.pmThreadId,
    pmActorId: corr.pmActorId,
    selected: pin.selectedWorkflowSha !== undefined,
  });
  if (!allowed) return denied;
  // Material steering can advance the request before the execution pin changes.
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type='table'
    AND name IN ('factory_sql_migrations','factory_requests') LIMIT 1`;
  if (installed) {
    const [request] = yield* sql<{ intent_revision: number }>`
      SELECT intent_revision FROM factory_requests WHERE request_id=${corr.requestId}`;
    if ((request?.intent_revision ?? 0) !== corr.intentRevision) return revised;
  }
  return null;
});
