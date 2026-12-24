// oxlint-disable-next-line effecttsgo/node-builtin-import -- Mint random leases and store only their SHA-256 digests.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { uploadSnapshot, downloadSnapshot, maxPackBytes } from "./SnapshotObjects.ts";
import type * as Statement from "effect/sql/Statement";
import {
  ActionPin,
  type Claim,
  CheckNotRunReason,
  IndeterminateReason,
  ProgramName,
  JobSpec,
  type JobView,
  Receipt,
  ReviewInput,
  ReviewResult,
  WorkerOffer,
} from "./Protocol.ts";
import type { ReviewRoute } from "./AgentRoutes.ts";

const isAgent = (action: string) => action === "review.codex" || action === "build.codex";
const isPg = (sql: SqlClient.SqlClient) =>
  sql.onDialectOrElse({ pg: () => true, orElse: () => false });
// A shared queue must fence leases by the database clock, independent of coordinator skew.
const queueTime = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return isPg(sql)
    ? sql`FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint`
    : sql`${yield* Clock.currentTimeMillis}`;
});
const leaseLimit = (sql: SqlClient.SqlClient, now: Statement.Fragment) =>
  isPg(sql) ? sql`LEAST(deadline_ms,${now}+${leaseMs})` : sql`MIN(deadline_ms,${now}+${leaseMs})`;

// Every lease is capped by the original workflow deadline, even if its waiter disconnects.
const leaseMs = 30_000;
const leaseTiming = (row: Pick<Row, "lease_until_ms" | "updated_at_ms">) => ({
  leaseUntilMs: Number(row.lease_until_ms),
  leaseDurationMs: Number(row.lease_until_ms) - Number(row.updated_at_ms),
});
const digest = (token: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(token).digest("hex");

export class JobStoreError extends Schema.TaggedError<
  JobStoreError,
  { readonly brand: unique symbol }
>()("JobStoreError", {
  reason: Schema.Literals(["conflict", "not-found", "lease", "storage"]),
  message: Schema.String,
}) {}
const isJobStoreError = Schema.is(JobStoreError);
const isJobSpec = Schema.is(JobSpec);
const isReceipt = Schema.is(Receipt);
const isIndeterminateReason = Schema.is(IndeterminateReason);
const isCheckNotRunReason = Schema.is(CheckNotRunReason);
const isProgramName = Schema.is(ProgramName);
const isWorkerOffer = Schema.is(WorkerOffer);
const inputJson = Schema.fromJsonString(ReviewInput);
const resultJson = Schema.fromJsonString(
  Schema.Struct({
    ...ReviewResult.fields,
    patchSha256: Schema.optionalKey(JobSpec.fields.contentSha256),
  }),
);
const isReviewResult = Schema.is(ReviewResult);
const encodeInput = Schema.encodeEffect(inputJson);
const decodeInput = Schema.decodeUnknownEffect(inputJson);
const encodeResult = Schema.encodeEffect(resultJson);
const decodeResult = Schema.decodeUnknownEffect(resultJson);
const isReviewInput = Schema.is(ReviewInput);
const atomic = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect));
const encodePins = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(ActionPin)));
const refused = (reason: JobStoreError["reason"], message: string) =>
  new JobStoreError({ reason, message });
const sanitize = Effect.mapError((error: unknown) =>
  isJobStoreError(error) ? error : refused("storage", "Could not access distributed jobs."),
);
const invalidLease = () => refused("lease", "A current worker lease is required.");

interface Row {
  job_id: string;
  project_id: string;
  request_id: string;
  run_id: string;
  step_id: string;
  action_id: string;
  content_sha256: string;
  revision: string;
  capability: string;
  version: number;
  timeout_ms: number;
  state: JobView["state"];
  worker_id: string | null;
  lease_until_ms: number;
  created_at_ms: number;
  updated_at_ms: number;
  ok: number | null;
  exit_code: number | null;
  output_sha256: string | null;
  indeterminate_reason?: IndeterminateReason | null;
  check_not_run_reason?: CheckNotRunReason | null;
  check_not_run_program?: string | null;
}
const spec = (r: Row): JobSpec => ({
  jobId: r.job_id,
  projectId: r.project_id,
  requestId: r.request_id,
  runId: r.run_id,
  stepId: r.step_id,
  actionId: r.action_id,
  contentSha256: r.content_sha256,
  revision: r.revision,
  capability: r.capability,
  version: Number(r.version),
  timeoutMs: r.timeout_ms,
});
const view = (r: Row): JobView => ({
  job: spec(r),
  state: r.state,
  workerId: r.worker_id,
  createdAtMs: Number(r.created_at_ms),
  updatedAtMs: Number(r.updated_at_ms),
  receipt:
    r.output_sha256 === null
      ? null
      : { ok: r.ok === 1, exitCode: r.exit_code, outputSha256: r.output_sha256 },
  ...(r.indeterminate_reason ? { indeterminateReason: r.indeterminate_reason } : {}),
  ...(r.check_not_run_reason
    ? {
        checkNotRun: {
          reason: r.check_not_run_reason,
          ...(r.check_not_run_program ? { program: r.check_not_run_program } : {}),
        },
      }
    : {}),
});

// Expiry is durable on observation. Neither a lost worker nor an unavailable worker
// can leave an open job indefinitely, and no ambiguous execution is ever replayed.
const expire = Effect.fn("JobStore.expire")(function* (scope?: Statement.Fragment) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* queueTime;
  yield* sql`UPDATE factory_distributed_jobs SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'indeterminate' END,lease_digest=NULL,updated_at_ms=${now}
 WHERE ${scope ?? sql`TRUE`} AND ((state='running' AND lease_until_ms<=${now}) OR (state='queued' AND deadline_ms<=${now}))`;
  const time: Statement.Fragment = now;
  return time;
});

export const sweepExpired = Effect.asVoid(atomic(expire()));

export const activeClaimsByWorker = Effect.fn("JobStore.activeClaimsByWorker")(function* (
  ids: ReadonlyArray<string>,
  projectId?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* queueTime;
  const rows = yield* sql<{
    worker_id: string;
    busy: number | string;
    project_busy: number | string;
    next_expiry: number | string | null;
  }>`
      SELECT worker_id, COUNT(*) AS busy,
             COUNT(*) FILTER (WHERE project_id = ${projectId ?? null}) AS project_busy,
             MIN(lease_until_ms) FILTER (WHERE project_id = ${projectId ?? null}) AS next_expiry
      FROM factory_distributed_jobs
      WHERE state='running' AND lease_until_ms > ${now} AND worker_id IN ${sql.in([...ids])}
      GROUP BY worker_id`;
  return new Map(
    rows.map((row) => [
      row.worker_id,
      {
        busy: Number(row.busy),
        project:
          row.next_expiry === null
            ? null
            : { count: Number(row.project_busy), nextExpiryAtMs: Number(row.next_expiry) },
      },
    ]),
  );
}, sanitize);

export const status = Effect.fn("JobStore.status")(
  function* (jobId: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* expire(sql`job_id=${jobId}`);
    const [row] = yield* sql<Row>`SELECT * FROM factory_distributed_jobs WHERE job_id=${jobId}`;
    return row ? view(row) : null;
  },
  atomic,
  sanitize,
);

/** Open queued jobs, with the worker an agent job is pinned to. Read-only, so it never expires rows. */
export const queued = Effect.fn("JobStore.queued")(function* (projectId: string) {
  const sql = yield* SqlClient.SqlClient;
  const pinned = isPg(sql)
    ? sql`r.input_json::jsonb->>'workerId'`
    : sql`json_extract(r.input_json,'$.workerId')`;
  const rows = yield* sql<{ capability: string; deadline_ms: number; pinned: string | null }>`
SELECT j.capability,j.deadline_ms,${pinned} AS pinned FROM factory_distributed_jobs j
LEFT JOIN factory_distributed_reviews r ON r.job_id=j.job_id
WHERE j.project_id=${projectId} AND j.state='queued' AND j.deadline_ms>${yield* queueTime}`;
  return rows.map((row) => ({
    capability: row.capability,
    deadlineMs: Number(row.deadline_ms),
    workerId: row.pinned,
  }));
}, sanitize);

export const listPage = Effect.fn("JobStore.listPage")(
  function* (projectId: string, beforeJobId?: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* expire(sql`project_id=${projectId}`);
    // Resolve the boundary in this project. New arrivals and status changes never shift older pages.
    const boundary =
      beforeJobId === undefined
        ? sql`TRUE`
        : sql`(created_at_ms,rowid) < (SELECT created_at_ms,rowid FROM factory_distributed_jobs
      WHERE project_id=${projectId} AND job_id=${beforeJobId})`;
    const rows =
      yield* sql<Row>`SELECT * FROM factory_distributed_jobs WHERE project_id=${projectId}
 AND ${boundary} ORDER BY created_at_ms DESC,rowid DESC LIMIT 101`;
    return {
      jobs: rows.slice(0, 100).map(view),
      ...(rows.length > 100 ? { next: rows[99]!.job_id } : {}),
    };
  },
  atomic,
  sanitize,
);

export const list = (projectId: string) =>
  listPage(projectId).pipe(Effect.map((page) => page.jobs));

interface Snapshot {
  readonly bytes: Uint8Array;
  readonly commitment: string;
  readonly scope: string | null;
  readonly existing: boolean;
}
// No SQL writer lock during object transfer. If startup or insertion fails after the
// PUT, bucket lifecycle cleanup handles the orphan. Never upload again on replay.
const stage = Effect.fn("JobStore.stage")(function* (job: JobSpec, snapshot?: Uint8Array) {
  if (!snapshot) return undefined;
  if (snapshot.byteLength < 1 || snapshot.byteLength > maxPackBytes)
    return yield* refused("conflict", "Invalid snapshot size.");
  const bytes = new Uint8Array(snapshot);
  const sql = yield* SqlClient.SqlClient;
  const [existing] = yield* sql`SELECT 1 FROM factory_distributed_jobs WHERE job_id=${job.jobId}`;
  const commitment = digest(bytes);
  const scope = existing ? null : yield* uploadSnapshot(job.projectId, bytes, commitment);
  return { bytes, commitment, scope, existing: !!existing };
}, sanitize);

const insert = Effect.fn("JobStore.insert")(
  function* (job: JobSpec, review?: ReviewInput, snapshot?: Snapshot) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* queueTime;
    const [inserted] = yield* sql`INSERT INTO factory_distributed_jobs
 (job_id,project_id,request_id,run_id,step_id,action_id,content_sha256,revision,capability,version,timeout_ms,
 state,created_at_ms,updated_at_ms,deadline_ms)
 VALUES (${job.jobId},${job.projectId},${job.requestId},${job.runId},${job.stepId},${job.actionId},
 ${job.contentSha256},${job.revision},${job.capability},${job.version},${job.timeoutMs},
 'queued',${now},${now},${now}+${job.timeoutMs})
 ON CONFLICT DO NOTHING RETURNING job_id`;
    if (!inserted) {
      const [original] = yield* sql<{ pack_sha256: string }>`
        SELECT pack_sha256 FROM factory_distributed_snapshots WHERE job_id=${job.jobId}`;
      if (original?.pack_sha256 !== snapshot?.commitment)
        return yield* refused("conflict", "Snapshot differs from the original request.");
    } else if (snapshot !== undefined) {
      const { bytes, commitment, scope } = snapshot;
      if (snapshot.existing) return yield* refused("conflict", "Snapshot changed during replay.");
      yield* sql`INSERT INTO factory_distributed_snapshots(job_id,pack,pack_sha256,object_scope,pack_bytes)
        VALUES (${job.jobId},${scope === null ? bytes : null},${commitment},${scope},${bytes.length})`;
    }
    if (review) {
      const encoded = yield* encodeInput(review);
      const commitment = digest(encoded);
      if (inserted) {
        yield* sql`INSERT INTO factory_distributed_reviews(job_id,input_digest,input_json)
        VALUES (${job.jobId},${commitment},${encoded})`;
      } else {
        const [same] = yield* sql`SELECT 1 FROM factory_distributed_reviews
        WHERE job_id=${job.jobId} AND input_digest=${commitment}`;
        if (!same)
          return yield* refused("conflict", "Review input differs from the original request.");
      }
    }
    const current = yield* status(job.jobId);
    if (
      !current ||
      Object.entries(current.job).some(([key, value]) => job[key as keyof JobSpec] !== value)
    )
      return yield* refused("conflict", "This job or step already has a different specification.");
    return current;
  },
  atomic,
  sanitize,
);

// Another Git build can pack the same revision into different bytes, so a replay is matched
// on the stored job and is never packed or queued again. Null when the job does not exist.
export const replay = Effect.fn("JobStore.replay")(function* (
  job: JobSpec,
  staged: boolean,
  review?: ReviewInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const current = yield* status(job.jobId);
  if (!current) return null;
  const [snapshot] =
    yield* sql`SELECT 1 FROM factory_distributed_snapshots WHERE job_id=${job.jobId}`;
  if (!!snapshot !== staged)
    return yield* refused("conflict", "Snapshot differs from the original request.");
  if (review) {
    const [same] = yield* sql`SELECT 1 FROM factory_distributed_reviews
      WHERE job_id=${job.jobId} AND input_digest=${digest(yield* encodeInput(review))}`;
    if (!same) return yield* refused("conflict", "Review input differs from the original request.");
  }
  if (Object.entries(current.job).some(([key, value]) => job[key as keyof JobSpec] !== value))
    return yield* refused("conflict", "This job or step already has a different specification.");
  return current;
}, sanitize);

export const enqueue = Effect.fn("JobStore.enqueue")(function* <E = never>(
  job: JobSpec,
  snapshot?: Uint8Array,
  verifyAfterStaging?: Effect.Effect<void, E>,
) {
  if (!isJobSpec(job) || isAgent(job.actionId))
    return yield* refused("conflict", "Invalid check specification.");
  const spec = { ...job };
  const staged = yield* stage(spec, snapshot);
  if (staged && verifyAfterStaging) yield* verifyAfterStaging;
  return yield* insert(spec, undefined, staged);
});

export const enqueueReview = Effect.fn("JobStore.enqueueReview")(function* <E = never>(
  job: JobSpec,
  input: ReviewInput,
  snapshot?: Uint8Array,
  verifyAfterStaging?: Effect.Effect<void, E>,
  /** Queues the job inside the caller's transaction, so its last check and the insert are one step. */
  admit: (
    queue: Effect.Effect<JobView, JobStoreError, SqlClient.SqlClient>,
  ) => Effect.Effect<JobView, JobStoreError | E, SqlClient.SqlClient> = (queue) => queue,
) {
  if (!isJobSpec(job) || !isAgent(job.actionId) || !isReviewInput(input))
    return yield* refused("conflict", "Invalid review specification.");
  const spec = { ...job };
  const review = { ...input };
  const staged = yield* stage(spec, snapshot);
  if (staged && verifyAfterStaging) yield* verifyAfterStaging;
  return yield* admit(insert(spec, review, staged));
});

export const reviewResult = Effect.fn("JobStore.reviewResult")(function* (jobId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    result_json: string;
    output_sha256: string;
    action_id: string;
  }>`SELECT r.result_json,j.output_sha256,j.action_id
    FROM factory_distributed_reviews r JOIN factory_distributed_jobs j ON j.job_id=r.job_id
    WHERE r.job_id=${jobId} AND j.action_id IN ('review.codex','build.codex') AND j.state='passed'`;
  if (!row) return null;
  const { patchSha256, ...result } = yield* decodeResult(row.result_json);
  if (
    !isReviewResult(result) ||
    digest(result.text) !== row.output_sha256 ||
    (row.action_id === "build.codex") !== (result.patch !== undefined) ||
    (result.patch === undefined ? undefined : digest(result.patch)) !== patchSha256
  )
    return yield* refused("storage", "Review result integrity check failed.");
  return result;
}, sanitize);

export const cancelQueuedForAction = Effect.fn("JobStore.cancelQueuedForAction")(
  function* (actionId: string, version: number, contentSha256: string) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* expire();
    const cancelled = yield* sql<{ readonly job_id: string }>`UPDATE factory_distributed_jobs
 SET state='cancelled',lease_digest=NULL,updated_at_ms=${now}
 WHERE state='queued' AND action_id=${actionId} AND version=${version} AND content_sha256=${contentSha256}
 RETURNING job_id`;
    return cancelled.length;
  },
  atomic,
  sanitize,
);
// Builds were switched off for the project: work no worker has started yet does not start.
export const cancelQueuedForProject = Effect.fn("JobStore.cancelQueuedForProject")(
  // Null cancels every project's queued jobs, for when builds stop being allowed on the server.
  function* (projectId: string | null) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* expire();
    const cancelled = yield* projectId === null
      ? sql<{ readonly job_id: string }>`UPDATE factory_distributed_jobs
 SET state='cancelled',lease_digest=NULL,updated_at_ms=${now}
 WHERE state='queued'
 RETURNING job_id`
      : sql<{ readonly job_id: string }>`UPDATE factory_distributed_jobs
 SET state='cancelled',lease_digest=NULL,updated_at_ms=${now}
 WHERE state='queued' AND project_id=${projectId}
 RETURNING job_id`;
    return cancelled.map((row) => row.job_id);
  },
  atomic,
  sanitize,
);
// The run ended, so a check it queued has nobody to answer to.
export const cancelQueuedForRuns = Effect.fn("JobStore.cancelQueuedForRuns")(
  function* (runIds: ReadonlyArray<string>) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_distributed_jobs
 SET state='cancelled',lease_digest=NULL,updated_at_ms=${yield* queueTime}
 WHERE state='queued' AND run_id IN ${sql.in(runIds)}`;
  },
  atomic,
  sanitize,
);
// Snapshot identity while the switch write is serialized. Queue clocks can differ from the server's.
export const queuedBuildIds = Effect.fn("JobStore.queuedBuildIds")(function* (
  projectId: string | null,
) {
  const sql = yield* SqlClient.SqlClient;
  if (!isPg(sql)) {
    const [present] = yield* sql`SELECT 1 AS present FROM sqlite_master
      WHERE type = 'table' AND name = 'factory_distributed_jobs'`;
    if (!present) return [];
  }
  const scope = projectId === null ? sql`1=1` : sql`project_id=${projectId}`;
  const rows = yield* sql<{ job_id: string }>`SELECT job_id FROM factory_distributed_jobs
    WHERE state='queued' AND ${scope} AND deadline_ms > ${yield* queueTime}`;
  return rows.map((row) => row.job_id);
});

export const cancelQueuedBuilds = Effect.fn("JobStore.cancelQueuedBuilds")(function* (
  ids: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  for (let i = 0; i < ids.length; i += 500) {
    yield* sql`UPDATE factory_distributed_jobs SET state='cancelled',lease_digest=NULL,
      updated_at_ms=${yield* queueTime} WHERE state='queued' AND job_id IN ${sql.in(ids.slice(i, i + 500))}`;
  }
});
// Ends builds nobody has picked up unless they are for this builder. Never touches a running build,
// so nothing it cancels was sent or charged. Returns the dispatches it stopped.
export const cancelQueuedBuildsExcept = Effect.fn("JobStore.cancelQueuedBuildsExcept")(
  function* (projectId: string, builder: ReviewRoute | null) {
    const sql = yield* SqlClient.SqlClient;
    if (!isPg(sql)) {
      const [present] = yield* sql`SELECT 1 AS present FROM sqlite_master
        WHERE type = 'table' AND name = 'factory_distributed_snapshots'`;
      if (!present) return [];
    }
    const now = yield* expire(sql`project_id=${projectId}`);
    const input = (key: "workerId" | "model") =>
      isPg(sql)
        ? sql`r.input_json::jsonb->>${sql.literal(`'${key}'`)}`
        : sql`json_extract(r.input_json,${`$.${key}`})`;
    const kept = builder
      ? sql`content_sha256=${builder.contentSha256} AND capability=${builder.capability}
          AND ${builder.syncFromCoordinator ? sql`` : sql`NOT`} EXISTS (
            SELECT 1 FROM factory_distributed_snapshots s WHERE s.job_id=factory_distributed_jobs.job_id)
          AND job_id IN (SELECT r.job_id FROM factory_distributed_reviews r
            WHERE ${input("workerId")}=${builder.workerId} AND ${input("model")}=${builder.model})`
      : sql`FALSE`;
    const rows = yield* sql<{ step_id: string }>`UPDATE factory_distributed_jobs
 SET state='cancelled',lease_digest=NULL,updated_at_ms=${now}
 WHERE state='queued' AND action_id='build.codex' AND project_id=${projectId} AND NOT (${kept})
 RETURNING step_id`;
    return rows.map((row) => row.step_id);
  },
  atomic,
  sanitize,
);
// A removed worker can no longer renew or report, so end its leases now rather than at expiry.
// Agent jobs pinned to it can never start elsewhere, so cancel those too.
export const endForRemovedWorker = Effect.fn("JobStore.endForRemovedWorker")(
  function* (workerId: string) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* expire();
    yield* sql`UPDATE factory_distributed_jobs SET state='indeterminate',lease_digest=NULL,updated_at_ms=${now}
 WHERE state='running' AND worker_id=${workerId}`;
    const pinned = isPg(sql)
      ? sql`r.input_json::jsonb->>'workerId'=${workerId}`
      : sql`json_extract(r.input_json,'$.workerId')=${workerId}`;
    yield* sql`UPDATE factory_distributed_jobs SET state='cancelled',lease_digest=NULL,updated_at_ms=${now}
 WHERE state='queued' AND action_id IN ('review.codex','build.codex') AND job_id IN (
 SELECT r.job_id FROM factory_distributed_reviews r WHERE ${pinned})`;
  },
  atomic,
  sanitize,
);
export const claim = Effect.fn("JobStore.claim")(
  function* (offer: WorkerOffer) {
    if (!isWorkerOffer(offer)) return yield* refused("conflict", "Invalid worker offer.");
    const sql = yield* SqlClient.SqlClient;
    // A worker may poll through multiple coordinators. Serialize capacity checks
    // per worker, then skip rows already being claimed by other workers.
    if (isPg(sql))
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${offer.workerId}, 4711))`;
    const now = yield* expire();
    const token = NodeCrypto.randomBytes(32).toString("hex");
    const pins = yield* encodePins(offer.actions);
    const eligible = isPg(sql)
      ? sql`
 AND EXISTS (SELECT 1 FROM jsonb_array_elements(${pins}::jsonb) pin
 WHERE pin.value->>'projectId'=j.project_id
 AND pin.value->>'actionId'=j.action_id
 AND pin.value->>'contentSha256'=j.content_sha256
 AND (pin.value->>'version')::bigint=j.version
 AND ((j.action_id NOT IN ('review.codex','build.codex') AND pin.value->>'model' IS NULL)
 OR (j.action_id IN ('review.codex','build.codex') AND EXISTS (
   SELECT 1 FROM factory_distributed_reviews r WHERE r.job_id=j.job_id
   AND r.input_json::jsonb->>'workerId'=${offer.workerId}
   AND r.input_json::jsonb->>'model'=pin.value->>'model')))
 AND jsonb_exists(pin.value->'capabilities',j.capability))
`
      : sql`AND EXISTS (SELECT 1 FROM json_each(${pins}) pin
 WHERE json_extract(pin.value,'$.projectId')=j.project_id
 AND json_extract(pin.value,'$.actionId')=j.action_id
 AND json_extract(pin.value,'$.contentSha256')=j.content_sha256
 AND json_extract(pin.value,'$.version')=j.version
 AND ((j.action_id NOT IN ('review.codex','build.codex') AND json_extract(pin.value,'$.model') IS NULL)
 OR (j.action_id IN ('review.codex','build.codex') AND EXISTS (
   SELECT 1 FROM factory_distributed_reviews r WHERE r.job_id=j.job_id
   AND json_extract(r.input_json,'$.workerId')=${offer.workerId}
   AND json_extract(r.input_json,'$.model')=json_extract(pin.value,'$.model'))))
 AND j.capability IN (SELECT value FROM json_each(pin.value,'$.capabilities')))`;
    const lock = isPg(sql) ? sql`FOR UPDATE OF j SKIP LOCKED` : sql``;
    const [row] = yield* sql<Row>`UPDATE factory_distributed_jobs
 SET state='running',worker_id=${offer.workerId},lease_digest=${digest(token)},
 lease_until_ms=${leaseLimit(sql, now)},updated_at_ms=${now}
 WHERE rowid=(
 SELECT j.rowid FROM factory_distributed_jobs j WHERE j.state='queued' AND j.deadline_ms>${now}
 ${eligible}
 ORDER BY j.created_at_ms,j.rowid LIMIT 1 ${lock})
 AND (SELECT COUNT(*) FROM factory_distributed_jobs WHERE state='running' AND worker_id=${offer.workerId})<${offer.slots}
 RETURNING *`;
    if (!row) return null;
    const claim: Claim = {
      job: spec(row),
      leaseToken: token,
      ...leaseTiming(row),
    };
    if (!isAgent(row.action_id)) return claim;
    const [record] = yield* sql<{
      input_json: string;
      input_digest: string;
    }>`SELECT input_json,input_digest
    FROM factory_distributed_reviews WHERE job_id=${row.job_id}`;
    if (!record || digest(record.input_json) !== record.input_digest)
      return yield* refused("storage", "Review input integrity check failed.");
    const { model, prompt } = yield* decodeInput(record.input_json);
    return { ...claim, review: { model, prompt } } satisfies Claim;
  },
  atomic,
  sanitize,
);

const snapshotLease = Effect.fn("JobStore.snapshotLease")(function* (
  workerId: string,
  jobId: string,
  leaseToken: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* queueTime;
  return sql`j.worker_id=${workerId} AND j.job_id=${jobId} AND j.state='running'
       AND j.lease_digest=${digest(leaseToken)} AND j.lease_until_ms>${now} AND j.deadline_ms>${now}`;
});

export const assertSnapshotLease = Effect.fn("JobStore.assertSnapshotLease")(
  function* (workerId: string, jobId: string, leaseToken: string) {
    const sql = yield* SqlClient.SqlClient;
    const lease = yield* snapshotLease(workerId, jobId, leaseToken);
    const [row] = yield* sql`SELECT 1 FROM factory_distributed_jobs j WHERE ${lease}`;
    if (!row) return yield* invalidLease();
  },
  atomic,
  sanitize,
);

const readSnapshotRow = Effect.fn("JobStore.readSnapshotRow")(function* (
  workerId: string,
  jobId: string,
  leaseToken: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const lease = yield* snapshotLease(workerId, jobId, leaseToken);
  const [row] = yield* sql<{
    project_id: string;
    pack: Uint8Array | null;
    pack_sha256: string | null;
    object_scope: string | null;
    pack_bytes: number | null;
  }>`SELECT j.project_id,s.pack,s.pack_sha256,s.object_scope,s.pack_bytes FROM factory_distributed_jobs j
    LEFT JOIN factory_distributed_snapshots s ON s.job_id=j.job_id WHERE ${lease}`;
  if (!row) return yield* invalidLease();
  return row;
}, atomic);

export const readSnapshot = Effect.fn("JobStore.readSnapshot")(function* (
  workerId: string,
  jobId: string,
  leaseToken: string,
) {
  const row = yield* readSnapshotRow(workerId, jobId, leaseToken);
  if (row.object_scope !== null && row.pack_sha256 !== null && row.pack_bytes !== null) {
    const bytes = yield* downloadSnapshot(
      row.project_id,
      row.object_scope,
      row.pack_sha256,
      row.pack_bytes,
    );
    yield* assertSnapshotLease(workerId, jobId, leaseToken);
    return bytes;
  }
  if (!row.pack) return yield* refused("not-found", "No snapshot for this job.");
  if (
    (row.pack_bytes !== null && row.pack_bytes !== row.pack.length) ||
    digest(row.pack) !== row.pack_sha256
  )
    return yield* refused("storage", "Snapshot integrity check failed.");
  return row.pack;
}, sanitize);

export const renew = Effect.fn("JobStore.renew")(
  function* (workerId: string, jobId: string, leaseToken: string) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* queueTime;
    const [row] = yield* sql<
      Pick<Row, "lease_until_ms" | "updated_at_ms">
    >`UPDATE factory_distributed_jobs
 SET lease_until_ms=${leaseLimit(sql, now)},updated_at_ms=${now}
 WHERE job_id=${jobId} AND worker_id=${workerId} AND state='running'
 AND lease_digest=${digest(leaseToken)} AND lease_until_ms>${now} RETURNING lease_until_ms,updated_at_ms`;
    if (!row) return yield* invalidLease();
    return leaseTiming(row);
  },
  atomic,
  sanitize,
);

export const finish = Effect.fn("JobStore.finish")(
  function* (workerId: string, jobId: string, leaseToken: string, receipt: Receipt) {
    if (!isReceipt(receipt)) return yield* refused("conflict", "Invalid remote job receipt.");
    const sql = yield* SqlClient.SqlClient;
    const now = yield* queueTime;
    const hash = digest(leaseToken);
    if (receipt.review && (!receipt.ok || digest(receipt.review.text) !== receipt.outputSha256))
      return yield* refused("conflict", "Invalid remote review receipt.");
    const encodedResult = receipt.review
      ? yield* encodeResult({
          ...receipt.review,
          ...(receipt.review.patch === undefined
            ? {}
            : { patchSha256: digest(receipt.review.patch) }),
        })
      : null;
    const [row] = yield* sql<Row>`UPDATE factory_distributed_jobs
 SET state=${receipt.ok ? "passed" : "failed"},ok=${Number(receipt.ok)},exit_code=${receipt.exitCode},
 output_sha256=${receipt.outputSha256},updated_at_ms=${now}
 WHERE job_id=${jobId} AND worker_id=${workerId} AND state='running'
 AND lease_digest=${hash} AND lease_until_ms>${now}
 AND deadline_ms>${now} RETURNING *`;
    if (row) {
      if ((isAgent(row.action_id) && receipt.ok) !== (encodedResult !== null))
        return yield* refused("conflict", "Receipt type does not match this job.");
      if ((row.action_id === "build.codex" && receipt.ok) !== (receipt.review?.patch !== undefined))
        return yield* refused("conflict", "Patch type does not match this job.");
      if (encodedResult !== null) {
        const [stored] =
          yield* sql`UPDATE factory_distributed_reviews SET result_json=${encodedResult} WHERE job_id=${jobId} RETURNING job_id`;
        if (!stored) return yield* refused("storage", "Missing review record.");
      }
      return view(row);
    }
    // A lost acknowledgement may be retried by the same lease with the exact same receipt.
    const [duplicate] = yield* sql<Row>`SELECT * FROM factory_distributed_jobs WHERE job_id=${jobId}
 AND worker_id=${workerId} AND lease_digest=${hash} AND state IN ('passed','failed')
 AND (SELECT result_json FROM factory_distributed_reviews r WHERE r.job_id=${jobId}) IS NOT DISTINCT FROM ${encodedResult}
 AND ok=${Number(receipt.ok)} AND exit_code IS NOT DISTINCT FROM ${receipt.exitCode} AND output_sha256=${receipt.outputSha256}`;
    if (!duplicate) return yield* invalidLease();
    return view(duplicate);
  },
  atomic,
  sanitize,
);

// Fenced like finish: only the current, unexpired lease, once. A retry after a lost
// acknowledgement is refused; the job already shows the reason.
export const abandon = Effect.fn("JobStore.abandon")(
  function* (workerId: string, jobId: string, leaseToken: string, reason: IndeterminateReason) {
    if (!isIndeterminateReason(reason))
      return yield* refused("conflict", "Unknown reason for abandoning a job.");
    const sql = yield* SqlClient.SqlClient;
    const now = yield* queueTime;
    const [row] = yield* sql<Row>`UPDATE factory_distributed_jobs
 SET state='indeterminate',indeterminate_reason=${reason},lease_digest=NULL,updated_at_ms=${now}
 WHERE job_id=${jobId} AND worker_id=${workerId} AND state='running'
 AND lease_digest=${digest(leaseToken)} AND lease_until_ms>${now}
 AND deadline_ms>${now} RETURNING *`;
    if (!row) return yield* invalidLease();
    return view(row);
  },
  atomic,
  sanitize,
);

// A worker's word that a check has no verdict. It ends the job like abandon and never passes it.
export const reportNotRun = Effect.fn("JobStore.reportNotRun")(
  function* (
    workerId: string,
    jobId: string,
    leaseToken: string,
    reason: CheckNotRunReason,
    program?: string,
  ) {
    if (!isCheckNotRunReason(reason) || (program !== undefined && !isProgramName(program)))
      return yield* refused("conflict", "Unknown reason for a check that did not run.");
    const sql = yield* SqlClient.SqlClient;
    const now = yield* queueTime;
    const [row] = yield* sql<Row>`UPDATE factory_distributed_jobs
 SET state='indeterminate',check_not_run_reason=${reason},check_not_run_program=${program ?? null},
 lease_digest=NULL,updated_at_ms=${now}
 WHERE job_id=${jobId} AND worker_id=${workerId} AND state='running'
 AND lease_digest=${digest(leaseToken)} AND lease_until_ms>${now}
 AND deadline_ms>${now} RETURNING *`;
    if (!row) return yield* invalidLease();
    if (isAgent(row.action_id))
      return yield* refused("conflict", "Only a check can report that it did not run.");
    return view(row);
  },
  atomic,
  sanitize,
);

export const cancel = Effect.fn("JobStore.cancel")(
  function* (jobId: string) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* expire(sql`job_id=${jobId}`);
    yield* sql`UPDATE factory_distributed_jobs SET state='cancelled',lease_digest=NULL,updated_at_ms=${now}
 WHERE job_id=${jobId} AND state IN ('queued','running')`;
    const current = yield* status(jobId);
    if (!current) return yield* refused("not-found", "Unknown remote job.");
    return current;
  },
  atomic,
  sanitize,
);
