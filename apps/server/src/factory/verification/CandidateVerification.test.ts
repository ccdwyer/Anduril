// oxlint-disable effecttsgo/node-builtin-import -- Mobile coverage reads a real repository's tree.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import { runFactoryFeatureMigrations } from "../features/FeatureMigrations.ts";
import { compareNext, pendingComparisons } from "./CheckComparisons.ts";
import { boardComparisons, withComparisons } from "../intake/core/BoardComparisons.ts";
import { NonNegativeInt, TrimmedNonEmptyString, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryStepId,
  FactoryRequestId,
  FactoryRunId,
} from "@t3tools/contracts/factory";
import { ArtifactId, CriterionId, Sha256Hex, VerdictId } from "@t3tools/contracts/factoryEvidence";
import {
  LOCAL_COORDINATOR_WORKER_ID,
  LeaseRecord,
  WorkerId,
} from "@t3tools/contracts/factoryFleet";
import { lookSentence } from "@t3tools/contracts/factoryIdeation";
import { FACTORY_NOTIFICATIONS_PLUGIN } from "@t3tools/contracts/factoryPlugins";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { LeasePort, LeasePortError } from "../fleet/leases/LeasePort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { runFactoryEvidenceMigrations } from "../evidence/EvidenceMigrations.ts";
import * as Ledger from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import {
  candidatePresetsMatch,
  candidateVerifierSettings,
} from "../plugins/host/CandidateVerifierPresets.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import { COMPARISON_LIMIT_MS, shownChanges } from "./ShownChanges.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { FactoryVerificationPipeline } from "./VerificationRuntime.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort, VerdictPortError } from "../evidence/verdicts/VerdictPort.ts";
import { rerunCandidateVerification } from "./CandidateRerun.ts";
import {
  releaseFinishedBuilders,
  repeatVerification,
  trackCandidateVerdicts,
  verifyNextCandidate,
} from "./CandidateVerification.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
import { runBugfixProofMigrations } from "./BugfixProofMigrations.ts";
import { FailureMiningPort } from "../improvement/mining/FailureMiningPort.ts";
import { runFailureMiningMigrations } from "../improvement/mining/FailureMiningMigrations.ts";
import { layer as failureClustererLayer } from "../improvement/mining/FailureSignatureClusterer.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import { recordTerminalRunOutcome } from "../org/budgets/RunOutcomeRecorder.ts";
import {
  type BugfixScenario,
  FIXTURE_TESTS,
  makeBugfixRepo,
  removeBugfixRepo,
} from "./BugfixProof.testSupport.ts";

const decodeLease = Schema.decodeUnknownEffect(LeaseRecord);

const baseCandidate = {
  baselineFindings: [],
  candidateId: "candidate",
  correlationId: "correlation",
  projectId: "project",
  requestId: "request",
  runId: "run",
  stepId: "build",
  attemptId: "attempt",
  workerId: "worker",
  leaseId: "lease",
  leaseFence: 1,
  baseSha: "base",
  headSha: "head",
  branchName: "branch",
  workspacePath: "/fixture",
  buildId: "build",
  buildDigest: "digest",
  changedPaths: ["index.html"],
};

const enqueueCandidate = (candidate: typeof baseCandidate) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger.ExecutionLedgerStore;
    yield* ledger.createCorrelation({
      correlationId: candidate.correlationId,
      projectId: candidate.projectId,
      requestId: candidate.requestId,
      interpretedRunId: candidate.runId,
      intentRevision: 1,
      status: "running",
    });
    yield* ledger.recordCandidateManifest(candidate);
  });

it.effect.each([
  "cancelled",
  "budget_exceeded",
  "failed",
  "timed_out",
  "superseded",
  "merged",
  "cancelled while acquiring",
  "fence lost",
  "fence unavailable",
])("does not launch verification after authority changes (%s)", (scenario) =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactoryEvidenceMigrations();
    const ledger = yield* Ledger.ExecutionLedgerStore;
    const candidate = baseCandidate;
    yield* enqueueCandidate(candidate);
    const cancel = ledger
      .updateCorrelation(candidate.correlationId, { status: "cancelled" })
      .pipe(Effect.orDie);
    const stopped = scenario !== "cancelled while acquiring" && !scenario.startsWith("fence");
    if (stopped) yield* ledger.updateCorrelation(candidate.correlationId, { status: scenario });
    let launches = 0;
    let released = 0;
    const lease = yield* decodeLease({
      ...candidate,
      leaseId: "verify",
      slotId: "verify:candidate",
      poolKind: "headless",
      fenceToken: 2,
      emitterId: "verify:candidate",
      emitterEpoch: 1,
      acquiredAtMs: 0,
      expiresAtMs: 1000,
      revokedAtMs: null,
      releasedAtMs: null,
    });
    const result = yield* verifyNextCandidate().pipe(
      Effect.result,
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(FactoryCoordinator, {
            notifyStatusChange: () => Effect.void,
            currentIntentRevision: () => Effect.succeed(FactoryIntentRevision.make(1)),
          }),
          Layer.mock(LeasePort, {
            acquire: () =>
              scenario === "cancelled while acquiring"
                ? cancel.pipe(Effect.as(lease))
                : Effect.succeed(lease),
            release: () =>
              Effect.sync(() => {
                released++;
                return lease;
              }),
            verifyActiveFence: () => {
              if (scenario === "fence unavailable") {
                return Effect.fail(new LeasePortError({ reason: "store", message: "offline" }));
              }
              return Effect.succeed(
                scenario === "fence lost"
                  ? { valid: false, reason: "stale_fence" }
                  : { valid: true },
              );
            },
          }),
          Layer.mock(FactoryVerificationPipeline, {
            runVerificationForAttempt: () =>
              Effect.sync(() => {
                launches++;
                return { skipped: true, launchedPlugins: [], evaluation: null, reason: null };
              }),
          }),
        ),
      ),
    );
    assert.strictEqual(launches, 0);
    assert.strictEqual(released, stopped ? 0 : 1);
    const job = yield* ledger.getCandidateVerification(candidate.candidateId);
    assert.strictEqual(job?.status, scenario.startsWith("fence") ? "blocked" : "superseded");
    assert.strictEqual(result._tag === "Success" && result.success, job?.status);
    if (scenario === "fence unavailable") assert.strictEqual(job?.detail, "store");
  }).pipe(
    Effect.provide(
      Ledger.layerWith({ checkBuilds: false }).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

const ids = {
  requestId: FactoryRequestId.make(baseCandidate.requestId),
  runId: FactoryRunId.make(baseCandidate.runId),
  attemptId: FactoryAttemptId.make(baseCandidate.attemptId),
  intentRevision: FactoryIntentRevision.make(1),
};

const passEvaluation = (verdictId: string, headRevision = "head", buildId = "build") => {
  const accounting = { total: 1, executed: 1, passed: 1, failed: 0, blocked: 0, excepted: 0 };
  return {
    criteria: [
      {
        criterionId: CriterionId.make("checkout"),
        requestId: ids.requestId,
        intentRevision: ids.intentRevision,
        platform: "web" as const,
        title: TrimmedNonEmptyString.make("Checkout"),
        expectationText: TrimmedNonEmptyString.make("Checkout is visible"),
        textSha256: Sha256Hex.make("a".repeat(64)),
        scopeStepIds: [FactoryStepId.make("build")] as const,
        createdAtMs: NonNegativeInt.make(0),
      },
    ],
    verdicts: [
      {
        ...ids,
        headRevision,
        buildId,
        verdictId: VerdictId.make(verdictId),
        criterionId: CriterionId.make("checkout"),
        pluginName: TrimmedNonEmptyString.make("web"),
        pluginVersion: TrimmedNonEmptyString.make("1"),
        verdict: "pass" as const,
        executed: true,
        expectedSummary: "visible",
        observedSummary: "visible",
        blockedCause: null,
        waiver: null,
        artifactIds: [ArtifactId.make("screenshot")],
        recordedAtMs: NonNegativeInt.make(1000),
        invalidatedAtMs: null,
        invalidatedByCommandId: null,
        valid: true,
      },
    ],
    accounting,
    acceptance: { ...ids, accepted: true, accounting, blockingReasons: [] },
  };
};

const recordPass = (
  sql: SqlClient.SqlClient,
  verdictId: string,
  generation: number,
  headRevision = "head",
  buildId = "build",
) =>
  sql`
      INSERT INTO factory_evidence_verdicts (
        verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
        plugin_name, plugin_version, verdict, executed, expected_summary, observed_summary,
        artifact_ids_json, recorded_at_ms, generation, head_revision, build_id
      ) VALUES (
        ${verdictId}, 'checkout', 'request', 'run', 'attempt', 1, 'web', '1', 'pass', 1,
        'visible', 'visible', '["screenshot"]', 1000, ${generation}, ${headRevision}, ${buildId}
      )
    `.pipe(Effect.orDie, Effect.asVoid);

const setupCandidate = (candidate: typeof baseCandidate) =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactoryEvidenceMigrations();
    const workers = yield* WorkerRegistryPort.pipe(Effect.provide(WorkerRegistry.layer));
    yield* workers.enroll({
      workerId: WorkerId.make(candidate.workerId),
      hostName: "worker",
      os: "macos",
      capabilities: [],
      interactiveSlotsTotal: 1,
      headlessSlotsTotal: 1,
    });
    yield* enqueueCandidate(candidate);
  });
const setupVerifiableCandidate = setupCandidate(baseCandidate);

const verifyWith = (
  runVerificationForAttempt: FactoryVerificationPipeline["Service"]["runVerificationForAttempt"],
) =>
  verifyNextCandidate().pipe(
    Effect.provide(
      Layer.mergeAll(
        LeaseStore.layer,
        Layer.mock(FactoryCoordinator, {
          notifyStatusChange: () => Effect.void,
          currentIntentRevision: () => Effect.succeed(ids.intentRevision),
        }),
        Layer.mock(FactoryVerificationPipeline, { runVerificationForAttempt }),
      ),
    ),
  );

const evidenceFrom = (evaluation: ReturnType<typeof passEvaluation>) => ({
  skipped: false,
  reason: null,
  launchedPlugins: ["web"],
  evaluation,
  candidateBuildDigest: baseCandidate.buildDigest,
});

const inMemoryLedger = Ledger.layerWith({ checkBuilds: false }).pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect.each([
  ["the candidate build", "head", "build", "verified"],
  ["another build", "head", "other-build", "blocked"],
  ["another commit", "other-head", "build", "blocked"],
] as const)(
  "a pass recorded against %s decides whether the candidate verifies",
  ([, headRevision, buildId, expected]) =>
    Effect.gen(function* () {
      yield* setupVerifiableCandidate;
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const result = yield* verifyWith(() =>
        recordPass(sql, "pass-1", 1, headRevision, buildId).pipe(
          Effect.as(evidenceFrom(passEvaluation("pass-1", headRevision, buildId))),
        ),
      );
      assert.strictEqual(result, expected);
      const job = yield* ledger.getCandidateVerification(baseCandidate.candidateId);
      assert.strictEqual(job?.status, expected);
    }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect("a website a person judges ends as a page check, never as verified", () =>
  Effect.gen(function* () {
    yield* setupVerifiableCandidate;
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* Ledger.ExecutionLedgerStore;
    const expectation = TrimmedNonEmptyString.make(lookSentence + "The order button is green");
    yield* sql`INSERT INTO factory_evidence_criteria(criterion_id,request_id,intent_revision,platform,
      title,expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
      VALUES('checkout','request',1,'web','Button',${expectation},${"a".repeat(64)},'["build"]',0)`;
    const evaluation = passEvaluation("pass-1");
    const status = yield* verifyWith(() =>
      recordPass(sql, "pass-1", 1).pipe(
        Effect.as(
          evidenceFrom({
            ...evaluation,
            criteria: [{ ...evaluation.criteria[0]!, expectationText: expectation }],
          }),
        ),
      ),
    );
    assert.strictEqual(status, "project_checks_passed");
    assert.deepInclude(yield* ledger.getCandidateVerification(baseCandidate.candidateId), {
      status: "project_checks_passed",
      detail: "The page opens without errors. Nobody has checked the change yet.",
      look: true,
    });
    // Lost proof can be made again without a new build. Intact proof cannot be thrown away.
    assert.strictEqual((yield* Effect.flip(rerun("intact"))).reason, "not_blocked");
    yield* sql`ALTER TABLE factory_evidence_criteria RENAME TO unreadable`;
    const lost = yield* Effect.flip(ledger.getCandidateVerification(baseCandidate.candidateId));
    assert.strictEqual(lost._tag, "ExecutionLedgerError");
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect.each([
  ["proven", "verified", "Bug fix proven", false],
  ["proven", "project_checks_passed", "Bug fix proven", true],
  ["disproven", "failed", "Bug fix disproven", false],
  ["no_test_changes", "blocked", "Bug fix unproven", false],
] as const)("a bug ticket whose fix is %s ends %s", ([scenario, expected, detail, look]) =>
  Effect.acquireUseRelease(
    Effect.sync(() => makeBugfixRepo(scenario satisfies BugfixScenario)),
    (repo) =>
      Effect.gen(function* () {
        yield* runIntakeMigrations();
        yield* runFactoryPluginMigrations();
        yield* runBugfixProofMigrations();
        const candidate = {
          ...baseCandidate,
          baseSha: repo.baseSha,
          headSha: repo.headSha,
          workspacePath: repo.repo,
        };
        yield* setupCandidate(candidate);
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* Ledger.ExecutionLedgerStore;
        yield* sql`INSERT INTO factory_plugins (name, version, kind, capabilities_json,
            secret_names_json, config_schema_json, registered_at_ms)
          VALUES ('web', '1', 'verifier', '[]', '[]', '{}', 0)`;
        yield* sql`INSERT INTO factory_plugin_project_bindings (project_id, plugin_name, enabled,
            config_json, secret_bindings_json, updated_at_ms)
          VALUES ('project', 'web', 1, ${JSON.stringify({ platform: "web", tests: FIXTURE_TESTS })}, '{}', 0)`;
        yield* sql`INSERT INTO factory_work_items (work_item_id, project_id, source, incident_key,
            occurrence_key, trigger_kind, idempotency_key, redacted_summary, payload_digest_sha256,
            redacted_field_count, severity, first_seen_at_ms, last_seen_at_ms, occurrence_count,
            request_id, created_at_ms, updated_at_ms, ticket_kind)
          VALUES ('wi', 'project', 'manual', 'totals', 'v1', 'manual', 'key', 'Totals are wrong',
            ${"0".repeat(64)}, 0, 'medium', 0, 0, 1, 'request', 0, 0, 'bug')`;
        const evaluation = passEvaluation("pass-1", repo.headSha);
        const [criterion] = evaluation.criteria;
        const expectationText = look
          ? TrimmedNonEmptyString.make(lookSentence + "The total is right")
          : criterion!.expectationText;
        if (look)
          yield* sql`INSERT INTO factory_evidence_criteria(criterion_id,request_id,intent_revision,
            platform,title,expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
            VALUES('checkout','request',1,'web','Total',${expectationText},${"a".repeat(64)},'["build"]',0)`;
        const status = yield* verifyWith(() =>
          recordPass(sql, "pass-1", 1, repo.headSha).pipe(
            Effect.as(
              evidenceFrom({ ...evaluation, criteria: [{ ...criterion!, expectationText }] }),
            ),
          ),
        );
        assert.strictEqual(status, expected);
        const job = yield* ledger.getCandidateVerification(candidate.candidateId);
        assert.include(job?.detail ?? "", detail);
        assert.strictEqual(job?.look ?? false, look);
        assert.strictEqual(job?.bugfixProof?.baseSha, repo.baseSha);
        assert.strictEqual(job?.bugfixProof?.headSha, repo.headSha);
      }),
    (repo) => Effect.sync(() => removeBugfixRepo(repo)),
  ).pipe(Effect.provide(inMemoryLedger)),
);

const rerun = (commandId: string, actorId = "pm", platforms: ReadonlyArray<string> = []) =>
  rerunCandidateVerification({
    candidateId: baseCandidate.candidateId,
    commandId,
    actorId,
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(FactoryCoordinator, {
          notifyStatusChange: () => Effect.void,
          currentIntentRevision: () => Effect.succeed(ids.intentRevision),
        }),
        // No criteria is not lost proof, so a verified job stays out of reach of a rerun.
        Layer.mock(VerdictPort, {
          evaluateRun: () => {
            const accounting = {
              total: 0,
              executed: 0,
              passed: 0,
              failed: 0,
              blocked: 0,
              excepted: 0,
            };
            return Effect.succeed({
              criteria: platforms.map((platform) => ({ platform })) as never,
              verdicts: [],
              accounting,
              acceptance: { ...ids, accepted: false, accounting, blockingReasons: [] },
            });
          },
        }),
        Layer.mock(ArtifactStorePort, {}),
      ),
    ),
  );

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ status: string; detail: string | null; rerun_command_id: string }>`
    SELECT status, detail, rerun_command_id FROM factory_candidate_job_history ORDER BY history_id
  `;
});

it.effect(
  "a rerun archives the blocked job first, queues a fresh one and replays the same command",
  () =>
    Effect.gen(function* () {
      yield* setupVerifiableCandidate;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      assert.strictEqual((yield* Effect.flip(rerun("too-early"))).reason, "not_blocked");
      assert.strictEqual(
        yield* verifyWith(() =>
          Effect.succeed({ skipped: true, launchedPlugins: [], evaluation: null, reason: null }),
        ),
        "blocked",
      );
      const blocked = yield* ledger.getCandidateVerification(baseCandidate.candidateId);
      const first = yield* rerun("rerun-1");
      assert.deepStrictEqual(first, { status: "pending", replayed: false });
      assert.deepStrictEqual(yield* history, [
        { status: "blocked", detail: blocked?.detail ?? null, rerun_command_id: "rerun-1" },
      ]);
      const queued = yield* ledger.getCandidateVerification(baseCandidate.candidateId);
      assert.strictEqual(queued?.status, "pending");
      assert.isNull(queued?.detail);
      assert.deepStrictEqual(yield* rerun("rerun-1"), { status: "pending", replayed: true });
      assert.strictEqual((yield* Effect.flip(rerun("rerun-2"))).reason, "not_blocked");
      assert.strictEqual((yield* history).length, 1);
    }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect(
  "a blocked verification goes to the operator, once more marked repeated, and never reruns itself",
  () =>
    Effect.gen(function* () {
      yield* setupVerifiableCandidate;
      yield* runFactoryPluginMigrations();
      yield* runInterpreterMigrations();
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const url = "https://example.invalid/operator";
      const fingerprint = NodeCrypto.createHash("sha256").update(`generic\n${url}`).digest("hex");
      yield* sql`INSERT INTO factory_plugins (
          name, version, kind, capabilities_json, secret_names_json, config_schema_json,
          registered_at_ms
        ) VALUES (${FACTORY_NOTIFICATIONS_PLUGIN}, '1', 'action', '[]', '[]', '{}', 0)`;
      yield* sql`INSERT INTO factory_plugin_project_bindings
          (project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms)
        VALUES ('project', ${FACTORY_NOTIFICATIONS_PLUGIN}, 1, '{}', '{}', 0)`;
      yield* sql`INSERT INTO factory_notification_policies (project_id, actor, at_ms, enabled, rules_json)
        VALUES ('project', 'owner', 0, 1, ${JSON.stringify([
          { trigger: "blocked", target: "ops", enabled: true, fingerprint },
        ])})`;
      const block = verifyWith(() =>
        Effect.succeed({ skipped: true, launchedPlugins: [], evaluation: null, reason: null }),
      ).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY_NOTIFICATION_TARGETS_JSON: JSON.stringify([
              { id: "ops", projectId: "project", url, format: "generic" },
            ]),
          }),
        ),
      );
      for (const attempt of [1, 2, 3]) {
        assert.strictEqual(yield* block, "blocked");
        const job = yield* ledger.getCandidateVerification(baseCandidate.candidateId);
        assert.strictEqual(job?.status, "blocked");
        if (attempt < 3) yield* rerun(`rerun-${attempt}`);
      }
      const reason =
        "No verifier returned evidence. Check worker availability and the project verifier preset.";
      assert.deepStrictEqual(
        yield* sql`SELECT kind, subject, reason, request_id, run_id, repeated, delivery
          FROM factory_operator_alerts ORDER BY seq`,
        [
          { delivery: "queued", repeated: 0 },
          { delivery: "queued", repeated: 1 },
          { delivery: "repeat_suppressed", repeated: 1 },
        ].map((row) => ({
          kind: "verify_blocked",
          subject: baseCandidate.candidateId,
          reason,
          request_id: baseCandidate.requestId,
          run_id: baseCandidate.runId,
          ...row,
        })),
      );
      assert.deepStrictEqual(
        yield* sql`SELECT event, target, state FROM factory_notification_events ORDER BY seq`,
        [1, 2].map(() => ({ event: "verify_blocked", target: "ops", state: "pending" })),
      );
    }).pipe(Effect.provide(inMemoryLedger)),
);

const bindWebVerifier = (sql: SqlClient.SqlClient, preset: string, enabled: 0 | 1, atMs: number) =>
  sql`
    INSERT INTO factory_plugin_project_bindings (
      project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
    ) VALUES (
      'project', 'web', ${enabled}, json_object('platform', 'web', 'preset', ${preset}), '{}', ${atMs}
    )
    ON CONFLICT (project_id, plugin_name) DO UPDATE SET
      enabled = excluded.enabled, config_json = excluded.config_json,
      updated_at_ms = excluded.updated_at_ms
  `.pipe(Effect.orDie, Effect.asVoid);

it.effect.each([
  ["an edited", 1],
  ["a newly enabled", 0],
] as const)("a rerun verifies against %s verifier's current settings", ([, enabledAtCommit]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryPluginMigrations();
    yield* sql`
      INSERT INTO factory_plugins (
        name, version, kind, capabilities_json, secret_names_json, config_schema_json,
        registered_at_ms
      ) VALUES ('web', '1', 'verifier', '[]', '[]', '{}', 0)
    `;
    yield* bindWebVerifier(sql, "committed", enabledAtCommit, 1000);
    yield* setupVerifiableCandidate;
    const presetsMatch = candidatePresetsMatch(
      sql,
      baseCandidate.projectId,
      baseCandidate.candidateId,
      new Set(["web"]),
    );
    assert.strictEqual(yield* presetsMatch, enabledAtCommit === 1);
    yield* bindWebVerifier(sql, "owner-edit", 1, 2000);
    assert.isFalse(yield* presetsMatch);
    assert.strictEqual((yield* Effect.flip(rerun("too-early"))).reason, "not_blocked");
    assert.isFalse(yield* presetsMatch);
    assert.strictEqual(
      yield* verifyWith(() =>
        Effect.succeed({ skipped: true, launchedPlugins: [], evaluation: null, reason: null }),
      ),
      "blocked",
    );
    yield* rerun("rerun-1");
    assert.isTrue(yield* presetsMatch);
    const pins = yield* sql<{ platform: string; digest: string }>`
      SELECT platform, digest FROM factory_candidate_verifier_presets
    `;
    const [archived] = yield* sql<{ presets_json: string | null }>`
      SELECT presets_json FROM factory_candidate_job_history
    `;
    const recorded = JSON.parse(archived?.presets_json ?? "null");
    assert.deepStrictEqual(recorded?.after, { web: pins[0]?.digest });
    if (enabledAtCommit === 1) {
      assert.strictEqual(typeof recorded.before.web, "string");
      assert.notStrictEqual(recorded.before.web, recorded.after.web);
    } else {
      assert.deepStrictEqual(recorded.before, {});
    }
    // Settings changed after the rerun was asked for still stop that run.
    yield* bindWebVerifier(sql, "later-edit", 1, 3000);
    assert.isFalse(yield* presetsMatch);
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect("a rerun cannot pass on verdicts left by the blocked run", () =>
  Effect.gen(function* () {
    yield* setupVerifiableCandidate;
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* Ledger.ExecutionLedgerStore;
    // The blocked run wrote a pass before it lost its lease.
    assert.strictEqual(
      yield* verifyWith(() =>
        recordPass(sql, "pass-1", 1).pipe(
          Effect.as({ skipped: true, launchedPlugins: ["web"], evaluation: null, reason: null }),
        ),
      ),
      "blocked",
    );
    yield* rerun("rerun-1");
    assert.strictEqual(
      yield* verifyWith(() => Effect.succeed(evidenceFrom(passEvaluation("pass-1")))),
      "blocked",
    );
    yield* rerun("rerun-2");
    assert.strictEqual(
      yield* verifyWith(() =>
        recordPass(sql, "pass-2", 2).pipe(Effect.as(evidenceFrom(passEvaluation("pass-2")))),
      ),
      "verified",
    );
    assert.deepStrictEqual(
      (yield* history).map((row) => row.rerun_command_id),
      ["rerun-1", "rerun-2"],
    );
    assert.strictEqual(
      (yield* ledger.getCandidateVerification(baseCandidate.candidateId))?.status,
      "verified",
    );
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect.each(["failed", "verified", "superseded"] as const)(
  "a %s candidate cannot be rerun",
  (status) =>
    Effect.gen(function* () {
      yield* setupVerifiableCandidate;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_candidate_jobs SET status=${status}`;
      assert.strictEqual((yield* Effect.flip(rerun("rerun-1"))).reason, "not_blocked");
      assert.isEmpty(yield* history);
    }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect("a rerun refuses a stale candidate and never leaves a queued job without history", () =>
  Effect.gen(function* () {
    yield* setupVerifiableCandidate;
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* Ledger.ExecutionLedgerStore;
    yield* sql`UPDATE factory_candidate_jobs SET status='blocked', detail='lost lease'`;
    // The schema refuses any move out of blocked that skips the archive, whatever code path tries.
    for (const next of ["pending", "running", "verified", "failed"]) {
      const skipped = yield* Effect.flip(
        sql`UPDATE factory_candidate_jobs SET status=${next}, detail=NULL`,
      );
      assert.strictEqual(skipped._tag, "SqlError", next);
    }
    assert.strictEqual(
      (yield* ledger.getCandidateVerification(baseCandidate.candidateId))?.status,
      "blocked",
    );
    // A failure after the archive rolls the archive back with it.
    yield* sql`CREATE TEMP TRIGGER fail_reset BEFORE UPDATE ON factory_candidate_jobs
      BEGIN SELECT RAISE(ABORT, 'crash after archive'); END`;
    yield* Effect.flip(rerun("rerun-1"));
    yield* sql`DROP TRIGGER fail_reset`;
    assert.isEmpty(yield* history);
    assert.strictEqual(
      (yield* ledger.getCandidateVerification(baseCandidate.candidateId))?.status,
      "blocked",
    );
    yield* ledger.updateCorrelation(baseCandidate.correlationId, { status: "cancelled" });
    assert.strictEqual((yield* Effect.flip(rerun("rerun-2"))).reason, "stale");
    assert.isEmpty(yield* history);
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect("a rerun refuses a merged build in plain words", () =>
  Effect.gen(function* () {
    yield* setupVerifiableCandidate;
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* Ledger.ExecutionLedgerStore;
    yield* sql`UPDATE factory_candidate_jobs SET status='blocked', detail='lost lease'`;
    yield* ledger.updateCorrelation(baseCandidate.correlationId, { status: "merged" });
    const refused = yield* Effect.flip(rerun("rerun-1"));
    assert.strictEqual(refused.reason, "stale");
    assert.strictEqual(
      refused.message,
      "This build is already merged, so it cannot be verified again.",
    );
    assert.isEmpty(yield* history);
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect("a candidate queued before builds were switched off stops for good, saying why", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactoryEvidenceMigrations();
    const ledger = yield* Ledger.ExecutionLedgerStore;
    yield* enqueueCandidate(baseCandidate);
    let leases = 0;
    let launches = 0;
    const status = yield* verifyNextCandidate().pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(FactoryCoordinator, {
            notifyStatusChange: () => Effect.void,
            currentIntentRevision: () => Effect.succeed(FactoryIntentRevision.make(1)),
          }),
          Layer.mock(LeasePort, {
            acquire: () =>
              Effect.sync(() => leases++).pipe(
                Effect.andThen(Effect.fail(new LeasePortError({ reason: "store", message: "x" }))),
              ),
          }),
          Layer.mock(FactoryVerificationPipeline, {
            runVerificationForAttempt: () =>
              Effect.sync(() => {
                launches++;
                return { skipped: true, launchedPlugins: [], evaluation: null, reason: null };
              }),
          }),
        ),
      ),
    );
    assert.strictEqual(status, "blocked");
    const job = yield* ledger.getCandidateVerification(baseCandidate.candidateId);
    assert.strictEqual(job?.detail, "builds_disabled");
    assert.deepStrictEqual([leases, launches], [0, 0]);
  }).pipe(
    Effect.provide(
      Ledger.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
    // No server setting and nothing saved: builds are not allowed on this server.
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
  ),
);

it.effect.each(["worker_draining", "store"] as const)(
  "a temporary lease refusal (%s) keeps the candidate queued for the next attempt",
  (reason) =>
    Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactoryEvidenceMigrations();
      const ledger = yield* Ledger.ExecutionLedgerStore;
      yield* enqueueCandidate(baseCandidate);
      const lease = yield* decodeLease({
        ...baseCandidate,
        leaseId: "verify",
        slotId: "verify:candidate",
        poolKind: "headless",
        fenceToken: 2,
        emitterId: "verify:candidate",
        emitterEpoch: 1,
        acquiredAtMs: 0,
        expiresAtMs: 1000,
        revokedAtMs: null,
        releasedAtMs: null,
      });
      let refuse = true;
      let launches = 0;
      const verify = verifyNextCandidate().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(FactoryCoordinator, {
              notifyStatusChange: () => Effect.void,
              currentIntentRevision: () => Effect.succeed(FactoryIntentRevision.make(1)),
            }),
            Layer.mock(LeasePort, {
              acquire: () =>
                refuse
                  ? Effect.fail(new LeasePortError({ reason, message: "temporary" }))
                  : Effect.succeed(lease),
              release: () => Effect.succeed(lease),
              verifyActiveFence: () => Effect.succeed({ valid: true }),
            }),
            Layer.mock(FactoryVerificationPipeline, {
              runVerificationForAttempt: () =>
                Effect.sync(() => {
                  launches++;
                  return { skipped: true, launchedPlugins: [], evaluation: null, reason: null };
                }),
            }),
          ),
        ),
      );
      assert.strictEqual(yield* verify, "pending");
      const waiting = yield* ledger.getCandidateVerification(baseCandidate.candidateId);
      assert.strictEqual(waiting?.status, "pending");
      assert.strictEqual(waiting?.detail, reason);
      refuse = false;
      yield* verify;
      assert.strictEqual(launches, 1);
    }).pipe(
      Effect.provide(
        Ledger.layerWith({ checkBuilds: false }).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
);

it.effect.each([
  [
    "a mobile preset's default budget",
    { platform: "android" },
    12,
    "No verifier returned evidence",
  ],
  [
    "a mobile preset's own budget",
    { platform: "ios", verificationBudgetMs: 360_000 },
    12,
    "6 minute budget",
  ],
  ["a web project's single lease", { platform: "web" }, 6, "5 minute budget"],
  ["a refused renewal", { platform: "android" }, 12, "Verification lease expired or was revoked"],
] as const)(
  "a long verification renews its lease and stops at its budget (%s)",
  ([scenario, config, minutes, detail]) =>
    Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactoryEvidenceMigrations();
      yield* runFactoryPluginMigrations();
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      yield* sql`
        INSERT INTO factory_plugins (
          name, version, kind, capabilities_json, secret_names_json, config_schema_json,
          registered_at_ms
        ) VALUES ('verifier', '1', 'verifier', '[]', '[]', '{}', 0)
      `;
      yield* sql`
        INSERT INTO factory_plugin_project_bindings (
          project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
        ) VALUES (${baseCandidate.projectId}, 'verifier', 1, ${JSON.stringify(config)}, '{}', 0)
      `;
      yield* enqueueCandidate(baseCandidate);
      const lease = yield* decodeLease({
        ...baseCandidate,
        leaseId: "verify",
        slotId: "verify:candidate",
        poolKind: "headless",
        fenceToken: 2,
        emitterId: "verify:candidate",
        emitterEpoch: 1,
        acquiredAtMs: 0,
        expiresAtMs: 300_000,
        revokedAtMs: null,
        releasedAtMs: null,
      });
      let renewals = 0;
      let stopped = false;
      const fiber = yield* verifyNextCandidate().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(FactoryCoordinator, {
              notifyStatusChange: () => Effect.void,
              currentIntentRevision: () => Effect.succeed(FactoryIntentRevision.make(1)),
            }),
            Layer.mock(LeasePort, {
              acquire: () => Effect.succeed(lease),
              renew: () =>
                ++renewals === 3 && scenario === "a refused renewal"
                  ? Effect.fail(new LeasePortError({ reason: "lease_expired", message: "gone" }))
                  : Effect.succeed(lease),
              release: () => Effect.succeed(lease),
              verifyActiveFence: () => Effect.succeed({ valid: true }),
            }),
            Layer.mock(FactoryVerificationPipeline, {
              runVerificationForAttempt: () =>
                Effect.sleep(`${minutes} minutes`).pipe(
                  Effect.as({ skipped: true, launchedPlugins: [], evaluation: null, reason: null }),
                  Effect.onInterrupt(() => Effect.sync(() => (stopped = true))),
                ),
            }),
          ),
        ),
        Effect.forkChild,
      );
      for (let minute = 0; minute <= minutes; minute++) yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Fiber.join(fiber), "blocked");
      const row = yield* ledger.getCandidateVerification(baseCandidate.candidateId);
      assert.include(row?.detail ?? "", detail);
      if (scenario === "a mobile preset's default budget") assert.isAtLeast(renewals, 11);
      assert.strictEqual(stopped, scenario !== "a mobile preset's default budget");
    }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect.each(["before claim", "during acquisition", "during verifier setup"] as const)(
  "freeze %s leaves verification queued until drain",
  (phase) =>
    Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactoryEvidenceMigrations();
      yield* runFactorySteeringMigrations();
      const sql = yield* SqlClient.SqlClient;
      const workers = yield* WorkerRegistryPort.pipe(Effect.provide(WorkerRegistry.layer));
      yield* workers.enroll({
        workerId: WorkerId.make(baseCandidate.workerId),
        hostName: "worker",
        os: "macos",
        capabilities: [],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });
      yield* enqueueCandidate(baseCandidate);
      const freeze = sql`INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
        VALUES ('freeze','open','owner','owner','now','test')`;
      if (phase === "before claim") {
        yield* freeze;
      } else if (phase === "during acquisition") {
        yield* sql`CREATE TRIGGER freeze_verification AFTER INSERT ON factory_fleet_leases
        BEGIN INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
        VALUES ('freeze','open','owner','owner','now','test'); END`;
      }
      let launches = 0;
      let pauseDuringSetup = phase === "during verifier setup";
      const verify = verifyNextCandidate().pipe(
        Effect.provide(
          Layer.mergeAll(
            LeaseStore.layer,
            Layer.mock(FactoryCoordinator, {
              notifyStatusChange: () => Effect.void,
              currentIntentRevision: () => Effect.succeed(FactoryIntentRevision.make(1)),
            }),
            Layer.mock(FactoryVerificationPipeline, {
              runVerificationForAttempt: () =>
                Effect.gen(function* () {
                  if (pauseDuringSetup) {
                    pauseDuringSetup = false;
                    yield* freeze.pipe(Effect.orDie);
                    return {
                      skipped: true,
                      launchedPlugins: [],
                      evaluation: null,
                      reason: "frozen",
                    };
                  }
                  launches++;
                  return { skipped: true, launchedPlugins: [], evaluation: null, reason: null };
                }),
            }),
          ),
        ),
      );
      const result = yield* verify;
      assert.strictEqual(launches, 0);
      assert.strictEqual(result, phase === "before claim" ? null : "pending");
      const [job] = yield* sql`SELECT status, claimed_at_ms FROM factory_candidate_jobs`;
      assert.strictEqual(job?.status, "pending");
      if (phase === "before claim") assert.isNull(job?.claimed_at_ms);
      assert.isEmpty(yield* sql`SELECT 1 FROM factory_fleet_leases WHERE active=1`);
      assert.isNull(yield* verify);
      yield* sql`DROP TRIGGER IF EXISTS freeze_verification`;
      yield* sql`INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
      VALUES ('drain','freeze','owner','owner','later','test')`;
      yield* verify;
      assert.strictEqual(launches, 1);
      assert.isNull(yield* verify);
    }).pipe(
      Effect.provide(
        Ledger.layerWith({ checkBuilds: false }).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
);

it.effect("a worker with no headless slots waits without starving another project", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runFactoryEvidenceMigrations();
    const ledger = yield* Ledger.ExecutionLedgerStore;
    const workers = yield* WorkerRegistryPort.pipe(Effect.provide(WorkerRegistry.layer));
    const next = {
      ...baseCandidate,
      candidateId: "next",
      correlationId: "next-correlation",
      projectId: "next-project",
      requestId: "next-request",
      runId: "next-run",
      attemptId: "next-attempt",
      workerId: "next-worker",
    };
    for (const candidate of [baseCandidate, next]) {
      yield* workers.enroll({
        workerId: WorkerId.make(candidate.workerId),
        hostName: candidate.workerId,
        os: "macos",
        capabilities: [],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: candidate === baseCandidate ? 0 : 1,
      });
      yield* enqueueCandidate(candidate);
    }
    const launches: string[] = [];
    const verify = verifyNextCandidate().pipe(
      Effect.provide(
        Layer.mergeAll(
          LeaseStore.layer,
          Layer.mock(FactoryCoordinator, {
            notifyStatusChange: () => Effect.void,
            currentIntentRevision: () => Effect.succeed(FactoryIntentRevision.make(1)),
          }),
          Layer.mock(FactoryVerificationPipeline, {
            runVerificationForAttempt: (input) =>
              Effect.sync(() => {
                launches.push(input.requestId);
                return { skipped: true, launchedPlugins: [], evaluation: null, reason: null };
              }),
          }),
        ),
      ),
    );
    assert.strictEqual(yield* verify, "pending");
    assert.deepStrictEqual(launches, []);
    const waiting = yield* ledger.getCandidateVerification(baseCandidate.candidateId);
    assert.strictEqual(waiting?.detail, "lease_conflict");
    yield* verify;
    assert.deepStrictEqual(launches, [next.requestId]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_fleet_workers SET headless_slots_total=1 WHERE worker_id=${baseCandidate.workerId}`;
    yield* verify;
    assert.deepStrictEqual(launches, [next.requestId, baseCandidate.requestId]);
    assert.isNull(yield* verify);
  }).pipe(
    Effect.provide(
      Ledger.layerWith({ checkBuilds: false }).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it.effect(
  "a reclaimed candidate needs new passes from this attempt even when timestamps match",
  () =>
    Effect.gen(function* () {
      yield* runFactoryEvidenceMigrations();
      const sql = yield* SqlClient.SqlClient;
      const record = (generation: number, attempt = "current") => sql`
      INSERT INTO factory_evidence_verdicts (
        verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
        plugin_name, plugin_version, verdict, executed, expected_summary, observed_summary,
        artifact_ids_json, recorded_at_ms, generation
      ) VALUES (
        ${"pass-" + generation}, 'checkout', 'request', 'run', ${attempt}, 1,
        'web', '1', 'pass', 1, 'visible', 'visible', '["screenshot"]', 1000, ${generation}
      )
    `;
      yield* record(1);
      const fresh = yield* trackCandidateVerdicts(
        FactoryRequestId.make("request"),
        FactoryRunId.make("run"),
        FactoryAttemptId.make("current"),
      );
      assert.strictEqual((yield* fresh).size, 0);
      yield* record(2);
      assert.strictEqual((yield* fresh).get("checkout"), "pass-2");
      yield* sql`UPDATE factory_evidence_verdicts SET invalidated_at_ms=1001 WHERE generation=2`;
      assert.strictEqual((yield* fresh).size, 0);
      yield* record(3);
      yield* record(4, "other");
      assert.strictEqual((yield* fresh).size, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "a verified build needs verifying again only when its own platform's verifier settings change",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runFactoryPluginMigrations();
      yield* sql`
      INSERT INTO factory_plugins (
        name, version, kind, capabilities_json, secret_names_json, config_schema_json,
        registered_at_ms
      ) VALUES ('web', '1', 'verifier', '[]', '[]', '{}', 0), ('ios', '1', 'verifier', '[]', '[]', '{}', 0)
    `;
      const bind = (plugin: "web" | "ios", preset: string, enabled: 0 | 1, atMs: number) =>
        sql`
        INSERT INTO factory_plugin_project_bindings (
          project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
        ) VALUES (
          'project', ${plugin}, ${enabled}, json_object('platform', ${plugin}, 'preset', ${preset}),
          '{}', ${atMs}
        )
        ON CONFLICT (project_id, plugin_name) DO UPDATE SET
          enabled = excluded.enabled, config_json = excluded.config_json,
          updated_at_ms = excluded.updated_at_ms
      `.pipe(Effect.orDie, Effect.asVoid);
      yield* bind("web", "committed", 1, 1000);
      yield* bind("ios", "committed", 1, 1000);
      yield* setupVerifiableCandidate;
      yield* sql`UPDATE factory_candidate_jobs SET status = 'verified', intent_revision = 1`;
      const settings = candidateVerifierSettings(
        sql,
        baseCandidate.projectId,
        baseCandidate.candidateId,
        ["web"],
      );
      const unchanged = { changed: false, off: [] };
      const refusal = (commandId: string) =>
        Effect.flip(rerun(commandId, "pm", ["web"])).pipe(
          Effect.map(({ reason, message }) => ({ reason, message })),
        );
      const intact = {
        reason: "not_blocked",
        message:
          "This build is verified, its proof is intact and its verifier settings are unchanged, so it cannot be rerun.",
      };

      yield* bind("web", "committed", 1, 2000);
      assert.deepStrictEqual(yield* settings, unchanged);
      assert.deepStrictEqual(yield* refusal("resaved"), intact);
      yield* bind("ios", "owner-edit", 1, 3000);
      assert.deepStrictEqual(yield* settings, unchanged);
      assert.deepStrictEqual(yield* refusal("other-platform"), intact);

      yield* bind("web", "committed", 0, 4000);
      assert.deepStrictEqual(yield* settings, { changed: true, off: ["web"] });
      // Nobody could verify the build, so the rerun is refused rather than queued to block.
      assert.deepStrictEqual(yield* refusal("off"), {
        reason: "not_blocked",
        message:
          "Web verification is turned off for this project. Ask a project owner to turn it on, then verify the build again.",
      });
      yield* bind("web", "committed", 1, 5000);
      assert.deepStrictEqual(yield* settings, unchanged);

      yield* bind("web", "owner-edit", 1, 6000);
      assert.deepStrictEqual(yield* settings, { changed: true, off: [] });
      assert.deepStrictEqual(yield* rerun("changed", "pm", ["web"]), {
        status: "pending",
        replayed: false,
      });
      const [archived] = yield* sql<{
        status: string;
        detail: string | null;
        presets_json: string | null;
      }>`
      SELECT status, detail, presets_json FROM factory_candidate_job_history
      WHERE rerun_command_id = 'changed'
    `;
      assert.strictEqual(archived?.status, "verified");
      assert.strictEqual(archived?.detail, "verifier settings changed");
      const recorded = JSON.parse(archived?.presets_json ?? "null");
      assert.notStrictEqual(recorded.before.web, recorded.after.web);
      // The rerun accepts every verifier's settings in force now, including the earlier iOS edit.
      assert.notStrictEqual(recorded.before.ios, recorded.after.ios);
      assert.deepStrictEqual(yield* settings, unchanged);
    }).pipe(Effect.provide(inMemoryLedger)),
);

const touches = (name: string, why: string) =>
  `${name} was not checked: ${why}, but the request has no ${name} checks. Add an ${name} acceptance criterion, then verify again.`;
const folderUnset = (name: string) =>
  `${name} was not checked: the ${name} app's folder is not set for this project, so every change counts as touching it, and the request has no ${name} checks. Set the build path in ${name} verification settings, or add an ${name} acceptance criterion, then verify again.`;
const blocks = (name: string, why: string, fix?: string) =>
  `${name} was not checked: ${why}, so every change counts as touching it, and the request has no ${name} checks. ${fix ? `${fix}, or add` : "Add"} an ${name} acceptance criterion, then verify again.`;
const monorepoIos = { platform: "ios", appPath: "apps/mobile/ios/build/App.app" };
it.effect.each([
  ["a web-only project", null, "on", ["index.html"], "verified", null],
  [
    "an iOS app on the default path",
    { platform: "ios" },
    "on",
    ["index.html"],
    "blocked",
    folderUnset("iOS"),
  ],
  [
    "a monorepo web change",
    monorepoIos,
    "on",
    ["apps/web/index.html"],
    "verified",
    "iOS was not checked: no changed file is under apps/mobile/. Shared code outside it is not covered.",
  ],
  [
    "a monorepo mobile change",
    monorepoIos,
    "on",
    ["apps/web/index.html", "apps/mobile/src/App.tsx"],
    "blocked",
    touches("iOS", "this change touches the iOS app in apps/mobile/"),
  ],
  [
    "an Android app change",
    { platform: "android", apkPath: "apps/mobile/android/app/build/app-release.apk" },
    "on",
    ["apps/mobile/App.tsx"],
    "blocked",
    touches("Android", "this change touches the Android app in apps/mobile/"),
  ],
  [
    "an app path outside the repository",
    { platform: "ios", appPath: "/tmp/App.app" },
    "on",
    ["web/a.ts"],
    "blocked",
    blocks(
      "iOS",
      `the iOS app's folder cannot be read from the build path "/tmp/App.app"`,
      "Fix the build path in iOS verification settings",
    ),
  ],
  ...(
    [
      "./apps/mobile/ios/build/App.app",
      "apps//mobile/ios/build/App.app",
      "apps/mobile/./ios/build/App.app",
    ] as const
  ).map(
    (appPath) =>
      [
        `a mobile change under the build path ${appPath}`,
        { platform: "ios", appPath },
        "on",
        ["apps/mobile/src/App.tsx"],
        "blocked",
        touches("iOS", "this change touches the iOS app in apps/mobile/"),
      ] as const,
  ),
  [
    "a build path whose case differs from the commit",
    { platform: "ios", appPath: "Apps/Mobile/ios/build/App.app" },
    "on",
    ["apps/mobile/src/App.tsx"],
    "blocked",
    blocks(
      "iOS",
      "the iOS app's folder Apps/Mobile/ was not found at this build's commit",
      "Fix the build path in iOS verification settings",
    ),
  ],
  [
    "a build path with a space at the end of a folder",
    { platform: "ios", appPath: "apps/mobile /ios/build/App.app" },
    "on",
    ["apps/mobile/src/App.tsx"],
    "blocked",
    blocks(
      "iOS",
      `the iOS app's folder cannot be read from the build path "apps/mobile /ios/build/App.app"`,
      "Fix the build path in iOS verification settings",
    ),
  ],
  [
    "a build path at the repository root",
    { platform: "android", apkPath: "android/app/build/app-release.apk" },
    "on",
    ["apps/web/index.html"],
    "blocked",
    blocks("Android", "the Android app is built from the repository root"),
  ],
  ...(
    [
      "pnpm-lock.yaml",
      "package.json",
      "pnpm-workspace.yaml",
      "patches/react-native.patch",
      ".npmrc",
      ".yarnrc.yml",
      ".nvmrc",
    ] as const
  ).map(
    (input) =>
      [
        `a root ${input} change in a monorepo`,
        monorepoIos,
        "on",
        ["apps/web/index.html", input],
        "blocked",
        touches("iOS", `this change edits ${input}, which every app builds from`),
      ] as const,
  ),
  [
    "a change to an Android app whose binding awaits owner review",
    { platform: "android", apkPath: "apps/mobile/android/app/build/app-release.apk" },
    "review",
    ["apps/mobile/App.tsx"],
    "blocked",
    "Android verification needs review by a project owner before this can be verified.",
  ],
  [
    "a web change beside an Android binding awaiting owner review",
    { platform: "android", apkPath: "apps/mobile/android/app/build/app-release.apk" },
    "review",
    ["apps/web/index.html"],
    "verified",
    "Android verification needs review by a project owner.",
  ],
  [
    "a change to declared shared source",
    { ...monorepoIos, sourcePaths: ["packages/shared/"] },
    "on",
    ["packages/shared/src/format.ts"],
    "blocked",
    touches("iOS", "this change touches the iOS app in packages/shared/"),
  ],
  [
    "a change outside the app and its declared source",
    { ...monorepoIos, sourcePaths: ["packages/shared"] },
    "on",
    ["apps/web/index.html"],
    "verified",
    "iOS was not checked: no changed file is under apps/mobile/ or packages/shared/.",
  ],
  [
    "a declared source path outside the repository",
    { ...monorepoIos, sourcePaths: ["../shared"] },
    "on",
    ["apps/web/index.html"],
    "blocked",
    blocks(
      "iOS",
      `the iOS app builds from "../shared", which is not a clean path inside the repository`,
      "Fix the shared source folders in iOS verification settings",
    ),
  ],
  [
    "a declared source folder missing from the commit",
    { ...monorepoIos, sourcePaths: ["packages/missing"] },
    "on",
    ["apps/web/index.html"],
    "blocked",
    blocks(
      "iOS",
      "the iOS app builds from packages/missing, which was not found at this build's commit",
      "Fix the shared source folders in iOS verification settings",
    ),
  ],
  [
    "a change to a declared shared file",
    { ...monorepoIos, sourcePaths: ["tsconfig.base.json"] },
    "on",
    ["tsconfig.base.json"],
    "blocked",
    touches("iOS", "this change touches the iOS app in tsconfig.base.json"),
  ],
  [
    "a change beside a declared shared file",
    { ...monorepoIos, sourcePaths: ["tsconfig.base.json"] },
    "on",
    ["apps/web/index.html"],
    "verified",
    "iOS was not checked: no changed file is under apps/mobile/ or tsconfig.base.json.",
  ],
  [
    "a build path through a committed symlink",
    { platform: "ios", appPath: "apps/linked/ios/build/App.app" },
    "on",
    ["packages/shared/a"],
    "blocked",
    blocks(
      "iOS",
      "the iOS app's folder apps/linked/ was not found at this build's commit",
      "Fix the build path in iOS verification settings",
    ),
  ],
  [
    "a declared source path through a committed symlink",
    { ...monorepoIos, sourcePaths: ["apps/linked"] },
    "on",
    ["packages/shared/a"],
    "blocked",
    blocks(
      "iOS",
      "the iOS app builds from apps/linked, which was not found at this build's commit",
      "Fix the shared source folders in iOS verification settings",
    ),
  ],
  [
    "an Android binding the owner turned off",
    { platform: "android", apkPath: "apps/mobile/android/app/build/app-release.apk" },
    "off",
    ["apps/mobile/App.tsx"],
    "verified",
    "Android verification is turned off for this project.",
  ],
] as const)(
  "web checks alone never verify a change to a bound mobile app: %s",
  ([, binding, state, changedPaths, expected, detail]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runFactoryPluginMigrations();
      if (binding) {
        yield* sql`
          INSERT INTO factory_plugins (
            name, version, kind, capabilities_json, secret_names_json, config_schema_json,
            registered_at_ms
          ) VALUES ('mobile', '1', 'verifier', '[]', '[]', '{}', 0)
        `;
        yield* sql`
          INSERT INTO factory_plugin_project_bindings (
            project_id, plugin_name, enabled, requires_review, config_json, secret_bindings_json,
            updated_at_ms
          ) VALUES (
            'project', 'mobile', ${state === "on" ? 1 : 0}, ${state === "review" ? 1 : 0},
            ${JSON.stringify(binding)}, '{}', 0
          )
        `;
      }
      yield* runFleetMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactoryEvidenceMigrations();
      const workers = yield* WorkerRegistryPort.pipe(Effect.provide(WorkerRegistry.layer));
      yield* workers.enroll({
        workerId: WorkerId.make(baseCandidate.workerId),
        hostName: "worker",
        os: "macos",
        capabilities: [],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });
      const workspacePath = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-coverage-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: workspacePath, encoding: "utf8" });
      for (const file of ["apps/mobile/ios/a", "apps/mobile/android/a", "packages/shared/a"]) {
        NodeFS.mkdirSync(NodePath.join(workspacePath, NodePath.dirname(file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(workspacePath, file), "a\n");
      }
      NodeFS.writeFileSync(NodePath.join(workspacePath, "tsconfig.base.json"), "{}\n");
      NodeFS.symlinkSync("../packages/shared", NodePath.join(workspacePath, "apps/linked"));
      git("init", "-q");
      git("add", ".");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "head");
      git("tag", baseCandidate.headSha);
      yield* enqueueCandidate({ ...baseCandidate, workspacePath, changedPaths: [...changedPaths] });
      const result = yield* verifyWith(() =>
        recordPass(sql, "pass-1", 1).pipe(Effect.as(evidenceFrom(passEvaluation("pass-1")))),
      );
      assert.strictEqual(result, expected);
      const job = yield* (yield* Ledger.ExecutionLedgerStore).getCandidateVerification(
        baseCandidate.candidateId,
      );
      assert.strictEqual(job?.detail ?? null, detail);
    }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect("an owner waiver on a touched mobile app is never a route to verified", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryPluginMigrations();
    yield* sql`
      INSERT INTO factory_plugins (
        name, version, kind, capabilities_json, secret_names_json, config_schema_json,
        registered_at_ms
      ) VALUES ('mobile', '1', 'verifier', '[]', '[]', '{}', 0)
    `;
    yield* sql`
      INSERT INTO factory_plugin_project_bindings (
        project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
      ) VALUES ('project', 'mobile', 1, '{"platform":"ios"}', '{}', 0)
    `;
    yield* setupVerifiableCandidate;
    const web = passEvaluation("pass-1");
    const accounting = { total: 2, executed: 2, passed: 1, failed: 0, blocked: 0, excepted: 1 };
    const waived = {
      ...web,
      criteria: [
        ...web.criteria,
        { ...web.criteria[0]!, criterionId: CriterionId.make("ios"), platform: "ios" as const },
      ],
      verdicts: [
        ...web.verdicts,
        {
          ...web.verdicts[0]!,
          verdictId: VerdictId.make("waiver"),
          criterionId: CriterionId.make("ios"),
          verdict: "exception" as const,
        },
      ],
      accounting,
      acceptance: { ...web.acceptance, accounting },
    };
    const result = yield* verifyWith(() =>
      recordPass(sql, "pass-1", 1).pipe(Effect.as({ ...evidenceFrom(web), evaluation: waived })),
    );
    assert.strictEqual(result, "blocked");
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect(
  "a failing check on an ended run records its outcome and shows up as a failure cluster",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runInterpreterMigrations();
      yield* runOrgPolicyMigrations();
      yield* runFailureMiningMigrations();
      yield* setupVerifiableCandidate;
      // The builder's run ended when it committed the candidate; the verifier judges it afterwards.
      yield* sql`INSERT INTO factory_interpreter_runs (run_id, project_id, workflow_id, version,
        canonical_sha256, template_pins_json, node_ids_json, definition_snapshot_json, input_json,
        idempotency_key, status, current_node_id, completed_node_ids_json, execution_context_json,
        pinned_at_ms, started_at_ms, updated_at_ms)
      VALUES ('run', 'project', 'workflow', 1, ${"e".repeat(64)}, '{}', '[]', '{}', '{}', 'key',
        'completed', NULL, '[]', '{"requestId":"request","outputs":{}}', 0, 100, 900)`;
      yield* sql`INSERT INTO factory_dispatch_outbox (dispatch_id, correlation_id, node_id, step_id,
        attempt_id, provider_family, model, status, cost_usd, created_at_ms, updated_at_ms)
      VALUES ('turn', 'correlation', 'build', 'build', 'run:build', 'codex', 'gpt-6', 'completed',
        0.4, 1, 1)`;
      assert.strictEqual(yield* recordTerminalRunOutcome(sql, "run"), "deferred");

      const observed = "Checkout button is hidden behind the cookie banner";
      const pass = passEvaluation("fail-1");
      const accounting = { total: 1, executed: 1, passed: 0, failed: 1, blocked: 0, excepted: 0 };
      const failing = {
        ...pass,
        verdicts: [{ ...pass.verdicts[0]!, verdict: "fail" as const, observedSummary: observed }],
        accounting,
        acceptance: {
          ...pass.acceptance,
          accepted: false,
          accounting,
          blockingReasons: ["Criterion checkout failed."],
        },
      };
      const result = yield* verifyWith(() =>
        sql`
        INSERT INTO factory_evidence_verdicts (
          verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
          plugin_name, plugin_version, verdict, executed, expected_summary, observed_summary,
          artifact_ids_json, recorded_at_ms, generation, head_revision, build_id
        ) VALUES (
          'fail-1', 'checkout', 'request', 'run', 'attempt', 1, 'web', '1', 'fail', 1,
          'visible', ${observed}, '["screenshot"]', 1000, 1, 'head', 'build'
        )
      `.pipe(Effect.orDie, Effect.as({ ...evidenceFrom(pass), evaluation: failing })),
      );
      assert.strictEqual(result, "failed");

      const [failure] = yield* sql<{
        detail: string;
      }>`SELECT detail FROM factory_candidate_jobs WHERE status='failed'`;
      assert.isTrue(failure?.detail.startsWith(observed));
      assert.isFalse(failure?.detail.includes("Criterion checkout"));

      const [outcome] = yield* sql<{
        readonly verdict_fail: number;
        readonly harness_family: string;
        readonly total_duration_ms: number;
        readonly failure_signatures_json: string;
      }>`SELECT verdict_fail, harness_family, total_duration_ms, failure_signatures_json
      FROM factory_run_outcomes WHERE run_id = 'run'`;
      assert.deepStrictEqual(outcome, {
        verdict_fail: 1,
        harness_family: "openai_codex",
        total_duration_ms: 800,
        failure_signatures_json: '["runtime.failure.checkout_button_is_hidden_behind_the"]',
      });

      const mining = yield* FailureMiningPort.pipe(Effect.provide(failureClustererLayer));
      const clusters = yield* mining.clusterFailures(ProjectId.make("project"));
      assert.deepStrictEqual(
        clusters.map((cluster) => ({
          signature: cluster.signature,
          runs: [...cluster.sourceRunIds],
        })),
        [{ signature: "runtime.failure.checkout_button_is_hidden_behind_the", runs: [ids.runId] }],
      );
    }).pipe(Effect.provide(inMemoryLedger)),
);

const setupComparison = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runFactoryPluginMigrations();
  yield* sql`INSERT INTO factory_plugins(name,version,kind,capabilities_json,secret_names_json,config_schema_json,registered_at_ms)
        VALUES ('factory.verifier.web','1','verifier','[]','[]','{}',0)`;
  const config = JSON.stringify({
    schemaVersion: 1,
    platform: "web",
    presetId: "web",
    buildCommand: "node build.mjs",
    previewCommand: "npm start",
    targetUrl: "http://localhost/",
    login: { mode: "none" },
    accountProvider: { mode: "none" },
  });
  yield* sql`INSERT INTO factory_plugin_project_bindings(project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms)
        VALUES('project','factory.verifier.web',1,${config},'{}',0)`;
  yield* runFactoryFeatureMigrations();
  yield* runFactorySteeringMigrations();
  yield* setupCandidate({ ...baseCandidate, baseSha: "parent-result" });
  yield* sql`INSERT INTO factory_builds_switches(scope,enabled,updated_by,updated_at_ms) VALUES ('server',1,'owner',1),('project:project',1,'owner',1)`;
  yield* sql`INSERT INTO factory_evidence_criteria VALUES ('checkout','request',1,'web','Checkout','Checkout is visible',${"a".repeat(64)},'["build"]',0)`;
  return sql;
});

it.effect.each([true, false])("only the current proof needs comparison (indexed: %s)", (indexed) =>
  Effect.gen(function* () {
    const sql = yield* setupComparison;
    const pending = pendingComparisons(sql);
    if (indexed) {
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${pending}`;
      assert.include(plan[0]?.detail, "SCAN c USING INDEX factory_execution_pending_comparisons");
    } else {
      yield* sql`DROP INDEX factory_execution_pending_comparisons`;
    }
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    yield* recordPass(sql, "first", 1);
    const [first] = yield* pending;
    assert.isDefined(first);
    assert.strictEqual(first.verdict_id, "first");
    // An open page was always "already true"; a build a person judges must not say so.
    yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
    assert.isEmpty(yield* pending);
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    yield* sql`INSERT INTO factory_check_comparisons(candidate_id,criterion_id,verdict_id,preset,state)
      VALUES('candidate','checkout','first',${first.digest},'already_true')`;
    assert.isEmpty(yield* pending);
    yield* recordPass(sql, "rerun", 2);
    const expected = [{ ...first, verdict_id: "rerun" }];
    assert.deepEqual(yield* pending, expected);
    assert.deepEqual(yield* pendingComparisons(sql, "candidate"), expected);
    yield* sql`UPDATE factory_check_comparisons SET verdict_id='rerun'`;
    assert.isEmpty(yield* pending);
    yield* sql`UPDATE factory_check_comparisons SET preset='previous'`;
    assert.deepEqual(yield* pending, expected);
    yield* sql`UPDATE factory_execution_correlations SET status='merged'`;
    assert.isEmpty(yield* pending);
    yield* sql`UPDATE factory_execution_correlations SET status='running'`;
    yield* sql`UPDATE factory_evidence_verdicts SET invalidated_at_ms=1001 WHERE verdict_id='rerun'`;
    assert.isEmpty(yield* pending);
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect(
  "an unreadable candidate does not starve older comparisons or retry after recording the failure",
  () =>
    Effect.gen(function* () {
      const sql = yield* setupComparison;
      yield* recordPass(sql, "pass-1", 1);
      yield* TestClock.adjust(1);
      yield* enqueueCandidate({
        ...baseCandidate,
        candidateId: "new",
        correlationId: "new-corr",
        requestId: "new-request",
        runId: "new-run",
        attemptId: "new-attempt",
      });
      yield* sql`INSERT INTO factory_evidence_criteria VALUES ('new-check','new-request',1,'web','Cart','Cart is visible',${"b".repeat(64)},'["build"]',1)`;
      yield* sql`INSERT INTO factory_evidence_verdicts (
      verdict_id,criterion_id,request_id,run_id,attempt_id,intent_revision,plugin_name,plugin_version,
      verdict,executed,expected_summary,observed_summary,artifact_ids_json,recorded_at_ms,generation,head_revision,build_id
    ) VALUES ('pass-2','new-check','new-request','new-run','new-attempt',1,'web','1','pass',1,
      'visible','visible','["screenshot"]',1001,1,'head','build')`;
      yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
      const order = Effect.map(pendingComparisons(sql), (rows) =>
        rows.map((row) => row.candidate_id),
      );
      assert.deepEqual(yield* order, ["new", "candidate"]);
      // Somebody who can't tick waits for this result, so it goes before a newer build's.
      yield* sql`INSERT INTO factory_steering_decisions(decision_id,card_json,state,opened_at,request_id)
        VALUES('gate:run:review:release',
          '{"binding":{"intentRevision":1,"headRevision":"head","build":"build"}}','open','1','request')`;
      assert.deepEqual(yield* order, ["candidate", "new"]);
      yield* sql`UPDATE factory_steering_decisions SET state='closed'`;
      const reads: string[] = [];
      const next = compareNext("unused", () =>
        Effect.succeed([{ criterionId: "checkout", state: "already_true" }]),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(FactoryCoordinator, {
              notifyStatusChange: () => Effect.void,
              currentIntentRevision: () => Effect.succeed(ids.intentRevision),
            }),
            Layer.mock(VerdictPort, {
              listCriteria: (requestId) => {
                reads.push(requestId);
                return requestId === "new-request"
                  ? Effect.fail(
                      new VerdictPortError({ reason: "store", message: "Unreadable criteria" }),
                    )
                  : Effect.succeed(passEvaluation("pass-1").criteria);
              },
            }),
          ),
        ),
      );
      yield* next;
      assert.deepEqual(
        yield* sql`SELECT candidate_id,state,reason FROM factory_check_comparisons ORDER BY candidate_id`,
        [
          { candidate_id: "candidate", state: "already_true", reason: null },
          { candidate_id: "new", state: "not_compared", reason: "unavailable" },
        ],
      );
      yield* next;
      assert.deepEqual(reads, ["new-request", "request"]);
    }).pipe(
      Effect.provide(inMemoryLedger),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    ),
);

it.effect("the Board says what an unfinished comparison means, and for how long", () =>
  Effect.gen(function* () {
    const sql = yield* setupComparison;
    yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
    yield* recordPass(sql, "pass-1", 1);
    const op = {
      projectId: ProjectId.make("project"),
      verification: "verified",
      reviewCandidateId: "candidate",
    };
    const read = (finished = false) =>
      Effect.map(
        Effect.all([boardComparisons(sql, [op]), shownChanges(sql, ["candidate"])]),
        ([saved, shown]) =>
          withComparisons({ ...op, finished }, saved, shown.get("candidate")).comparisons?.[0],
      );
    const unproven = Effect.map(
      shownChanges(sql, ["candidate"]),
      (shown) => shown.get("candidate")?.unproven,
    );
    yield* sql`UPDATE factory_evidence_verdicts SET recorded_at_ms=${yield* Clock.currentTimeMillis}`;
    yield* TestClock.adjust(COMPARISON_LIMIT_MS - 1);
    assert.deepEqual(yield* read(), { criterionId: "checkout", state: "comparing" });
    assert.deepEqual(yield* unproven, {
      candidateId: "candidate",
      checks: [{ criterionId: "checkout", alreadyTrue: false }],
    });
    yield* TestClock.adjust(1);
    assert.deepEqual(yield* read(), {
      criterionId: "checkout",
      state: "not_compared",
      reason: "timeout",
    });
    assert.isUndefined(yield* unproven);
    // Builds that ended before comparisons existed keep saying nothing.
    assert.isUndefined(yield* read(true));
    // A server that stopped while comparing left this row, and nothing finishes it after a merge.
    yield* sql`INSERT INTO factory_check_comparisons(candidate_id,criterion_id,verdict_id,preset,state)
      SELECT p.candidate_id,v.criterion_id,v.verdict_id,p.digest,'comparing'
      FROM factory_candidate_verifier_presets p,factory_evidence_verdicts v`;
    assert.deepEqual(yield* read(true), {
      criterionId: "checkout",
      state: "not_compared",
      reason: "timeout",
    });
  }).pipe(
    Effect.provide(inMemoryLedger),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
  ),
);

it.effect.each([
  "already_true",
  "not_already_true",
  "build",
  "timeout",
  "restart",
  "replacement",
  "priority",
  "pause",
  "whole-feature",
  "phone",
  "failed",
] as const)("a base comparison leaves verification, approval and dispatch alone (%s)", (scenario) =>
  Effect.gen(function* () {
    const sql = yield* setupComparison;
    if (scenario === "whole-feature") {
      yield* sql`UPDATE factory_execution_correlations SET outer_run_id='combined'`;
      yield* sql`INSERT INTO factory_feature_runs(feature_id,project_id,request_id,plan_json,active_run_id,base_sha,selected,ready_head)
        VALUES('feature','project','request','[]','combined','parent-result',1,'head')`;
    }
    if (scenario === "whole-feature")
      yield* sql`UPDATE factory_evidence_criteria SET scope_step_ids_json='["whole-feature"]'`;
    if (scenario === "phone") {
      yield* sql`UPDATE factory_evidence_criteria SET platform='ios'`;
      yield* sql`UPDATE factory_candidate_verifier_presets SET platform='ios'`;
    }
    const evidence = passEvaluation("pass-1");
    const started = yield* Deferred.make<void>();
    let launches = 0;
    const seen: unknown[] = [];
    const next = compareNext("unused", (input) =>
      Effect.gen(function* () {
        assert.strictEqual(input.baseSha, "parent-result");
        launches++;
        yield* Deferred.succeed(started, undefined);
        if (
          launches === 1 &&
          !["already_true", "not_already_true", "build", "whole-feature"].includes(scenario)
        )
          return yield* Effect.never;
        return [
          {
            criterionId: "checkout",
            ...(scenario === "build"
              ? { state: "not_compared" as const, reason: "build" as const }
              : {
                  state:
                    scenario === "not_already_true"
                      ? ("not_already_true" as const)
                      : ("already_true" as const),
                }),
          },
        ];
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(FactoryCoordinator, {
            notifyStatusChange: (requestId) =>
              sql`SELECT ${requestId} AS request,state FROM factory_check_comparisons`.pipe(
                Effect.orDie,
                Effect.map((rows) => void seen.push(...rows)),
              ),
            currentIntentRevision: () => Effect.succeed(ids.intentRevision),
          }),
          Layer.mock(VerdictPort, {
            listCriteria: () =>
              Effect.succeed(
                scenario === "phone"
                  ? evidence.criteria.map((c) => ({ ...c, platform: "ios" as const }))
                  : evidence.criteria,
              ),
          }),
        ),
      ),
    );
    yield* next;
    assert.strictEqual(launches, 0);
    assert.strictEqual(
      yield* verifyWith(() => recordPass(sql, "pass-1", 1).pipe(Effect.as(evidenceFrom(evidence)))),
      "verified",
    );
    const authority = Effect.gen(function* () {
      return [
        yield* sql`SELECT * FROM factory_candidate_jobs WHERE candidate_id='candidate'`,
        yield* sql`SELECT * FROM factory_evidence_verdicts`,
        yield* sql`SELECT * FROM factory_approval_wakeups`,
        yield* sql`SELECT * FROM factory_dispatch_outbox`,
        yield* sql`SELECT * FROM factory_candidate_manifests WHERE candidate_id='candidate'`,
      ];
    });
    if (scenario === "failed") yield* sql`UPDATE factory_candidate_jobs SET status='failed'`;
    const before = yield* authority;
    if (scenario === "phone" || scenario === "failed") {
      yield* next;
      assert.strictEqual(launches, 0);
      const rows = yield* sql`SELECT state,reason FROM factory_check_comparisons`;
      assert.deepEqual(
        rows,
        scenario === "phone" ? [{ state: "not_compared", reason: "phone" }] : [],
      );
      assert.deepEqual(yield* authority, before);
      return;
    }
    const fiber = yield* Effect.forkChild(next);
    yield* Deferred.await(started);
    const op = {
      projectId: ProjectId.make("project"),
      verification: "verified",
      reviewCandidateId: "candidate",
    };
    const read = boardComparisons(sql, [op]).pipe(
      Effect.map((rows) => withComparisons(op, rows).comparisons?.[0]),
    );
    if (scenario === "timeout") yield* TestClock.adjust("3 minutes");
    if (scenario === "restart") {
      yield* Fiber.interrupt(fiber);
      assert.strictEqual((yield* read)?.state, "comparing");
      yield* next;
    } else {
      if (scenario === "replacement") {
        yield* (yield* Ledger.ExecutionLedgerStore).recordCandidateManifest({
          ...baseCandidate,
          candidateId: "new",
          attemptId: "next",
          headSha: "new",
        });
        yield* TestClock.adjust(500);
      }
      if (scenario === "priority" || scenario === "pause") {
        if (scenario === "priority")
          yield* sql`INSERT INTO factory_candidate_jobs(candidate_id) VALUES ('waiting')`;
        else yield* sql`UPDATE factory_builds_switches SET enabled=0 WHERE scope='project:project'`;
        yield* TestClock.adjust(500);
      }
      yield* Fiber.join(fiber);
    }
    yield* next;
    const result = yield* read;
    // An open review learns of the saved result at once, not at its next refresh.
    assert.deepEqual(
      seen,
      ["replacement", "priority", "pause"].includes(scenario)
        ? []
        : [{ request: "request", state: result?.state }],
    );
    assert.strictEqual(launches, scenario === "restart" ? 2 : 1);
    if (scenario === "replacement") assert.isUndefined(result);
    else if (scenario === "priority" || scenario === "pause")
      assert.strictEqual(result?.state, "comparing");
    else if (scenario === "timeout" || scenario === "build")
      assert.strictEqual(result?.reason, scenario);
    else
      assert.strictEqual(
        result?.state,
        scenario === "restart" || scenario === "whole-feature" ? "already_true" : scenario,
      );
    assert.deepEqual(yield* authority, before);
  }).pipe(
    Effect.provide(inMemoryLedger),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
  ),
);

it.effect("backs off failed sweeps, warns on changes and resets after recovery", () =>
  Effect.gen(function* () {
    const warnedAt: number[] = [];
    let attempts = 0;
    const sweep = Effect.suspend(() => {
      attempts++;
      if (attempts <= 2) return Effect.fail("busy");
      if (attempts <= 8 || attempts === 11) return Effect.fail("offline");
      return Effect.succeed(attempts < 12);
    });
    const fiber = yield* repeatVerification(
      sweep,
      () =>
        Effect.sync(() => {
          warnedAt.push(attempts);
        }),
      1000,
      (remaining) => remaining,
    ).pipe(Effect.forkScoped);
    yield* TestClock.adjust(0);
    assert.deepEqual(warnedAt, [1]);
    for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60]) {
      const before = attempts;
      yield* TestClock.adjust(seconds * 1000 - 1);
      assert.equal(attempts, before);
      yield* TestClock.adjust(1);
      assert.equal(attempts, before + 1);
    }
    assert.deepEqual(warnedAt, [1, 3]);
    yield* TestClock.adjust(2000);
    assert.equal(attempts, 11);
    assert.deepEqual(warnedAt, [1, 3, 11]);
    yield* TestClock.adjust(1000);
    yield* Fiber.join(fiber);
    assert.equal(attempts, 12);
  }),
);

const recoverBuilders = releaseFinishedBuilders().pipe(Effect.provide(LeaseStore.layer));

const setupInterruptedBuilder = (manifest: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const local = LOCAL_COORDINATOR_WORKER_ID;
    if (manifest) yield* setupCandidate({ ...baseCandidate, workerId: local });
    else {
      yield* runFleetMigrations();
      yield* runFactoryExecutionMigrations();
      yield* (yield* Ledger.ExecutionLedgerStore).createCorrelation({
        correlationId: "correlation",
        projectId: "project",
        requestId: "request",
        interpretedRunId: "run",
        status: "running",
      });
    }
    yield* runFactorySteeringMigrations();
    yield* sql`CREATE TABLE factory_interpreter_runs(run_id TEXT,project_id TEXT,status TEXT)`;
    yield* sql`INSERT INTO factory_interpreter_runs VALUES ('run','project','running')`;
    yield* sql`CREATE TABLE orchestration_v2_effect_outbox(effect_id TEXT, thread_id TEXT, status TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,thread_id TEXT,status TEXT,payload_json TEXT)`;
    yield* sql`CREATE TABLE factory_attempts(run_id TEXT,request_id TEXT,active INTEGER,step_id TEXT,lease_fence INTEGER,attempt_id TEXT)`;
    yield* sql`INSERT INTO factory_attempts VALUES ('continued','request',1,'build',1,'native')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('original','thread','cancelled','{}'),
      ('continued','thread','running',json_object('restartContinuationOfRunId','original','userMessageId','message:restart-continuation:original'))`;
    yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,project_id,request_id,input_digest,thread_id,turn_id,created_at_ms,updated_at_ms)
      VALUES('charge','correlation','build','build','attempt','codex','m','dispatched','project','request','input','thread','original',1,1)`;
    yield* sql`INSERT INTO factory_fleet_leases(lease_id,worker_id,project_id,request_id,run_id,step_id,attempt_id,
      slot_id,pool_kind,fence_token,emitter_id,emitter_epoch,acquired_at_ms,expires_at_ms,active)
      VALUES('lease',${local},'project','request','run','build','attempt','slot:local:attempt','headless',1,
        ${"emitter:local:" + local},1,1,100000,1)`;
    yield* TestClock.setTime(100);
    return { sql, local };
  });

it.effect("only the settled local builder's completed continuation releases a pre-boot lease", () =>
  Effect.gen(function* () {
    const { sql, local } = yield* setupInterruptedBuilder(true);
    const verify = Effect.andThen(
      recoverBuilders,
      verifyWith(() =>
        recordPass(sql, "pass", 1).pipe(
          Effect.as(evidenceFrom(passEvaluation("pass", "head", "build"))),
        ),
      ),
    );
    assert.isNull(yield* verify);
    yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=2`;
    assert.isNull(yield* verify);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='continued'`;
    assert.isNull(yield* verify);
    yield* sql`UPDATE factory_attempts SET active=0`;
    yield* sql`UPDATE factory_fleet_leases SET worker_id='remote'`;
    assert.isNull(yield* verify);
    yield* sql`UPDATE factory_fleet_leases SET worker_id=${local},fence_token=2`;
    assert.isNull(yield* verify);
    const boot = Math.floor(performance.timeOrigin);
    yield* TestClock.setTime(boot + 100);
    yield* sql`UPDATE factory_fleet_leases SET fence_token=1,acquired_at_ms=${boot},expires_at_ms=${boot + 100000}`;
    assert.isNull(yield* verify);
    yield* sql`UPDATE factory_fleet_leases SET acquired_at_ms=1`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('another','thread','running','{}')`;
    assert.isNull(yield* verify);
    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id='another'`;
    yield* sql`UPDATE factory_dispatch_outbox SET settled_at_ms=NULL`;
    assert.isNull(yield* verify);
    yield* sql`UPDATE factory_dispatch_outbox SET settled_at_ms=2`;
    assert.strictEqual(yield* verify, "verified");
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect.each([
  ["stop", "failed", "interrupted", "cancelled", 0],
  ["cap", "budget_exceeded", "budget_halted", "interrupted", 0],
  ["settle", "cancelled", "interrupted", "cancelled", 0],
  ["restart limit", "failed", "interrupted", "interrupted", 3],
  ["failed continuation", "failed", "failed", "failed", 1],
] as const)(
  "releases the old local fence only after %s is final",
  ([, terminal, dispatch, last, depth]) =>
    Effect.gen(function* () {
      const { sql } = yield* setupInterruptedBuilder(false);
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id='continued'`;
      let id = "original";
      for (let i = 1; i <= depth; i++) {
        const next = "continued-" + i;
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES (${next},'thread','cancelled',
        json_object('restartContinuationOfRunId',${id},'userMessageId','message:restart-continuation:'||${id}))`;
        id = next;
      }
      yield* sql`UPDATE orchestration_v2_projection_runs SET status=${last} WHERE run_id=${id}`;
      yield* sql`UPDATE factory_attempts SET active=0, run_id=${id}`;
      yield* sql`UPDATE factory_dispatch_outbox SET status=${dispatch},settled_at_ms=5`;
      const sweep = recoverBuilders.pipe(
        Effect.andThen(sql`SELECT 1 FROM factory_fleet_leases WHERE active=1`),
        Effect.map((rows) => rows.length),
      );
      assert.strictEqual(yield* sweep, 1);
      yield* sql`UPDATE factory_execution_correlations SET status=${terminal}`;
      yield* sql`UPDATE factory_interpreter_runs SET status=${terminal}`;
      yield* sql`INSERT INTO orchestration_v2_effect_outbox VALUES ('effect:restart-continuation:'||${id},'thread','pending')`;
      assert.strictEqual(yield* sweep, 1);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status='running'`;
      assert.strictEqual(yield* sweep, 1);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status='failed'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='queued' WHERE run_id=${id}`;
      assert.strictEqual(yield* sweep, 1);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status=${last} WHERE run_id=${id}`;
      yield* sql`INSERT INTO factory_steering_turn_ends(attempt_id,turn_epoch,ended_at,continuation)
        VALUES ('native',1,'now','starting')`;
      assert.strictEqual(yield* sweep, 1);
      yield* sql`UPDATE factory_steering_turn_ends SET continuation='started'`;
      yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=1`;
      assert.strictEqual(yield* sweep, 1);
      yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0`;
      yield* sql`UPDATE factory_execution_correlations SET pending_delivery='create'`;
      assert.strictEqual(yield* sweep, 1);
      yield* sql`UPDATE factory_execution_correlations SET pending_delivery=NULL`;
      yield* sql`UPDATE factory_fleet_leases SET slot_id='verify:candidate',emitter_id='verify:candidate'`;
      assert.strictEqual(yield* sweep, 1);
      yield* sql`UPDATE factory_fleet_leases SET slot_id='slot:local:attempt',emitter_id='emitter:local:'||worker_id`;
      yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
      provider_family,model,status,project_id,request_id,input_digest,created_at_ms,updated_at_ms)
      VALUES('repair','correlation','build','build','attempt:repair','codex','m','reserved','project','request','input',1,1)`;
      assert.strictEqual(yield* sweep, 1);
      yield* sql`DELETE FROM factory_dispatch_outbox WHERE dispatch_id='repair'`;
      assert.strictEqual(yield* sweep, 0);
      assert.deepStrictEqual(yield* sql`SELECT released_at_ms FROM factory_fleet_leases`, [
        { released_at_ms: 100 },
      ]);
    }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect("a settled feature ticket keeps its checkout until its own manifest commits", () =>
  Effect.gen(function* () {
    const { sql, local } = yield* setupInterruptedBuilder(false);
    yield* runFactoryFeatureMigrations();
    yield* sql`INSERT INTO factory_feature_children(child_key,feature_id,project_id,ticket_id,revision,ordinal,
        request_id,workflow_name,ticket_digest,depends_on_json,content_json,status,run_id,start_attempted,
        created_at_ms,updated_at_ms,parent_request_id)
      VALUES ('child','feature','project','A',1,0,'request','workflow',${"a".repeat(64)},'[]','{}','dispatched','outer',1,1,1,'parent')`;
    yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=2`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='continued'`;
    yield* sql`UPDATE factory_attempts SET active=0`;
    yield* recoverBuilders;
    assert.deepStrictEqual(yield* sql`SELECT active FROM factory_fleet_leases`, [{ active: 1 }]);
    const ledger = yield* Ledger.ExecutionLedgerStore;
    yield* ledger.recordCandidateManifest({ ...baseCandidate, workerId: local });
    yield* recoverBuilders;
    assert.deepStrictEqual(yield* sql`SELECT active FROM factory_fleet_leases`, [{ active: 0 }]);
  }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect.each(["check", "dependency setup"])(
  "a crashed %s keeps its verifier fence and claim",
  (phase) =>
    Effect.gen(function* () {
      const { sql } = yield* setupInterruptedBuilder(true);
      yield* sql`UPDATE factory_candidate_jobs SET status='running',claimed_at_ms=1,detail=${phase}`;
      yield* sql`UPDATE factory_fleet_leases SET slot_id='verify:candidate',emitter_id='verify:candidate',expires_at_ms=300001`;
      yield* recoverBuilders;
      assert.deepStrictEqual(yield* sql`SELECT active FROM factory_fleet_leases`, [{ active: 1 }]);
      const verify = verifyWith(() => Effect.die("premature check"));
      assert.isNull(yield* verify);
      yield* sql`UPDATE factory_fleet_leases SET active=0,released_at_ms=100`;
      yield* TestClock.setTime(300000);
      assert.isNull(yield* verify);
      assert.deepStrictEqual(yield* sql`SELECT claimed_at_ms FROM factory_candidate_jobs`, [
        { claimed_at_ms: 1 },
      ]);
    }).pipe(Effect.provide(inMemoryLedger)),
);

it.effect("refuses Verify again on a restored candidate before it can enqueue work", () =>
  Effect.gen(function* () {
    yield* setupVerifiableCandidate;
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* Ledger.ExecutionLedgerStore;
    const id = baseCandidate.candidateId;
    yield* sql`INSERT INTO factory_candidate_job_history(candidate_id,status,rerun_command_id,rerun_by,rerun_at_ms)
 VALUES (${id},'verified','restore:'||${id},'system:restore',1)`;
    yield* sql`UPDATE factory_candidate_jobs SET status='blocked' WHERE candidate_id=${id}`;
    assert.equal(
      (yield* Effect.flip(rerun("after-restore"))).message,
      "This build was made on the old computer. Build it again to add it here.",
    );
    assert.equal((yield* ledger.getCandidateVerification(id))?.status, "blocked");
    assert.equal((yield* history).length, 1);
  }).pipe(Effect.provide(inMemoryLedger)),
);
