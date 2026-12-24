import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryNeedsYou } from "@t3tools/contracts/factoryInbox";
import type { FactoryWorkItem, FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import { type FactoryProjectRole, meetsGateRole } from "@t3tools/contracts/factoryRoles";
import { ticketOperation } from "@t3tools/shared/factoryBoardStatus";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { oldestFirst } from "./NeedsYou.ts";
import { quietUntil, readQuietHours } from "./QuietHours.ts";
import { readNeedsYou } from "./NeedsYouRead.ts";
import { readSlaPolicy } from "./SlaState.ts";

/** The current project owner, as Team.ts names it: the first unexpired owner by actor id. */
export const currentProjectOwner = (roles: ProjectRolePort["Service"] | undefined, nowMs: number) =>
  Effect.fnUntraced(function* (projectId: ProjectId) {
    if (!roles) return null;
    const members = yield* roles
      .listProjectMembers(projectId)
      .pipe(Effect.orElseSucceed((): readonly never[] => []));
    return (
      members
        .filter(
          (member) =>
            member.roles.includes("owner") && (member.expiresAtMsByRole?.owner ?? Infinity) > nowMs,
        )
        .map((member) => member.actorId)
        .toSorted()[0] ?? null
    );
  });

/** Everyone who meets a gate's role now, by actor id; a role that has expired does not count. */
const currentDeciders =
  (roles: ProjectRolePort["Service"] | undefined, nowMs: number) =>
  (projectId: ProjectId, role: FactoryProjectRole) =>
    roles
      ? roles.listProjectMembers(projectId).pipe(
          Effect.orElseSucceed((): readonly never[] => []),
          Effect.map((members) =>
            members
              .filter((member) =>
                meetsGateRole(
                  member.roles.filter(
                    (held) => (member.expiresAtMsByRole?.[held] ?? Infinity) > nowMs,
                  ),
                  role,
                ),
              )
              .map((member) => member.actorId)
              .toSorted(),
          ),
        )
      : Effect.succeed([]);

/**
 * M5-1: attaches `needsYou` to each operation (null when nobody needs to act) from the same ticket
 * the board draws, and for the inbox orders the work items by longest wait. Items nobody waits on
 * keep their existing order after every waiting one; the board keeps its own order.
 */
export const attachNeedsYou = Effect.fn("Inbox.attachNeedsYou")(function* <
  Item extends Pick<FactoryWorkItem, "workItemId" | "projectId" | "requestId" | "source">,
  Op extends FactoryWorkItemOperation,
>(
  sql: SqlClient.SqlClient,
  workItems: readonly Item[],
  operations: readonly Op[],
  roles: ProjectRolePort["Service"] | undefined,
  options: { readonly order: boolean; readonly viewer?: string } = { order: true },
) {
  const nowMs = yield* Clock.currentTimeMillis;
  const items = new Map(workItems.map((item) => [item.workItemId, item]));
  const perItem = Map.groupBy(operations, (op) => op.workItemId);
  // The board drops an item's operation when it is ambiguous or another request's; so does the inbox.
  const tickets = operations.flatMap((op) => {
    const item = items.get(op.workItemId);
    const shown =
      item && perItem.get(op.workItemId)?.length === 1 ? ticketOperation(item, op) : null;
    return shown ? [shown] : [];
  });
  const needsYou = yield* readNeedsYou(sql, tickets, {
    nowMs,
    policy: yield* readSlaPolicy,
    ownerOf: currentProjectOwner(roles, nowMs),
    decidersOf: currentDeciders(roles, nowMs),
  });
  const quietHours = yield* readQuietHours;
  // A gate waits on several people: only a viewer who is one of them, asleep, has its alert held.
  const sleeper = (row: FactoryNeedsYou) =>
    row.deciders
      ? options.viewer && row.deciders.includes(options.viewer)
        ? options.viewer
        : null
      : row.owner;
  const held = (row: FactoryNeedsYou): FactoryNeedsYou => {
    const who = sleeper(row);
    const heldUntilMs = who === null ? null : quietUntil(quietHours.get(who), nowMs);
    return heldUntilMs === null ? row : { ...row, heldUntilMs };
  };
  const since = (workItemId: string) => {
    const row = needsYou.get(workItemId);
    return { waiting: row !== undefined, sinceMs: row?.sinceMs ?? null };
  };
  return {
    workItems: options.order
      ? workItems.toSorted((a, b) => {
          const [x, y] = [since(a.workItemId), since(b.workItemId)];
          return x.waiting !== y.waiting ? (x.waiting ? -1 : 1) : x.waiting ? oldestFirst(x, y) : 0;
        })
      : workItems,
    operations: operations.map((op): Op & { readonly needsYou: FactoryNeedsYou | null } => {
      const row = needsYou.get(op.workItemId);
      return { ...op, needsYou: row ? held(row) : null };
    }),
  };
});
