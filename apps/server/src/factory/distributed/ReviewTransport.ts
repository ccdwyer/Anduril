// oxlint-disable effecttsgo/node-builtin-import -- Pin a clean Git revision without a shell or inherited credentials.
import { resolveGit, gitEnvironment } from "../verification/TrustedTools.ts";
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { memberProviderPins } from "../execution/MemberProviders.ts";
import {
  AgentTurnTransportError,
  type AgentTurnDispatchRequest,
  type AgentTurnDispatchResult,
  type AgentTurnTransportPort,
} from "../execution/ProviderMeteredDispatcher.ts";
import * as Jobs from "./JobStore.ts";
import { packRevision } from "./Snapshot.ts";
import { JobSpec, ReviewInput, type JobView } from "./Protocol.ts";

import { BUILDER_CHANGED, chosenWorker } from "./BuilderChoice.ts";
import { ReviewRoute } from "./AgentRoutes.ts";
export type { ReviewRoute } from "./AgentRoutes.ts";

type Transport = AgentTurnTransportPort["Service"];
const jobFor = (dispatchId: string, builder: boolean) =>
  (builder ? "build:" : "review:") +
  NodeCrypto.createHash("sha256").update(dispatchId).digest("hex");
const ids = (jobId: string) => ({ threadId: "factory-" + jobId, turnId: jobId });
const invalid = (message: string) =>
  new AgentTurnTransportError({
    reason: "invalid_input",
    rejectedBeforeLaunch: "provider_failed",
    message,
  });
const unavailable = () =>
  new AgentTurnTransportError({
    reason: "provider_error",
    message: "Remote agent outcome requires reconciliation.",
  });
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const validPrompt = Schema.is(ReviewInput.fields.prompt);
const validTimeout = Schema.is(JobSpec.fields.timeoutMs);
const validJob = Schema.is(JobSpec);
const validInput = Schema.is(ReviewInput);
const sameRoute = Schema.toEquivalence(Schema.NullOr(ReviewRoute));
const validRevision = Schema.is(JobSpec.fields.revision);
const revisionOf = (cwd: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const git = async (...args: string[]) =>
        (
          await exec(
            resolveGit([cwd]),
            ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
            {
              cwd,
              signal,
              timeout: 10000,
              maxBuffer: 1024 * 1024,
              env: gitEnvironment,
            },
          )
        ).stdout;
      const head = async () => (await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
      const sha = await head();
      if (!validRevision(sha) || (await git("rev-parse", "--show-prefix")) !== "\n") return null;
      const dirty = await git(
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignore-submodules=none",
      );
      return !dirty && (await head()) === sha ? sha : null;
    },
    catch: () => invalid("Remote agent requires a verifiable Git checkout."),
  });

// Names the one worker a pinned turn could run on and what the owner changes.
const notStarted = (
  stateSql: SqlClient.SqlClient,
  view: JobView,
  workerId: string,
  chosenInApp: boolean,
) =>
  stateSql<{ readonly host_name: string; readonly status: string }>`
    SELECT host_name, status FROM factory_fleet_workers WHERE worker_id=${workerId}`.pipe(
    Effect.map(([worker]) => {
      const builder = view.job.actionId === "build.codex";
      const why =
        worker?.status === "draining"
          ? "is paused. Resume it in Connections → Workers, then start again."
          : worker === undefined || worker.status === "revoked"
            ? builder && chosenInApp
              ? "was removed. Choose where builds run in Connections → Workers, then start again."
              : `was removed. Add a worker for this project and set ${APP_ENV_PREFIX}FACTORY_REMOTE_${builder ? "BUILDERS" : "REVIEWS"} to it on the server, then start again.`
            : "did not take it in time. Check that the worker is running, then start again.";
      return `Remote ${builder ? "build" : "review"} did not start: its worker ${worker?.host_name ?? workerId} ${why} Nothing was charged.`;
    }),
    Effect.orElseSucceed(() => undefined),
  );

// Set when a change to the builder or model cancelled the job before any worker took it.
const stoppedReason = (stateSql: SqlClient.SqlClient, view: JobView) =>
  stateSql<{ readonly error_message: string | null }>`
    SELECT error_message FROM factory_dispatch_outbox WHERE dispatch_id=${view.job.stepId}`.pipe(
    Effect.map(([dispatch]) => dispatch?.error_message ?? undefined),
    Effect.orElseSucceed(() => undefined),
  );

// A running turn whose worker was removed: its usage is unknown, so the owner settles it.
const removedWorker = (stateSql: SqlClient.SqlClient, view: JobView, workerId: string) =>
  stateSql<{ readonly host_name: string; readonly status: string }>`
    SELECT host_name, status FROM factory_fleet_workers WHERE worker_id=${workerId}`.pipe(
    Effect.map(([worker]) =>
      worker !== undefined && worker.status !== "revoked"
        ? undefined
        : `Remote ${view.job.actionId === "build.codex" ? "build" : "review"} stopped: its worker ${worker?.host_name ?? workerId} was removed while the turn was running, so Factory cannot tell what the turn used. A project owner can accept its estimated cost in Run detail, then start again. Starting again can cost a second time.`,
    ),
    Effect.orElseSucceed(() => undefined),
  );

const observed = Effect.fn("ReviewTransport.observed")(function* (
  view: JobView,
  pinned?: {
    readonly stateSql: SqlClient.SqlClient;
    readonly workerId: string | undefined;
    readonly chosenInApp: boolean;
  },
): Effect.fn.Return<AgentTurnDispatchResult | null, AgentTurnTransportError, SqlClient.SqlClient> {
  const identity = { ...ids(view.job.jobId), completedAtMs: view.updatedAtMs };
  if (view.state === "queued" || view.state === "running") return null;
  if (view.state === "cancelled" && view.workerId === null) {
    return {
      ...identity,
      status: "interrupted",
      text: "",
      errorMessage:
        (pinned && view.job.actionId === "build.codex"
          ? yield* stoppedReason(pinned.stateSql, view)
          : undefined) ??
        (pinned?.workerId
          ? yield* notStarted(pinned.stateSql, view, pinned.workerId, pinned.chosenInApp)
          : undefined) ??
        "Remote turn cancelled before pickup.",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cancelledBeforePickup: true },
    };
  }
  // The worker gives these back only before it starts the agent (worker.mjs runCheck), so nothing ran.
  if (view.state === "indeterminate" && view.indeterminateReason) {
    return {
      ...identity,
      status: "failed",
      text: "",
      errorMessage: `Remote ${view.job.actionId === "build.codex" ? "build" : "review"} did not run (${view.indeterminateReason}): the worker refused the project snapshot before starting the agent. Nothing was charged. Retrying this step will not help; the server owner should fix the snapshot setup, then start a new run.`,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cancelledBeforePickup: true },
    };
  }
  // A lost worker, a failed CLI or a cancellation after pickup says nothing
  // about billable usage. Keep the reservation open until reconciled.
  if (view.state !== "passed") {
    const removed =
      view.state === "indeterminate" && view.workerId !== null && pinned
        ? yield* removedWorker(pinned.stateSql, view, view.workerId)
        : undefined;
    return yield* removed === undefined
      ? unavailable()
      : new AgentTurnTransportError({
          reason: "provider_error",
          message: removed,
          unresolvedReason: removed,
        });
  }
  const result = yield* Jobs.reviewResult(view.job.jobId).pipe(Effect.mapError(unavailable));
  if (!result) return yield* unavailable();
  return { ...identity, status: "completed", text: result.text, usage: result.usage };
});

export function makeReviewTransport(
  local: Transport,
  sql: SqlClient.SqlClient,
  routes: readonly ReviewRoute[],
  builders: readonly ReviewRoute[] = [],
  /** The server state database with the worker registry. The queue may be another database. */
  stateSql?: SqlClient.SqlClient,
  resolveBuilder?: (
    projectId: string,
  ) => Effect.Effect<ReviewRoute | null, AgentTurnTransportError>,
): Transport {
  const db = Effect.provideService(SqlClient.SqlClient, sql);
  // A job's input is cleared once it ends, so its worker comes from the current route.
  const chosenInApp = resolveBuilder !== undefined;
  const pinned = Effect.fn("ReviewTransport.pinned")(function* (view: JobView) {
    if (!stateSql) return undefined;
    const builder = view.job.actionId === "build.codex";
    const workerId =
      builder && chosenInApp
        ? yield* chosenWorker(stateSql, view.job.projectId, view.job.contentSha256).pipe(
            Effect.orElseSucceed(() => undefined),
          )
        : (builder ? builders : routes).find((route) => route.projectId === view.job.projectId)
            ?.workerId;
    return { stateSql, workerId, chosenInApp };
  });
  const lookup = Effect.fn("ReviewTransport.lookup")(
    function* (jobId: string) {
      const [row] = yield* sql`SELECT 1 FROM factory_distributed_jobs WHERE job_id=${jobId}`;
      if (!row) return null;
      const view = yield* Jobs.status(jobId);
      if (
        !view ||
        jobFor(view.job.stepId, jobId.startsWith("build:")) !== jobId ||
        view.job.actionId !== (jobId.startsWith("build:") ? "build.codex" : "review.codex")
      )
        return yield* unavailable();
      return view;
    },
    db,
    Effect.mapError(unavailable),
  );
  // A failed reservation drops the opaque key and its pack. Never reuse a pack
  // across independent calls, even for the same run or dispatch ID.
  // Remember even a local decision, so a change before launch is noticed.
  const destinations = new WeakMap<object, ReviewRoute | null>();
  const prepared = new WeakMap<object, { revision: string; snapshot: Uint8Array | undefined }>();
  // Validate before budget reservation and recheck the checkout at dispatch.
  // The metering ledger routes previously reserved attempts to readback, never here.
  const prepare = Effect.fn("ReviewTransport.prepare")(function* (
    request: AgentTurnDispatchRequest,
  ) {
    const builder = request.role === "builder";
    const key = request.preparationKey;
    const saved =
      builder && resolveBuilder
        ? key && destinations.has(key)
          ? destinations.get(key)
          : yield* resolveBuilder(request.projectId)
        : null;
    if (builder && key) destinations.set(key, saved ?? null);
    const pins = builder ? (saved ? [saved] : builders) : request.role === "reviewer" ? routes : [];
    const matching = pins.filter((route) => route.projectId === request.projectId);
    const route = matching[0];
    if (!route) {
      if (/^factory-(review|build):/.test(request.threadId ?? ""))
        return yield* invalid("Remote agents cannot continue on a local provider.");
      return null;
    }
    if (request.effort)
      return yield* new AgentTurnTransportError({
        reason: "invalid_input",
        rejectedBeforeLaunch: "effort_unavailable",
        message:
          "Remote workers cannot set effort. Choose the model’s default under Board → Project setup → Default model, then retry.",
      });
    if (
      matching.length !== 1 ||
      request.providerFamily !== "codex" ||
      request.model !== route.model ||
      request.threadId != null ||
      !request.workspacePath ||
      !NodePath.isAbsolute(request.workspacePath) ||
      !request.prompt.trim() ||
      !validPrompt(request.prompt) ||
      !validTimeout(request.timeoutMs)
    )
      return yield* invalid(
        "Remote agent requires a new pinned Codex turn, a leased checkout and a bounded prompt and timeout.",
      );
    if (request.providerInstanceId !== undefined || (yield* memberProviderPins) !== undefined)
      return yield* invalid("A project worker cannot replace a member's assigned provider.");
    const revision = yield* revisionOf(request.workspacePath);
    if (!revision)
      return yield* invalid(
        "Remote agent requires a clean committed workspace at the repository root.",
      );
    const job = {
      jobId: jobFor(request.dispatchId, builder),
      projectId: request.projectId,
      requestId: request.requestId,
      runId: request.correlationId,
      stepId: request.dispatchId,
      actionId: builder ? "build.codex" : "review.codex",
      version: 1,
      contentSha256: route.contentSha256,
      capability: route.capability,
      revision,
      timeoutMs: request.timeoutMs,
    };
    const input = { workerId: route.workerId, model: route.model, prompt: request.prompt };
    if (!validJob(job) || !validInput(input))
      return yield* invalid("Invalid remote agent request.");
    const prior = request.preparationKey ? prepared.get(request.preparationKey) : undefined;
    if (request.preparationKey) prepared.delete(request.preparationKey);
    if (prior && prior.revision !== revision)
      return yield* invalid("The workspace changed after remote agent preflight.");
    const snapshot = route.syncFromCoordinator
      ? (prior?.snapshot ?? (yield* packRevision(request.workspacePath, revision)))
      : undefined;
    return { job, input, snapshot, route };
  });
  // Someone can change the builder after preflight. The choice that stands now decides, not the
  // one this turn was prepared for, and a turn prepared for another place is refused.
  const verifyBuilder = Effect.fn("ReviewTransport.verifyBuilder")(function* (
    request: AgentTurnDispatchRequest,
    destination: ReviewRoute | null,
  ) {
    if (request.role !== "builder" || !resolveBuilder) return;
    if (!sameRoute(destination, yield* resolveBuilder(request.projectId)))
      return yield* invalid(`${BUILDER_CHANGED} Nothing was charged.`);
  });
  return {
    hasRemoteReviewer: (projectId) => routes.some((route) => route.projectId === projectId),
    preflight: Effect.fn("ReviewTransport.preflight")(function* (request) {
      const remote = yield* prepare(request);
      if (remote && request.preparationKey)
        prepared.set(request.preparationKey, {
          revision: remote.job.revision,
          snapshot: remote.snapshot,
        });
      if (!remote && local.preflight) return yield* local.preflight(request);
    }),
    findReservation: Effect.fn("ReviewTransport.findReservation")(function* (record) {
      if (record.providerInstanceId !== undefined)
        return local.findReservation ? yield* local.findReservation(record) : null;
      const review = yield* lookup(jobFor(record.dispatchId, false));
      const build = yield* lookup(jobFor(record.dispatchId, true));
      if (review && build) return yield* unavailable();
      const view = review ?? build;
      if (!view) return local.findReservation ? yield* local.findReservation(record) : null;
      if (
        view.job.projectId !== record.projectId ||
        view.job.requestId !== record.requestId ||
        view.job.runId !== record.correlationId ||
        view.job.stepId !== record.dispatchId ||
        record.providerFamily !== "codex"
      )
        return yield* unavailable();
      return ids(view.job.jobId);
    }),
    readAcceptedTurn: Effect.fn("ReviewTransport.readAcceptedTurn")(
      function* (project, thread, turn, expected) {
        if (!/^factory-(review|build):/.test(thread) && !/^(review|build):/.test(turn))
          return local.readAcceptedTurn
            ? yield* local.readAcceptedTurn(project, thread, turn, expected)
            : null;
        if (thread !== ids(turn).threadId || !/^(review|build):[0-9a-f]{64}$/.test(turn))
          return yield* unavailable();
        const view = yield* lookup(turn);
        // Remote jobs use the dispatch ID as their queue step, and the correlation ID as their run.
        if (
          !view ||
          view.job.projectId !== project ||
          (expected &&
            (expected.providerInstanceId !== undefined ||
              view.job.stepId !== expected.dispatchId ||
              view.job.runId !== expected.correlationId))
        )
          return yield* unavailable();
        return yield* observed(view, yield* pinned(view)).pipe(db);
      },
    ),
    ...(local.stopAcceptedTurn ? { stopAcceptedTurn: local.stopAcceptedTurn } : {}),
    loadBuilderPatch: Effect.fn("ReviewTransport.loadBuilderPatch")(function* (receipt) {
      const jobId = jobFor(receipt.dispatchId, true);
      if (receipt.turnId !== jobId || receipt.threadId !== ids(jobId).threadId)
        return yield* unavailable();
      const view = yield* lookup(jobId);
      if (
        !view ||
        view.state !== "passed" ||
        view.job.projectId !== receipt.projectId ||
        view.job.requestId !== receipt.requestId ||
        view.job.runId !== receipt.correlationId ||
        view.job.stepId !== receipt.dispatchId
      )
        return yield* unavailable();
      const result = yield* Jobs.reviewResult(jobId).pipe(db, Effect.mapError(unavailable));
      if (!result?.patch || result.text !== receipt.text) return yield* unavailable();
      return { revision: view.job.revision, patch: result.patch };
    }),
    dispatchTurn: Effect.fn("ReviewTransport.dispatchTurn")(function* (request) {
      const remote = yield* prepare(request);
      if (!remote) {
        yield* verifyBuilder(request, null);
        return yield* local.dispatchTurn(request);
      }
      const { job, input } = remote;
      const { jobId } = job;
      if (request.verifyLaunch) yield* request.verifyLaunch;
      // Another Git build can pack the same revision differently, so match a replay on the stored job.
      const replayed = yield* Jobs.replay(job, remote.snapshot !== undefined, input).pipe(
        db,
        Effect.mapError(unavailable),
      );
      let view =
        replayed ??
        (yield* Jobs.enqueueReview(job, input, remote.snapshot, request.verifyLaunch, (queue) =>
          stateSql
            ? stateSql
                .withTransaction(Effect.andThen(verifyBuilder(request, remote.route), queue))
                .pipe(Effect.catchTags({ SqlError: () => Effect.fail(unavailable()) }))
            : queue,
        ).pipe(
          db,
          Effect.mapError((error) =>
            error._tag === "AgentTurnTransportError" ? error : unavailable(),
          ),
        ));
      const identity = ids(jobId);
      if (request.onAccepted) yield* request.onAccepted(identity.threadId, identity.turnId);
      while (true) {
        const outcome = yield* observed(
          view,
          stateSql && { stateSql, workerId: input.workerId, chosenInApp },
        ).pipe(db);
        if (outcome) return outcome;
        yield* Effect.sleep(500);
        const latest = yield* Jobs.status(jobId).pipe(db, Effect.mapError(unavailable));
        if (!latest) return yield* unavailable();
        view = latest;
      }
    }),
  };
}
