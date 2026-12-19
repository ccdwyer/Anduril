import { IntegrationContentCheck, type PublishedWorkflowRecord } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { canExecuteChatRequest } from "../intake/ChatExecutionAccess.ts";
import { readManualApproval } from "../intake/manual/ManualPmPushPlugin.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";
import { buildsDecision } from "../execution/BuildsSwitch.ts";
import { integrateFeature } from "./FeatureIntegration.ts";

import { canonicalizeJsonValue, sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { resolveWorktreeBase } from "../execution/WorktreeSessionCoordinator.ts";
import { WorkflowStarterError } from "../workflows/WorkflowStarterPort.ts";
import { validateFeaturePlan } from "./FeaturePlan.ts";

export const FEATURE_WAIT = "Waiting for the feature tickets to pass their checks.";
const ids = Schema.Array(Schema.String);
const decodeIds = Schema.decodeEffect(Schema.fromJsonString(ids));
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));
const draftSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  dependsOn: Schema.optional(ids),
  paths: Schema.optional(ids),
});
const decodeDraft = Schema.decodeUnknownEffect(draftSchema);
const decodeBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ drafts: Schema.Array(Schema.Json) })),
);
const encodePlan = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const decodePlan = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        sharedWith: ids,
        dependsOn: ids,
        content: Schema.Json,
      }),
    ),
  ),
);
const invalid = () =>
  new WorkflowStarterError({
    reason: "invalid_input",
    message: "Review the feature tickets and submit the approved build and review workflow again.",
  });

export const orderedTickets = Effect.fn("FeatureAdmission.orderedTickets")(function* (
  drafts: readonly Schema.Json[],
  selected: readonly string[],
) {
  const parsed = yield* Effect.forEach(drafts, (draft) =>
    decodeDraft(draft).pipe(
      Effect.map((d) => ({ ...d, content: draft, dependsOn: d.dependsOn ?? [] })),
    ),
  );
  const plan = validateFeaturePlan(parsed, selected);
  if (!plan.ok) return yield* invalid();
  const owners = new Map<string, string>();
  return plan.order.map((id) => {
    const ticket = parsed.find((t) => t.id === id)!;
    const parents = new Set(ticket.dependsOn);
    const sharedWith = new Set<string>();
    for (const path of ticket.paths ?? []) {
      const previous = owners.get(path);
      if (previous && previous !== id) {
        parents.add(previous);
        sharedWith.add(previous);
      }
      owners.set(path, id);
    }
    return {
      id,
      title: ticket.title,
      sharedWith: [...sharedWith],
      dependsOn: [...parents],
      content: ticket.content,
    };
  });
});

export const admitFeature = Effect.fn("FeatureAdmission.admit")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      featureId: string;
      projectId: string;
      requestId: string;
      sessionId: string;
      actorId: string;
      selected: boolean;
      published: PublishedWorkflowRecord;
      repoPath: string | undefined;
      baseBranch: string | undefined;
    },
  ) {
    const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE name='factory_feature_runs'`;
    if (!installed) return;
    const [session] = yield* sql<{
      approved_draft_ids_json: string;
    }>`SELECT approved_draft_ids_json FROM factory_ideation_sessions
    WHERE session_id=${input.sessionId} AND project_id=${input.projectId} AND request_id=${input.requestId}`;
    if (!session) return yield* invalid();
    const selected = yield* decodeIds(session.approved_draft_ids_json);
    if (selected.length < 2) return;
    const [draft] = yield* sql<{
      content_json: string;
      content_sha256: string;
    }>`SELECT content_json,content_sha256 FROM factory_ideation_versions
    WHERE session_id=${input.sessionId} AND stage='draft' AND accepted_by=${input.actorId} ORDER BY version_number DESC LIMIT 1`;
    const def = input.published.definition;
    if (
      !draft ||
      !input.repoPath ||
      !input.baseBranch ||
      def.nodes.length !== 2 ||
      !def.nodes.some(
        (n) => n.kind === "step" && n.role === "builder" && n.nodeId === def.entryNodeId,
      ) ||
      def.edges.length !== 1 ||
      def.edges[0]?.toNodeId !== "review"
    )
      return yield* invalid();
    const body = yield* decodeBody(draft.content_json);
    const raw = yield* decodeJson(draft.content_json);
    if (sha256Hex(encodePlan(canonicalizeJsonValue(raw))) !== draft.content_sha256)
      return yield* invalid();
    const plan = encodePlan(yield* orderedTickets(body.drafts, selected));
    const base = yield* resolveWorktreeBase(input.repoPath, input.baseBranch);
    yield* sql`INSERT INTO factory_feature_runs(feature_id,project_id,request_id,plan_json,base_sha,selected)
    VALUES(${input.featureId},${input.projectId},${input.requestId},${plan},${base},${Number(input.selected)})
    ON CONFLICT(feature_id) DO NOTHING`;
    const [row] = yield* sql<{
      ready_head: string | null;
      plan_json: string;
    }>`SELECT ready_head,plan_json FROM factory_feature_runs
    WHERE feature_id=${input.featureId} AND project_id=${input.projectId} AND request_id=${input.requestId} AND retired=0`;
    if (!row || row.plan_json !== plan) return yield* invalid();
    if (!row.ready_head)
      return yield* new WorkflowStarterError({ reason: "engine", message: FEATURE_WAIT });
  },
  Effect.mapError((error) =>
    error._tag === "WorkflowStarterError"
      ? error
      : new WorkflowStarterError({
          reason: "engine",
          message: "Could not read the approved feature. Check the repository and ticket plan.",
        }),
  ),
);

const decodeParents = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        ticketId: Schema.String,
        headSha: Schema.String,
      }),
    ),
  ),
);

export const childContext = Effect.fn("FeatureAdmission.childContext")(
  function* (
    sql: SqlClient.SqlClient,
    roles: Option.Option<ProjectRolePort["Service"]>,
    key: string,
    requestId: string,
    published: PublishedWorkflowRecord,
  ) {
    const [row] = yield* sql<{
      feature_id: string;
      base_sha: string;
      built_on_json: string;
      repo_path: string;
      pm_actor_id: string;
      parent_request_id: string;
      selected: number;
      workflow_digest: string;
    }>`
    SELECT f.feature_id,f.base_sha,t.built_on_json,c.repo_path,c.pm_actor_id,t.parent_request_id,f.selected,c.workflow_digest
    FROM factory_feature_children t JOIN factory_feature_runs f ON t.feature_id=f.feature_id
    JOIN factory_execution_correlations c ON c.outer_run_id=f.feature_id AND c.project_id=f.project_id AND c.request_id=f.request_id
    JOIN factory_workflow_starter_runs s ON s.run_id=f.feature_id
    WHERE t.child_key=${key} AND t.request_id=${requestId} AND t.project_id=${published.definition.projectId}
      AND t.status='planned' AND t.start_attempted=1 AND f.retired=0 AND s.status='pending' AND c.status='running'`;
    if (!row) {
      const [managed] =
        yield* sql`SELECT 1 FROM factory_feature_runs f JOIN factory_feature_children t ON t.feature_id=f.feature_id WHERE t.child_key=${key}`;
      if (managed) return yield* invalid();
      return;
    }
    const projectId = published.definition.projectId;
    if (
      Option.isNone(roles) ||
      row.workflow_digest !== published.canonicalSha256 ||
      !(yield* canExecuteChatRequest(sql, roles.value, {
        projectId,
        pmActorId: row.pm_actor_id,
        pmThreadId: row.parent_request_id,
        selected: !!row.selected,
      }))
    )
      return yield* invalid();
    yield* readManualApproval(sql, projectId, row.parent_request_id, row.pm_actor_id);
    if (
      (yield* readInstalledControlMode(sql)) !== "open" ||
      (yield* buildsDecision(sql, projectId)) !== null
    )
      return yield* new WorkflowStarterError({ reason: "engine", message: FEATURE_WAIT });
    const parents = yield* decodeParents(row.built_on_json);
    let baseSha = row.base_sha;
    if (parents.length === 1) baseSha = parents[0]!.headSha;
    if (parents.length > 1) {
      const result = yield* integrateFeature({
        repoPath: row.repo_path,
        projectId,
        featureId: row.feature_id,
        baseSha,
        expectedHead: null,
        steps: parents,
        prepareOnly: true,
        contentChecks: yield* mergeChecks(sql, projectId),
      });
      if (!result.ok) return yield* invalid();
      baseSha = result.head;
    }
    const stored = yield* sql<{
      criterion_id: string;
      title: string;
      platform: string;
      expectation: string;
    }>`SELECT criterion_id,title,platform,expectation_text AS expectation FROM factory_evidence_criteria
    WHERE request_id=${requestId} AND intent_revision=0 ORDER BY criterion_id`;
    const criteria = stored.map((c) => ({
      criterionId: c.criterion_id,
      title: c.title,
      platform: c.platform,
      expectedObservations: [c.expectation],
    }));
    if (!criteria.length) return yield* invalid();
    return { baseSha, actorId: row.pm_actor_id, criteria: [...criteria] };
  },
  Effect.mapError((error) =>
    error._tag === "WorkflowStarterError"
      ? error
      : new WorkflowStarterError({
          reason: "engine",
          message: "Could not confirm the approved ticket and its prerequisites.",
        }),
  ),
);

const decodeChecks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ mergeChecks: Schema.optional(Schema.Array(IntegrationContentCheck)) }),
  ),
);
export const mergeChecks = Effect.fn("FeatureAdmission.mergeChecks")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const rows = yield* sql<{
    config_json: string;
    requires_review: number;
  }>`SELECT b.config_json,b.requires_review FROM factory_plugin_project_bindings b
    JOIN factory_plugins p ON p.name=b.plugin_name WHERE b.project_id=${projectId} AND b.enabled=1 AND p.kind='verifier' ORDER BY p.name`;
  if (rows.some((r) => r.requires_review)) return yield* invalid();
  const presets = yield* Effect.forEach(rows, (r) => decodeChecks(r.config_json));
  return presets.flatMap((p) => p.mergeChecks ?? []);
});
