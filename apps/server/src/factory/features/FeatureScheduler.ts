// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for deterministic child keys and ticket digests.
import * as NodeCrypto from "node:crypto";

import { WAIT_FOR_TICKET } from "../execution/ReviewOutcome.ts";
import { LOCAL_COORDINATOR_WORKER_ID } from "@t3tools/contracts/factoryFleet";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import type { VerdictRecord } from "@t3tools/contracts/factoryEvidence";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  WorkflowStarterPort,
  type WorkflowStarterError,
} from "../workflows/WorkflowStarterPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import type {
  IntegratedFeature,
  IntegrationProof,
  VerifiedIntegrationStep,
} from "./FeatureIntegration.ts";
import {
  capOf,
  chargedUnder,
  FEATURE_BUDGET_LIMITS,
  featureCapHold,
  type FeatureSpend,
} from "./FeatureBudget.ts";
import { validateFeaturePlan, type FeatureTicket } from "./FeaturePlan.ts";

export class FeatureSchedulerError extends Schema.TaggedError<FeatureSchedulerError>()(
  "FeatureSchedulerError",
  {
    reason: Schema.Literals([
      "invalid_plan",
      "ticket_removed",
      "not_found",
      "invalid_state",
      "store",
    ]),
    message: Schema.String,
    problems: Schema.optional(Schema.Array(Schema.Unknown)),
  },
) {}

/** What the proof side says about a scheduled child's current candidate. */
export type ParentProof = { readonly verdicts?: readonly VerdictRecord[] } & (
  | {
      readonly state: "verified";
      readonly runId: string;
      readonly candidateId: string;
      readonly headSha: string;
    }
  | {
      readonly state: "pending" | "unverified" | "waived" | "superseded" | "stopped";
      readonly detail?: string;
      /** Merged on GitHub on its own, which Delivery records even when the feature gate refuses. */
      readonly mergedEarly?: true;
      readonly verificationFailed?: true;
      readonly candidateId?: string;
    }
);

/**
 * Answers "verified" only for a current, verified, unwaived candidate of the named run.
 * Anything else keeps the child's dependents waiting.
 */
export class FeatureChildProofPort extends Context.Service<
  FeatureChildProofPort,
  {
    readonly proofOf: (child: {
      readonly projectId: string;
      readonly requestId: string;
      readonly runId: string;
    }) => Effect.Effect<ParentProof, FeatureSchedulerError>;
    /** The run the child's builds are recorded under, for the run the scheduler started. */
    readonly buildRunOf: (child: {
      readonly projectId: string;
      readonly requestId: string;
      readonly runId: string;
    }) => Effect.Effect<string | null, FeatureSchedulerError>;
  }
>()("t3/factory/features/FeatureScheduler/FeatureChildProofPort") {}

export interface FeatureTicketInput extends FeatureTicket {
  readonly content: Schema.Json;
}

interface FeatureOwner {
  readonly activeRunId: string;
  readonly generation: number;
}

export interface PlanFeatureInput {
  readonly owner?: FeatureOwner;
  readonly featureId: string;
  readonly projectId: string;
  /** The PM request that owns the feature. Its budget, and the project's, pay for every child. */
  readonly requestId: string;
  readonly workflowName: string;
  readonly tickets: ReadonlyArray<FeatureTicketInput>;
  /** Tickets to schedule now, on top of those already scheduled. All of them when omitted. */
  readonly selectedIds?: ReadonlyArray<string>;
  /**
   * A PM request has one live feature at a time. Planning another names the live one here, and
   * that one is retired in the same step; without it the plan is refused.
   */
  readonly replacesFeatureId?: string;
}

const BuiltOnSchema = Schema.Struct({
  ticketId: Schema.String,
  runId: Schema.String,
  candidateId: Schema.String,
  headSha: Schema.String,
});
export type BuiltOn = typeof BuiltOnSchema.Type;

export type WaitingReason =
  | "slot"
  | "not_started"
  | "failed"
  | "previous_run_stopping"
  | "proof_unavailable"
  | "budget_cap_reached"
  | "budget_unavailable"
  | Exclude<ParentProof["state"], "verified">;

export interface WaitingOn {
  readonly ticketId: string;
  readonly reason: WaitingReason;
  readonly detail?: string;
}

export interface FeatureChildView {
  readonly ticketId: string;
  readonly revision: number;
  readonly childKey: string;
  readonly requestId: string;
  /**
   * waiting: prerequisites not met. ready: met, but the start is not confirmed yet.
   * failed: the workflow engine refused the start for good; retry makes a new revision.
   */
  readonly status: "waiting" | "ready" | "dispatched" | "failed";
  readonly runId: string | null;
  readonly waitingOn: ReadonlyArray<WaitingOn>;
  readonly builtOn: ReadonlyArray<BuiltOn>;
  readonly lastError: string | null;
  /** Why this revision exists when the owner did not ask for it, e.g. "Rebuilt because A changed." */
  readonly rebuiltBecause: string | null;
  /** Something the owner should act on, in plain words; null when there is nothing. */
  readonly notice: string | null;
}

export interface SupersededChildView {
  readonly ticketId: string;
  readonly revision: number;
  readonly childKey: string;
  readonly runId: string | null;
  readonly status: "superseding" | "superseded";
}

export interface FeatureView {
  readonly featureId: string;
  readonly projectId: string;
  readonly children: ReadonlyArray<FeatureChildView>;
  readonly superseded: ReadonlyArray<SupersededChildView>;
  /** Retired features keep their history but schedule, start and approve nothing. */
  readonly retired: boolean;
  /** One total for the owner; null when it could not be read. */
  readonly spend: FeatureSpend | null;
}

/**
 * Whether a build may be approved as far as features go: a child's build needs its prerequisites
 * current and verified; the feature's own build needs its current integration to have passed at
 * every intermediate head.
 */
export type FeatureApproval =
  | { readonly inFeature: false }
  | { readonly inFeature: true; readonly approvable: true }
  | {
      readonly inFeature: true;
      readonly approvable: false;
      /** superseded: not the ticket's current run. The others name the ticket at fault, if any. */
      readonly reason:
        | "superseded"
        | "prerequisite_changed"
        | "prerequisite_unverified"
        | "integration_unverified"
        | "integration_changed";
      readonly ticketId: string | null;
      readonly detail: string;
    };

type Blocker = {
  readonly reason: "prerequisite_changed" | "prerequisite_unverified";
  readonly ticketId: string;
};

export class FeatureScheduler extends Context.Service<
  FeatureScheduler,
  {
    /** The durable key each selected ticket would be dispatched under, without writing anything. */
    readonly preview: (
      input: PlanFeatureInput,
    ) => Effect.Effect<Readonly<Record<string, string>>, FeatureSchedulerError>;
    /** Validates the feature, records one intent row per new ticket revision, then advances. */
    readonly plan: (input: PlanFeatureInput) => Effect.Effect<FeatureView, FeatureSchedulerError>;
    /** The recording half of plan, without advancing. */
    readonly record: (input: PlanFeatureInput) => Effect.Effect<void, FeatureSchedulerError>;
    /**
     * Supersedes children whose prerequisites changed, stops superseded runs, and starts every
     * child whose prerequisites are verified.
     */
    readonly advance: (
      featureId: string,
      owner?: FeatureOwner,
    ) => Effect.Effect<FeatureView, FeatureSchedulerError>;
    /** Runs a failed, stopped or unverified ticket again under a new revision and key. */
    readonly retry: (
      featureId: string,
      ticketId: string,
    ) => Effect.Effect<FeatureView, FeatureSchedulerError>;
    /** Retires a live feature: its runs are stopped and its builds no longer count as feature builds. */
    readonly retire: (
      featureId: string,
      owner?: FeatureOwner,
    ) => Effect.Effect<FeatureView, FeatureSchedulerError>;
    /** Startup: advances every feature with unfinished children. One failing feature is skipped. */
    readonly reconcile: () => Effect.Effect<ReadonlyArray<FeatureView>, FeatureSchedulerError>;
    /** Keeps the feature's latest integration and the verdict of each intermediate head checked. */
    readonly recordIntegration: (input: {
      readonly owner?: FeatureOwner;
      readonly featureId: string;
      readonly integration: IntegratedFeature;
      readonly proof: IntegrationProof;
    }) => Effect.Effect<void, FeatureSchedulerError>;
    /** Passed verdicts for these heads, to reuse instead of checking the same commit again. */
    readonly knownIntegrationVerdicts: (
      projectId: string,
      heads: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, VerifiedIntegrationStep>, FeatureSchedulerError>;
  }
>()("t3/factory/features/FeatureScheduler") {}

/**
 * The approval side alone: it reads feature rows and proofs and needs no starter or budget, so the
 * approval gate can hold it without depending on the runtimes the scheduler dispatches through.
 */
export class FeatureApprovalGate extends Context.Service<
  FeatureApprovalGate,
  {
    /** Read live, so a change to a prerequisite blocks approval before anything advances. */
    readonly approvalBlocker: (run: {
      readonly requestId: string;
      readonly runId: string;
      readonly headSha: string;
    }) => Effect.Effect<FeatureApproval, FeatureSchedulerError>;
  }
>()("t3/factory/features/FeatureScheduler/FeatureApprovalGate") {}

export type FeatureMembership = "child" | "aggregate" | "none";

/**
 * Whether a request is a feature child, owns a feature, or neither, read straight from the table so
 * an approval gate without the scheduler can still refuse feature builds rather than pass them.
 */
export const readFeatureMembership = Effect.fn("FeatureScheduler.readFeatureMembership")(
  function* (requestId: string) {
    const sql = yield* SqlClient.SqlClient;
    const [ledger] = yield* sql`
      SELECT 1 AS present FROM sqlite_master
      WHERE type = 'table' AND name = 'factory_feature_children'
    `;
    if (ledger === undefined) return "none" satisfies FeatureMembership as FeatureMembership;
    const [row] = yield* sql<{ readonly kind: FeatureMembership }>`
      SELECT CASE WHEN request_id = ${requestId} THEN 'child' ELSE 'aggregate' END AS kind
      FROM factory_feature_children
      WHERE request_id = ${requestId}
        OR (parent_request_id = ${requestId} AND status IN ('planned', 'dispatched', 'failed'))
      ORDER BY kind DESC
      LIMIT 1
    `;
    if (row) return row.kind;
    const [installed] = yield* sql`SELECT 1 FROM sqlite_master WHERE name='factory_feature_runs'`;
    if (installed) {
      const [managed] =
        yield* sql`SELECT 1 FROM factory_feature_runs WHERE request_id=${requestId}`;
      if (managed) return "aggregate" as const;
    }
    return "none" as const;
  },
  Effect.mapError(
    (error) => new FeatureSchedulerError({ reason: "store", message: error.message }),
  ),
);

const FEATURE_CHECKS_UNAVAILABLE =
  "This build is part of a feature whose checks are not available here, so its pull request cannot be opened or merged yet.";

const describeDeliveryHold = (
  approval: Extract<FeatureApproval, { readonly approvable: false }>,
) => {
  const ticket = approval.ticketId === null ? "A ticket" : `Ticket ${approval.ticketId}`;
  const blocked = "so its pull request cannot be opened or merged";
  switch (approval.reason) {
    case "superseded":
      return `This build is no longer the current run for its feature ticket, ${blocked}.`;
    case "prerequisite_changed":
      return `${ticket}, which this build depends on, changed after it was built, ${blocked}. Deliver the rebuilt version instead.`;
    case "prerequisite_unverified":
      return `${ticket}, which this build depends on, is not verified, ${blocked} yet.`;
    case "integration_changed":
      return approval.ticketId === null
        ? `This build is not the feature's current combined build, ${blocked}. Deliver the current one.`
        : `${ticket} changed after the feature's tickets were combined, ${blocked}. Deliver the new combined build.`;
    case "integration_unverified":
      return approval.ticketId === null
        ? `The feature's combined build has not passed its checks, ${blocked} yet.`
        : `The feature's combined build failed its checks after ticket ${approval.ticketId}, ${blocked} yet.`;
  }
};

/**
 * Delivery asks again before every PR write: a feature build approved earlier may since have gone
 * stale. Without the gate a feature build is held, never passed.
 */
export const featureDeliveryHold = Effect.fn("FeatureScheduler.featureDeliveryHold")(function* (
  gate: Option.Option<FeatureApprovalGate["Service"]>,
  sql: Option.Option<SqlClient.SqlClient>,
  build: { readonly requestId: string; readonly runId: string; readonly headSha: string },
) {
  const unavailable = { reason: "feature_check_unavailable", detail: FEATURE_CHECKS_UNAVAILABLE };
  if (Option.isSome(gate)) {
    const approval = yield* Effect.result(gate.value.approvalBlocker(build));
    if (approval._tag === "Failure") return unavailable;
    const value = approval.success;
    if (!value.inFeature || value.approvable) return undefined;
    return {
      reason: `feature_${value.reason}${value.ticketId === null ? "" : `:${value.ticketId}`}`,
      detail: describeDeliveryHold(value),
    };
  }
  if (build.requestId.startsWith("freq:")) return unavailable;
  if (Option.isNone(sql)) return undefined;
  const membership = yield* Effect.result(
    readFeatureMembership(build.requestId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql.value),
    ),
  );
  return membership._tag === "Failure" || membership.success !== "none" ? unavailable : undefined;
});

interface PlanChange {
  readonly ticket: FeatureTicketInput;
  readonly previous: ChildRow | undefined;
  readonly next:
    | {
        readonly ordinal: number;
        readonly digest: string;
        readonly revision: number;
        readonly childKey: string;
      }
    | undefined;
}

interface ChildRow {
  readonly child_key: string;
  readonly feature_id: string;
  readonly project_id: string;
  readonly ticket_id: string;
  readonly revision: number;
  readonly ordinal: number;
  readonly request_id: string;
  readonly workflow_name: string;
  readonly ticket_digest: string;
  readonly depends_on_json: string;
  readonly content_json: string;
  readonly status: "planned" | "dispatched" | "failed" | "superseding" | "superseded";
  readonly run_id: string | null;
  readonly start_attempted: number;
  readonly built_on_json: string;
  readonly last_error: string | null;
  readonly parent_request_id: string | null;
  readonly rebuild_reason: string | null;
}

const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
};

const sha256 = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalJson(value)).digest("hex");

const childKeyOf = (projectId: string, featureId: string, ticketId: string, revision: number) =>
  `fchild:${sha256(["feature-child", projectId, featureId, ticketId, revision])}`;

/** The starter honours a caller-chosen run id, so a lost reply never hides which run a key made. */
const runIdOf = (childKey: string) =>
  `frun:${sha256(["feature-run", childKey]).slice(0, 40)}` as FactoryRunId;

export const requestIdOf = (projectId: string, featureId: string, ticketId: string) =>
  `freq:${sha256(["feature-request", projectId, featureId, ticketId]).slice(0, 32)}`;

const ticketDigest = (ticket: FeatureTicketInput) =>
  sha256({ dependsOn: [...new Set(ticket.dependsOn)].sort(), content: ticket.content });

const isFeatureSchedulerError = Schema.is(FeatureSchedulerError);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeBuiltOn = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(BuiltOnSchema)));
const decodeIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const IntegratedStepSchema = Schema.Struct({
  ticketId: Schema.String,
  childHead: Schema.String,
  head: Schema.String,
  treeSha: Schema.String,
  /** The child's run when the integration was recorded; a new run means a newer build of it. */
  runId: Schema.NullOr(Schema.String),
});
const decodeIntegratedSteps = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(IntegratedStepSchema)),
);
const FirstFailureSchema = Schema.Struct({ ticketId: Schema.String, detail: Schema.String });
const decodeFirstFailure = Schema.decodeUnknownSync(Schema.fromJsonString(FirstFailureSchema));

interface IntegrationRow {
  readonly feature_id: string;
  readonly head_sha: string;
  readonly steps_json: string;
  readonly verified: number;
  readonly first_failure_json: string | null;
}

const describeStarterError = (error: WorkflowStarterError) => `${error.reason}: ${error.message}`;

/** How long a server that stopped mid-advance keeps others from advancing its feature. */
const ADVANCE_HOLD_MS = 2 * 60_000;

/** Starter refusals that will not change on retry, per C2's starter. */
const PERMANENT_START_REFUSALS = new Set<WorkflowStarterError["reason"]>([
  "cancelled",
  "invalid_input",
  "not_found",
  "version_mismatch",
]);

const LIVE_STATUSES = ["planned", "dispatched", "failed"];
const isLive = (row: ChildRow) => LIVE_STATUSES.includes(row.status);

const currentRows = (rows: ReadonlyArray<ChildRow>) => {
  const current = new Map<string, ChildRow>();
  for (const row of rows) {
    const seen = current.get(row.ticket_id);
    if (seen === undefined || row.revision > seen.revision) current.set(row.ticket_id, row);
  }
  return current;
};

const dependencyOrder = (current: ReadonlyMap<string, ChildRow>) => {
  const ordered = validateFeaturePlan(
    [...current.values()].map((row) => ({
      id: row.ticket_id,
      dependsOn: decodeIds(row.depends_on_json),
    })),
  );
  return ordered.ok ? ordered.order : [...current.keys()];
};

/** The read side shared by the scheduler and the approval gate: rows, proofs and approval. */
const makeReads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const proofPort = yield* FeatureChildProofPort;

  const store = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error): error is Exclude<E, FeatureSchedulerError> => !isFeatureSchedulerError(error),
        (error) =>
          Effect.fail(
            new FeatureSchedulerError({
              reason: "store",
              message: error instanceof Error ? error.message : String(error),
            }),
          ),
      ),
    );

  const loadRows = (featureId: string) =>
    store(sql<ChildRow>`
      SELECT * FROM factory_feature_children
      WHERE feature_id = ${featureId}
      ORDER BY ordinal, revision
    `);

  /** A proof lookup that fails only holds up the child asking, never its siblings. */
  const proofOf = (row: ChildRow) =>
    proofPort
      .proofOf({ projectId: row.project_id, requestId: row.request_id, runId: row.run_id! })
      .pipe(Effect.orElseSucceed(() => undefined));

  const checkBuiltOn = Effect.fn("FeatureScheduler.checkBuiltOn")(function* (
    row: ChildRow,
    current: ReadonlyMap<string, ChildRow>,
    blocked: ReadonlyMap<string, Blocker>,
  ) {
    for (const parent of decodeBuiltOn(row.built_on_json)) {
      const ticketId = parent.ticketId;
      const now = current.get(ticketId);
      if (now === undefined || now.status !== "dispatched" || now.run_id !== parent.runId) {
        return { reason: "prerequisite_changed", ticketId } satisfies Blocker;
      }
      const upstream = blocked.get(ticketId);
      if (upstream !== undefined) return { reason: upstream.reason, ticketId } satisfies Blocker;
      const proof = yield* proofOf(now);
      if (proof === undefined || proof.state !== "verified" || proof.runId !== now.run_id) {
        return { reason: "prerequisite_unverified", ticketId } satisfies Blocker;
      }
      if (proof.headSha !== parent.headSha) {
        return { reason: "prerequisite_changed", ticketId } satisfies Blocker;
      }
    }
    return undefined;
  });

  const refuse = (
    reason: Extract<FeatureApproval, { readonly approvable: false }>["reason"],
    ticketId: string | null,
    detail: string,
  ): FeatureApproval => ({ inFeature: true, approvable: false, reason, ticketId, detail });

  /** The feature's own build: its current integration, built from every child's current build. */
  const aggregateApproval = Effect.fn("FeatureScheduler.aggregateApproval")(function* (
    featureIds: ReadonlyArray<string>,
    headSha: string,
  ) {
    const integrations = yield* store(sql<IntegrationRow>`
      SELECT feature_id, head_sha, steps_json, verified, first_failure_json
      FROM factory_feature_integrations WHERE feature_id IN ${sql.in([...featureIds])}
    `);
    const integration = integrations.find((row) => row.head_sha === headSha);
    if (integration === undefined)
      return integrations.length === 0
        ? refuse(
            "integration_unverified",
            null,
            "Nothing has been integrated for this feature yet.",
          )
        : refuse(
            "integration_changed",
            null,
            "This build is not the feature's current integration.",
          );
    const steps = new Map(
      decodeIntegratedSteps(integration.steps_json).map((step) => [step.ticketId, step] as const),
    );
    const current = currentRows(yield* loadRows(integration.feature_id));
    for (const ticketId of dependencyOrder(current)) {
      const row = current.get(ticketId)!;
      const step = steps.get(ticketId);
      if (step === undefined || row.status !== "dispatched" || row.run_id !== step.runId)
        return refuse(
          "integration_changed",
          ticketId,
          `Ticket ${ticketId} changed after the feature was integrated.`,
        );
      const proof = yield* proofOf(row);
      if (proof === undefined || proof.state !== "verified" || proof.runId !== row.run_id)
        return refuse(
          "prerequisite_unverified",
          ticketId,
          `Ticket ${ticketId} has no verified build for its current run.`,
        );
      if (proof.headSha !== step.childHead || (yield* checkBuiltOn(row, current, new Map())))
        return refuse(
          "integration_changed",
          ticketId,
          `Ticket ${ticketId} has a newer verified build than the one integrated.`,
        );
    }
    if (integration.verified !== 1) {
      const failure =
        integration.first_failure_json === null
          ? null
          : decodeFirstFailure(integration.first_failure_json);
      return refuse(
        "integration_unverified",
        failure?.ticketId ?? null,
        failure === null
          ? "The feature's integration has not passed."
          : `The integration failed after ticket ${failure.ticketId}: ${failure.detail}`,
      );
    }
    return { inFeature: true, approvable: true } as const;
  });

  const approvalBlocker: FeatureApprovalGate["Service"]["approvalBlocker"] = Effect.fn(
    "FeatureScheduler.approvalBlocker",
  )(function* ({ requestId, runId, headSha }) {
    const membership = yield* readFeatureMembership(requestId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    if (membership === "none") return { inFeature: false } as const;
    const [owner] = yield* store(sql<{ readonly feature_id: string }>`
      SELECT feature_id FROM factory_feature_children WHERE request_id = ${requestId} LIMIT 1
    `);
    if (owner === undefined) {
      const [managed] = yield* store(
        sql`SELECT 1 FROM factory_feature_runs WHERE request_id=${requestId}`,
      );
      if (managed) {
        const [current] = yield* store(sql<{
          feature_id: string;
        }>`SELECT f.feature_id FROM factory_feature_runs f
          JOIN factory_execution_correlations c ON c.outer_run_id=f.active_run_id AND c.project_id=f.project_id AND c.request_id=f.request_id
          WHERE f.request_id=${requestId} AND f.retired=0 AND f.restart_key IS NULL AND f.ready_head=${headSha}
            AND c.interpreted_run_id=${runId}`);
        if (!current)
          return refuse(
            "integration_changed",
            null,
            "This review no longer belongs to the current combined build.",
          );
        return yield* aggregateApproval([current.feature_id], headSha);
      }
      const owned = yield* store(sql<{ readonly feature_id: string }>`
        SELECT DISTINCT feature_id FROM factory_feature_children
        WHERE parent_request_id = ${requestId} AND status IN ('planned', 'dispatched', 'failed')
      `);
      if (owned.length === 0) return { inFeature: false } as const;
      return yield* aggregateApproval(
        owned.map((row) => row.feature_id),
        headSha,
      );
    }
    const [managed] = yield* store(
      sql`SELECT 1 FROM factory_feature_runs WHERE feature_id=${owner.feature_id}`,
    );
    if (managed)
      return refuse("integration_unverified", null, "Review the combined feature instead.");
    const current = currentRows(yield* loadRows(owner.feature_id));
    const blocked = new Map<string, Blocker>();
    let asked: ChildRow | undefined;
    for (const ticketId of dependencyOrder(current)) {
      const row = current.get(ticketId)!;
      if (row.request_id === requestId) asked = row;
      if (row.status !== "dispatched") continue;
      const blocker = yield* checkBuiltOn(row, current, blocked);
      if (blocker !== undefined) blocked.set(ticketId, blocker);
    }
    // The gate asks with the run the build was recorded under, which C2 derives from ours.
    const buildRun =
      asked?.status === "dispatched"
        ? yield* proofPort
            .buildRunOf({
              projectId: asked.project_id,
              requestId: asked.request_id,
              runId: asked.run_id!,
            })
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    if (asked === undefined || buildRun === null || buildRun !== runId) {
      const ticketId = asked?.ticket_id ?? "";
      return {
        inFeature: true,
        approvable: false,
        reason: "superseded",
        ticketId,
        detail: `This run is not the current run of ticket ${ticketId}.`,
      } as const;
    }
    const blocker = blocked.get(asked.ticket_id);
    if (blocker === undefined) return { inFeature: true, approvable: true } as const;
    return {
      inFeature: true,
      approvable: false,
      ...blocker,
      detail:
        blocker.reason === "prerequisite_changed"
          ? `Prerequisite ${blocker.ticketId} changed after this ticket was built on it.`
          : `Prerequisite ${blocker.ticketId} has no verified build for its current run.`,
    } as const;
  });

  return { sql, store, loadRows, proofOf, checkBuiltOn, approvalBlocker };
});

const make = Effect.gen(function* () {
  const { sql, store, loadRows, proofOf, checkBuiltOn } = yield* makeReads;
  const starter = yield* WorkflowStarterPort;
  const budget = yield* BudgetEnforcementPort;

  const checkOwner = Effect.fn("FeatureScheduler.checkOwner")(function* (
    featureId: string,
    owner: FeatureOwner | undefined,
  ) {
    const [row] = yield* store(sql<{
      active_run_id: string;
      generation: number;
      retired: number;
      restart_key: string | null;
      project_id: string;
    }>`
      SELECT active_run_id,generation,retired,restart_key,project_id FROM factory_feature_runs WHERE feature_id=${featureId}`);
    if (!row && !owner) return;
    if (
      !row ||
      !owner ||
      row.active_run_id !== owner.activeRunId ||
      row.generation !== owner.generation ||
      row.retired ||
      row.restart_key !== null
    )
      return yield* new FeatureSchedulerError({
        reason: "invalid_state",
        message: "This feature has been replaced or stopped.",
      });
    return row;
  });

  const noticesOf = Effect.fn("FeatureScheduler.noticesOf")(function* (
    rows: ReadonlyArray<ChildRow>,
  ) {
    const notices = new Map<string, string>();
    for (const row of currentRows(rows).values()) {
      if (row.status !== "dispatched") continue;
      const proof = yield* proofOf(row);
      if (proof?.state === "unverified" && proof.mergedEarly === true) {
        notices.set(
          row.ticket_id,
          `Ticket ${row.ticket_id} was merged on GitHub before the feature's combined build passed, so it does not count toward the feature. Roll the merge back, or rebuild the ticket as part of the feature.`,
        );
      }
    }
    return notices;
  });

  const spendOf = (rows: ReadonlyArray<ChildRow>) => {
    const parent = rows[0]?.parent_request_id;
    if (parent == null) return Effect.succeed(null);
    const projectId = rows[0]!.project_id;
    return Effect.all([
      chargedUnder(sql, projectId, parent),
      capOf(budget, projectId, parent),
    ]).pipe(
      Effect.map(([spent, cap]): FeatureSpend => ({
        ...spent,
        cap,
        limits: FEATURE_BUDGET_LIMITS,
      })),
      Effect.orElseSucceed(() => null),
    );
  };

  const capHold = Effect.fn("FeatureScheduler.capHold")(function* (row: ChildRow) {
    const parent = row.parent_request_id;
    const decision = yield* budget.checkCanProceed({
      projectId: row.project_id as ProjectId,
      requestId: (parent ?? row.request_id) as FactoryRequestId,
    });
    if (!decision.allowed) return decision.message;
    return parent === null ? undefined : yield* featureCapHold(sql, budget, row.project_id, parent);
  });

  /** Checked before every start; a budget service that cannot answer holds the start. */
  const budgetHold = (row: ChildRow) =>
    capHold(row).pipe(
      Effect.map((detail): WaitingOn | undefined =>
        detail === undefined
          ? undefined
          : { ticketId: row.ticket_id, reason: "budget_cap_reached", detail },
      ),
      Effect.orElseSucceed((): WaitingOn => ({
        ticketId: row.ticket_id,
        reason: "budget_unavailable",
        detail: "The budget could not be checked, so nothing was started.",
      })),
    );

  // Never started: nothing to stop. Failed: the engine refused it, so nothing runs either.
  const supersedeRow = Effect.fn("FeatureScheduler.supersedeRow")(function* (
    childKey: string,
    nowMs: number,
  ) {
    yield* sql`
      UPDATE factory_feature_children SET status = 'superseded', updated_at_ms = ${nowMs}
      WHERE child_key = ${childKey}
        AND (status = 'failed' OR (status = 'planned' AND start_attempted = 0))
    `;
    yield* sql`
      UPDATE factory_feature_children SET status = 'superseding', updated_at_ms = ${nowMs}
      WHERE child_key = ${childKey} AND status IN ('planned', 'dispatched')
    `;
  });

  const insertRevision = (row: {
    readonly childKey: string;
    readonly featureId: string;
    readonly projectId: string;
    readonly ticketId: string;
    readonly revision: number;
    readonly ordinal: number;
    readonly workflowName: string;
    readonly digest: string;
    readonly dependsOnJson: string;
    readonly contentJson: string;
    readonly parentRequestId: string | null;
    readonly rebuildReason: string | null;
    readonly nowMs: number;
  }) => sql`
    INSERT INTO factory_feature_children (
      child_key, feature_id, project_id, ticket_id, revision, ordinal, request_id,
      workflow_name, ticket_digest, depends_on_json, content_json, status,
      parent_request_id, rebuild_reason, created_at_ms, updated_at_ms
    ) VALUES (
      ${row.childKey}, ${row.featureId}, ${row.projectId}, ${row.ticketId}, ${row.revision},
      ${row.ordinal}, ${requestIdOf(row.projectId, row.featureId, row.ticketId)},
      ${row.workflowName}, ${row.digest}, ${row.dependsOnJson}, ${row.contentJson},
      'planned', ${row.parentRequestId}, ${row.rebuildReason}, ${row.nowMs}, ${row.nowMs}
    )
    ON CONFLICT DO NOTHING
  `;

  /** Supersedes a ticket's current row with a new revision of the same content. */
  const rerevision = (row: ChildRow, nowMs: number, reason: string) => {
    const revision = row.revision + 1;
    const childKey = childKeyOf(row.project_id, row.feature_id, row.ticket_id, revision);
    return store(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* supersedeRow(row.child_key, nowMs);
          yield* insertRevision({
            childKey,
            featureId: row.feature_id,
            projectId: row.project_id,
            ticketId: row.ticket_id,
            revision,
            ordinal: row.ordinal,
            workflowName: row.workflow_name,
            digest: row.ticket_digest,
            dependsOnJson: row.depends_on_json,
            contentJson: row.content_json,
            parentRequestId: row.parent_request_id,
            rebuildReason: reason,
            nowMs,
          });
        }),
      ),
    ).pipe(
      Effect.as<ChildRow>({
        ...row,
        child_key: childKey,
        revision,
        status: "planned",
        run_id: null,
        start_attempted: 0,
        built_on_json: "[]",
        last_error: null,
        rebuild_reason: reason,
      }),
    );
  };

  const resolvePlan = Effect.fn("FeatureScheduler.resolvePlan")(function* (
    input: PlanFeatureInput,
  ) {
    const rows = yield* loadRows(input.featureId);
    if (rows.some((row) => row.project_id !== input.projectId)) {
      return yield* new FeatureSchedulerError({
        reason: "invalid_plan",
        message: `Feature ${input.featureId} belongs to another project.`,
      });
    }
    if (rows.some((row) => (row.parent_request_id ?? input.requestId) !== input.requestId)) {
      return yield* new FeatureSchedulerError({
        reason: "invalid_plan",
        message: `Feature ${input.featureId} belongs to another request.`,
      });
    }
    if (rows.length > 0 && !rows.some(isLive)) {
      return yield* new FeatureSchedulerError({
        reason: "invalid_plan",
        message: `Feature ${input.featureId} was retired. Plan the work as a new feature instead.`,
      });
    }
    const live = (yield* liveFeaturesOf(input.requestId)).filter((id) => id !== input.featureId);
    const replaced = input.replacesFeatureId;
    if (replaced !== undefined && !live.includes(replaced)) {
      return yield* new FeatureSchedulerError({
        reason: "invalid_plan",
        message: `Feature ${replaced} is not a live feature of request ${input.requestId}, so this plan cannot replace it.`,
      });
    }
    const unnamed = live.find((id) => id !== replaced);
    if (unnamed !== undefined) {
      return yield* new FeatureSchedulerError({
        reason: "invalid_plan",
        message: `Request ${input.requestId} already has live feature ${unnamed}. Name it as the feature this plan replaces, or retire it first.`,
      });
    }
    const other = rows.find((row) => row.workflow_name !== input.workflowName);
    if (other !== undefined) {
      return yield* new FeatureSchedulerError({
        reason: "invalid_plan",
        message: `Feature ${input.featureId} runs workflow ${other.workflow_name}, not ${input.workflowName}.`,
      });
    }
    const submitted = new Set(input.tickets.map((ticket) => ticket.id));
    const removed = [...new Set(rows.map((row) => row.ticket_id))].filter(
      (id) => !submitted.has(id),
    );
    if (removed.length > 0) {
      return yield* new FeatureSchedulerError({
        reason: "ticket_removed",
        message: `Removing scheduled tickets from a feature is not supported: ${removed.join(", ")}.`,
      });
    }
    const current = currentRows(rows);
    const requested = input.selectedIds ?? input.tickets.map((ticket) => ticket.id);
    const selection = [
      ...requested,
      ...[...current.keys()].filter((id) => !requested.includes(id)),
    ];
    const result = validateFeaturePlan(input.tickets, selection);
    if (!result.ok) {
      return yield* new FeatureSchedulerError({
        reason: "invalid_plan",
        message: "The feature's tickets cannot be scheduled as given.",
        problems: result.problems,
      });
    }
    const scheduled = new Set(result.order);
    const changes = input.tickets.flatMap((ticket, ordinal): ReadonlyArray<PlanChange> => {
      if (!scheduled.has(ticket.id)) return [];
      const digest = ticketDigest(ticket);
      const previous = current.get(ticket.id);
      if (previous?.ticket_digest === digest) return [{ ticket, previous, next: undefined }];
      const revision = (previous?.revision ?? 0) + 1;
      const childKey = childKeyOf(input.projectId, input.featureId, ticket.id, revision);
      return [{ ticket, previous, next: { ordinal, digest, revision, childKey } }];
    });
    return { changes, replaced };
  });

  const liveFeaturesOf = (requestId: string) =>
    store(sql<{ readonly feature_id: string }>`
      SELECT DISTINCT feature_id FROM factory_feature_children
      WHERE parent_request_id = ${requestId} AND status IN ('planned', 'dispatched', 'failed')
    `).pipe(Effect.map((rows) => rows.map((row) => row.feature_id)));

  /** Every live row of the feature stops counting: unstarted ones at once, started ones once stopped. */
  const retireRows = Effect.fn("FeatureScheduler.retireRows")(function* (
    featureId: string,
    nowMs: number,
  ) {
    for (const row of (yield* loadRows(featureId)).filter(isLive)) {
      yield* supersedeRow(row.child_key, nowMs);
    }
  });

  const preview: FeatureScheduler["Service"]["preview"] = Effect.fn("FeatureScheduler.preview")(
    function* (input) {
      const { changes } = yield* resolvePlan(input);
      return Object.fromEntries(
        changes.map(({ ticket, previous, next }) => [
          ticket.id,
          next?.childKey ?? previous!.child_key,
        ]),
      );
    },
  );

  const startChild = (row: ChildRow, builtOn: ReadonlyArray<BuiltOn>) =>
    starter.startWorkflow({
      runId: runIdOf(row.child_key),
      workflowName: row.workflow_name,
      idempotencyKey: row.child_key,
      projectId: row.project_id as ProjectId,
      input: {
        featureId: row.feature_id,
        projectId: row.project_id,
        ticketId: row.ticket_id,
        revision: row.revision,
        requestId: row.request_id,
        childKey: row.child_key,
        content: decodeJson(row.content_json) as Schema.Json,
        builtOn: builtOn as unknown as Schema.Json,
      },
    });

  const recordError = (childKey: string, message: string, nowMs: number) =>
    store(sql`
      UPDATE factory_feature_children
      SET last_error = ${message}, updated_at_ms = ${nowMs}
      WHERE child_key = ${childKey}
    `);

  /** Cancels a superseded revision's run. A run the engine never created needs no stopping. */
  const stopSuperseded = Effect.fn("FeatureScheduler.stopSuperseded")(function* (
    row: ChildRow,
    nowMs: number,
  ) {
    let runId = row.run_id;
    if (row.start_attempted === 1) {
      const target = (runId ?? runIdOf(row.child_key)) as FactoryRunId;
      const cancelled = yield* Effect.result(
        starter.cancelRun(target, "Superseded by a newer revision of its ticket."),
      );
      if (cancelled._tag === "Failure" && cancelled.failure.reason !== "not_found") {
        return yield* recordError(row.child_key, describeStarterError(cancelled.failure), nowMs);
      }
      if (cancelled._tag === "Success") runId = target;
    }
    yield* store(sql`
      UPDATE factory_feature_children
      SET status = 'superseded', run_id = ${runId}, last_error = NULL, updated_at_ms = ${nowMs}
      WHERE child_key = ${row.child_key} AND status = 'superseding'
    `);
  });

  /** A start that landed after its row was superseded is cancelled by whoever sees it land. */
  const stopLateStart = Effect.fn("FeatureScheduler.stopLateStart")(function* (
    childKey: string,
    runId: string,
    nowMs: number,
  ) {
    const cancelled = yield* Effect.result(
      starter.cancelRun(runId as FactoryRunId, "Superseded while it was starting."),
    );
    if (cancelled._tag === "Success") {
      return yield* store(sql`
        UPDATE factory_feature_children
        SET status = 'superseded', run_id = ${runId}, updated_at_ms = ${nowMs}
        WHERE child_key = ${childKey} AND status IN ('superseding', 'superseded')
      `);
    }
    yield* store(sql`
      UPDATE factory_feature_children
      SET status = 'superseding', run_id = ${runId},
          last_error = ${describeStarterError(cancelled.failure)}, updated_at_ms = ${nowMs}
      WHERE child_key = ${childKey} AND status IN ('superseding', 'superseded')
    `);
  });

  /** Checks a child against the prerequisite runs and heads it was built on. */
  /**
   * A child built, or about to be started, on a prerequisite run or head that is no longer current
   * is superseded by a new revision. An unverified prerequisite only blocks: it may still pass.
   */
  const supersedeStale = Effect.fn("FeatureScheduler.supersedeStale")(function* (
    rows: ReadonlyArray<ChildRow>,
    nowMs: number,
  ) {
    const current = currentRows(rows);
    const blocked = new Map<string, Blocker>();
    for (const ticketId of dependencyOrder(current)) {
      const row = current.get(ticketId)!;
      const built =
        row.status === "dispatched" ||
        ((row.status === "planned" || row.status === "failed") && row.start_attempted === 1);
      if (!built) continue;
      const blocker = yield* checkBuiltOn(row, current, blocked);
      if (blocker === undefined) continue;
      blocked.set(ticketId, blocker);
      if (blocker.reason === "prerequisite_changed") {
        current.set(
          ticketId,
          yield* rerevision(row, nowMs, `Rebuilt because ${blocker.ticketId} changed.`),
        );
      }
    }
  });

  /**
   * Claims a child's key for this exact input, atomically with re-reading the child and its
   * parents, so a concurrent plan, supersede or claim cannot be overrun. Returns the input to send,
   * or undefined when the child is no longer startable as seen.
   */
  const claim = (
    row: ChildRow,
    parents: ReadonlyArray<BuiltOn>,
    nowMs: number,
    waiting: Map<string, ReadonlyArray<WaitingOn>>,
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const [fresh] = yield* sql<
            Pick<ChildRow, "status" | "start_attempted" | "built_on_json">
          >`
            SELECT status, start_attempted, built_on_json FROM factory_feature_children
            WHERE child_key = ${row.child_key}
          `;
          if (fresh === undefined || fresh.status !== "planned") return undefined;
          if (fresh.start_attempted === 1) return decodeBuiltOn(fresh.built_on_json);
          const hold = yield* budgetHold(row);
          if (hold) {
            waiting.set(row.ticket_id, [hold]);
            return undefined;
          }
          const [managed] =
            yield* sql`SELECT 1 FROM factory_feature_runs WHERE feature_id=${row.feature_id}`;
          if (managed) {
            // Reserve until the starter hands off to the fleet lease. Capped requests
            // wait for actual usage because a turn has no guaranteed dollar bound.
            const usage = yield* budget.getBudgetUsage({
              projectId: row.project_id as ProjectId,
              requestId: (row.parent_request_id ?? row.request_id) as FactoryRequestId,
            });
            const [busy] = yield* sql`SELECT 1 FROM factory_feature_children t
              WHERE t.status='planned' AND t.start_attempted=1 AND t.project_id=${row.project_id}
              AND (${Number(!!usage.projectBudget)} OR (${Number(!!usage.requestBudget)} AND t.feature_id=${row.feature_id})) LIMIT 1`;
            if (busy) {
              waiting.set(row.ticket_id, [{ ticketId: row.ticket_id, reason: "slot" }]);
              return undefined;
            }
            const [full] =
              yield* sql`SELECT 1 FROM factory_fleet_workers w WHERE w.worker_id=${LOCAL_COORDINATOR_WORKER_ID}
              AND (w.status!='active' OR w.headless_slots_total<=(
                SELECT COUNT(*) FROM (
                  SELECT request_id FROM factory_fleet_leases WHERE active=1 AND worker_id=w.worker_id AND pool_kind='headless' AND expires_at_ms>${nowMs}
                  UNION SELECT request_id FROM factory_feature_children WHERE start_attempted=1 AND status='planned' AND coalesce(last_error,'') NOT LIKE ${"%" + WAIT_FOR_TICKET}
                )
              ))`;
            if (full) {
              waiting.set(row.ticket_id, [{ ticketId: row.ticket_id, reason: "slot" }]);
              return undefined;
            }
          }
          for (const parent of parents) {
            const [now] = yield* sql<Pick<ChildRow, "status" | "run_id">>`
              SELECT status, run_id FROM factory_feature_children
              WHERE feature_id = ${row.feature_id} AND ticket_id = ${parent.ticketId}
              ORDER BY revision DESC LIMIT 1
            `;
            if (now?.status !== "dispatched" || now.run_id !== parent.runId) return undefined;
          }
          yield* sql`
            UPDATE factory_feature_children
            SET start_attempted = 1, built_on_json = ${encodeJson(parents)},
                updated_at_ms = ${nowMs}
            WHERE child_key = ${row.child_key} AND status = 'planned' AND start_attempted = 0
          `;
          return parents;
        }),
      ),
    );

  const markDispatched = (row: ChildRow, runId: string, nowMs: number) =>
    store(sql<{ readonly child_key: string }>`
      UPDATE factory_feature_children
      SET status = 'dispatched', run_id = ${runId}, last_error = NULL, updated_at_ms = ${nowMs}
      WHERE child_key = ${row.child_key} AND status = 'planned'
      RETURNING child_key
    `);

  /** Takes the feature's advance hold, or counts the ask for the server already holding it. */
  const takeHold = Effect.fn("FeatureScheduler.takeHold")(function* (
    featureId: string,
    holder: string,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const [taken] = yield* store(sql<{ readonly asked: number }>`
        INSERT INTO factory_feature_advance_holds (feature_id, holder, expires_at_ms, asked)
        VALUES (${featureId}, ${holder}, ${nowMs + ADVANCE_HOLD_MS}, 0)
        ON CONFLICT (feature_id) DO UPDATE
        SET holder = excluded.holder, expires_at_ms = excluded.expires_at_ms
        WHERE factory_feature_advance_holds.expires_at_ms <= ${nowMs}
        RETURNING asked
      `);
    if (taken !== undefined) return taken.asked;
    yield* store(sql`
        UPDATE factory_feature_advance_holds SET asked = asked + 1 WHERE feature_id = ${featureId}
      `);
    return undefined;
  });

  /** Lets go unless someone asked meanwhile; then returns the new count so the holder goes again. */
  const releaseHold = Effect.fn("FeatureScheduler.releaseHold")(function* (
    featureId: string,
    holder: string,
    asked: number,
  ) {
    const released = yield* store(sql`
        DELETE FROM factory_feature_advance_holds
        WHERE feature_id = ${featureId} AND holder = ${holder} AND asked = ${asked}
        RETURNING feature_id
      `);
    if (released.length > 0) return undefined;
    const nowMs = yield* Clock.currentTimeMillis;
    const [still] = yield* store(sql<{ readonly asked: number }>`
        UPDATE factory_feature_advance_holds SET expires_at_ms = ${nowMs + ADVANCE_HOLD_MS}
        WHERE feature_id = ${featureId} AND holder = ${holder}
        RETURNING asked
      `);
    return still?.asked;
  });

  const dropHold = (featureId: string, holder: string) =>
    store(sql`
      DELETE FROM factory_feature_advance_holds
      WHERE feature_id = ${featureId} AND holder = ${holder}
    `).pipe(Effect.ignore);

  /**
   * One pass per feature at a time, held in the database so two servers or a restart are covered.
   * An advance that finds the feature held returns what is recorded; the holder goes again for it.
   */
  const advance: FeatureScheduler["Service"]["advance"] = Effect.fn("FeatureScheduler.advance")(
    function* (featureId, owner) {
      const holder = NodeCrypto.randomUUID();
      const taken = yield* takeHold(featureId, holder);
      if (taken === undefined) {
        const rows = yield* loadRows(featureId);
        if (rows.length === 0) {
          return yield* new FeatureSchedulerError({
            reason: "not_found",
            message: `No scheduled feature ${featureId}.`,
          });
        }
        return viewOf(rows, new Map(), yield* spendOf(rows), yield* noticesOf(rows));
      }
      return yield* Effect.gen(function* () {
        if (owner) yield* checkOwner(featureId, owner);
        let asked = taken;
        while (true) {
          const view = yield* advancePass(featureId);
          const again = yield* releaseHold(featureId, holder, asked);
          if (again === undefined) return view;
          asked = again;
        }
      }).pipe(Effect.onError(() => dropHold(featureId, holder)));
    },
  );

  const advancePass = Effect.fn("FeatureScheduler.advancePass")(function* (featureId: string) {
    const nowMs = yield* Clock.currentTimeMillis;
    const initial = yield* loadRows(featureId);
    if (initial.length === 0) {
      return yield* new FeatureSchedulerError({
        reason: "not_found",
        message: `No scheduled feature ${featureId}.`,
      });
    }
    yield* supersedeStale(initial, nowMs);
    for (const row of yield* loadRows(featureId)) {
      if (row.status === "superseding") yield* stopSuperseded(row, nowMs);
    }

    const rows = yield* loadRows(featureId);
    const current = currentRows(rows);
    const stopping = new Set(
      rows.filter((row) => row.status === "superseding").map((row) => row.ticket_id),
    );
    const waiting = new Map<string, ReadonlyArray<WaitingOn>>();
    const dispatch = Effect.fn("FeatureScheduler.dispatch")(function* (ticketId: string) {
      const row = current.get(ticketId)!;
      if (row.status !== "planned") return;
      const blockers: Array<WaitingOn> = [];
      let builtOn: ReadonlyArray<BuiltOn>;
      if (row.start_attempted === 1) {
        // The key is spent on its recorded input. If the run exists, adopt it without a start.
        const existing = yield* Effect.result(starter.getRunStatus(runIdOf(row.child_key)));
        if (existing._tag === "Failure") return;
        if (Option.isSome(existing.success) && existing.success.value.status !== "pending") {
          if ((yield* markDispatched(row, existing.success.value.runId, nowMs)).length > 0) {
            current.set(ticketId, {
              ...row,
              status: "dispatched",
              run_id: existing.success.value.runId,
            });
          }
          return;
        }
        builtOn = decodeBuiltOn(row.built_on_json);
        // Never created: start it only while what it was built on still holds.
        const blocker = yield* checkBuiltOn(row, current, new Map());
        if (blocker !== undefined) {
          if (Option.isNone(existing.success))
            yield* store(sql`UPDATE factory_feature_children
            SET start_attempted=0,built_on_json='[]',last_error=NULL,updated_at_ms=${nowMs}
            WHERE child_key=${row.child_key} AND status='planned' AND start_attempted=1`);
          waiting.set(ticketId, [
            {
              ticketId: blocker.ticketId,
              reason: blocker.reason === "prerequisite_changed" ? "superseded" : "unverified",
            },
          ]);
          return;
        }
        const hold = yield* budgetHold(row);
        if (hold !== undefined) {
          waiting.set(ticketId, [hold]);
          return;
        }
      } else {
        const parents: BuiltOn[] = [];
        if (stopping.has(ticketId)) {
          blockers.push({ ticketId, reason: "previous_run_stopping" });
        }
        for (const parentId of decodeIds(row.depends_on_json)) {
          const parent = current.get(parentId);
          if (parent?.status === "failed") {
            blockers.push({ ticketId: parentId, reason: "failed" });
            continue;
          }
          if (parent === undefined || parent.status !== "dispatched" || parent.run_id === null) {
            blockers.push({ ticketId: parentId, reason: "not_started" });
            continue;
          }
          const proof = yield* proofOf(parent);
          if (proof === undefined) {
            blockers.push({ ticketId: parentId, reason: "proof_unavailable" });
          } else if (proof.state !== "verified") {
            blockers.push({ ticketId: parentId, reason: proof.state });
          } else if (proof.runId !== parent.run_id) {
            blockers.push({ ticketId: parentId, reason: "superseded" });
          } else {
            parents.push({
              ticketId: parentId,
              runId: proof.runId,
              candidateId: proof.candidateId,
              headSha: proof.headSha,
            });
          }
        }
        if (blockers.length > 0) {
          waiting.set(ticketId, blockers);
          return;
        }
        const claimed = yield* claim(row, parents, nowMs, waiting);
        if (claimed === undefined) return;
        builtOn = claimed;
      }
      const started = yield* Effect.result(startChild(row, builtOn));
      if (started._tag === "Failure") {
        const message = describeStarterError(started.failure);
        if (PERMANENT_START_REFUSALS.has(started.failure.reason)) {
          yield* store(sql`
              UPDATE factory_feature_children
              SET status = 'failed', last_error = ${message}, updated_at_ms = ${nowMs}
              WHERE child_key = ${row.child_key} AND status = 'planned'
            `);
          current.set(ticketId, { ...row, status: "failed", last_error: message });
        } else {
          yield* recordError(row.child_key, message, nowMs);
        }
        return;
      }
      const runId = started.success.runId;
      if ((yield* markDispatched(row, runId, nowMs)).length === 0) {
        // A server that took over after this one's hold ran out may already have recorded it.
        const [now] = yield* store(sql<Pick<ChildRow, "status" | "run_id">>`
            SELECT status, run_id FROM factory_feature_children WHERE child_key = ${row.child_key}
          `);
        if (now?.status !== "dispatched" || now.run_id !== runId) {
          yield* stopLateStart(row.child_key, runId, nowMs);
        }
        return;
      }
      current.set(ticketId, { ...row, status: "dispatched", run_id: runId });
    });
    yield* Effect.forEach(dependencyOrder(current), dispatch, { concurrency: 4, discard: true });
    const after = yield* loadRows(featureId);
    return viewOf(after, waiting, yield* spendOf(after), yield* noticesOf(after));
  });

  const record: FeatureScheduler["Service"]["record"] = Effect.fn("FeatureScheduler.record")(
    function* (input) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* checkOwner(input.featureId, input.owner);
            const { changes, replaced } = yield* resolvePlan(input);
            if (replaced !== undefined) yield* retireRows(replaced, nowMs);
            for (const { ticket, previous, next } of changes) {
              if (next === undefined) continue;
              if (previous !== undefined) yield* supersedeRow(previous.child_key, nowMs);
              yield* insertRevision({
                childKey: next.childKey,
                featureId: input.featureId,
                projectId: input.projectId,
                ticketId: ticket.id,
                revision: next.revision,
                ordinal: next.ordinal,
                workflowName: input.workflowName,
                digest: next.digest,
                dependsOnJson: encodeJson([...new Set(ticket.dependsOn)]),
                contentJson: encodeJson(ticket.content),
                parentRequestId: input.requestId,
                rebuildReason: null,
                nowMs,
              });
            }
          }),
        ),
      );
    },
  );

  const plan: FeatureScheduler["Service"]["plan"] = Effect.fn("FeatureScheduler.plan")(
    function* (input) {
      yield* record(input);
      if (input.replacesFeatureId !== undefined) yield* advance(input.replacesFeatureId);
      return yield* advance(input.featureId, input.owner);
    },
  );

  const retire: FeatureScheduler["Service"]["retire"] = Effect.fn("FeatureScheduler.retire")(
    function* (featureId, owner) {
      const nowMs = yield* Clock.currentTimeMillis;
      const emptyProject = yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const managed = yield* checkOwner(featureId, owner);
            const rows = yield* loadRows(featureId);
            if (!managed && !rows.some(isLive))
              return yield* new FeatureSchedulerError({
                reason: rows.length ? "invalid_state" : "not_found",
                message: rows.length
                  ? `Feature ${featureId} is already retired.`
                  : `No scheduled feature ${featureId}.`,
              });
            if (managed)
              yield* sql`UPDATE factory_feature_runs SET retired=1 WHERE feature_id=${featureId}
          AND active_run_id=${managed.active_run_id} AND generation=${managed.generation} AND retired=0 AND restart_key IS NULL`;
            yield* retireRows(featureId, nowMs);
            return rows.length ? undefined : managed?.project_id;
          }),
        ),
      );
      if (emptyProject)
        return {
          featureId,
          projectId: emptyProject,
          children: [],
          superseded: [],
          retired: true,
          spend: null,
        };
      return yield* advance(featureId);
    },
  );

  const retry: FeatureScheduler["Service"]["retry"] = Effect.fn("FeatureScheduler.retry")(
    function* (featureId, ticketId) {
      const nowMs = yield* Clock.currentTimeMillis;
      const row = currentRows(yield* loadRows(featureId)).get(ticketId);
      if (row === undefined) {
        return yield* new FeatureSchedulerError({
          reason: "not_found",
          message: `No scheduled ticket ${ticketId} in feature ${featureId}.`,
        });
      }
      const proof = row.status === "dispatched" ? yield* proofOf(row) : undefined;
      const retryable =
        row.status === "failed" ||
        (proof !== undefined && (proof.state === "stopped" || proof.state === "unverified"));
      if (!retryable) {
        return yield* new FeatureSchedulerError({
          reason: "invalid_state",
          message: `Ticket ${ticketId} has not failed or stopped, so there is nothing to retry.`,
        });
      }
      const why =
        row.status === "failed"
          ? "failed"
          : proof?.state === "stopped"
            ? "stopped"
            : proof?.state === "unverified" && proof.mergedEarly === true
              ? "was merged on GitHub before the feature's combined build passed"
              : "was not verified";
      yield* rerevision(row, nowMs, `Retried after ${ticketId} ${why}.`);
      return yield* advance(featureId);
    },
  );

  const reconcile: FeatureScheduler["Service"]["reconcile"] = Effect.fn(
    "FeatureScheduler.reconcile",
  )(function* () {
    const features = yield* store(sql<{ readonly feature_id: string }>`
      SELECT DISTINCT feature_id FROM factory_feature_children
      WHERE status IN ('planned', 'superseding')
      ORDER BY feature_id
    `);
    const views = yield* Effect.forEach(features, (row) =>
      advance(row.feature_id).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Feature reconcile failed; continuing with the others.").pipe(
            Effect.annotateLogs({ featureId: row.feature_id, reason: error.reason }),
            Effect.as(undefined),
          ),
        ),
      ),
    );
    return views.filter((view) => view !== undefined);
  });

  const recordIntegration: FeatureScheduler["Service"]["recordIntegration"] = Effect.fn(
    "FeatureScheduler.recordIntegration",
  )(function* ({ featureId, integration, proof, owner }) {
    const rows = yield* loadRows(featureId);
    if (rows.length === 0)
      return yield* new FeatureSchedulerError({
        reason: "not_found",
        message: `No scheduled feature ${featureId}.`,
      });
    const current = currentRows(rows);
    const matches =
      proof.head === integration.head &&
      integration.steps.at(-1)?.head === integration.head &&
      proof.steps.length === integration.steps.length &&
      integration.steps.every((step, index) => {
        const checked = proof.steps[index]!;
        return (
          current.has(step.ticketId) &&
          checked.ticketId === step.ticketId &&
          checked.head === step.head &&
          checked.treeSha === step.treeSha
        );
      });
    if (!matches)
      return yield* new FeatureSchedulerError({
        reason: "invalid_state",
        message: "That proof does not belong to that integration of this feature.",
      });
    // Recomputed here rather than trusted, so a record can never say verified for a failed head.
    const failure = proof.steps.find((step) => step.verdict !== "passed");
    const verified = proof.steps.length > 0 && failure === undefined ? 1 : 0;
    const nowMs = yield* Clock.currentTimeMillis;
    const steps = integration.steps.map((step) => ({
      ...step,
      runId: current.get(step.ticketId)!.run_id,
    }));
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const [recorded] = yield* sql`
            INSERT INTO factory_feature_integrations (
              feature_id, project_id, branch, base_sha, head_sha, steps_json, verified,
              first_failure_json, recorded_at_ms
            ) SELECT
              ${featureId}, ${rows[0]!.project_id}, ${integration.branch}, ${integration.baseSha},
              ${integration.head}, ${encodeJson(steps)}, ${verified},
              ${failure === undefined ? null : encodeJson({ ticketId: failure.ticketId, detail: failure.detail ?? "" })},
              ${nowMs}
            WHERE ${
              owner
                ? sql`EXISTS (SELECT 1 FROM factory_feature_runs WHERE feature_id=${featureId}
              AND generation=${owner.generation} AND active_run_id=${owner.activeRunId} AND retired=0
              AND restart_key IS NULL AND intended_head=${integration.head} AND ready_head=${integration.head})`
                : sql`NOT EXISTS (SELECT 1 FROM factory_feature_runs WHERE feature_id=${featureId})`
            }
            ON CONFLICT (feature_id) DO UPDATE SET
              project_id = excluded.project_id, branch = excluded.branch,
              base_sha = excluded.base_sha, head_sha = excluded.head_sha,
              steps_json = excluded.steps_json, verified = excluded.verified,
              first_failure_json = excluded.first_failure_json,
              recorded_at_ms = excluded.recorded_at_ms RETURNING feature_id
          `;
          if (!recorded)
            return yield* new FeatureSchedulerError({
              reason: "invalid_state",
              message: "This integration no longer belongs to the active build.",
            });
          for (const step of proof.steps) {
            if (step.reused) continue;
            yield* sql`
              INSERT INTO factory_feature_integration_heads (
                project_id, head_sha, ticket_id, tree_sha, verdict, detail, checked_at_ms
              ) VALUES (
                ${rows[0]!.project_id}, ${step.head}, ${step.ticketId}, ${step.treeSha},
                ${step.verdict}, ${step.detail ?? null}, ${nowMs}
              )
              ON CONFLICT (project_id, head_sha) DO UPDATE SET
                ticket_id = excluded.ticket_id, tree_sha = excluded.tree_sha,
                verdict = excluded.verdict, detail = excluded.detail,
                checked_at_ms = excluded.checked_at_ms
            `;
          }
        }),
      ),
    );
  });

  const knownIntegrationVerdicts: FeatureScheduler["Service"]["knownIntegrationVerdicts"] =
    Effect.fn("FeatureScheduler.knownIntegrationVerdicts")(function* (projectId, heads) {
      if (heads.length === 0) return new Map<string, VerifiedIntegrationStep>();
      const passed = yield* store(sql<{
        readonly head_sha: string;
        readonly ticket_id: string;
        readonly tree_sha: string;
      }>`
        SELECT head_sha, ticket_id, tree_sha FROM factory_feature_integration_heads
        WHERE project_id = ${projectId} AND verdict = 'passed' AND head_sha IN ${sql.in([...heads])}
      `);
      return new Map(
        passed.map((row) => [
          row.head_sha,
          {
            ticketId: row.ticket_id,
            head: row.head_sha,
            treeSha: row.tree_sha,
            verdict: "passed",
            reused: true,
          } satisfies VerifiedIntegrationStep,
        ]),
      );
    });

  return FeatureScheduler.of({
    preview,
    plan,
    record,
    advance,
    retry,
    retire,
    reconcile,
    recordIntegration,
    knownIntegrationVerdicts,
  });
});

const viewOf = (
  rows: ReadonlyArray<ChildRow>,
  waiting: ReadonlyMap<string, ReadonlyArray<WaitingOn>>,
  spend: FeatureSpend | null,
  notices: ReadonlyMap<string, string>,
): FeatureView => {
  const live = [...currentRows(rows).values()].filter(isLive);
  const children = live.map((row): FeatureChildView => {
    const waitingOn = row.status === "planned" ? (waiting.get(row.ticket_id) ?? []) : [];
    const status =
      row.status === "dispatched" || row.status === "failed"
        ? row.status
        : waitingOn.length > 0
          ? "waiting"
          : "ready";
    return {
      ticketId: row.ticket_id,
      revision: row.revision,
      childKey: row.child_key,
      requestId: row.request_id,
      status,
      runId: row.run_id,
      waitingOn,
      builtOn: decodeBuiltOn(row.built_on_json),
      lastError: row.last_error,
      rebuiltBecause: row.rebuild_reason,
      notice: notices.get(row.ticket_id) ?? null,
    };
  });
  const superseded = rows
    .filter((row) => row.status === "superseding" || row.status === "superseded")
    .map((row): SupersededChildView => ({
      ticketId: row.ticket_id,
      revision: row.revision,
      childKey: row.child_key,
      runId: row.run_id,
      status: row.status as SupersededChildView["status"],
    }));
  return {
    featureId: rows[0]!.feature_id,
    projectId: rows[0]!.project_id,
    children,
    superseded,
    retired: live.length === 0,
    spend,
  };
};

export const layer: Layer.Layer<
  FeatureScheduler,
  never,
  SqlClient.SqlClient | WorkflowStarterPort | FeatureChildProofPort | BudgetEnforcementPort
> = Layer.effect(FeatureScheduler, make);

export const approvalGateLayer: Layer.Layer<
  FeatureApprovalGate,
  never,
  SqlClient.SqlClient | FeatureChildProofPort
> = Layer.effect(
  FeatureApprovalGate,
  Effect.map(makeReads, (reads) =>
    FeatureApprovalGate.of({ approvalBlocker: reads.approvalBlocker }),
  ),
);
