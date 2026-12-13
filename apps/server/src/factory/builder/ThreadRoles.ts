import type {
  OrchestrationV2AppThread,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { reservedDispatch } from "../execution/DispatchIdentity.ts";

/**
 * Q7 (Fable, 2026-12-06 02:39 UTC): each factory thread has one immutable role, written by the
 * server in the transaction that creates the thread. The B1-16 launch gate reads it to decide
 * whether a provider session starts with the builder restrictions.
 */
export type FactoryThreadRole = "builder" | "pm";

type LineageRelationship = OrchestrationV2AppThreadLineage["relationshipToParent"];

/** A creation path: who created the thread, and how it relates to its parent. */
const creationPathOf = (
  thread: Pick<OrchestrationV2AppThread, "creationSource" | "lineage">,
): string => `${thread.creationSource}/${thread.lineage.relationshipToParent ?? "root"}`;

/**
 * The closed mapping (rule 6). Every factory creation path is `builder`: in the pilot the root's
 * agent is itself a working agent with a shell, which the PM steers through the composer, so no
 * path produces a `pm` thread whose agent keeps the server user's environment (Fable 16:25 UTC).
 * `sideChat` and `workflowStep` do not change the role; a test pins the lineage fields.
 */
export const THREAD_CREATION_ROLES: Readonly<
  Record<OrchestrationV2CreationSource, Readonly<Record<string, FactoryThreadRole>>>
> = {
  web: { root: "builder", fork: "builder", subagent: "builder" },
  mobile: { root: "builder", fork: "builder", subagent: "builder" },
  mcp: { root: "builder", fork: "builder", subagent: "builder" },
  provider: { root: "builder", fork: "builder", subagent: "builder" },
  server: { root: "builder", fork: "builder", subagent: "builder" },
};

/**
 * The role a new factory thread gets. Only server code calls this, with the thread as upstream
 * stored it; a role named by a client, an agent or a prompt is never read (rule 3). A builder's
 * descendants are builders (rule 5); a path outside the mapping is `builder` (rule 6).
 */
export const roleForCreatedThread = (
  thread: Pick<OrchestrationV2AppThread, "creationSource" | "lineage">,
  parentRole: FactoryThreadRole | null,
): FactoryThreadRole => {
  if (parentRole === "builder") return "builder";
  const relationship: LineageRelationship = thread.lineage.relationshipToParent;
  const path = relationship ?? "root";
  // Own properties only: an inherited name such as `constructor` is an unknown path.
  const bySource = Object.hasOwn(THREAD_CREATION_ROLES, thread.creationSource)
    ? THREAD_CREATION_ROLES[thread.creationSource]
    : undefined;
  return bySource !== undefined && Object.hasOwn(bySource, path) ? bySource[path]! : "builder";
};

/**
 * The request a role-bearing thread belongs to; the ingestor places it there without asking
 * admission again (a workflow run is one request, a fork starts its own).
 */
const requestKeyOf = (
  thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "workflowRun">,
  parentRow: RoleRow | undefined,
): string =>
  thread.lineage.workflowStep === true && thread.workflowRun !== undefined
    ? `workflow:${thread.workflowRun.runId}`
    : thread.lineage.relationshipToParent === "subagent" && parentRow !== undefined
      ? parentRow.request_key
      : thread.id;

interface RoleRow {
  readonly role: FactoryThreadRole;
  readonly request_key: string;
}

/** Which code path wrote a row (rule 1). One today: the thread-creation insert. */
const WRITTEN_BY = "OrchestrationEventStore.appendAgentEvents";

/** The thread whose agent launched this top-level thread through MCP, if recorded. */
const spawnerOf = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<{ readonly spawner_thread_id: string }>`
    SELECT spawner_thread_id FROM factory_thread_spawners WHERE thread_id = ${threadId}
  `.pipe(Effect.map(([row]) => row?.spawner_thread_id ?? null));

/**
 * Called by an MCP tool before it creates a top-level thread for a calling thread (Fable
 * 2026-12-07 18:47 UTC). A builder's spawn then counts as its child: it is a builder, or, with
 * the flag off or the drain refusing it, it has no row and the gate refuses it. Never stock.
 */
export const recordThreadSpawner = Effect.fn("FactoryThreadRoles.recordThreadSpawner")(function* (
  threadId: string,
  spawnerThreadId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO factory_thread_spawners (thread_id, spawner_thread_id)
    SELECT ${threadId}, ${spawnerThreadId}
    WHERE EXISTS (SELECT 1 FROM factory_thread_roles WHERE thread_id = ${spawnerThreadId})
    ON CONFLICT (thread_id) DO NOTHING
  `;
});

const roleRow = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<RoleRow>`
    SELECT role, request_key FROM factory_thread_roles WHERE thread_id = ${threadId}
  `.pipe(Effect.map(([row]) => row));

/**
 * Runs inside the event store's `thread.created` insert, so the row commits with the thread. Only
 * with `T3CODE_FACTORY=1`: a thread joining a request with rows gets a row; one starting a request
 * gets one only if the drain admits it, else it is recorded stock. Under a builder parent, no row
 * means the gate refuses it (`role_missing`), so a builder never has a stock child.
 */
export const recordCreatedThread = Effect.fn("FactoryThreadRoles.recordCreatedThread")(function* (
  thread: Pick<
    OrchestrationV2AppThread,
    "id" | "projectId" | "createdBy" | "creationSource" | "lineage" | "workflowRun"
  >,
) {
  const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
  if (!enabled) return;
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const parentId = thread.lineage.parentThreadId ?? (yield* spawnerOf(sql, thread.id));
  const parentRow = parentId === null ? undefined : yield* roleRow(sql, parentId);
  const write = (role: FactoryThreadRole, requestKey: string) =>
    sql`
      INSERT INTO factory_thread_roles (
        thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at
      ) VALUES (
        ${thread.id}, ${role}, ${requestKey}, ${thread.lineage.rootThreadId},
        ${creationPathOf(thread)}, ${WRITTEN_BY}, ${now}
      )
      ON CONFLICT (thread_id) DO NOTHING
    `;
  const requestKey = requestKeyOf(thread, parentRow);
  const role = roleForCreatedThread(thread, parentRow?.role ?? null);
  // A metered launch is a new upstream root within an already admitted request.
  if (
    parentId === null &&
    thread.createdBy === "system" &&
    thread.creationSource === "server" &&
    thread.id.startsWith("factory:")
  ) {
    const dispatch = yield* reservedDispatch(sql, thread.projectId, thread.id, null);
    if (dispatch?.requestId) return yield* write(role, dispatch.requestId);
  }
  const joined = yield* sql`
    SELECT 1 FROM factory_thread_roles WHERE request_key = ${requestKey} LIMIT 1
  `;
  if (joined.length > 0) return yield* write(role, requestKey);
  // A subagent whose parent has no row belongs to a stock or pre-Q7 request: no row (no backfill).
  if (thread.lineage.relationshipToParent === "subagent") return;
  if (yield* admitsNewRequest(sql)) return yield* write(role, requestKey);
  yield* sql`
    INSERT INTO factory_stock_threads (thread_id, refused_at)
    VALUES (${thread.id}, ${now})
    ON CONFLICT (thread_id) DO NOTHING
  `;
});

/** B1-18 drain, read as FactoryDrainControl reads it (a test pins the two together). */
const admitsNewRequest = (sql: SqlClient.SqlClient) =>
  sql<{ readonly mode: string }>`
    SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1
  `.pipe(Effect.map(([row]) => (row?.mode ?? "open") === "open"));

/** Why a session start was refused (the named Blocked reason of the 02:39 ruling). */
export class FactoryThreadRoleRefused extends Schema.TaggedError<FactoryThreadRoleRefused>()(
  "FactoryThreadRoleRefused",
  {
    threadId: Schema.String,
    reason: Schema.Literals(["role_missing", "role_ambiguous"]),
  },
) {
  override get message(): string {
    return this.reason === "role_missing"
      ? `Factory thread ${this.threadId} has no role while its request has one; it does not start.`
      : `Factory thread ${this.threadId} has a role its lineage contradicts; it does not start.`;
  }
}

/** How a provider session for the thread starts: stock (no factory role) or by its role. */
export type FactoryLaunchRole = FactoryThreadRole | "stock";

/**
 * The launch gate's read (rule 7): the role table, synchronously, never the ingestor's tables or
 * a cache. Upstream's thread record supplies only the parent and root ids to look up.
 */
export const launchRole = Effect.fn("FactoryThreadRoles.launchRole")(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const own = yield* roleRow(sql, threadId);
  const [lineage] = yield* sql<{
    readonly parent_thread_id: string | null;
    readonly root_thread_id: string | null;
  }>`
    SELECT json_extract(payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
      json_extract(payload_json, '$.lineage.rootThreadId') AS root_thread_id
    FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
  `;
  const parentId = lineage?.parent_thread_id ?? (yield* spawnerOf(sql, threadId));
  const rootId = lineage?.root_thread_id ?? null;
  const parentRow = parentId === null ? undefined : yield* roleRow(sql, parentId);
  const rootRow = rootId === null || rootId === threadId ? undefined : yield* roleRow(sql, rootId);
  const parentRole = parentRow?.role;
  if (own !== undefined) {
    if (own.role === "pm" && parentRole === "builder") {
      return yield* new FactoryThreadRoleRefused({ threadId, reason: "role_ambiguous" });
    }
    return own.role satisfies FactoryLaunchRole;
  }
  if (parentRow !== undefined || rootRow !== undefined) {
    return yield* new FactoryThreadRoleRefused({ threadId, reason: "role_missing" });
  }
  return "stock" satisfies FactoryLaunchRole;
});

/**
 * The consistency check of the 02:39 ruling, reported rather than silent: factory threads whose
 * root has a role row but which have none of their own.
 */
export const threadsMissingRoles = Effect.fn("FactoryThreadRoles.threadsMissingRoles")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT t.thread_id FROM factory_threads t
      JOIN orchestration_v2_projection_threads p ON p.thread_id = t.thread_id
      WHERE NOT EXISTS (SELECT 1 FROM factory_thread_roles r WHERE r.thread_id = t.thread_id)
        AND EXISTS (
          SELECT 1 FROM factory_thread_roles r
          WHERE r.thread_id = json_extract(p.payload_json, '$.lineage.rootThreadId')
        )
      ORDER BY t.thread_id
    `;
    return rows.map((row) => row.thread_id);
  },
);
