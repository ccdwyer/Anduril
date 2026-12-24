import { FactoryIntentRevision, FactoryRequestId } from "@t3tools/contracts/factory";
import { LOCAL_COORDINATOR_WORKER_ID } from "@t3tools/contracts/factoryFleet";
import type { FactoryCheckComparison } from "@t3tools/contracts/factoryIntake";
import { WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { buildsDecision } from "../execution/BuildsSwitch.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { candidatePresetsMatch } from "../plugins/host/CandidateVerifierPresets.ts";
import { WEB_VERIFIER_PLUGIN_NAME } from "../plugins/verifiers/web/manifest.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";
import { isCurrentCandidate } from "./CandidateRerun.ts";
import { compareWebChecks, notCompared, type WebComparisonInput } from "./CompareWebChecks.ts";

const decodePreset = Schema.decodeOption(Schema.fromJsonString(WebVerifierPresetConfig));
const idle = Effect.fn("CheckComparisons.idle")(function* (sql: SqlClient.SqlClient) {
  const [busy] =
    yield* sql`SELECT 1 WHERE EXISTS(SELECT 1 FROM factory_candidate_jobs WHERE status IN ('pending','running'))
    OR EXISTS(SELECT 1 FROM factory_project_checks WHERE status IN ('pending','running'))
    OR EXISTS(SELECT 1 FROM factory_fleet_workers WHERE worker_id=${LOCAL_COORDINATOR_WORKER_ID} AND status<>'active')`;
  return !busy && (yield* readInstalledControlMode(sql)) === "open";
});

interface Pending {
  candidate_id: string;
  request_id: string;
  project_id: string;
  intent_revision: number;
  criterion_id: string;
  platform: string;
  verdict_id: string;
  digest: string;
}

// Read only the latest passing generation. A rerun may keep the manifest but replace its proof.
export const pendingComparisons = (sql: SqlClient.SqlClient, candidate?: string) => {
  // The sweep must start with active correlations. Otherwise SQLite visits every
  // verified job. A single-candidate recheck can start with its primary key.
  // Keep the c.status list in sync with the partial index from execution migration 39.
  const join = candidate ? sql`JOIN` : sql`CROSS JOIN`;
  return sql<Pending>`
  SELECT m.candidate_id,m.request_id,m.project_id,j.intent_revision,v.criterion_id,v.verdict_id,p.digest,k.platform
  FROM factory_execution_correlations c
  ${join} factory_candidate_manifests m ON m.correlation_id=c.correlation_id
    AND c.request_id=m.request_id AND c.project_id=m.project_id AND c.interpreted_run_id=m.run_id
  ${join} factory_candidate_jobs j ON j.candidate_id=m.candidate_id AND c.intent_revision=j.intent_revision
  JOIN factory_evidence_verdicts v ON v.request_id=m.request_id AND v.run_id=m.run_id
    AND v.attempt_id=m.attempt_id AND v.head_revision=m.head_sha AND v.build_id=m.build_id
    AND v.intent_revision=j.intent_revision
  JOIN factory_evidence_criteria k ON k.criterion_id=v.criterion_id AND k.request_id=m.request_id
  JOIN factory_candidate_verifier_presets p ON p.candidate_id=m.candidate_id AND p.platform=k.platform AND p.project_id=m.project_id
  LEFT JOIN factory_check_comparisons a ON a.candidate_id=m.candidate_id AND a.criterion_id=v.criterion_id
  LEFT JOIN factory_feature_runs f ON f.active_run_id=c.outer_run_id AND f.project_id=m.project_id AND f.request_id=m.request_id
  WHERE (f.feature_id IS NULL OR (f.retired=0 AND f.restart_key IS NULL AND f.ready_head=m.head_sha
    AND EXISTS (SELECT 1 FROM json_each(k.scope_step_ids_json) WHERE value='whole-feature')))
    AND j.status='verified' AND v.verdict='pass' AND v.executed=1 AND v.invalidated_at_ms IS NULL
    AND (a.state IS NULL OR a.state='comparing' OR a.verdict_id<>v.verdict_id OR a.preset<>p.digest)
    AND c.status NOT IN ('cancelled','failed','timed_out','budget_exceeded','superseded','merged')
    AND v.generation=(SELECT MAX(generation) FROM factory_evidence_verdicts WHERE criterion_id=v.criterion_id AND run_id=m.run_id)
    AND m.candidate_id=(SELECT candidate_id FROM factory_candidate_manifests WHERE correlation_id=c.correlation_id
      ORDER BY created_at_ms DESC,candidate_id DESC LIMIT 1)
    ${
      candidate
        ? sql`AND m.candidate_id=${candidate}`
        : // A build that waits for approval may be waiting for this result.
          sql`ORDER BY EXISTS (SELECT 1 FROM factory_steering_decisions d
      WHERE d.request_id=m.request_id AND d.state='open' AND CASE WHEN json_valid(d.card_json)
        THEN d.card_json->>'$.binding.build'=m.build_id AND d.card_json->>'$.binding.headRevision'=m.head_sha END)
      DESC,m.created_at_ms DESC`
    }`;
};

export const compareNext = Effect.fn("CheckComparisons.next")(function* (
  directory: string,
  compare: (
    input: WebComparisonInput,
  ) => Effect.Effect<readonly FactoryCheckComparison[]> = compareWebChecks,
) {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* idle(sql))) return;
  const ledger = yield* ExecutionLedgerStore;
  const coordinator = yield* FactoryCoordinator;
  const verdicts = yield* VerdictPort;
  for (const [id, checks] of Map.groupBy(
    yield* pendingComparisons(sql),
    (row) => row.candidate_id,
  )) {
    const job = checks[0];
    if (!job) continue;
    const project = job.project_id;
    const save = (results?: readonly FactoryCheckComparison[]) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const live = yield* pendingComparisons(sql, id);
            for (const row of checks) {
              if (!live.some((r) => r.verdict_id === row.verdict_id && r.digest === row.digest))
                continue;
              const result =
                results?.find((r) => r.criterionId === row.criterion_id) ??
                (results
                  ? notCompared(row.criterion_id, row.platform === "web" ? "unavailable" : "phone")
                  : { state: "comparing", reason: null });
              yield* sql`INSERT OR REPLACE INTO factory_check_comparisons
          (candidate_id,criterion_id,verdict_id,preset,state,reason)
          VALUES(${id},${row.criterion_id},${row.verdict_id},${row.digest},${result.state},${result.reason ?? null})`;
            }
          }),
        )
        .pipe(
          // An open review shows the result without a reload.
          Effect.andThen(
            results
              ? coordinator.notifyStatusChange(FactoryRequestId.make(job.request_id))
              : Effect.void,
          ),
        );
    const attempt = Effect.gen(function* () {
      const candidate = Option.getOrUndefined(yield* ledger.getCandidateManifestById(id));
      if (!candidate) return false;
      const revision = FactoryIntentRevision.make(job.intent_revision);
      const current = Effect.gen(function* () {
        return (
          (yield* idle(sql)) &&
          !(yield* buildsDecision(sql, project)) &&
          (yield* isCurrentCandidate(ledger, coordinator, candidate, revision))
        );
      });
      if (!(yield* current)) return false;
      const criteria = (yield* verdicts.listCriteria(
        FactoryRequestId.make(candidate.requestId),
        revision,
      )).filter(
        (c) =>
          checks.some((row) => row.criterion_id === c.criterionId && row.platform === c.platform) &&
          c.platform === "web",
      );
      if (!criteria.length) return yield* save([]).pipe(Effect.as(true));
      const matches = candidatePresetsMatch(sql, project, id, new Set(["web"]));
      const preset = yield* sql.withTransaction(
        Effect.gen(function* () {
          if (!(yield* matches)) return;
          const [binding] = yield* sql<{
            config_json: string;
          }>`SELECT config_json FROM factory_plugin_project_bindings
      WHERE project_id=${project} AND enabled=1 AND requires_review=0 AND plugin_name=${WEB_VERIFIER_PLUGIN_NAME}`;
          return binding && Option.getOrUndefined(decodePreset(binding.config_json));
        }),
      );
      const unavailable = criteria.map((c) => notCompared(c.criterionId, "unavailable"));
      const web = yield* Config.String("T3CODE_FACTORY_WEB_VERIFIER").pipe(
        Effect.orElseSucceed(() => "1"),
      );
      if (!preset || web === "0") return yield* save(unavailable).pipe(Effect.as(true));
      const [saved] = yield* sql<{ requestId: string; runId: string; buildId: string }>`
      SELECT m.request_id AS requestId,m.run_id AS runId,m.build_id AS buildId
      FROM factory_candidate_manifests m JOIN factory_candidate_jobs j USING(candidate_id)
      JOIN factory_candidate_verifier_presets p USING(candidate_id)
      WHERE m.project_id=${project} AND p.project_id=m.project_id AND m.head_sha=${candidate.baseSha}
        AND j.status='verified' AND p.platform='web' AND p.digest=(SELECT digest FROM factory_candidate_verifier_presets
          WHERE candidate_id=${id} AND platform='web') ORDER BY m.created_at_ms DESC LIMIT 1`;
      yield* save();
      const active = Effect.gen(function* () {
        return (
          (yield* current) &&
          (yield* matches) &&
          (yield* pendingComparisons(sql, id)).some((r) => r.verdict_id === checks[0]?.verdict_id)
        );
      });
      if (!(yield* active)) return true;
      const stop = Effect.gen(function* () {
        while (yield* active) yield* Effect.sleep(500);
        return null;
      });
      const work = compare({
        projectId: project,
        repo: candidate.workspacePath,
        baseSha: candidate.baseSha,
        criteria,
        preset,
        saved: saved && { ...saved, directory },
      }).pipe(
        Effect.timeoutOption("3 minutes"),
        Effect.map((value) =>
          Option.getOrElse(value, () => criteria.map((c) => notCompared(c.criterionId, "timeout"))),
        ),
      );
      const results = yield* Effect.raceFirst(work, stop);
      if (results && (yield* active)) yield* save(results);
      return true;
    });
    const handled = yield* attempt.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () =>
          save(checks.map((row) => notCompared(row.criterion_id, "unavailable"))).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              () => Effect.void,
            ),
            Effect.as(false),
          ),
      ),
    );
    if (handled) return;
  }
});
