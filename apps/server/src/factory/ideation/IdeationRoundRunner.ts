// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for deterministic per-round question ids.
import * as NodeCrypto from "node:crypto";

import {
  FactoryIdeationRoundError,
  decodeVisibleAnswer,
  visibleCriterion,
  FactoryRequestId,
  type FactoryIdeationRoundDiff,
  type FactoryIdeationRoundStatus,
  type FactoryIdeationRoundView,
  type FactoryIdeationRunRoundInput,
  type FactoryIdeationRunRoundResult,
  ProjectId,
  type WorkflowGraphNode,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import {
  ExecutionLedgerStore,
  type ExecutionProviderFamily,
} from "../execution/ExecutionLedgerStore.ts";
import { readSavedBuilderModel } from "../execution/BuilderModel.ts";
import { executionDefaults } from "../execution/MemberProviders.ts";
import {
  ProviderMeteredDispatcher,
  type ProviderDispatchError,
} from "../execution/ProviderMeteredDispatcher.ts";
import { buildFeatureFullRecipe, buildFeatureShortRecipe } from "./BundledRecipes.ts";
import {
  IdeationEngine,
  type IdeationError,
  type IdeationSessionSnapshot,
  type RecordRoundOutputInput,
} from "./IdeationEngine.ts";
import { clientSession } from "./IdeationClientSession.ts";
import { diffVersionContent } from "./IdeationRoundDiff.ts";
import {
  DISCUSS_OUTPUT_DESCRIPTION,
  DiscussStepOutput,
  FEASIBILITY_OUTPUT_DESCRIPTION,
  FeasibilityStepOutput,
  PLAN_OUTPUT_DESCRIPTION,
  PlanStepOutput,
  SHORT_DRAFT_OUTPUT_DESCRIPTION,
  ShortDraftStepOutput,
} from "./IdeationStepOutputs.ts";
import { validateFeaturePlan } from "../features/FeaturePlan.ts";

export interface IdeationRoundRunnerOptions {
  readonly providerFamily: ExecutionProviderFamily | null;
  readonly model: string;
}

export class IdeationRoundRunner extends Context.Service<
  IdeationRoundRunner,
  {
    readonly runRound: (
      input: FactoryIdeationRunRoundInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<FactoryIdeationRunRoundResult, FactoryIdeationRoundError>;
  }
>()("t3/factory/ideation/IdeationRoundRunner") {}

interface RoundRow {
  readonly session_id: string;
  readonly round_key: string;
  readonly stage: string;
  readonly node_id: string;
  readonly status: FactoryIdeationRoundStatus | "running" | "failed";
  readonly brief: string | null;
  readonly revision_reason: string | null;
  readonly prompt: string | null;
  readonly correlation_id: string | null;
  readonly dispatch_id: string | null;
  readonly repair_dispatch_id: string | null;
  readonly version_number: number | null;
  readonly turns_used: number;
  readonly cost_usd: number;
  readonly errors_json: string;
  readonly created_at_ms: number;
}

type Step = {
  readonly schema: Schema.Codec<unknown, unknown, never, never>;
  readonly description: string;
  readonly toRecord: (output: unknown, questionPrefix: string) => Partial<RecordRoundOutputInput>;
};

const toQuestions = (questions: DiscussStepOutput["questions"], prefix: string) =>
  questions.map((question, index) => ({
    questionId: `${prefix}-${index + 1}`,
    text: question.text,
    audience: question.audience,
    // Engineers may answer only questions the PM does not decide.
    ownerDecides: question.audience === "product",
    ...(question.recommended === undefined ? {} : { recommended: question.recommended }),
    ...(question.whyItMatters === undefined ? {} : { whyItMatters: question.whyItMatters }),
  }));

const DISCUSS: Step = {
  schema: DiscussStepOutput as Schema.Codec<unknown, unknown, never, never>,
  description: DISCUSS_OUTPUT_DESCRIPTION,
  toRecord: (raw, prefix) => {
    const output = raw as DiscussStepOutput;
    return {
      content: { understanding: output.understanding, outOfScope: output.outOfScope },
      questions: toQuestions(output.questions, prefix),
      ...(output.shortPath.eligible && output.questions.length === 0
        ? { shortPathOffer: { offer: true, reason: output.shortPath.reason } }
        : {}),
    };
  },
};

const SHORT_DRAFT: Step = {
  schema: ShortDraftStepOutput as Schema.Codec<unknown, unknown, never, never>,
  description: SHORT_DRAFT_OUTPUT_DESCRIPTION,
  toRecord: (raw) => {
    const output = raw as ShortDraftStepOutput;
    if (output.kind === "needs_plan") {
      return { content: null, needsPlan: { needed: true, reason: output.reason } };
    }
    return { content: { drafts: [{ id: "draft-1", ...output.draft, dependsOn: [] }] } };
  },
};

const FEASIBILITY: Step = {
  schema: FeasibilityStepOutput as Schema.Codec<unknown, unknown, never, never>,
  description: FEASIBILITY_OUTPUT_DESCRIPTION,
  toRecord: (raw, prefix) => {
    const { questions, ...content } = raw as FeasibilityStepOutput;
    return { content, questions: toQuestions(questions, prefix) };
  },
};

const PLAN: Step = {
  schema: PlanStepOutput as Schema.Codec<unknown, unknown, never, never>,
  description: PLAN_OUTPUT_DESCRIPTION,
  toRecord: (raw, prefix) => {
    const output = raw as PlanStepOutput;
    const plan = validateFeaturePlan(output.slices);
    return {
      content: {
        slices: output.slices,
        // The schema already refused plans without an order.
        order: plan.ok ? plan.order : [],
        outOfScope: output.outOfScope,
      },
      questions: toQuestions(output.questions, prefix),
    };
  },
};

const STEPS: Partial<Record<IdeationSessionSnapshot["stage"], Step>> = {
  discuss: DISCUSS,
  feasibility: FEASIBILITY,
  plan: PLAN,
};

const MOVED_ON = "The request moved on before this round finished.";
const ErrorsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeErrors = Schema.encodeSync(ErrorsJson);
const decodeErrors = Schema.decodeSync(ErrorsJson);
// `round:<key>:repair` names a round's correction turn, so keys never contain ':'.
const ROUND_KEY = /^[A-Za-z0-9._-]{1,128}$/;

const denied = (message: string) =>
  new FactoryIdeationRoundError({ reason: "not_permitted", message });
const invalidState = (message: string) =>
  new FactoryIdeationRoundError({ reason: "invalid_state", message });
const storeError = (cause: { readonly message?: string }) =>
  new FactoryIdeationRoundError({
    reason: "store",
    message: `Ideation round storage failed: ${cause.message ?? String(cause)}`,
  });
const fromIdeation = (error: IdeationError) =>
  new FactoryIdeationRoundError({ reason: error.reason, message: error.message });

/** The recipe step for the session's stage, or null when this runner cannot run it yet. */
const stepFor = (session: IdeationSessionSnapshot) => {
  const projectId = ProjectId.make(session.projectId);
  // Discuss and the short-path draft come from the short recipe; the rest from the full one.
  const nodes: ReadonlyArray<WorkflowGraphNode> = [
    ...buildFeatureShortRecipe(projectId).nodes,
    ...buildFeatureFullRecipe(projectId).nodes.filter(
      (node) => node.extensions?.ideationStage !== "discuss",
    ),
  ];
  const node = nodes.find(
    (candidate) =>
      candidate.kind === "step" &&
      candidate.extensions?.ideationStage === session.stage &&
      candidate.nodeId !== "escalate_plan" &&
      (session.stage !== "draft" ||
        (candidate.extensions?.shortPath === true) === session.shortPathSelected),
  );
  const step =
    session.stage === "draft"
      ? session.shortPathSelected
        ? SHORT_DRAFT
        : null
      : STEPS[session.stage];
  return node && step ? { node, step } : null;
};

const describeVersion = (session: IdeationSessionSnapshot, stage: string, accepted: boolean) => {
  const version = session.versions
    .filter((v) => v.stage === stage && (!accepted || v.acceptedBy !== null))
    .toSorted((a, b) => b.versionNumber - a.versionNumber)[0];
  return version ? `${stage} v${version.versionNumber}: ${JSON.stringify(version.content)}` : null;
};

const EARLIER_STAGES: Partial<Record<IdeationSessionSnapshot["stage"], ReadonlyArray<string>>> = {
  feasibility: ["discuss"],
  plan: ["discuss", "feasibility"],
  draft: ["discuss", "feasibility", "plan"],
};

const buildPrompt = (
  session: IdeationSessionSnapshot,
  label: string,
  brief: string,
  step: Step,
  revisionReason: string | undefined,
) => {
  const answered = session.questions
    .filter((q) => q.status !== "open" && q.answerText !== null)
    .map((q) => {
      const check = decodeVisibleAnswer(q.answerText ?? "");
      return `- (${q.audience}) ${q.text} → ${check?.sequence ? visibleCriterion(check).expectedObservations[0] : q.answerText}`;
    });
  const earlier = EARLIER_STAGES[session.stage] ?? [];
  const accepted = earlier
    .map((stage) => describeVersion(session, stage, true))
    .filter((version): version is string => version !== null);
  const candidate =
    revisionReason === undefined ? null : describeVersion(session, session.stage, false);
  // Escalation moves the session to plan without accepting anything, so the reason survives.
  const escalation =
    session.stage === "plan" && session.shortPathOfferedVersion === null
      ? session.shortPathReason
      : null;
  return [
    `You are refining a product request. Step: ${label}.`,
    `Request brief: ${brief}`,
    ...accepted.map((version) => `Accepted earlier step (${version})`),
    escalation ? `The short path needs a plan first: ${escalation}` : null,
    answered.length > 0 ? `Answered questions:\n${answered.join("\n")}` : null,
    candidate ? `Version being revised (${candidate})` : null,
    revisionReason === undefined ? null : `Revision requested: ${revisionReason}`,
    step.description,
  ]
    .filter((part): part is string => part !== null)
    .join("\n\n");
};

/** The last accepted earlier version of the stage, else the previous candidate. */
const diffFor = (
  session: IdeationSessionSnapshot,
  stage: string,
  versionNumber: number | null,
): FactoryIdeationRoundDiff => {
  const target = session.versions.find(
    (v) => v.stage === stage && v.versionNumber === versionNumber,
  );
  if (!target) return { baseline: null, changes: [] };
  const earlier = session.versions
    .filter((v) => v.stage === stage && v.versionNumber < target.versionNumber)
    .toSorted((a, b) => b.versionNumber - a.versionNumber);
  const baseline = earlier.find((v) => v.acceptedBy !== null) ?? earlier[0];
  if (!baseline) return { baseline: null, changes: [] };
  return {
    baseline: { versionNumber: baseline.versionNumber, accepted: baseline.acceptedBy !== null },
    changes: diffVersionContent(baseline.content, target.content),
  };
};

const toView = (
  row: RoundRow & { readonly status: FactoryIdeationRoundStatus },
): FactoryIdeationRoundView => {
  return {
    sessionId: row.session_id,
    roundKey: row.round_key,
    stage: row.stage as FactoryIdeationRoundView["stage"],
    nodeId: row.node_id,
    status: row.status,
    versionNumber: row.version_number,
    dispatchId: row.dispatch_id,
    repairDispatchId: row.repair_dispatch_id,
    turnsUsed: row.turns_used,
    costUsd: row.cost_usd,
    errors: JSON.parse(row.errors_json) as ReadonlyArray<string>,
    createdAtMs: row.created_at_ms,
  };
};

const make = Effect.fn("IdeationRoundRunner.make")(function* (options: IdeationRoundRunnerOptions) {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;
  const engine = yield* IdeationEngine;
  const dispatcher = yield* ProviderMeteredDispatcher;
  const ledger = yield* ExecutionLedgerStore;
  const artifacts = yield* Effect.serviceOption(ArtifactStorePort);

  const requireOwner = Effect.fn("IdeationRoundRunner.requireOwner")(function* (
    caller: ProjectRoleSession,
    session: IdeationSessionSnapshot,
  ) {
    if (caller.subject === MCP_CLIENT_SUBJECT) {
      return yield* denied("MCP client tokens cannot run Factory ideation rounds.");
    }
    const principal = yield* roles.resolveActor(caller).pipe(Effect.mapError(storeError));
    if (Option.isNone(principal)) {
      return yield* denied("Your sign-in is not linked to a project member.");
    }
    const requestId = FactoryRequestId.make(session.requestId);
    const project = yield* roles.getProjectForRequest(requestId).pipe(Effect.mapError(storeError));
    const allowed =
      Option.isSome(project) &&
      project.value === session.projectId &&
      (yield* roles
        .canAccessRequest(principal.value.actorId, requestId, "steer")
        .pipe(Effect.mapError(storeError)));
    if (!allowed || principal.value.actorId !== session.ownerActorId) {
      return yield* denied("Only the PM who owns this request can run a refinement round.");
    }
    if (session.questions.some((q) => q.questionId.startsWith("visible-"))) {
      return yield* denied("This request uses the guided visible-change flow.");
    }
    return principal.value;
  });

  const readRound = (sessionId: string, roundKey: string) =>
    sql<RoundRow>`
      SELECT * FROM factory_ideation_rounds WHERE session_id = ${sessionId} AND round_key = ${roundKey}
    `.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(storeError),
    );

  const storedBrief = (sessionId: string) =>
    sql<{ readonly brief: string }>`
      SELECT brief FROM factory_ideation_rounds
      WHERE session_id = ${sessionId} AND brief IS NOT NULL
      ORDER BY created_at_ms DESC LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0]?.brief),
      Effect.mapError(storeError),
    );

  const resultOf = Effect.fn("IdeationRoundRunner.resultOf")(function* (row: RoundRow) {
    if (row.status === "running" || row.status === "failed") {
      const errors = decodeErrors(row.errors_json);
      return yield* invalidState(
        errors.length > 0 ? errors.join(" ") : "This round has no result yet. Resend it to finish.",
      );
    }
    const session = yield* engine.getSession(row.session_id).pipe(Effect.mapError(fromIdeation));
    return {
      session,
      round: toView({ ...row, status: row.status }),
      diff:
        row.status === "recorded"
          ? diffFor(session, row.stage, row.version_number)
          : { baseline: null, changes: [] },
    } satisfies FactoryIdeationRunRoundResult;
  });

  const finish = (
    sessionId: string,
    roundKey: string,
    fields: {
      readonly status: RoundRow["status"];
      readonly dispatchId: string | null;
      readonly repairDispatchId: string | null;
      readonly versionNumber: number | null;
      readonly turnsUsed: number;
      readonly costUsd: number;
      readonly errors: ReadonlyArray<string>;
    },
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
      sql`
        UPDATE factory_ideation_rounds SET
          status = ${fields.status}, dispatch_id = ${fields.dispatchId},
          repair_dispatch_id = ${fields.repairDispatchId}, version_number = ${fields.versionNumber},
          turns_used = ${fields.turnsUsed}, cost_usd = ${fields.costUsd},
          errors_json = ${JSON.stringify(fields.errors)}, updated_at_ms = ${nowMs}
        WHERE session_id = ${sessionId} AND round_key = ${roundKey} AND status = 'running'
      `.pipe(Effect.mapError(storeError)),
    );

  /** Every turn the dispatcher charged for this round's attempt, the repair included. */
  const chargedTurns = (correlationId: string, nodeId: string, stepId: string, attemptId: string) =>
    sql<{
      readonly attempt_id: string;
      readonly dispatch_id: string;
      readonly cost_usd: number | null;
    }>`
      SELECT attempt_id, dispatch_id, cost_usd FROM factory_dispatch_outbox
      WHERE correlation_id = ${correlationId} AND node_id = ${nodeId} AND step_id = ${stepId}
        AND attempt_id IN (${attemptId}, ${`${attemptId}:repair`})
    `.pipe(Effect.mapError(storeError));

  const correlationFor = (session: IdeationSessionSnapshot) =>
    ledger.getCorrelationByRequest(session.requestId).pipe(
      Effect.map((correlation) =>
        Option.isSome(correlation)
          ? correlation.value.correlationId
          : `ideation:${session.sessionId}`,
      ),
      Effect.mapError(storeError),
    );

  /**
   * Puts every turn the dispatcher charged for a round on that round, whatever its status,
   * and fails it when it is still marked running.
   */
  const settle = Effect.fn("IdeationRoundRunner.settle")(function* (
    row: Pick<RoundRow, "session_id" | "round_key" | "stage" | "node_id">,
    correlationId: string,
    failWith: ReadonlyArray<string> | null,
  ) {
    const attemptId = `round:${row.round_key}`;
    const charged = yield* chargedTurns(
      correlationId,
      row.node_id,
      `ideation:${row.stage}`,
      attemptId,
    );
    const first = charged.find((turn) => turn.attempt_id === attemptId);
    const repair = charged.find((turn) => turn.attempt_id !== attemptId);
    const costUsd =
      Math.round(charged.reduce((sum, turn) => sum + (turn.cost_usd ?? 0), 0) * 1e6) / 1e6;
    const nowMs = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE factory_ideation_rounds SET
        dispatch_id = COALESCE(${first?.dispatch_id ?? null}, dispatch_id),
        repair_dispatch_id = COALESCE(${repair?.dispatch_id ?? null}, repair_dispatch_id),
        turns_used = ${charged.length}, cost_usd = ${costUsd}, updated_at_ms = ${nowMs}
      WHERE session_id = ${row.session_id} AND round_key = ${row.round_key}
    `.pipe(Effect.mapError(storeError));
    if (failWith !== null)
      yield* sql`
        UPDATE factory_ideation_rounds SET
          status = 'failed', errors_json = ${encodeErrors(failWith)}, updated_at_ms = ${nowMs}
        WHERE session_id = ${row.session_id} AND round_key = ${row.round_key}
          AND status = 'running'
      `.pipe(Effect.mapError(storeError));
  });

  // Gates run before the round is claimed, so a refused round never reaches the spend path.
  const claim = Effect.fn("IdeationRoundRunner.claim")(function* (
    input: FactoryIdeationRunRoundInput,
    session: IdeationSessionSnapshot,
    nodeId: string,
    revisionReason: string | undefined,
    prompt: string,
    brief: string | undefined,
    correlationId: string,
  ) {
    const current = yield* readRound(session.sessionId, input.roundKey);
    if (current && current.status !== "running" && current.status !== "failed") {
      return { stored: current } as const;
    }
    const open = session.questions.filter((q) => q.status === "open");
    if (open.length > 0) {
      const waiting = [
        open.some((q) => q.ownerDecides || q.audience === "product") ? "the PM" : null,
        open.some((q) => !q.ownerDecides && q.audience === "engineer") ? "an engineer" : null,
      ].filter(Boolean);
      return yield* invalidState(
        `${open.length} question(s) are still open and waiting for ${waiting.join(" and ")}. Answer them before the next round.`,
      );
    }
    if (session.currentVersion > 0 && revisionReason === undefined) {
      return yield* invalidState(
        `Version ${session.currentVersion} is waiting for a decision. Accept it, or ask for a revision with a reason.`,
      );
    }
    const nowMs = yield* Clock.currentTimeMillis;
    // A round left running for an earlier stage can never record; release it with its charges.
    // One this server is still running keeps its claim until its turn returns.
    const stale = yield* sql<RoundRow>`
      SELECT * FROM factory_ideation_rounds
      WHERE session_id = ${session.sessionId} AND status = 'running' AND stage <> ${session.stage}
    `.pipe(Effect.mapError(storeError));
    for (const row of stale) {
      if (inFlight.has(`${session.sessionId}\u0000${row.round_key}`)) continue;
      yield* settle(row, row.correlation_id ?? correlationId, [MOVED_ON]);
    }
    const [running] = yield* sql<{ readonly round_key: string }>`
      SELECT round_key FROM factory_ideation_rounds
      WHERE session_id = ${session.sessionId} AND status = 'running' AND round_key <> ${input.roundKey}
    `.pipe(Effect.mapError(storeError));
    if (running) {
      return yield* invalidState(
        `Round "${running.round_key}" is still running for this request. Resend that round to finish it.`,
      );
    }
    const claimed = current
      ? sql`
          UPDATE factory_ideation_rounds SET
            status = 'running', prompt = COALESCE(prompt, ${prompt}),
            correlation_id = COALESCE(correlation_id, ${correlationId}), updated_at_ms = ${nowMs}
          WHERE session_id = ${session.sessionId} AND round_key = ${input.roundKey}
        `
      : sql`
          INSERT INTO factory_ideation_rounds (
            session_id, round_key, stage, node_id, status, brief, revision_reason, prompt,
            correlation_id, created_at_ms, updated_at_ms
          ) VALUES (
            ${session.sessionId}, ${input.roundKey}, ${session.stage}, ${nodeId}, 'running',
            ${brief ?? null}, ${revisionReason ?? null}, ${prompt}, ${correlationId},
            ${nowMs}, ${nowMs}
          )
        `;
    yield* claimed.pipe(Effect.mapError(storeError));
    return {
      prompt: current?.prompt ?? prompt,
      correlationId: current?.correlation_id ?? correlationId,
    } as const;
  });

  // Rounds this server is running now; a resend of one of them must not dispatch or record again.
  const inFlight = new Set<string>();

  const runRound: IdeationRoundRunner["Service"]["runRound"] = Effect.fn(
    "IdeationRoundRunner.runRound",
  )(function* (input, caller) {
    if (!ROUND_KEY.test(input.roundKey)) {
      return yield* new FactoryIdeationRoundError({
        reason: "invalid_input",
        message: "Round keys use only letters, digits, dots, dashes and underscores.",
      });
    }
    const session = yield* engine.getSession(input.sessionId).pipe(Effect.mapError(fromIdeation));
    const owner = yield* requireOwner(caller, session);

    const existing = yield* readRound(session.sessionId, input.roundKey);
    const key = `${session.sessionId}\u0000${input.roundKey}`;
    const result =
      existing && existing.status !== "running" && existing.status !== "failed"
        ? yield* resultOf(existing)
        : inFlight.has(key)
          ? yield* invalidState(
              "This round is still running. Resend it after it finishes to read its result.",
            )
          : yield* Effect.suspend(() => {
              inFlight.add(key);
              return execute(input, session, existing).pipe(
                Effect.ensuring(Effect.sync(() => inFlight.delete(key))),
              );
            });
    // Every path out of a round passes here, so no session reaches the caller unfiltered.
    const visible = yield* clientSession(artifacts, owner.actorId, result.session).pipe(
      Effect.mapError(storeError),
    );
    return { ...result, session: visible };
  });

  const execute = Effect.fn("IdeationRoundRunner.execute")(function* (
    input: FactoryIdeationRunRoundInput,
    session: IdeationSessionSnapshot,
    existing: RoundRow | undefined,
  ) {
    const correlationId = existing?.correlation_id ?? (yield* correlationFor(session));
    if (existing && existing.stage !== session.stage) {
      yield* settle(existing, correlationId, [MOVED_ON]);
      return yield* invalidState(
        "The request moved on since this round started. Start a new round.",
      );
    }
    // A resend asks exactly what the round first asked, or it is a new round.
    if (
      existing &&
      ((input.revisionReason !== undefined &&
        input.revisionReason !== (existing.revision_reason ?? undefined)) ||
        (input.brief !== undefined && input.brief !== (existing.brief ?? undefined)))
    ) {
      return yield* new FactoryIdeationRoundError({
        reason: "invalid_input",
        message: `Round "${input.roundKey}" was first sent with a different brief or revision reason. Send this as a new round.`,
      });
    }
    const resolved = stepFor(session);
    if (resolved === null) {
      return yield* invalidState(`The ${session.stage} step cannot run as a round yet.`);
    }
    const { node, step } = resolved;
    const revisionReason = existing
      ? (existing.revision_reason ?? undefined)
      : input.revisionReason;
    const brief = existing
      ? (existing.brief ?? (yield* storedBrief(session.sessionId)) ?? undefined)
      : (input.brief ?? (yield* storedBrief(session.sessionId)) ?? undefined);
    if (existing?.prompt == null && brief === undefined) {
      return yield* new FactoryIdeationRoundError({
        reason: "invalid_input",
        message: "Describe the request in a brief before the first round.",
      });
    }
    const builtPrompt = buildPrompt(
      session,
      node.label ?? node.nodeId,
      brief ?? "",
      step,
      revisionReason,
    );
    if (existing?.prompt != null && existing.prompt !== builtPrompt) {
      if (existing.status === "running")
        yield* settle(existing, correlationId, [
          "The request changed before this round finished. Send a new round.",
        ]);
      return yield* invalidState(
        `The request changed since round "${input.roundKey}" was first sent, so it would no longer ask the same thing. Send a new round.`,
      );
    }
    const claimed = yield* sql
      .withTransaction(
        claim(input, session, node.nodeId, revisionReason, builtPrompt, brief, correlationId),
      )
      .pipe(Effect.catchTags({ SqlError: (error) => Effect.fail(storeError(error)) }));
    if ("stored" in claimed) return yield* resultOf(claimed.stored);

    const interrupted = settle(
      {
        session_id: session.sessionId,
        round_key: input.roundKey,
        stage: session.stage,
        node_id: node.nodeId,
      },
      claimed.correlationId,
      ["Stopped before the result was recorded. Resend this round to read its result."],
    ).pipe(Effect.ignore);
    return yield* dispatchAndRecord(
      input,
      session,
      node,
      step,
      revisionReason,
      claimed.prompt,
      claimed.correlationId,
    ).pipe(Effect.onInterrupt(() => interrupted));
  });

  const dispatchAndRecord = Effect.fn("IdeationRoundRunner.dispatchAndRecord")(function* (
    input: FactoryIdeationRunRoundInput,
    session: IdeationSessionSnapshot,
    node: WorkflowGraphNode,
    step: Step,
    revisionReason: string | undefined,
    prompt: string,
    correlationId: string,
  ) {
    const read = yield* readSavedBuilderModel(sql, session.projectId).pipe(Effect.result);
    const unreadable = read._tag === "Failure";
    const saved = unreadable ? null : read.success;
    const providerFamily = unreadable ? null : (saved?.providerFamily ?? options.providerFamily);
    const model = saved?.model ?? options.model;
    if (providerFamily === null) {
      yield* finish(session.sessionId, input.roundKey, {
        status: "failed",
        dispatchId: null,
        repairDispatchId: null,
        versionNumber: null,
        turnsUsed: 0,
        costUsd: 0,
        errors: [
          unreadable
            ? "Could not read this project's default model."
            : "No supported provider is configured.",
        ],
      });
      return yield* new FactoryIdeationRoundError({
        reason: "spend_refused",
        dispatchReason: "unsupported_provider",
        message: unreadable
          ? "Could not read this project's default model, so no round was started. Try again."
          : "Factory has no supported provider configured for refinement rounds.",
      });
    }

    const stepId = `ideation:${session.stage}`;
    const attemptId = `round:${input.roundKey}`;

    const dispatched = yield* dispatcher
      .dispatchStep({
        correlationId,
        projectId: ProjectId.make(session.projectId),
        requestId: FactoryRequestId.make(session.requestId),
        nodeId: node.nodeId,
        stepId,
        attemptId,
        providerFamily,
        model,
        prompt,
        role: node.kind === "step" ? (node.role ?? null) : null,
        outputSchema: step.schema,
        outputSchemaDescription: step.description,
      })
      .pipe(Effect.result);

    if (dispatched._tag === "Failure") {
      const error: ProviderDispatchError = dispatched.failure;
      const charged = yield* chargedTurns(correlationId, node.nodeId, stepId, attemptId);
      const first = charged.find((turn) => turn.attempt_id === attemptId);
      const repair = charged.find((turn) => turn.attempt_id !== attemptId);
      const costUsd =
        Math.round(charged.reduce((sum, turn) => sum + (turn.cost_usd ?? 0), 0) * 1e6) / 1e6;
      const malformed = error.reason === "output_contract_failed";
      yield* finish(session.sessionId, input.roundKey, {
        status: malformed ? "malformed" : "failed",
        dispatchId: first?.dispatch_id ?? null,
        repairDispatchId: repair?.dispatch_id ?? null,
        versionNumber: null,
        turnsUsed: charged.length,
        costUsd,
        errors: [error.message],
      });
      if (malformed) {
        const row = yield* readRound(session.sessionId, input.roundKey);
        return yield* resultOf(row!);
      }
      return yield* new FactoryIdeationRoundError({
        reason: "spend_refused",
        dispatchReason: error.reason,
        message: error.message,
      });
    }

    const result = dispatched.success;
    const questionPrefix = `round-${NodeCrypto.createHash("sha256").update(input.roundKey).digest("hex").slice(0, 10)}`;
    const record = step.toRecord(result.structuredOutput, questionPrefix);
    const spent = {
      dispatchId: result.dispatchId,
      repairDispatchId: result.repairDispatchId,
      turnsUsed: result.turnsUsed,
      costUsd: result.costUsd,
    };
    const recorded = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Only the call holding the running round may turn its paid output into a version.
          const current = yield* readRound(session.sessionId, input.roundKey);
          if (current?.status !== "running") return "superseded" as const;
          const output = yield* engine.recordRoundOutput({
            sessionId: session.sessionId,
            stage: session.stage,
            ...record,
            ...(revisionReason === undefined ? {} : { revisionReason }),
          });
          yield* finish(session.sessionId, input.roundKey, {
            ...spent,
            status: output.escalatedToPlan ? "escalated" : "recorded",
            versionNumber: output.versionNumber,
            errors: [],
          });
          return "recorded" as const;
        }),
      )
      .pipe(
        Effect.catchTags({ SqlError: (error) => Effect.fail(storeError(error)) }),
        Effect.result,
      );
    if (recorded._tag === "Success" && recorded.success === "superseded") {
      // Released while its turn ran: the charge still belongs to this round.
      yield* settle(
        {
          session_id: session.sessionId,
          round_key: input.roundKey,
          stage: session.stage,
          node_id: node.nodeId,
        },
        correlationId,
        [MOVED_ON],
      );
    }
    if (recorded._tag === "Failure") {
      const failure = recorded.failure;
      // A paid output the engine rejects as invalid is shown as malformed, never dropped.
      const rejected = failure._tag === "IdeationError" && failure.reason === "invalid_input";
      yield* finish(session.sessionId, input.roundKey, {
        ...spent,
        status: rejected ? "malformed" : "failed",
        versionNumber: null,
        errors: [failure.message],
      });
      if (!rejected) {
        return yield* failure._tag === "IdeationError" ? fromIdeation(failure) : failure;
      }
    }
    const row = yield* readRound(session.sessionId, input.roundKey);
    return yield* resultOf(row!);
  });

  return IdeationRoundRunner.of({ runRound });
});

export const layerWith = (options: IdeationRoundRunnerOptions) =>
  Layer.effect(IdeationRoundRunner, make(options));

/** Rounds use the same provider defaults as Factory builds. */
export const layer = Layer.effect(
  IdeationRoundRunner,
  Effect.gen(function* () {
    const readEnv = (name: string) =>
      Config.option(Config.String(name)).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
    return yield* make(
      executionDefaults(
        yield* readEnv("T3CODE_FACTORY_DEFAULT_PROVIDER"),
        yield* readEnv("T3CODE_FACTORY_DEFAULT_MODEL"),
      ),
    );
  }),
);
