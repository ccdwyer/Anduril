import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { FactoryTeamNotice } from "@t3tools/contracts/factoryTeamRequests";
import { ProviderOptionSelections } from "@t3tools/contracts/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { AgentTurn } from "../../workflows/WorkflowAgents.ts";
import type { ComputerCheckout } from "./TeamComputers.ts";

const target = {
  environmentId: EnvironmentId,
  projectId: ProjectId,
  root: Schema.String,
  repository: Schema.NullOr(Schema.String),
  computer: Schema.String,
  title: Schema.String,
};
const Binding = Schema.Struct({ ...target, key: Schema.String, description: Schema.String });
export type TeamBinding = typeof Binding.Type;
const bindingsJson = Schema.fromJsonString(Schema.Array(Binding));
const checkoutJson = Schema.fromJsonString(
  Schema.Struct({
    ...target,
    ready: Schema.Boolean,
    model: Schema.optional(
      Schema.Struct({
        instanceId: Schema.String,
        model: Schema.String,
        options: Schema.optional(ProviderOptionSelections),
      }),
    ),
  }),
);
const receiptJson = Schema.fromJsonString(AgentTurn);
const decodeBindings = Schema.decodeEffect(bindingsJson);
const encodeBindings = Schema.encodeEffect(bindingsJson);
const decodeCheckout = Schema.decodeEffect(checkoutJson);
const encodeCheckout = Schema.encodeEffect(checkoutJson);
const decodeReceipt = Schema.decodeEffect(receiptJson);
const encodeReceipt = Schema.encodeEffect(receiptJson);

// The result column predates notices. Escape replies with the same prefix so agent text stays text.
const noticePrefix = "team-notice:v1:";
const savedResult = Schema.fromJsonString(Schema.Union([FactoryTeamNotice, Schema.String]));
const decodeResult = Schema.decodeUnknownOption(savedResult);
const encodeResult = Schema.encodeSync(savedResult);
type Result = FactoryTeamNotice | string | null;
function readResult(value: string | null): Result {
  if (!value?.startsWith(noticePrefix)) return value;
  return Option.getOrElse(decodeResult(value.slice(noticePrefix.length)), () => value);
}
function writeResult(value: Result) {
  if (value === null || (typeof value === "string" && !value.startsWith(noticePrefix)))
    return value;
  return noticePrefix + encodeResult(value);
}

interface Owner {
  readonly projectId: ProjectId;
  readonly actorId: SteeringAuthorId;
}
interface RequestKey extends Owner {
  readonly requestId: string;
}
interface ChildKey extends RequestKey {
  readonly key: string;
}
interface TeamTask {
  readonly key: string;
  readonly task: string;
  readonly checkout: ComputerCheckout;
}
export interface TeamSubmission extends RequestKey {
  readonly prompt: string;
  readonly children: readonly TeamTask[];
}
type Ending = "completed" | "failed" | "stopped" | "unknown";
interface TeamChild extends TeamTask {
  readonly status: "pending" | "launching" | "running" | "not-started" | Ending;
  readonly receipt: AgentTurn | null;
  readonly result: Result;
}
export interface TeamRequest extends TeamSubmission {
  readonly stopRequested: boolean;
  readonly children: readonly TeamChild[];
}

export const teamMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_team_configs (
    project_id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    checkouts TEXT NOT NULL CHECK (json_valid(checkouts))
  )`;
  yield* sql`CREATE TABLE factory_team_requests (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    stop_requested INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0,1)),
    UNIQUE(project_id, actor_id, request_id)
  )`;
  yield* sql`CREATE INDEX factory_team_recent ON factory_team_requests(project_id, actor_id, id DESC)`;
  yield* sql`CREATE TABLE factory_team_tasks (
    parent INTEGER NOT NULL REFERENCES factory_team_requests(id),
    ordinal INTEGER NOT NULL,
    key TEXT NOT NULL,
    task TEXT NOT NULL,
    checkout TEXT NOT NULL CHECK (json_valid(checkout)),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','launching','running','completed','failed','stopped','not-started','unknown')),
    receipt TEXT CHECK (receipt IS NULL OR json_valid(receipt)),
    result TEXT,
    PRIMARY KEY (parent, key),
    CHECK (status NOT IN ('running','completed') OR receipt IS NOT NULL)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX factory_team_active ON factory_team_tasks(status)
    WHERE status IN ('pending','launching','running','unknown')`;
});

export const makeTeamStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const readConfig = Effect.fn("TeamStore.readConfig")(function* (projectId: ProjectId) {
    const [row] = yield* sql<{ revision: number; checkouts: string }>`
      SELECT revision, checkouts FROM factory_team_configs WHERE project_id=${projectId}`;
    return {
      revision: row?.revision ?? 0,
      checkouts: row ? yield* decodeBindings(row.checkouts) : [],
    };
  });

  const saveConfig = Effect.fn("TeamStore.saveConfig")(function* (input: {
    readonly projectId: ProjectId;
    readonly expectedRevision: number;
    readonly checkouts: readonly TeamBinding[];
  }) {
    const config = yield* encodeBindings(input.checkouts);
    const rows =
      input.expectedRevision === 0
        ? yield* sql`INSERT INTO factory_team_configs(project_id, revision, checkouts)
          VALUES (${input.projectId}, 1, ${config}) ON CONFLICT(project_id) DO NOTHING RETURNING revision`
        : yield* sql`UPDATE factory_team_configs SET revision=revision+1, checkouts=${config}
          WHERE project_id=${input.projectId} AND revision=${input.expectedRevision} RETURNING revision`;
    return rows.length === 1;
  });

  const submit = Effect.fn("TeamStore.submit")(function* (
    input: TeamSubmission & { readonly expectedRevision?: number },
  ) {
    const keys = input.children.map((child) => child.key.trim());
    if (!keys.length || keys.includes("") || new Set(keys).size !== keys.length) return false;
    const [row] = yield* sql<{ id: number }>`
      INSERT INTO factory_team_requests(project_id, actor_id, request_id, prompt)
      SELECT ${input.projectId}, ${input.actorId}, ${input.requestId}, ${input.prompt}
      WHERE ${input.expectedRevision ?? null} IS NULL OR ${input.expectedRevision ?? null} =
        COALESCE((SELECT revision FROM factory_team_configs WHERE project_id=${input.projectId}), 0)
      ON CONFLICT(project_id, actor_id, request_id) DO NOTHING RETURNING id`;
    if (!row) return false;
    for (const [ordinal, child] of input.children.entries()) {
      const checkout = yield* encodeCheckout(child.checkout);
      yield* sql`INSERT INTO factory_team_tasks(parent, ordinal, key, task, checkout)
        VALUES(${row.id}, ${ordinal}, ${child.key}, ${child.task}, ${checkout})`;
    }
    return true;
  }, sql.withTransaction);

  // An agent with a receipt can still be asked about, even after its status went unconfirmed.
  const reachable = sql`status IN ('running','unknown') AND receipt IS NOT NULL`;
  const read = Effect.fn("TeamStore.read")(function* (
    owner: Owner,
    requestId?: string,
    before?: string,
    include?: string,
  ) {
    const owned = sql`project_id=${owner.projectId} AND actor_id=${owner.actorId}`;
    const unfinished = sql`SELECT parent FROM factory_team_tasks WHERE status IN ('pending','launching','running','unknown')`;
    const page =
      requestId === undefined
        ? yield* sql<{ id: number; request_id: string }>`
      SELECT id, request_id FROM factory_team_requests WHERE ${owned} AND id NOT IN (${unfinished})
      ${before === undefined ? sql`` : sql`AND id < (SELECT id FROM factory_team_requests WHERE ${owned} AND request_id=${before})`}
      ORDER BY id DESC LIMIT 51`
        : [];
    const filter =
      requestId !== undefined
        ? sql`${owned} AND r.request_id=${requestId}`
        : sql`${owned} AND (r.id IN ${sql.in(page.slice(0, 50).map((row) => row.id))}
        OR r.request_id=${include ?? null}
        OR (${before === undefined ? 1 : 0} AND r.id IN (${unfinished})))`;
    const rows = yield* sql<{
      id: number;
      project_id: ProjectId;
      actor_id: SteeringAuthorId;
      request_id: string;
      prompt: string;
      stop_requested: number;
      key: string;
      task: string;
      checkout: string;
      status: TeamChild["status"];
      receipt: string | null;
      result: string | null;
    }>`SELECT r.id, r.project_id, r.actor_id, r.request_id, r.prompt, r.stop_requested,
        t.key, t.task, t.checkout, t.status, t.receipt, t.result
      FROM factory_team_requests r JOIN factory_team_tasks t ON t.parent=r.id
      WHERE ${filter} ORDER BY r.id DESC, t.ordinal`;
    const requests: TeamRequest[] = [];
    let parent: number | undefined;
    let children: TeamChild[] = [];
    for (const row of rows) {
      if (parent !== row.id) {
        parent = row.id;
        children = [];
        requests.push({
          projectId: row.project_id,
          actorId: row.actor_id,
          requestId: row.request_id,
          prompt: row.prompt,
          stopRequested: row.stop_requested === 1,
          children,
        });
      }
      const checkout = yield* decodeCheckout(row.checkout);
      children.push({
        key: row.key,
        task: row.task,
        checkout: { ...checkout, model: checkout.model },
        status: row.status,
        result: readResult(row.result),
        receipt: row.receipt === null ? null : yield* decodeReceipt(row.receipt),
      });
    }
    return { requests, nextCursor: page.length > 50 ? page[49]?.request_id : undefined };
  });

  // One unreadable row must not keep the other agents from being resumed or stopped.
  const reachableAgents = Effect.fn("TeamStore.reachableAgents")(function* (request?: RequestKey) {
    const rows = yield* sql<{
      project_id: ProjectId;
      actor_id: SteeringAuthorId;
      request_id: string;
      key: string;
      environment: string | null;
      receipt: string;
    }>`SELECT r.project_id, r.actor_id, r.request_id, t.key, t.receipt,
        json_extract(t.checkout, '$.environmentId') AS environment
      FROM factory_team_tasks t JOIN factory_team_requests r ON t.parent=r.id
      WHERE ${reachable} AND ${
        request === undefined
          ? sql`1=1`
          : sql`r.project_id=${request.projectId} AND r.actor_id=${request.actorId}
              AND r.request_id=${request.requestId}`
      } ORDER BY r.id DESC, t.ordinal`;
    const agents = yield* Effect.forEach(rows, (row) => {
      const key: ChildKey = {
        projectId: row.project_id,
        actorId: row.actor_id,
        requestId: row.request_id,
        key: row.key,
      };
      return decodeReceipt(row.receipt).pipe(
        Effect.map((receipt) => [{ key, receipt, machine: row.environment ?? "" }]),
        Effect.catch(() =>
          Effect.logWarning("Skipped an unreadable team agent", { key }).pipe(Effect.as([])),
        ),
      );
    });
    return agents.flat();
  });
  const stopRequested = Effect.fn("TeamStore.stopRequested")(function* (input: RequestKey) {
    const [row] = yield* sql<{ stop_requested: number }>`SELECT stop_requested
      FROM factory_team_requests WHERE project_id=${input.projectId}
        AND actor_id=${input.actorId} AND request_id=${input.requestId}`;
    return row?.stop_requested === 1;
  });

  const childRow = (input: ChildKey) => sql`key=${input.key} AND parent=(
    SELECT id FROM factory_team_requests WHERE project_id=${input.projectId}
      AND actor_id=${input.actorId} AND request_id=${input.requestId})`;
  const requestStop = Effect.fn("TeamStore.requestStop")(function* (input: RequestKey) {
    const [row] = yield* sql<{ id: number }>`UPDATE factory_team_requests SET stop_requested=1
      WHERE project_id=${input.projectId} AND actor_id=${input.actorId}
        AND request_id=${input.requestId} RETURNING id`;
    if (!row) return false;
    yield* sql`UPDATE factory_team_tasks SET status='stopped'
      WHERE parent=${row.id} AND status='pending'`;
    return true;
  }, sql.withTransaction);
  const claim = Effect.fn("TeamStore.claim")(function* (input: ChildKey) {
    const rows = yield* sql`UPDATE factory_team_tasks SET status='launching'
      WHERE ${childRow(input)} AND status='pending' RETURNING key`;
    return rows.length === 1;
  });
  const missingReceipts = Effect.fn("TeamStore.missingReceipts")(function* () {
    const rows = yield* sql<{
      projectId: ProjectId;
      actorId: SteeringAuthorId;
      requestId: string;
      key: string;
      checkout: string;
    }>`
      SELECT project_id AS projectId, actor_id AS actorId, request_id AS requestId, key, checkout
      FROM factory_team_tasks JOIN factory_team_requests ON parent=id
      WHERE status='unknown' AND receipt IS NULL`;
    return (yield* Effect.forEach(rows, ({ checkout, ...key }) =>
      decodeCheckout(checkout).pipe(
        Effect.map((c) => [{ key, checkout: { ...c, model: c.model } }]),
        Effect.orElseSucceed(() => []),
      ),
    )).flat();
  });
  const recordLaunch = Effect.fn("TeamStore.recordLaunch")(function* (
    input: ChildKey & {
      readonly receipt: AgentTurn;
      readonly recovered?: boolean;
    },
  ) {
    const receipt = yield* encodeReceipt(input.receipt);
    const rows =
      yield* sql`UPDATE factory_team_tasks SET status='running', result=NULL, receipt=${receipt}
      WHERE ${childRow(input)} AND status=${input.recovered ? "unknown" : "launching"} AND receipt IS NULL RETURNING key`;
    return rows.length === 1;
  });
  const finish = Effect.fn("TeamStore.finish")(function* (
    input: ChildKey & {
      readonly status: Ending | "not-started";
      readonly result: Result;
    },
  ) {
    const rows =
      yield* sql`UPDATE factory_team_tasks SET status=${input.status}, result=${writeResult(input.result)}
      WHERE ${childRow(input)} AND (((${reachable}) AND ${input.status}<>'not-started') OR (status='launching' AND ${input.status}<>'completed') OR (status='unknown' AND receipt IS NULL AND ${input.status} IN ('unknown','failed')))
      RETURNING key`;
    return rows.length === 1;
  });

  // Run only at coordinator startup. An interrupted provider call may already have started a turn.
  const markAbandonedLaunches = Effect.fn("TeamStore.markAbandonedLaunches")(function* () {
    yield* sql`UPDATE factory_team_tasks SET status='not-started' WHERE status='pending'`;
    yield* sql`UPDATE factory_team_tasks SET status='unknown' WHERE status='launching'`;
  }, sql.withTransaction);
  return {
    readConfig,
    saveConfig,
    submit,
    claim,
    recordLaunch,
    missingReceipts,
    finish,
    requestStop,
    markAbandonedLaunches,
    getRequest: (input: RequestKey) =>
      read(input, input.requestId).pipe(Effect.map(({ requests }) => requests[0] ?? null)),
    listRequests: (owner: Owner) => read(owner).pipe(Effect.map((page) => page.requests)),
    page: (owner: Owner, before?: string, include?: string) =>
      read(owner, undefined, before, include),
    reachableAgents,
    stopRequested,
  };
});
