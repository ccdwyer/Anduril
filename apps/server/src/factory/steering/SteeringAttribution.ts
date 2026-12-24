import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** The session behind the current steering write; server-made writes say "server". */
export class SteeringSessionSubject extends Context.Reference<string>(
  "t3/factory/steering/SteeringAttribution/SteeringSessionSubject",
  { defaultValue: () => "server" },
) {}

/**
 * Fable's identity ruling, condition 4: each committed transition records its principal and
 * session. Called inside the transition's own transaction, so neither exists without the other.
 */
export const recordTransition = Effect.fn("SteeringAttribution.recordTransition")(function* (
  sql: SqlClient.SqlClient,
  commandId: CommandId,
  action:
    | "send"
    | "confirm"
    | "withdraw"
    | "clarify"
    | "stop"
    | "stop_delivered"
    | "stop_failed"
    | "escalate"
    // A person lifted a Stop's hold without a Send (Fable 02:47 UTC).
    | "release_stop"
    // Q9: a change of the factory's control mode, keyed `control:<seq>` of its change row.
    | "set_control",
  principal: SteeringAuthorId,
) {
  const subject = yield* SteeringSessionSubject;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO factory_steering_actors (command_id, action, principal, session_subject, recorded_at)
    VALUES (${commandId}, ${action}, ${principal}, ${subject}, ${now})
  `;
});
