import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  SteeringClassifierVerdict,
  SteeringHoldId,
  SteeringSend,
  type SteeringClassificationCause,
  type SteeringSendKind,
} from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import * as SteeringClassifierRunner from "./SteeringClassifierRunner.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import * as SteeringRouting from "./SteeringRouting.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

// Plan 3.5 leaves both open. Fable signed them as cold-start, configurable defaults, not targets
// (2026-12-05 22:43 UTC). One call and no retry before the verdict; the timeout keeps a hung call
// inside N6 (p95 ≤ 10 s from receipt to classified).
const CLASSIFIER_TIMEOUT = Duration.seconds(8);
const MIN_CONFIDENCE = 0.8;

export class SteeringCommandNotFound extends Schema.TaggedError<SteeringCommandNotFound>()(
  "SteeringCommandNotFound",
  { commandId: CommandId },
) {
  override get message(): string {
    return `No steering receipt exists for command ${this.commandId}.`;
  }
}

export class SteeringClassificationStoreError extends Schema.TaggedError<SteeringClassificationStoreError>()(
  "SteeringClassificationStoreError",
  { commandId: CommandId, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Steering classification store failed for ${this.commandId}.`;
  }
}

export interface ClassificationOutcome {
  readonly classification: "immaterial" | "material" | "ambiguous";
  /** The revision this command advanced to; null unless material and current. */
  readonly intentRevision: FactoryIntentRevision | null;
  /** Material, but another material command advanced the revision first. */
  readonly staleRevision: boolean;
  /** The holds were already classified; nothing changed. */
  readonly alreadyClassified: boolean;
  /** Material, waiting for an earlier receipt's verdict so revisions follow receipt order. */
  readonly queuedBehindEarlier: boolean;
  /** B1-18: the verdict would release the holds; they stay held until the freeze lifts. */
  readonly frozen: boolean;
}

const outcome = (
  classification: ClassificationOutcome["classification"],
  fields: Partial<Omit<ClassificationOutcome, "classification">> = {},
): ClassificationOutcome => ({
  classification,
  intentRevision: null,
  staleRevision: false,
  alreadyClassified: false,
  queuedBehindEarlier: false,
  frozen: false,
  ...fields,
});

export type ClassifyError =
  | SteeringCommandNotFound
  | SteeringClassificationStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError
  | FactoryDrainControl.FactoryDrainControlError;

export interface MaterialRevisionEvent {
  readonly requestId: FactoryRequestId;
  readonly commandId: CommandId;
  readonly intentRevision: FactoryIntentRevision;
  readonly affectedStepIds: ReadonlyArray<FactoryStepId>;
}

/**
 * Optional B2-2 / B2-3 hook invoked whenever a material verdict advances intent revision.
 * Absent in B1-only layers; Wave 2 wires `EvidenceInvalidation` here.
 */
export class EvidenceInvalidationHook extends Context.Service<
  EvidenceInvalidationHook,
  {
    readonly onMaterialRevision: (event: MaterialRevisionEvent) => Effect.Effect<void, unknown>;
  }
>()("t3/factory/steering/SteeringClassification/EvidenceInvalidationHook") {}

export interface SteeringClassificationOptions {
  readonly onMaterialRevision?: (event: MaterialRevisionEvent) => Effect.Effect<void, unknown>;
}

/**
 * B1-10: the publication track. Runs beside delivery, never before it: a hold protects
 * publication, not the conversation. A failure can hold a publication but never release one.
 */
export class SteeringClassification extends Context.Service<
  SteeringClassification,
  {
    readonly classify: (
      commandId: CommandId,
    ) => Effect.Effect<ClassificationOutcome, ClassifyError>;
    /** Starts classification in the background and returns at once. */
    readonly start: (commandId: CommandId) => Effect.Effect<void>;
    /** Classifies every command that still has a pending hold, as after a restart or a lift. */
    readonly classifyPending: Effect.Effect<number, ClassifyError>;
  }
>()("t3/factory/steering/SteeringClassification") {}

const decodeSendJson = Schema.decodeSync(Schema.fromJsonString(SteeringSend));
const stepIdsJson = Schema.fromJsonString(Schema.Array(FactoryStepId));
const stringsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeStepIdsJson = Schema.encodeSync(stepIdsJson);
const decodeStepIdsJson = Schema.decodeSync(stepIdsJson);
const encodeStringsJson = Schema.encodeSync(stringsJson);
const decodeStringsJson = Schema.decodeSync(stringsJson);

const AMBIGUOUS: SteeringClassifierVerdict = {
  classification: "ambiguous",
  confidence: 0,
  affectedStepIds: [],
  constraints: [],
};

interface Judged {
  readonly verdict: SteeringClassifierVerdict;
  readonly cause: SteeringClassificationCause;
  /** The Claude Code version that ran, when one did. */
  readonly runtimeVersion?: string | null;
  /** The model that answered, as Claude Code reports it. */
  readonly answeredModel?: string | null;
  /** Why the classifier gave no verdict, when it refused. */
  readonly refusal?: string | null;
}

interface CommandRow {
  readonly receipt_order: number;
  readonly command_id: string;
  readonly request_id: string;
  readonly step_id: string;
  readonly target_attempt_id: string | null;
  readonly kind: SteeringSendKind;
  readonly payload_json: string;
  readonly expected_intent_revision: number;
}

interface HoldRow {
  readonly hold_id: string;
  readonly classification: string;
}

interface ClassificationRow {
  readonly attempt: number;
  readonly cause: SteeringClassificationCause;
  readonly answered_model: string | null;
  readonly runtime_version: string | null;
  readonly evaluated_revision: number;
  readonly classification: SteeringClassifierVerdict["classification"];
  readonly confidence: number;
  readonly affected_step_ids_json: string;
  readonly constraints_json: string;
}

// An immaterial verdict is valid only for the revision it was evaluated against (Fable's Q1
// ruling); a material one is checked by the revision compare-and-set instead.
const isStale = (row: ClassificationRow, current: number) =>
  row.classification === "immaterial" && row.evaluated_revision < current;

type Attestation =
  | SteeringClassifierModel.SteeringClassifierAttestation
  | SteeringClassifierModel.SteeringClassifierUnattested;

/**
 * Fable 21:03 UTC: a model verdict releases a hold only when it names the model that answered,
 * that model matches the one asked for now, and it came from the Claude Code version running
 * now. Any other is classified again. Other causes carry no model and are not affected.
 */
const isAttested = (
  row: Pick<ClassificationRow, "cause" | "answered_model" | "runtime_version">,
  now: Attestation,
) =>
  row.cause !== "model" ||
  (!("refusal" in now) &&
    row.answered_model !== null &&
    SteeringClassifierRunner.modelsMatch(now.model, [row.answered_model]) &&
    row.runtime_version === now.runtimeVersion);

interface Applied {
  /** "stale": the verdict must be evaluated again against the current revision. */
  readonly outcome: ClassificationOutcome | "stale" | undefined;
  /** Later commands whose released immaterial holds this material change reopened. */
  readonly reopened: ReadonlyArray<string>;
}

// The model's answer is checked again here: whatever produced it, an invalid verdict holds.
const decodeVerdict = Schema.decodeEffect(SteeringClassifierVerdict);

// A textual cue can require human review, but can never authorize a revision or release.
const correctionCue =
  /(?:^|[.!?;\n])\s*(?:please\s+)?(?:correction\b|actually\b|instead\b|scratch that\b|ignore (?:my |the )?(?:last|previous)\b|do not\b|don['’]t\b|never\b|only\s+(?:change|use|touch|edit|update)\b|leave\b[^.!?;\n]*\b(?:alone|unchanged)\b)/i;

const reviewModelVerdict = (command: CommandRow, judged: Judged): Judged => {
  const { verdict } = judged;
  if (judged.cause !== "model" || verdict.classification === "ambiguous") return judged;
  const ambiguous = { ...AMBIGUOUS, confidence: verdict.confidence };
  if (verdict.confidence < MIN_CONFIDENCE) {
    return { ...judged, verdict: ambiguous, cause: "low_confidence" };
  }
  if (verdict.classification === "material") return judged;
  const conflicting = verdict.affectedStepIds.length > 0 || verdict.constraints.length > 0;
  if (!conflicting && !correctionCue.test(decodeSendJson(command.payload_json).content))
    return judged;
  return {
    ...judged,
    verdict: ambiguous,
    cause: "error",
    refusal: conflicting ? "conflicting_scope" : "possible_correction",
  };
};

const NOTHING: Applied = { outcome: undefined, reopened: [] };

const makeWith = Effect.fn("SteeringClassification.make")(function* (
  options?: SteeringClassificationOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const model = yield* SteeringClassifierModel.SteeringClassifierModel;
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  const appendEvent = yield* makeAppendSteeringEvent;
  const fibers = yield* FiberSet.make<void>();
  // Present where routing runs: a new revision's follow-up then goes at once (Fable 22:16 UTC).
  const routing = yield* Effect.serviceOption(SteeringRouting.SteeringRouting);
  // Present where B2 evidence invalidation is wired: invalidates affected steps' proof.
  const invalidationHook = yield* Effect.serviceOption(EvidenceInvalidationHook);

  const storeError = (commandId: CommandId) => (cause: SqlError.SqlError) =>
    new SteeringClassificationStoreError({ commandId, cause });

  const changesSinceSeen = Effect.fn("SteeringClassification.changesSinceSeen")(function* (
    command: CommandRow,
    intentRevision: number,
  ) {
    if (intentRevision === command.expected_intent_revision) return [];
    const changes = yield* sql<{ readonly intent_revision: number; readonly payload_json: string }>`
      SELECT r.intent_revision, c.payload_json
      FROM factory_steering_revisions r
      JOIN factory_steering_commands c ON c.command_id = r.command_id AND c.request_id = r.request_id
      WHERE r.request_id = ${command.request_id}
        AND r.intent_revision > ${command.expected_intent_revision}
        AND r.intent_revision <= ${intentRevision}
      ORDER BY r.intent_revision
    `;
    return changes.length === intentRevision - command.expected_intent_revision ? changes : null;
  });

  const judge = Effect.fn("SteeringClassification.judge")(function* (
    command: CommandRow,
    intentRevision: number,
    now: Attestation,
  ) {
    const stepId = FactoryStepId.make(command.step_id);
    if (command.kind === "scope_change") {
      return {
        verdict: {
          classification: "material",
          confidence: 1,
          affectedStepIds: [stepId],
          constraints: [],
        },
        cause: "scope_change",
      } satisfies Judged;
    }
    const changes = yield* changesSinceSeen(command, intentRevision);
    const fallback = (cause: SteeringClassificationCause): Judged => ({
      verdict: AMBIGUOUS,
      cause,
    });
    if (changes === null) {
      return { ...fallback("error"), refusal: "incomplete_revision_history" };
    }
    return yield* Effect.suspend(() =>
      model.classify({
        requestId: FactoryRequestId.make(command.request_id),
        stepId,
        kind: command.kind,
        content: decodeSendJson(command.payload_json).content,
        intentRevision: FactoryIntentRevision.make(intentRevision),
        changesSinceSeen: changes.map((row) => ({
          intentRevision: FactoryIntentRevision.make(row.intent_revision),
          content: decodeSendJson(row.payload_json).content,
        })),
      }),
    ).pipe(
      Effect.flatMap((answer) =>
        Effect.map(decodeVerdict(answer), (verdict): Judged => ({
          // An answer from another model or version is refused first, whatever it says, so a
          // fresh model verdict is never stale at once (Sol R2 S1). With nothing attested now,
          // the refusal is why (Fable 21:22 UTC); `unattested` is a real mismatch only.
          ...(!isAttested(
            {
              cause: "model",
              answered_model: answer.answeredModel ?? null,
              runtime_version: answer.runtimeVersion ?? null,
            },
            now,
          )
            ? { ...fallback("error"), refusal: "refusal" in now ? now.refusal : "unattested" }
            : { verdict, cause: "model" }),
          runtimeVersion: answer.runtimeVersion ?? null,
          answeredModel: answer.answeredModel ?? null,
        })),
      ),
      // An error, a defect, an invalid verdict or a timeout holds; it never releases.
      Effect.catchCause((cause) => {
        // A refusal is recorded with its cause, and with the version that ran (Sol R2 S7).
        const error = Option.filter(
          Cause.findErrorOption(cause),
          SteeringClassifierModel.isModelError,
        );
        return Effect.succeed({
          ...fallback("error"),
          runtimeVersion: Option.getOrNull(
            Option.flatMap(error, (e) => Option.fromNullishOr(e.runtimeVersion)),
          ),
          refusal: Option.getOrNull(Option.flatMap(error, (e) => Option.fromNullishOr(e.refusal))),
          answeredModel: Option.getOrNull(
            Option.flatMap(error, (e) => Option.fromNullishOr(e.answeredModel)),
          ),
        });
      }),
      Effect.timeoutOption(CLASSIFIER_TIMEOUT),
      // Counted with the runner's refusals too (Sol R1 S3).
      Effect.map(Option.getOrElse((): Judged => ({ ...fallback("timeout"), refusal: "timeout" }))),
    );
  });

  // Appends one classification unless another was recorded, for this revision or a later one,
  // after the one this judgment replaces (`seenAttempt`).
  const record = Effect.fn("SteeringClassification.record")(function* (
    command: CommandRow,
    judged: Judged,
    intentRevision: number,
    seenAttempt: number,
  ) {
    const versioned = judged.cause !== "scope_change";
    const runtimeVersion = versioned ? (judged.runtimeVersion ?? null) : null;
    const answeredModel = versioned ? (judged.answeredModel ?? null) : null;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
        INSERT INTO factory_steering_classifications (
          command_id, attempt, evaluated_revision, classification, cause, confidence,
          affected_step_ids_json, constraints_json, model, prompt_template, runtime_version,
          answered_model, refusal, classified_at
        )
        SELECT
          ${command.command_id},
          (SELECT COALESCE(MAX(attempt), 0) + 1 FROM factory_steering_classifications
           WHERE command_id = ${command.command_id}),
          ${intentRevision}, ${judged.verdict.classification}, ${judged.cause},
          ${judged.verdict.confidence}, ${encodeStepIdsJson(judged.verdict.affectedStepIds)},
          ${encodeStringsJson(judged.verdict.constraints)},
          ${versioned ? model.version.model : null},
          ${versioned ? model.version.promptTemplate : null}, ${runtimeVersion}, ${answeredModel},
          ${judged.refusal ?? null}, ${now}
        WHERE NOT EXISTS (
          SELECT 1 FROM factory_steering_classifications
          WHERE command_id = ${command.command_id} AND evaluated_revision >= ${intentRevision}
            AND attempt > ${seenAttempt}
        )
      `;
  });

  // One judgment per command and revision at a time: a concurrent caller waits for the running
  // one instead of calling the model again. The entry lives until the verdict is recorded.
  const inFlight = new Map<string, Deferred.Deferred<void, SqlError.SqlError>>();
  const judgeAndRecord = (command: CommandRow, intentRevision: number, now: Attestation) =>
    Effect.suspend(() => {
      const key = `${intentRevision}:${command.command_id}`;
      const running = inFlight.get(key);
      if (running !== undefined) return Deferred.await(running);
      const done = Deferred.makeUnsafe<void, SqlError.SqlError>();
      inFlight.set(key, done);
      return Effect.gen(function* () {
        // A caller that read the stale verdict before the last judgment finished finds it here.
        const [latest] = yield* latestClassification(command.command_id);
        if (
          latest !== undefined &&
          latest.evaluated_revision >= intentRevision &&
          isAttested(latest, now)
        ) {
          return;
        }
        yield* record(
          command,
          reviewModelVerdict(command, yield* judge(command, intentRevision, now)),
          intentRevision,
          latest?.attempt ?? 0,
        );
      }).pipe(
        Effect.onExit((exit) => Deferred.done(done, exit)),
        Effect.ensuring(Effect.sync(() => inFlight.delete(key))),
      );
    });

  const latestClassification = (commandId: string) => sql<ClassificationRow>`
    SELECT attempt, cause, answered_model, runtime_version, evaluated_revision, classification,
      confidence, affected_step_ids_json, constraints_json
    FROM factory_steering_classifications WHERE command_id = ${commandId}
    ORDER BY attempt DESC LIMIT 1
  `;

  const pendingHolds = (commandId: CommandId) => sql<HoldRow>`
    SELECT hold_id, classification FROM factory_steering_holds
    WHERE command_id = ${commandId} AND state = 'held' AND classification = 'pending'
    ORDER BY hold_id
  `;

  const settledOutcome = Effect.fn("SteeringClassification.settledOutcome")(function* (
    commandId: CommandId,
  ) {
    const [first] = yield* sql<HoldRow>`
      SELECT hold_id, classification FROM factory_steering_holds
      WHERE command_id = ${commandId} ORDER BY hold_id LIMIT 1
    `;
    return outcome(
      first?.classification === "immaterial" || first?.classification === "material"
        ? first.classification
        : "ambiguous",
      { alreadyClassified: true },
    );
  });

  // A material change reopens every later command whose immaterial hold was released but which
  // is not yet Applied; each is classified again against the new revision.
  const reopenLater = Effect.fn("SteeringClassification.reopenLater")(function* (
    command: CommandRow,
    advanced: FactoryIntentRevision,
  ) {
    const holds = yield* sql<{
      readonly hold_id: string;
      readonly command_id: string;
      readonly step_id: string;
      readonly target_attempt_id: string | null;
    }>`
      SELECT h.hold_id, h.command_id, h.step_id, c.target_attempt_id
      FROM factory_steering_holds h
      JOIN factory_steering_commands c ON c.command_id = h.command_id
      WHERE c.request_id = ${command.request_id} AND c.receipt_order > ${command.receipt_order}
        AND h.state = 'released' AND h.classification = 'immaterial'
        AND c.delivery_state NOT IN ('applied', 'verified', 'withdrawn', 'undeliverable')
        -- Sol G1 (Fable 01:11 UTC): withdrawn in any state, it is never held again.
        AND c.withdrawn_at IS NULL
      ORDER BY c.receipt_order, h.hold_id
    `;
    yield* Effect.forEach(holds, (hold) =>
      Effect.gen(function* () {
        yield* sql`
          UPDATE factory_steering_holds
          SET state = 'held', classification = 'pending', classified_at = NULL
          WHERE hold_id = ${hold.hold_id}
        `;
        yield* appendEvent({
          requestId: FactoryRequestId.make(command.request_id),
          stepId: FactoryStepId.make(hold.step_id),
          attemptId:
            hold.target_attempt_id === null ? null : FactoryAttemptId.make(hold.target_attempt_id),
          payload: {
            type: "hold.reopened",
            holdId: SteeringHoldId.make(hold.hold_id),
            commandId: CommandId.make(hold.command_id),
            intentRevision: advanced,
          },
        });
      }),
    );
    return [...new Set(holds.map((hold) => hold.command_id))];
  });

  // Runs inside the drain transaction, for a command that still has pending holds.
  const applyVerdict = Effect.fn("SteeringClassification.applyVerdict")(function* (
    command: CommandRow,
    verdict: SteeringClassifierVerdict,
  ) {
    const commandId = CommandId.make(command.command_id);
    const requestId = FactoryRequestId.make(command.request_id);
    const stepId = FactoryStepId.make(command.step_id);
    const pending = yield* pendingHolds(commandId);
    const now = DateTime.formatIso(yield* DateTime.now);
    const event = {
      requestId,
      stepId,
      attemptId:
        command.target_attempt_id === null
          ? null
          : FactoryAttemptId.make(command.target_attempt_id),
    };
    const setPending = (state: "held" | "released", classification: string) => sql`
      UPDATE factory_steering_holds
      SET state = ${state}, classification = ${classification}, classified_at = ${now},
          frozen_at = NULL
      WHERE command_id = ${commandId} AND state = 'held' AND classification = 'pending'
    `;
    const released = (classification: "immaterial" | "material", revision: number | null) =>
      Effect.forEach(pending, (hold) =>
        appendEvent({
          ...event,
          payload: {
            type: "hold.released",
            holdId: SteeringHoldId.make(hold.hold_id),
            commandId,
            classification,
            intentRevision: revision === null ? null : FactoryIntentRevision.make(revision),
          },
        }),
      );

    if (verdict.classification === "ambiguous") {
      yield* setPending("held", "ambiguous");
      yield* Effect.forEach(pending, (hold) =>
        appendEvent({
          ...event,
          payload: { type: "hold.ambiguous", holdId: SteeringHoldId.make(hold.hold_id), commandId },
        }),
      );
      return { outcome: outcome("ambiguous"), reopened: [] } satisfies Applied;
    }

    if (verdict.classification === "immaterial") {
      yield* setPending("released", "immaterial");
      yield* released("immaterial", null);
      return { outcome: outcome("immaterial"), reopened: [] } satisfies Applied;
    }

    const advanced = yield* coordinator
      .advanceIntentRevision({
        requestId,
        expected: FactoryIntentRevision.make(command.expected_intent_revision),
        commandId,
      })
      .pipe(Effect.catchTags({ SteeringStaleRevision: () => Effect.succeed(null) }));

    if (advanced === null) {
      // Ordered behind another material command: the author confirms before it executes.
      const current = yield* coordinator.currentIntentRevision(requestId);
      yield* setPending("held", "material");
      // One prompt per change: receipt may already have asked at this revision.
      const changed = yield* sql`
        UPDATE factory_steering_commands
        SET delivery_state = 'needs_confirmation', current_intent_revision = ${current}
        WHERE command_id = ${commandId}
          AND delivery_state NOT IN ('undeliverable', 'withdrawn', 'applied', 'verified')
          AND withdrawn_at IS NULL
          AND NOT (delivery_state = 'needs_confirmation'
                   AND current_intent_revision IS ${current})
        RETURNING command_id
      `;
      if (changed.length > 0)
        yield* appendEvent({
          ...event,
          payload: {
            type: "steer.needs_confirmation",
            commandId,
            deliveryState: "needs_confirmation",
            currentIntentRevision: current,
          },
        });
      return {
        outcome: outcome("material", { staleRevision: true }),
        reopened: [],
      } satisfies Applied;
    }

    // The target step is always affected; extra model-named steps only over-invalidate.
    const affected = [...new Set([stepId, ...verdict.affectedStepIds])];
    yield* sql`
      INSERT INTO factory_steering_revisions (
        request_id, intent_revision, command_id, affected_step_ids_json, constraints_json,
        created_at
      ) VALUES (
        ${requestId}, ${advanced}, ${commandId}, ${encodeStepIdsJson(affected)},
        ${encodeStringsJson(verdict.constraints)}, ${now}
      )
    `;
    yield* setPending("released", "material");
    yield* released("material", advanced);
    const materialEvent: MaterialRevisionEvent = {
      requestId,
      commandId,
      intentRevision: advanced,
      affectedStepIds: affected,
    };
    const notifyInvalidation =
      options?.onMaterialRevision ??
      (Option.isSome(invalidationHook) ? invalidationHook.value.onMaterialRevision : undefined);
    if (notifyInvalidation !== undefined) {
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- EvidenceInvalidationHook error channel is intentionally open (unknown) and immediately wrapped into SteeringClassificationStoreError.
      yield* notifyInvalidation(materialEvent).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("factory.steering.evidence-invalidation-failed", {
            requestId,
            commandId,
            intentRevision: advanced,
            cause,
          }),
        ),
        Effect.mapError((cause) => new SteeringClassificationStoreError({ commandId, cause })),
      );
    }
    // Fable 22:16 UTC (g): a hand-off already in an open turn gets this revision's follow-up now,
    // not at the next one-second sweep.
    if (Option.isSome(routing)) {
      yield* sql.afterCommit(
        FiberSet.run(
          fibers,
          routing.value.followUpRevisions().pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logError("Steering could not follow up a new revision", cause),
            ),
          ),
        ).pipe(Effect.asVoid),
      );
    }
    const reopened = yield* reopenLater(command, advanced);
    return {
      outcome: outcome("material", { intentRevision: advanced }),
      reopened,
    } satisfies Applied;
  });

  // Fable Q5 (c): freeze holds publication release. The verdict stays stored, the holds stay
  // pending, and each says once why; after the lift the drain applies it with fresh checks.
  const holdFrozen = Effect.fn("SteeringClassification.holdFrozen")(function* (
    command: CommandRow,
    classification: "immaterial" | "material",
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const frozen = yield* sql<{ readonly hold_id: string }>`
      UPDATE factory_steering_holds SET frozen_at = ${now}
      WHERE command_id = ${command.command_id} AND state = 'held' AND classification = 'pending'
        AND frozen_at IS NULL
      RETURNING hold_id
    `;
    yield* Effect.forEach(
      frozen.toSorted((a, b) => a.hold_id.localeCompare(b.hold_id)),
      (hold) =>
        appendEvent({
          requestId: FactoryRequestId.make(command.request_id),
          stepId: FactoryStepId.make(command.step_id),
          attemptId:
            command.target_attempt_id === null
              ? null
              : FactoryAttemptId.make(command.target_attempt_id),
          payload: {
            type: "hold.frozen",
            holdId: SteeringHoldId.make(hold.hold_id),
            commandId: CommandId.make(command.command_id),
          },
        }),
      { discard: true },
    );
    return { outcome: outcome(classification, { frozen: true }), reopened: [] } satisfies Applied;
  });

  const selectCommand = (commandId: string) => sql<CommandRow>`
    SELECT receipt_order, command_id, request_id, step_id, target_attempt_id, kind, payload_json,
           expected_intent_revision
    FROM factory_steering_commands WHERE command_id = ${commandId}
  `;

  // One transaction per command, so a failure leaves earlier commits in place. A material
  // verdict waits while any earlier receipt is still pending, so the revision follows receipt
  // order; other verdicts apply at once.
  const applyIfReady = (commandId: string, now: Attestation) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [command] = yield* selectCommand(commandId);
        if (command === undefined) return NOTHING;
        if ((yield* pendingHolds(CommandId.make(commandId))).length === 0) return NOTHING;
        const [latest] = yield* latestClassification(commandId);
        if (latest === undefined) return NOTHING;
        if (!isAttested(latest, now)) return { outcome: "stale", reopened: [] } satisfies Applied;
        if (latest.classification === "immaterial") {
          const current = yield* coordinator.currentIntentRevision(
            FactoryRequestId.make(command.request_id),
          );
          if (isStale(latest, current)) return { outcome: "stale", reopened: [] } satisfies Applied;
        }
        const verdict: SteeringClassifierVerdict = {
          classification: latest.classification,
          confidence: latest.confidence,
          affectedStepIds: decodeStepIdsJson(latest.affected_step_ids_json),
          constraints: decodeStringsJson(latest.constraints_json),
        };
        // A pending verdict may predate the current policy, including after a freeze or restart.
        const saved: Judged = {
          verdict,
          cause: latest.cause,
          runtimeVersion: latest.runtime_version,
          answeredModel: latest.answered_model,
        };
        const reviewed: Judged =
          latest.cause === "model" &&
          latest.classification === "immaterial" &&
          (yield* changesSinceSeen(command, latest.evaluated_revision)) === null
            ? {
                ...saved,
                verdict: AMBIGUOUS,
                cause: "error",
                refusal: "incomplete_revision_history",
              }
            : reviewModelVerdict(command, saved);
        if (reviewed.cause !== latest.cause) {
          yield* record(command, reviewed, latest.evaluated_revision, latest.attempt);
          return yield* applyVerdict(command, reviewed.verdict);
        }
        if (verdict.classification === "material") {
          const [earlier] = yield* sql<{ readonly command_id: string }>`
            SELECT c.command_id FROM factory_steering_commands c
            WHERE c.request_id = ${command.request_id} AND c.receipt_order < ${command.receipt_order}
              AND EXISTS (
                SELECT 1 FROM factory_steering_holds h
                WHERE h.command_id = c.command_id AND h.state = 'held' AND h.classification = 'pending'
              )
            LIMIT 1
          `;
          if (earlier !== undefined) {
            return {
              outcome: outcome("material", { queuedBehindEarlier: true }),
              reopened: [],
            } satisfies Applied;
          }
        }
        if (verdict.classification !== "ambiguous" && !(yield* control.admitsNewWork)) {
          return yield* holdFrozen(command, verdict.classification);
        }
        return yield* applyVerdict(command, verdict);
      }),
    );

  // Applies every stored verdict for the request in receipt order. Returns this command's result
  // and the other commands that need classifying again. Another command's failure is logged; it
  // stays pending and retries later.
  const drain = Effect.fn("SteeringClassification.drain")(function* (
    requestId: string,
    commandId: CommandId,
    now: Attestation,
  ) {
    const rows = yield* sql<{ readonly command_id: string }>`
      SELECT c.command_id FROM factory_steering_commands c
      WHERE c.request_id = ${requestId}
        AND EXISTS (
          SELECT 1 FROM factory_steering_classifications k WHERE k.command_id = c.command_id
        )
        AND EXISTS (
          SELECT 1 FROM factory_steering_holds h
          WHERE h.command_id = c.command_id AND h.state = 'held' AND h.classification = 'pending'
        )
      ORDER BY c.receipt_order
    `;
    let mine: Applied["outcome"];
    const again = new Set<string>();
    for (const row of rows) {
      const applied =
        row.command_id === commandId
          ? yield* applyIfReady(row.command_id, now)
          : yield* applyIfReady(row.command_id, now).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("factory.steering.classification-failed", {
                  commandId: row.command_id,
                  cause,
                }).pipe(Effect.as(NOTHING)),
              ),
            );
      for (const id of applied.reopened) again.add(id);
      if (row.command_id === commandId) mine = applied.outcome;
      else if (applied.outcome === "stale") again.add(row.command_id);
    }
    again.delete(commandId);
    return { mine, again: [...again] };
  });

  const classify: SteeringClassification["Service"]["classify"] = Effect.fn(
    "SteeringClassification.classify",
  )(function* (commandId) {
    yield* Effect.annotateCurrentSpan({ commandId });
    const run = Effect.gen(function* () {
      const [command] = yield* selectCommand(commandId);
      if (command === undefined) return yield* new SteeringCommandNotFound({ commandId });
      if ((yield* pendingHolds(commandId)).length === 0) return yield* settledOutcome(commandId);
      const current = yield* coordinator.currentIntentRevision(
        FactoryRequestId.make(command.request_id),
      );
      // Read once, outside any transaction: it runs `claude --version`.
      const now = yield* model.attestation;
      const [latest] = yield* latestClassification(commandId);
      if (latest === undefined || isStale(latest, current) || !isAttested(latest, now)) {
        // The model call runs outside any transaction so it never holds the write lock.
        yield* judgeAndRecord(command, current, now);
      }
      const { mine, again } = yield* drain(command.request_id, commandId, now);
      yield* Effect.forEach(again, (id) => start(CommandId.make(id)), { discard: true });
      // The revision moved while this verdict was judged: judge again against the new one.
      if (mine === "stale") return yield* classify(commandId);
      return mine ?? (yield* settledOutcome(commandId));
    });
    return yield* run.pipe(Effect.catchTags({ SqlError: storeError(commandId) }));
  });

  const start: SteeringClassification["Service"]["start"] = (commandId) =>
    classify(commandId).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.steering.classification-failed", { commandId, cause }),
      ),
      FiberSet.run(fibers),
      Effect.asVoid,
    );

  const classifyPending: SteeringClassification["Service"]["classifyPending"] = Effect.gen(
    function* () {
      const rows = yield* sql<{ readonly command_id: string }>`
        SELECT DISTINCT command_id FROM factory_steering_holds
        WHERE state = 'held' AND classification = 'pending'
      `.pipe(Effect.catchTags({ SqlError: storeError(CommandId.make("pending")) }));
      // One that fails stays pending, its publication held, and the next pass tries it again; it
      // must not keep the rest unclassified, nor stop startup recovery from routing.
      let classified = 0;
      for (const row of rows) {
        const commandId = CommandId.make(row.command_id);
        classified += yield* classify(commandId).pipe(
          Effect.as(1),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("factory.steering.classification-failed", {
                commandId,
                cause,
              }).pipe(Effect.as(0)),
          ),
        );
      }
      return classified;
    },
  ).pipe(Effect.withSpan("SteeringClassification.classifyPending"));

  return SteeringClassification.of({ classify, start, classifyPending });
});

export const layer = Layer.effect(SteeringClassification, makeWith());
