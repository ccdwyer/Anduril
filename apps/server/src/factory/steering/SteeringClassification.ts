import {
  CommandId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringHoldId,
  SteeringSend,
  type SteeringClassifierVerdict,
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
}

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
const encodeStepIdsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(FactoryStepId)));
const encodeStringsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const AMBIGUOUS: SteeringClassifierVerdict = {
  classification: "ambiguous",
  confidence: 0,
  affectedStepIds: [],
  constraints: [],
};

interface CommandRow {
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
    const verdict = yield* model
      .classify({
        requestId: FactoryRequestId.make(command.request_id),
        stepId,
        kind: command.kind,
        content: decodeSendJson(command.payload_json).content,
      })
      .pipe(
        Effect.timeout(CLASSIFIER_TIMEOUT),
        // An error, a defect or a timeout holds; it never releases.
        Effect.catchCause(() => Effect.succeed(AMBIGUOUS)),
      );
    return verdict.classification !== "ambiguous" && verdict.confidence < MIN_CONFIDENCE
      ? AMBIGUOUS
      : verdict;
  });

  const apply = (commandId: CommandId, command: CommandRow, verdict: SteeringClassifierVerdict) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const requestId = FactoryRequestId.make(command.request_id);
        const stepId = FactoryStepId.make(command.step_id);
        const pending = yield* sql<HoldRow>`
          SELECT hold_id, classification FROM factory_steering_holds
          WHERE command_id = ${commandId} AND classification = 'pending'
          ORDER BY hold_id
        `;
        if (pending.length === 0) {
          const [first] = yield* sql<HoldRow>`
            SELECT hold_id, classification FROM factory_steering_holds
            WHERE command_id = ${commandId} ORDER BY hold_id LIMIT 1
          `;
          const classification =
            first?.classification === "immaterial" || first?.classification === "material"
              ? first.classification
              : "ambiguous";
          return {
            classification,
            intentRevision: null,
            staleRevision: false,
            alreadyClassified: true,
          } satisfies ClassificationOutcome;
        }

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
              payload: {
                type: "hold.ambiguous",
                holdId: SteeringHoldId.make(hold.hold_id),
                commandId,
              },
            }),
          );
          return {
            classification: "ambiguous",
            intentRevision: null,
            staleRevision: false,
            alreadyClassified: false,
          } satisfies ClassificationOutcome;
        }

        if (verdict.classification === "immaterial") {
          yield* setPending("released", "immaterial");
          yield* released("immaterial", null);
          return {
            classification: "immaterial",
            intentRevision: null,
            staleRevision: false,
            alreadyClassified: false,
          } satisfies ClassificationOutcome;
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
          return {
            classification: "material",
            intentRevision: null,
            staleRevision: true,
            alreadyClassified: false,
          } satisfies ClassificationOutcome;
        }

        const affected = verdict.affectedStepIds.length > 0 ? verdict.affectedStepIds : [stepId];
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
        return {
          classification: "material",
          intentRevision: advanced,
          staleRevision: false,
          alreadyClassified: false,
        } satisfies ClassificationOutcome;
      }),
    );

  const classify: SteeringClassification["Service"]["classify"] = Effect.fn(
    "SteeringClassification.classify",
  )(function* (commandId) {
    yield* Effect.annotateCurrentSpan({ commandId });
    const [command] = yield* sql<CommandRow>`
      SELECT request_id, step_id, target_attempt_id, kind, payload_json, expected_intent_revision
      FROM factory_steering_commands WHERE command_id = ${commandId}
    `.pipe(Effect.catchTags({ SqlError: storeError(commandId) }));
    if (command === undefined) return yield* new SteeringCommandNotFound({ commandId });
    // The model call runs outside the transaction so it never holds the write lock.
    const verdict = yield* verdictFor(command);
    return yield* apply(commandId, command, verdict).pipe(
      Effect.catchTags({ SqlError: storeError(commandId) }),
    );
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
