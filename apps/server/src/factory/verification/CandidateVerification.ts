import {
  FactoryAttemptId,
  type FactoryLeaseFence,
  type LeaseId,
  LOCAL_COORDINATOR_WORKER_ID,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SlotId,
  WorkerId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../../config.ts";
import { projectPlan, commandName } from "../execution/ProjectJudgment.ts";
import { recoverChecks, nextCheck, runProjectCheck } from "./ProjectChecks.ts";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { MAX_LEASE_TTL_MS } from "../fleet/leases/LeaseStore.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";
import { FactoryVerificationPipeline } from "./VerificationRuntime.ts";
import { compareNext } from "./CheckComparisons.ts";
import { isCurrentCandidate } from "./CandidateRerun.ts";
import { mobileCoverage } from "../evidence/mobileCoverage.ts";
import { raiseOperatorAlertLogged } from "../notifications/OperatorAlerts.ts";
import { bugfixProofOutcome, proveCandidateBugfix } from "./BugfixProof.ts";
import { recordTerminalRunOutcome } from "../org/budgets/RunOutcomeRecorder.ts";

const encodeResults = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const BUILD_FAILURE_CAUSES = new Set<string>([
  "restore_failed",
  "registry_auth",
  "pods_failed",
  "build_failed",
  "timeout",
]);

/** A mobile build plus judging: an Android Release build takes about ten minutes. */
const DEFAULT_MOBILE_VERIFICATION_BUDGET_MS = 20 * 60_000;
const MAX_VERIFICATION_BUDGET_MS = 2 * 60 * 60_000;
// The lease is renewed well inside its TTL, so a slow renewal never lets another worker in.
const LEASE_RENEW_INTERVAL_MS = MAX_LEASE_TTL_MS / 5;

const decodeBudgetConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      platform: Schema.optional(Schema.Unknown),
      verificationBudgetMs: Schema.optional(Schema.Unknown),
    }),
  ),
);

/**
 * How long one verification of the project may take: the longest budget of its enabled mobile
 * presets, or one lease TTL when it has none.
 */
const verificationBudgetMs = Effect.fn("CandidateVerification.verificationBudgetMs")(function* (
  projectId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table'
      AND name = 'factory_plugin_project_bindings'`;
  let budget = MAX_LEASE_TTL_MS - 5000;
  if (!installed) return budget;
  const bindings = yield* sql<{ configJson: string }>`
      SELECT b.config_json AS configJson
      FROM factory_plugin_project_bindings b JOIN factory_plugins p ON p.name = b.plugin_name
      WHERE b.project_id = ${projectId} AND p.kind = 'verifier'
        AND b.enabled = 1 AND b.requires_review = 0`;
  for (const { configJson } of bindings) {
    const config = yield* decodeBudgetConfig(configJson).pipe(Effect.orElseSucceed(() => null));
    if (config?.platform !== "ios" && config?.platform !== "android") continue;
    const own = config.verificationBudgetMs;
    budget = Math.max(
      budget,
      typeof own === "number" && Number.isInteger(own) && own > 0
        ? Math.min(own, MAX_VERIFICATION_BUDGET_MS)
        : DEFAULT_MOBILE_VERIFICATION_BUDGET_MS,
    );
  }
  return budget;
});

export const trackCandidateVerdicts = Effect.fn("CandidateVerification.trackCandidateVerdicts")(
  function* (requestId: FactoryRequestId, runId: FactoryRunId, attemptId: FactoryAttemptId) {
    const sql = yield* SqlClient.SqlClient;
    // evaluateRun includes older generations from this run, including a crashed verifier's passes.
    const generations = sql<{
      criterion_id: string;
      attempt_id: string;
      generation: number;
      verdict_id: string;
      invalidated_at_ms: number | null;
    }>`
        SELECT criterion_id, attempt_id, generation, verdict_id, invalidated_at_ms
        FROM factory_evidence_verdicts v
        WHERE request_id=${requestId} AND run_id=${runId}
        AND generation=(SELECT MAX(generation) FROM factory_evidence_verdicts
          WHERE criterion_id=v.criterion_id AND run_id=v.run_id)
      `;
    const previous = new Map((yield* generations).map((row) => [row.criterion_id, row.generation]));
    return Effect.map(
      generations,
      (rows) =>
        new Map(
          rows
            .filter(
              (row) =>
                row.attempt_id === attemptId &&
                row.invalidated_at_ms === null &&
                row.generation > (previous.get(row.criterion_id) ?? 0),
            )
            .map((row) => [row.criterion_id, row.verdict_id]),
        ),
    );
  },
);

// A restarted dispatcher borrows the old builder fence to commit the manifest.
// Release only that fence, inside the claim transaction, after native work has ended.
const releaseFinishedBuilders = Effect.fn("CandidateVerification.releaseFinishedBuilders")(
  function* (sql: SqlClient.SqlClient, leases: LeasePort["Service"], now: number) {
    const local = LOCAL_COORDINATOR_WORKER_ID;
    const builders = yield* sql<{
      leaseId: LeaseId;
      fenceToken: FactoryLeaseFence;
      thread: string;
      turn: string;
      request: string;
    }>`
    SELECT l.lease_id AS leaseId,l.fence_token AS fenceToken,d.thread_id AS thread,
      d.turn_id AS turn,m.request_id AS request
    FROM factory_candidate_jobs j JOIN factory_candidate_manifests m ON m.candidate_id=j.candidate_id
    JOIN factory_fleet_leases l ON l.lease_id=m.lease_id AND l.fence_token=m.lease_fence
      AND l.request_id=m.request_id AND l.project_id=m.project_id AND l.run_id=m.run_id
      AND l.step_id=m.step_id AND l.attempt_id=m.attempt_id AND l.worker_id=m.worker_id
    JOIN factory_dispatch_outbox d ON d.correlation_id=m.correlation_id AND d.project_id=m.project_id
      AND d.request_id=m.request_id AND d.attempt_id=m.attempt_id AND d.step_id=m.step_id
    WHERE j.status='pending' AND m.status='committed' AND l.worker_id=${local}
      AND l.active=1 AND l.acquired_at_ms < ${Math.floor(performance.timeOrigin)} AND l.expires_at_ms>${now}
      AND l.emitter_id='emitter:local:' || l.worker_id AND l.slot_id='slot:local:' || l.attempt_id
      AND d.input_digest IS NOT NULL AND d.status='completed' AND d.debit_pending=0 AND d.settled_at_ms IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM factory_dispatch_outbox other WHERE other.correlation_id=m.correlation_id
        AND other.step_id=m.step_id AND other.dispatch_id<>d.dispatch_id)
  `;
    for (const builder of builders) {
      const [ended] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs original
      JOIN orchestration_v2_projection_runs r ON r.thread_id=original.thread_id
        AND r.payload_json->>'restartContinuationOfRunId'=original.run_id
        AND r.payload_json->>'userMessageId'='message:restart-continuation:' || original.run_id
      JOIN factory_attempts a ON a.request_id=${builder.request} AND a.run_id=r.run_id
      WHERE original.thread_id=${builder.thread} AND original.run_id=${builder.turn}
        AND original.status IN ('cancelled','interrupted') AND r.status='completed' AND a.active=0
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs other
          WHERE other.thread_id=original.thread_id AND other.run_id NOT IN (original.run_id,r.run_id))
        AND NOT EXISTS (SELECT 1 FROM factory_attempts active WHERE active.request_id=${builder.request} AND active.active=1)
    `;
      if (ended)
        yield* leases.release({
          leaseId: builder.leaseId,
          fenceToken: builder.fenceToken,
          workerId: local,
        });
    }
  },
);

// The manifest insert and enqueue are one SQLite transaction. A claim outlives
// the verifier timeout, so a crashed process leaves recoverable work.
export const verifyNextCandidate = Effect.fn("CandidateVerification.verifyNextCandidate")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* ExecutionLedgerStore;
    const pipeline = yield* FactoryVerificationPipeline;
    const leases = yield* LeasePort;
    const coordinator = yield* FactoryCoordinator;
    const now = yield* Clock.currentTimeMillis;
    const claim = sql<{ candidate_id: string; intent_revision: number | null }>`
    UPDATE factory_candidate_jobs SET status='running', claimed_at_ms=${now}
    WHERE candidate_id = (
      SELECT j.candidate_id FROM factory_candidate_jobs j
      JOIN factory_candidate_manifests m ON m.candidate_id=j.candidate_id
      WHERE (j.status='pending' OR (j.status='running' AND j.claimed_at_ms <= ${now - MAX_LEASE_TTL_MS}))
      AND NOT EXISTS (
        SELECT 1 FROM factory_fleet_leases l WHERE l.request_id=m.request_id
        AND l.step_id=m.step_id AND l.active=1 AND l.expires_at_ms > ${now}
      )
      ORDER BY COALESCE(j.claimed_at_ms, m.created_at_ms), j.claimed_at_ms, j.candidate_id LIMIT 1
    ) RETURNING candidate_id, intent_revision
  `;
    const [job] = yield* sql.withTransaction(
      readInstalledControlMode(sql).pipe(
        Effect.flatMap((mode) =>
          mode === "freeze"
            ? Effect.succeed([])
            : Effect.andThen(releaseFinishedBuilders(sql, leases, now), claim),
        ),
      ),
    );
    if (!job) return null;
    const candidate = Option.getOrUndefined(
      yield* ledger.getCandidateManifestById(job.candidate_id),
    );
    // A blocked result needs a person, never the builder, and reruns stay manual.
    const finish = Effect.fn("CandidateVerification.finish")(function* (
      status: string,
      detail: string | null,
    ) {
      const [row] = yield* sql<{ status: string }>`
    UPDATE factory_candidate_jobs SET status=${status}, detail=${detail}
    WHERE candidate_id=${job.candidate_id} AND status='running' AND claimed_at_ms=${now}
    RETURNING status
  `;
      if (row?.status === "blocked" && candidate)
        yield* raiseOperatorAlertLogged({
          projectId: candidate.projectId,
          kind: "verify_blocked",
          subject: candidate.candidateId,
          reason: detail ?? "Verification blocked without a reason.",
          requestId: candidate.requestId,
          runId: candidate.runId,
        });
      // A run that ended before its verifiers did records its outcome once their verdicts are in.
      if (row !== undefined && row.status !== "pending" && candidate)
        yield* recordTerminalRunOutcome(sql, candidate.runId);
      return row?.status ?? "superseded";
    });
    if (!candidate || job.intent_revision === null)
      return yield* finish("blocked", "missing_correlation");
    const projectId = ProjectId.make(candidate.projectId);
    const requestId = FactoryRequestId.make(candidate.requestId);
    const runId = FactoryRunId.make(candidate.runId);
    const stepId = FactoryStepId.make(candidate.stepId);
    const attemptId = FactoryAttemptId.make(candidate.attemptId);
    const workerId = WorkerId.make(candidate.workerId);
    const intentRevision = FactoryIntentRevision.make(job.intent_revision);
    const current = isCurrentCandidate(ledger, coordinator, candidate, intentRevision);
    if (!(yield* current)) return yield* finish("superseded", "candidate_changed");
    // Builds were switched off after this job was queued: it does not start, and is not retried.
    // A switch that couldn't be read keeps the job queued for the next attempt.
    const builds = yield* ledger.verifyBuilds(projectId).pipe(
      Effect.as(null),
      Effect.catchIf(
        (error) => error.reason === "builds_disabled" || error.reason === "store",
        (error) => Effect.succeed(error.reason),
      ),
    );
    if (builds === "builds_disabled") return yield* finish("blocked", "builds_disabled");
    if (builds === "store") return yield* finish("pending", "store");
    const acquired = yield* Effect.result(
      leases.acquire({
        projectId,
        requestId,
        runId,
        stepId,
        attemptId,
        workerId,
        slotId: SlotId.make(`verify:${candidate.candidateId}`),
        poolKind: "headless",
        slotPolicy: "exclusive",
        emitterId: FactoryEmitterId.make(`verify:${candidate.candidateId}`),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: MAX_LEASE_TTL_MS,
      }),
    );
    if (acquired._tag === "Failure") {
      // Nothing has launched yet, and blocked is final, so retry the refusals that clear on their own.
      const retry = ["lease_conflict", "worker_draining", "store"].includes(
        acquired.failure.reason,
      );
      return yield* finish(retry ? "pending" : "blocked", acquired.failure.reason);
    }
    const lease = acquired.success;
    const lostLease = finish(
      "blocked",
      "Verification lease expired or was revoked. Rerun on an active worker.",
    );
    return yield* Effect.gen(function* () {
      const readFreshVerdicts = yield* trackCandidateVerdicts(requestId, runId, attemptId);
      if (!(yield* current)) return yield* finish("superseded", "candidate_changed");
      if (!(yield* leases.verifyActiveFence(lease)).valid) return yield* lostLease;
      if ((yield* readInstalledControlMode(sql)) === "freeze")
        return yield* finish("pending", null);
      const budgetMs = yield* verificationBudgetMs(projectId);
      // The lease keeps its short TTL and is renewed while the run works, so a crashed worker's
      // claim still frees within one TTL. A renewal that fails stops the run.
      const keepLease = Effect.sleep(LEASE_RENEW_INTERVAL_MS).pipe(
        Effect.andThen(() =>
          leases.renew({
            leaseId: lease.leaseId,
            workerId: lease.workerId,
            fenceToken: lease.fenceToken,
            extendTtlMs: MAX_LEASE_TTL_MS,
          }),
        ),
        Effect.forever,
        Effect.orElseSucceed(() => "lost" as const),
      );
      const plan = yield* projectPlan(sql, candidate, intentRevision);
      if (plan === null)
        return yield* finish("blocked", "The base or request changed. Start a new request.");
      if (plan) {
        const results = yield* Effect.raceFirst(
          Effect.forEach(plan.commands, ({ script, text }) =>
            runProjectCheck(
              undefined,
              candidate.workspacePath,
              candidate.baseSha,
              { script, head: candidate.headSha },
              { requiredCommand: text },
            ).pipe(
              Effect.map(({ status, changed, changedCount, log }) => ({
                ...(status !== "passed" && log ? { log } : {}),
                changedCount,
                command: commandName(script),
                status,
                changed,
              })),
            ),
          ),
          keepLease,
        );
        if (results === "lost") return yield* lostLease;
        const failed = results.find((c) => c.status !== "passed");
        const encoded = encodeResults(results);
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            if (!(yield* leases.verifyActiveFence(lease)).valid) return yield* lostLease;
            if (!(yield* current)) return yield* finish("superseded", "candidate_changed");
            const status = yield* finish(
              failed ? "blocked" : "project_checks_passed",
              failed
                ? "Project check did not pass: " + failed.command + " (" + failed.status + ")."
                : "Project checks passed: " +
                    results.map((c) => c.command).join(", ") +
                    ". Judge each criterion before approving.",
            );
            if (status !== "superseded")
              yield* sql`INSERT OR REPLACE INTO factory_project_results(candidate_id,head,build_id,revision,commands)
            VALUES(${candidate.candidateId},${candidate.headSha},${candidate.buildId},${intentRevision},${encoded})`;
            return status;
          }),
        );
      }
      // A bug ticket's fix then runs its own tests on the base and head commits, after the verifiers
      // so heavy builds never overlap. Its commands carry their own time limits.
      const raced = yield* Effect.raceFirst(
        Effect.all(
          [
            pipeline
              .runVerificationForAttempt({
                projectId,
                requestId,
                runId,
                stepId,
                attemptId,
                intentRevision,
                candidateId: candidate.candidateId,
                verificationFence: lease.fenceToken,
              })
              .pipe(Effect.timeoutOption(budgetMs)),
            proveCandidateBugfix(candidate),
          ],
          { concurrency: 1 },
        ),
        keepLease,
      );
      if (raced === "lost") return yield* lostLease;
      const [outcome, proof] = raced;
      const bugfix = bugfixProofOutcome(proof);
      if (Option.isNone(outcome))
        return yield* finish(
          "blocked",
          `Verification took longer than its ${Math.round(budgetMs / 60_000)} minute budget, so it was stopped. Check the build log attached to the verdicts, or raise verificationBudgetMs in the mobile preset if the build needs longer.`,
        );
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          if (!(yield* current)) return yield* finish("superseded", "candidate_changed");
          const result = outcome.value;
          if (result.skipped && result.reason === "frozen") return yield* finish("pending", null);
          const evaluation = result.evaluation;
          if (result.skipped || !evaluation || result.launchedPlugins.length === 0) {
            return yield* finish(
              "blocked",
              result.reason ??
                "No verifier returned evidence. Check worker availability and the project verifier preset.",
            );
          }
          const { acceptance, accounting, criteria, verdicts } = evaluation;
          const failed = accounting.failed > 0;
          if (
            (!acceptance.accepted && !failed) ||
            accounting.total === 0 ||
            accounting.passed + accounting.failed !== accounting.total ||
            accounting.executed !== accounting.total ||
            verdicts.filter((v) => v.verdict === "fail").length !== accounting.failed ||
            accounting.blocked ||
            accounting.excepted
          ) {
            const blocked = verdicts.find((v) => v.verdict === "blocked");
            const cause = blocked?.blockedCause;
            const action =
              cause === "build_mismatch"
                ? "Build verification blocked. Check the preset, committed lockfile and output directory in the verification details."
                : cause !== undefined && cause !== null && BUILD_FAILURE_CAUSES.has(cause)
                  ? "The verifier's build of this head failed. Its full build log is attached to each verdict."
                  : "Verification needs fresh evidence for every criterion. Check the verifier details and rerun.";
            return yield* finish(
              "blocked",
              [action, ...acceptance.blockingReasons].join(" ").slice(0, 1000),
            );
          }
          const fence = yield* leases.verifyActiveFence(lease);
          if (!fence.valid) return yield* lostLease;
          const latest = yield* readFreshVerdicts;
          const byCriterion = new Map(verdicts.map((v) => [v.criterionId, v]));
          if (
            result.candidateBuildDigest !== candidate.buildDigest ||
            acceptance.requestId !== requestId ||
            acceptance.runId !== runId ||
            acceptance.intentRevision !== intentRevision ||
            criteria.length !== accounting.total ||
            byCriterion.size !== criteria.length ||
            !criteria.every(({ criterionId }) => {
              const v = byCriterion.get(criterionId);
              return (
                v &&
                latest.get(criterionId) === v.verdictId &&
                v.attemptId === attemptId &&
                v.headRevision === candidate.headSha &&
                v.buildId === candidate.buildId &&
                v.requestId === requestId &&
                v.runId === runId &&
                v.intentRevision === intentRevision &&
                result.launchedPlugins.includes(v.pluginName) &&
                v.valid &&
                v.executed &&
                (v.verdict === "pass" || (failed && v.verdict === "fail")) &&
                v.artifactIds.length > 0
              );
            })
          ) {
            return yield* finish(
              "blocked",
              "Evidence is stale or incomplete for this candidate. Rerun every required verifier on the current attempt.",
            );
          }
          if (failed) {
            const observed = verdicts.find((v) => v.verdict === "fail")?.observedSummary.trim();
            return yield* finish(
              "failed",
              (observed || "A check failed. Review the observations below.").slice(0, 1000),
            );
          }
          // A web pass says nothing about a mobile app the change touches; a waiver is not a check.
          const coverage = yield* mobileCoverage(
            sql,
            candidate.projectId,
            candidate.changedPaths,
            candidate,
          );
          const checked = new Set(criteria.map((criterion) => criterion.platform));
          const missing = coverage.required.find(
            (requirement) => requirement.unavailable || !checked.has(requirement.platform),
          );
          if (missing) return yield* finish("blocked", missing.detail);
          if (bugfix.status !== "verified") return yield* finish(bugfix.status, bugfix.note);
          const notes = bugfix.note ? [...coverage.notes, bugfix.note] : coverage.notes;
          return yield* finish("verified", notes.join(" ") || null);
        }),
      );
    }).pipe(
      Effect.catchTags({ LeasePortError: (error) => finish("blocked", error.reason) }),
      Effect.ensuring(leases.release(lease).pipe(Effect.ignore)),
    );
  },
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Effect.orElseSucceed(() => false));
    if (!enabled) return;
    const config = yield* Effect.serviceOption(ServerConfig);
    if (Option.isSome(config)) {
      const sql = yield* SqlClient.SqlClient;
      const verifiers = yield* Config.String("T3CODE_FACTORY_VERIFIERS_ENABLED").pipe(
        Effect.orElseSucceed(() => "0"),
      );
      if (verifiers === "1")
        yield* Effect.forkScoped(
          compareNext(config.value.providerStatusCacheDir).pipe(
            Effect.catchCause(() => Effect.logWarning("Check comparison unavailable")),
            Effect.repeat(Schedule.spaced(2000)),
          ),
        );
      const root = config.value.providerStatusCacheDir + "/project-checks";
      yield* Effect.forkScoped(
        recoverChecks(sql, root).pipe(
          Effect.andThen(
            nextCheck(sql, root).pipe(
              Effect.catchCause(() => Effect.logWarning("Project check unavailable")),
              Effect.repeat(Schedule.spaced(1000)),
            ),
          ),
          Effect.catchCause(() => Effect.logWarning("Project checks could not start")),
        ),
      );
    }
    yield* Effect.forkScoped(
      verifyNextCandidate().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Factory candidate verification interrupted", { cause }),
        ),
        Effect.repeat(Schedule.spaced(1000)),
      ),
    );
  }),
);
