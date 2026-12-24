import { ProjectJudgment } from "@t3tools/contracts/factoryExecution";
import { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import { FACTORY_PRODUCTS_PLUGIN, PROJECT_CHECKS } from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import { isolationAvailable, isolationProblem } from "../verification/CandidateIsolation.ts";
import { projectCheckConflict } from "../evidence/mobileCoverage.ts";
import { present, scriptsAt } from "./ProjectCheckSettings.ts";
import { resolveWorktreeBase, runGitChecked } from "./WorktreeSessionCoordinator.ts";
import type { CandidateManifestRecord } from "./ExecutionLedgerStore.ts";
import { judgesLook, personLookCriteria } from "./PersonLook.ts";

const names = ["test", "check", "lint", "build", "typecheck"] as const;
const Plan = Schema.Struct({
  commands: Schema.Array(Schema.Struct({ script: Schema.Literals(names), text: Schema.String })),
  criteria: ProjectJudgment.fields.criteria,
});
const decodePlan = Schema.decodeOption(Schema.fromJsonString(Plan));
const decodeCommands = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProjectJudgment.fields.commands),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const refusal = () =>
  new FactoryIntakeError({
    reason: "invalid_input",
    message:
      "Choose at least one project check in project setup. Commit the scripts and package-lock.json on the base branch first.",
  });

export const admitProjectChecks = Effect.fn("ProjectJudgment.admit")(
  function* (
    sql: SqlClient.SqlClient,
    project: string,
    request: string,
    revision: number,
    hash: string,
    repo: string,
    branch: string,
  ) {
    const [installed] =
      yield* sql`SELECT 1 FROM sqlite_schema WHERE name='factory_project_admissions'`;
    if (!installed) return false;
    const [existing] = yield* sql<{
      project_id: string;
      revision: number;
      criteria_hash: string;
    }>`SELECT project_id,revision,criteria_hash FROM factory_project_admissions WHERE request_id=${request}`;
    if (existing) {
      if (
        existing.project_id !== project ||
        existing.revision !== revision ||
        existing.criteria_hash !== hash
      )
        return yield* new FactoryIntakeError({
          reason: "invalid_input",
          message: "Start a new request for the changed criteria.",
        });
      return true;
    }
    const [selected] =
      yield* sql`SELECT 1 FROM factory_plugin_project_bindings WHERE project_id=${project}
      AND plugin_name=${FACTORY_PRODUCTS_PLUGIN} AND enabled=1 AND requires_review=0 AND config_json->>'choice'='other'`;
    if (!selected) return false;
    // A request already admitted through any other route keeps its platform obligations.
    const [prior] = yield* sql`SELECT 1 FROM factory_work_items WHERE request_id=${request}
      UNION ALL SELECT 1 FROM factory_execution_correlations WHERE request_id=${request} LIMIT 1`;
    if (prior) return false;
    const conflict = yield* projectCheckConflict(sql, project);
    if (conflict)
      return yield* new FactoryIntakeError({ reason: "invalid_input", message: conflict });
    const selectedScripts = yield* sql<{
      script: string;
    }>`SELECT j.key AS script FROM factory_plugin_project_bindings b,json_each(b.config_json) j
      WHERE b.project_id=${project} AND b.plugin_name=${PROJECT_CHECKS} AND b.enabled=1 AND b.requires_review=0 AND j.type='true'`;
    const required = names.filter((name) => selectedScripts.some((row) => row.script === name));
    if (!required.length || required.length !== selectedScripts.length) return yield* refusal();
    if (!(yield* Effect.promise(() => isolationAvailable(repo))))
      return yield* new FactoryIntakeError({ reason: "invalid_input", message: isolationProblem });
    const base = yield* resolveWorktreeBase(repo, "refs/heads/" + branch);
    const scripts = yield* scriptsAt(repo, base);
    const lock = yield* runGitChecked(
      repo,
      ["ls-tree", base, "--", "package-lock.json"],
      "inspect committed npm lock",
    );
    if (!/^100(?:644|755) blob /.test(lock) || !required.every((name) => present(scripts, name)))
      return yield* refusal();
    const criteria = yield* sql<{
      id: string;
      title: string;
      expectation: string;
    }>`SELECT criterion_id AS id,title,expectation_text AS expectation FROM factory_evidence_criteria
      WHERE request_id=${request} AND intent_revision=${revision} ORDER BY criterion_id`;
    if (!criteria.length) return yield* refusal();
    const plan = {
      criteria,
      commands: required.map((script) => ({ script, text: scripts[script] })),
    };
    yield* sql`INSERT INTO factory_project_admissions(request_id,project_id,revision,criteria_hash,base_sha,plan)
      VALUES(${request},${project},${revision},${hash},${base},${encode(plan)})`;
    return true;
  },
  Effect.mapError((error) => (error._tag === "FactoryIntakeError" ? error : refusal())),
);

export const projectPlan = Effect.fn("ProjectJudgment.plan")(function* (
  sql: SqlClient.SqlClient,
  m: CandidateManifestRecord,
  revision: number,
) {
  const [row] = yield* sql<{ plan: string; valid: number }>`SELECT a.plan,
    (a.project_id=${m.projectId} AND a.revision=${revision} AND a.base_sha=${m.baseSha}
      AND c.request_id=a.request_id AND c.project_id=a.project_id AND c.criteria_hash=a.criteria_hash
      AND c.intent_revision=a.revision AND c.pm_thread_id=a.request_id AND c.interpreted_run_id=${m.runId}) AS valid
    FROM factory_project_admissions a LEFT JOIN factory_execution_correlations c ON c.correlation_id=${m.correlationId}
    WHERE a.request_id=${m.requestId}`;
  if (!row) return undefined;
  const plan = Option.getOrUndefined(decodePlan(row.plan));
  return row.valid && plan?.commands.length && plan.criteria.length ? plan : null;
});

/**
 * A website build whose sentences a person judges. Its page check has ordinary verdicts and proof,
 * so approval and delivery need both those and the judgment. Project commands have neither.
 */
const readPersonLook = Effect.fn("ProjectJudgment.readPersonLook")(function* (
  sql: SqlClient.SqlClient,
  m: CandidateManifestRecord,
  decisionId?: string,
) {
  const [job] = yield* sql<{
    status: string;
    revision: number;
    actor: string | null;
    atMs: number;
    judged: string | null;
  }>`SELECT j.status,j.intent_revision AS revision,d.actor,d.at_ms AS atMs,d.criteria AS judged
    FROM factory_candidate_jobs j LEFT JOIN factory_project_judgments d ON d.candidate_id=j.candidate_id
      AND (${decisionId ?? null} IS NULL OR d.decision_id=${decisionId ?? null})
    WHERE j.candidate_id=${m.candidateId}`;
  if (!job) return;
  const criteria = yield* personLookCriteria(sql, m.requestId, job.revision);
  if (!criteria.length) return;
  const confirmed =
    job.actor &&
    judgesLook(
      job.judged,
      criteria.map((c) => c.id),
    )
      ? { actor: job.actor, atMs: job.atMs }
      : undefined;
  return {
    look: true as const,
    passed: job.status === "project_checks_passed",
    commands: [],
    criteria,
    ...(confirmed ? { confirmed } : {}),
  };
});

export const readProjectJudgment = Effect.fn("ProjectJudgment.read")(
  function* (sql: SqlClient.SqlClient, m: CandidateManifestRecord, decisionId?: string) {
    const [row] = yield* sql<{
      revision: number;
      commands: string;
      status: string;
      actor: string | null;
      atMs: number;
      criteria: string;
    }>`
    SELECT r.revision,r.commands,j.status,d.actor,d.at_ms AS atMs,d.criteria
    FROM factory_project_results r JOIN factory_candidate_jobs j ON j.candidate_id=r.candidate_id AND j.intent_revision=r.revision
    LEFT JOIN factory_project_judgments d ON d.candidate_id=r.candidate_id AND (${decisionId ?? null} IS NULL OR d.decision_id=${decisionId ?? null})
    WHERE r.candidate_id=${m.candidateId} AND r.head=${m.headSha} AND r.build_id=${m.buildId}`;
    if (!row) return yield* readPersonLook(sql, m, decisionId);
    const plan = yield* projectPlan(sql, m, row.revision);
    if (!plan) return;
    const commands = decodeCommands(row.commands);
    if (
      commands.length !== plan.commands.length ||
      !commands.every((result, i) => result.command === commandName(plan.commands[i]!.script))
    )
      return;
    const passed =
      row.status === "project_checks_passed" && commands.every((c) => c.status === "passed");
    const confirmed =
      row.actor && row.criteria === encode(plan.criteria.map((c) => c.id))
        ? { actor: row.actor, atMs: row.atMs }
        : undefined;
    return {
      look: false as const,
      passed,
      commands,
      criteria: plan.criteria,
      ...(confirmed ? { confirmed } : {}),
    };
  },
  Effect.catchCause(() => Effect.undefined),
);

export const commandName = (script: string) =>
  script === "test" ? "npm test" : "npm run " + script;

// Only the server's admission transaction can excuse a web preflight. Outbox fields are hints.
export const projectAdmissionBase = Effect.fn("ProjectJudgment.admitted")(
  function* (
    sql: SqlClient.SqlClient,
    project: string,
    request: string,
    revision: number,
    hash: string | null,
  ) {
    const [row] = yield* sql<{
      base_sha: string;
    }>`SELECT base_sha FROM factory_project_admissions WHERE project_id=${project}
      AND request_id=${request} AND revision=${revision} AND criteria_hash=${hash}`;
    return row?.base_sha;
  },
  Effect.orElseSucceed(() => undefined),
);
