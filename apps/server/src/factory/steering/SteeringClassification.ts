import {
  CommandId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringHoldId,
  SteeringSend,
  SteeringClassifierVerdict,
  type SteeringSendKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as SteeringClassifierModel from "./SteeringClassifierModel.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

// Plan 3.5 leaves both values open; configurable defaults, not frozen targets. The timeout keeps
// a hung call inside the N6 budget (p95 ≤ 10 s from receipt to classified).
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
  ...fields,
});

type ClassifyError =
  | SteeringCommandNotFound
  | SteeringClassificationStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError;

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
    /** Classifies every command that still has a pending hold, as after a restart. */
    readonly classifyPending: Effect.Effect<number, ClassifyError>;
  }
>()("t3/factory/steering/SteeringClassification") {}

const decodeSendJson = Schema.decodeSync(Schema.fromJsonString(SteeringSend));
const verdictJson = Schema.fromJsonString(SteeringClassifierVerdict);
const encodeVerdictJson = Schema.encodeSync(verdictJson);
const decodeVerdictJson = Schema.decodeSync(verdictJson);
const encodeStepIdsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(FactoryStepId)));
const encodeStringsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const AMBIGUOUS: SteeringClassifierVerdict = {
  classification: "ambiguous",
  confidence: 0,
  affectedStepIds: [],
  constraints: [],
};

interface CommandRow {
  readonly receipt_order: number;
  readonly command_id: string;
  readonly request_id: string;
  readonly step_id: string;
  readonly target_attempt_id: string | null;
  readonly kind: SteeringSendKind;
  readonly payload_json: string;
  readonly expected_intent_revision: number;
  readonly verdict_json: string | null;
}

interface HoldRow {
  readonly hold_id: string;
  readonly classification: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const model = yield* SteeringClassifierModel.SteeringClassifierModel;
  const appendEvent = yield* makeAppendSteeringEvent;
  const fibers = yield* FiberSet.make<void>();

  const storeError = (commandId: CommandId) => (cause: SqlError.SqlError) =>
    new SteeringClassificationStoreError({ commandId, cause });

  const verdictFor = Effect.fn("SteeringClassification.verdict")(function* (command: CommandRow) {
    const stepId = FactoryStepId.make(command.step_id);
    if (command.kind === "scope_change") {
      return {
        classification: "material",
        confidence: 1,
        affectedStepIds: [stepId],
        constraints: [],
      } satisfies SteeringClassifierVerdict;
    }
    const verdict = yield* Effect.suspend(() =>
      model.classify({
        requestId: FactoryRequestId.make(command.request_id),
        stepId,
        kind: command.kind,
        content: decodeSendJson(command.payload_json).content,
      }),
    ).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(SteeringClassifierVerdict)),
      Effect.timeout(CLASSIFIER_TIMEOUT),
      // An error, a defect, an invalid verdict or a timeout holds; it never releases.
      Effect.catchCause(() => Effect.succeed(AMBIGUOUS)),
    );
    return verdict.classification !== "ambiguous" && verdict.confidence < MIN_CONFIDENCE
      ? AMBIGUOUS
      : verdict;
  });

  const pendingHolds = (commandId: CommandId) => sql<HoldRow>`
    SELECT hold_id, classification FROM factory_steering_holds
    WHERE command_id = ${commandId} AND classification = 'pending'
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
      SET state = ${state}, classification = ${classification}, classified_at = ${now}
      WHERE command_id = ${commandId} AND classification = 'pending'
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
      return outcome("ambiguous");
    }

    if (verdict.classification === "immaterial") {
      yield* setPending("released", "immaterial");
      yield* released("immaterial", null);
      return outcome("immaterial");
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
      yield* sql`
        UPDATE factory_steering_commands
        SET delivery_state = 'needs_confirmation', current_intent_revision = ${current}
        WHERE command_id = ${commandId}
          AND delivery_state NOT IN ('undeliverable', 'withdrawn', 'applied', 'verified')
      `;
      yield* appendEvent({
        ...event,
        payload: {
          type: "steer.needs_confirmation",
          commandId,
          deliveryState: "needs_confirmation",
          currentIntentRevision: current,
        },
      });
      return outcome("material", { staleRevision: true });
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
    return outcome("material", { intentRevision: advanced });
  });

  const selectCommand = (commandId: string) => sql<CommandRow>`
    SELECT receipt_order, command_id, request_id, step_id, target_attempt_id, kind, payload_json,
           expected_intent_revision, verdict_json
    FROM factory_steering_commands WHERE command_id = ${commandId}
  `;

  // One transaction per command, so a failure leaves earlier commits in place. A material
  // verdict waits while any earlier receipt is still pending, so the revision follows receipt
  // order; other verdicts apply at once.
  const applyIfReady = (commandId: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [command] = yield* selectCommand(commandId);
        if (command === undefined || command.verdict_json === null) return undefined;
        if ((yield* pendingHolds(CommandId.make(commandId))).length === 0) return undefined;
        const verdict = decodeVerdictJson(command.verdict_json);
        if (verdict.classification === "material") {
          const [earlier] = yield* sql<{ readonly command_id: string }>`
            SELECT c.command_id FROM factory_steering_commands c
            WHERE c.request_id = ${command.request_id} AND c.receipt_order < ${command.receipt_order}
              AND EXISTS (
                SELECT 1 FROM factory_steering_holds h
                WHERE h.command_id = c.command_id AND h.classification = 'pending'
              )
            LIMIT 1
          `;
          if (earlier !== undefined) return outcome("material", { queuedBehindEarlier: true });
        }
        return yield* applyVerdict(command, verdict);
      }),
    );

  // Applies every stored verdict for the request in receipt order and returns this command's
  // outcome. Another command's failure is logged; it stays pending and retries later.
  const drain = Effect.fn("SteeringClassification.drain")(function* (
    requestId: string,
    commandId: CommandId,
  ) {
    const rows = yield* sql<{ readonly command_id: string }>`
      SELECT c.command_id FROM factory_steering_commands c
      WHERE c.request_id = ${requestId} AND c.verdict_json IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM factory_steering_holds h
          WHERE h.command_id = c.command_id AND h.classification = 'pending'
        )
      ORDER BY c.receipt_order
    `;
    let mine: ClassificationOutcome | undefined;
    for (const row of rows) {
      if (row.command_id === commandId) {
        mine = yield* applyIfReady(row.command_id);
      } else {
        yield* applyIfReady(row.command_id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("factory.steering.classification-failed", {
              commandId: row.command_id,
              cause,
            }),
          ),
        );
      }
    }
    return mine;
  });

  const classify: SteeringClassification["Service"]["classify"] = Effect.fn(
    "SteeringClassification.classify",
  )(function* (commandId) {
    yield* Effect.annotateCurrentSpan({ commandId });
    const run = Effect.gen(function* () {
      const [command] = yield* selectCommand(commandId);
      if (command === undefined) return yield* new SteeringCommandNotFound({ commandId });
      if ((yield* pendingHolds(commandId)).length === 0) return yield* settledOutcome(commandId);
      if (command.verdict_json === null) {
        // The model call runs outside any transaction so it never holds the write lock.
        const verdict = yield* verdictFor(command);
        yield* sql`
          UPDATE factory_steering_commands SET verdict_json = ${encodeVerdictJson(verdict)}
          WHERE command_id = ${commandId} AND verdict_json IS NULL
        `;
      }
      return (yield* drain(command.request_id, commandId)) ?? (yield* settledOutcome(commandId));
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
        SELECT DISTINCT command_id FROM factory_steering_holds WHERE classification = 'pending'
      `.pipe(Effect.catchTags({ SqlError: storeError(CommandId.make("pending")) }));
      yield* Effect.forEach(rows, (row) => classify(CommandId.make(row.command_id)), {
        discard: true,
      });
      return rows.length;
    },
  ).pipe(Effect.withSpan("SteeringClassification.classifyPending"));

  return SteeringClassification.of({ classify, start, classifyPending });
});

export const layer = Layer.effect(SteeringClassification, make);
