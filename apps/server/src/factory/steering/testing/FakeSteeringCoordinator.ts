import {
  FactoryIntentRevision,
  type FactoryAttemptId,
  type FactoryRequestId,
  type FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringEventPayload, type SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { StepTargetView } from "../conflictRules.ts";
import * as SteeringCoordinatorPort from "../SteeringCoordinatorPort.ts";

/** Mutable step views the test drives; revisions and events live in SQL so they roll back. */
export interface FakeCoordinatorState {
  step: StepTargetView;
  /** Views for particular steps; any other step sees `step`. */
  steps?: Record<string, StepTargetView>;
  /** The latest turn, open or ended; defaults to `turnEpoch` (open turn) or 1. */
  latestTurnEpoch?: number | null;
  owner?: SteeringAuthorId | null;
  otherOwner?: SteeringAuthorId;
  pm?: SteeringAuthorId | null;
  /** Defaults to an open turn with epoch 1; "fail" makes the lookup fail. */
  turnEpoch?: number | null | "fail";
  toolWait?: {
    waitId: string;
    waitClass: string;
    label: string;
    deadlineAtMs: number | null;
  } | null;
  /** Defaults to true. */
  fenceCurrent?: boolean;
  /** Runs, once, when routing next reads the step's target (inside its transaction). */
  onStepTarget?: Effect.Effect<void> | undefined;
  /** Requests with an active attempt; defaults to none. */
  active?: ReadonlyArray<{ requestId: FactoryRequestId; attemptId: FactoryAttemptId }>;
  /** B1-14: the attempt registered for each upstream run; defaults to none. */
  runAttempts?: Readonly<Record<string, FactoryAttemptId>>;
  /** Defaults to unknown (null). */
  attempt?: {
    requestId: FactoryRequestId;
    stepId: FactoryStepId;
    intentRevision: FactoryIntentRevision;
  } | null;
}

const encodePayload = Schema.encodeSync(Schema.fromJsonString(SteeringEventPayload));
const decodePayload = Schema.decodeSync(Schema.fromJsonString(SteeringEventPayload));

export const layer = (state: FakeCoordinatorState, initialRevision = 0) =>
  Layer.effect(
    SteeringCoordinatorPort.SteeringCoordinatorPort,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE IF NOT EXISTS fake_requests (
          request_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL
        )
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS fake_events (
          request_id TEXT NOT NULL, source_seq INTEGER NOT NULL, step_id TEXT, attempt_id TEXT,
          payload_json TEXT NOT NULL, hand_off_unknown INTEGER,
          UNIQUE (request_id, source_seq)
        )
      `;
      const fail = (operation: string) => (cause: unknown) =>
        new SteeringCoordinatorPort.SteeringCoordinatorError({ operation, cause });
      const revisionOf = (requestId: FactoryRequestId) =>
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO fake_requests (request_id, revision) VALUES (${requestId}, ${initialRevision})
            ON CONFLICT (request_id) DO NOTHING
          `;
          const [row] = yield* sql<{ readonly revision: number }>`
            SELECT revision FROM fake_requests WHERE request_id = ${requestId}
          `;
          return FactoryIntentRevision.make(row?.revision ?? 0);
        });
      return SteeringCoordinatorPort.SteeringCoordinatorPort.of({
        currentIntentRevision: (requestId) =>
          revisionOf(requestId).pipe(Effect.mapError(fail("currentIntentRevision"))),
        stepTarget: ({ stepId }) =>
          Effect.suspend(() => {
            const hook = state.onStepTarget;
            state.onStepTarget = undefined;
            return hook ?? Effect.void;
          }).pipe(Effect.andThen(Effect.sync(() => state.steps?.[stepId] ?? state.step))),
        projectOwner: () => Effect.sync(() => state.owner ?? null),
        isProjectOwner: (_, actor) =>
          Effect.sync(() => state.owner === actor || state.otherOwner === actor),
        requestPm: () => Effect.sync(() => state.pm ?? null),
        attemptOfRun: (runId) => Effect.sync(() => state.runAttempts?.[runId] ?? null),
        latestTurnEpoch: () =>
          Effect.sync(() =>
            state.latestTurnEpoch !== undefined
              ? state.latestTurnEpoch
              : state.turnEpoch === undefined || state.turnEpoch === "fail"
                ? 1
                : (state.turnEpoch as number | null),
          ),
        openTurnEpoch: () =>
          state.turnEpoch === "fail"
            ? Effect.fail(fail("openTurnEpoch")(undefined))
            : Effect.sync(() =>
                state.turnEpoch === undefined ? 1 : (state.turnEpoch as number | null),
              ),
        openToolWait: (_attemptId, waitId) =>
          Effect.sync(() =>
            state.toolWait != null && (waitId === undefined || state.toolWait.waitId === waitId)
              ? state.toolWait
              : null,
          ),
        attemptBinding: () => Effect.sync(() => state.attempt ?? null),
        fenceCurrent: () => Effect.sync(() => state.fenceCurrent ?? true),
        advanceIntentRevision: ({ requestId, expected, commandId }) =>
          Effect.gen(function* () {
            const current = yield* revisionOf(requestId).pipe(
              Effect.mapError(fail("advanceIntentRevision")),
            );
            if (current !== expected) {
              return yield* new SteeringCoordinatorPort.SteeringStaleRevision({ commandId });
            }
            yield* sql`
              UPDATE fake_requests SET revision = revision + 1 WHERE request_id = ${requestId}
            `.pipe(Effect.mapError(fail("advanceIntentRevision")));
            return FactoryIntentRevision.make(current + 1);
          }),
        activeRequests: () => Effect.sync(() => state.active ?? []),
        appendSteeringEvent: ({
          requestId,
          stepId,
          attemptId,
          sourceSeq,
          payload,
          handOffUnknown,
        }) =>
          sql`
            INSERT INTO fake_events (
              request_id, source_seq, step_id, attempt_id, payload_json, hand_off_unknown
            ) VALUES (
              ${requestId}, ${sourceSeq}, ${stepId}, ${attemptId}, ${encodePayload(payload)},
              ${handOffUnknown === true ? 1 : null}
            )
          `.pipe(Effect.asVoid, Effect.mapError(fail("appendSteeringEvent"))),
      });
    }),
  );

/** Event payloads in append order, for assertions. */
export const events = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly payload_json: string }>`
    SELECT payload_json FROM fake_events ORDER BY rowid
  `;
  return rows.map((row) => decodePayload(row.payload_json));
});

/** The event types appended with `handOffUnknown`, in append order. */
export const handOffUnknownEvents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly payload_json: string }>`
    SELECT payload_json FROM fake_events WHERE hand_off_unknown = 1 ORDER BY rowid
  `;
  return rows.map((row) => decodePayload(row.payload_json).type);
});

/** Event types with the attempt each was attributed to, in append order. */
export const eventAttempts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly payload_json: string; readonly attempt_id: string | null }>`
    SELECT payload_json, attempt_id FROM fake_events ORDER BY rowid
  `;
  return rows.map((row) => [decodePayload(row.payload_json).type, row.attempt_id] as const);
});

/** Event types with the step each was attributed to, in append order. */
export const eventSteps = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly payload_json: string; readonly step_id: string | null }>`
    SELECT payload_json, step_id FROM fake_events ORDER BY rowid
  `;
  return rows.map((row) => [decodePayload(row.payload_json).type, row.step_id] as const);
});
