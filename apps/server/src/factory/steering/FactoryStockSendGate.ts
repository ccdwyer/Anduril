import { type CommandId, OrchestrationV2DispatchCommandError } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { makeRequestOf } from "./requestMembership.ts";
import { carriesHeader, HEADER_REFUSED } from "./SteeringDeliveredText.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";
import { makeHeldThreadOf } from "./SteeringStopHolds.ts";

/**
 * Client commands that hand an agent new text: a message (a guest's pending message reaches the
 * agent only this way), an edited or started queued message, a queued message promoted to a
 * steer, or a retried launch. Stop, answers to the agent's own questions and queue cancels are
 * not among them.
 */
const STOCK_SENDS = new Set([
  "message.dispatch",
  "queued-run.edit",
  "queued-run.start",
  "queued-message.promote-to-steer",
  "prepared-run.retry",
]);

/** Shown to the client as is; it points the PM to the factory composer. */
export const STOCK_SEND_REFUSED =
  "This thread belongs to a running factory request. Send corrections from the factory composer.";

/** Shown to the client as is while a person's Stop holds the thread's step (Fable 02:47 UTC). */
export const STOCK_SEND_STOPPED =
  "This step was stopped. Let it run again from the factory composer.";

interface ClientCommand {
  readonly type: string;
  readonly commandId: CommandId;
}

/**
 * Fable's composer ruling (2026-12-06 06:04 UTC, condition 1) and its client scope (15:29 UTC):
 * while a factory request has a running run, the server refuses a client's stock Send to any of
 * its threads, root included. It is called only from the client dispatch path, so nothing a
 * client sets can make a Send count as the server's own.
 */
export class FactoryStockSendGate extends Context.Service<
  FactoryStockSendGate,
  {
    /**
     * Runs a client's dispatch unless it is a stock Send into a running request. An answer to the
     * agent's question there is recorded (who answered, from which session, when, which request);
     * answers pass one at a time, so the record names the submission that took the receipt.
     */
    readonly guard: (
      command: ClientCommand,
      session: Pick<AuthenticatedSession, "scopes" | "subject" | "sessionId">,
    ) => <A, E, R>(
      dispatch: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OrchestrationV2DispatchCommandError, R>;
  }
>()("t3/factory/steering/FactoryStockSendGate") {}

const threadIdOf = (command: ClientCommand): string | null =>
  "threadId" in command && typeof command.threadId === "string" ? command.threadId : null;

export const layer = Layer.effect(
  FactoryStockSendGate,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const identity = yield* SteeringIdentity.SteeringIdentity;
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));

    const requestOf = yield* makeRequestOf;
    const heldThreadOf = yield* makeHeldThreadOf;

    const requestFor = Effect.fn("FactoryStockSendGate.requestFor")(function* (
      command: ClientCommand,
    ) {
      const threadId = threadIdOf(command);
      if (!enabled || threadId === null) return null;
      const request = yield* requestOf(threadId);
      return request?.running === true ? { threadId, requestId: request.requestId } : null;
    });

    const answers = yield* Semaphore.make(1);

    const admit = Effect.fn("FactoryStockSendGate.admit")(function* (
      command: ClientCommand,
      session: Pick<AuthenticatedSession, "scopes" | "subject" | "sessionId">,
    ) {
      const refuse = (message: string) =>
        new OrchestrationV2DispatchCommandError({
          commandId: command.commandId,
          commandType: command.type,
          message,
          detail: message,
        });
      // Fable, 17:50 UTC: only steering writes the header, on any thread of a factory request.
      if (enabled && carriesHeader(command)) {
        const threadId = threadIdOf(command);
        const request =
          threadId === null
            ? null
            : yield* requestOf(threadId).pipe(
                Effect.catchTags({ SqlError: () => Effect.succeed({ requestId: "" }) }),
              );
        if (request !== null) return yield* refuse(HEADER_REFUSED);
      }
      if (command.type === "runtime-request.respond" && "requestId" in command) {
        // Recorded before dispatch, so an accepted answer never lacks its record; its upstream
        // receipt says whether it was accepted. Until then the latest matching submission owns
        // the row; a command id reused for another question is refused.
        return yield* Effect.gen(function* () {
          const running = yield* requestFor(command);
          if (running === null) return;
          const runtimeRequestId = String(command.requestId);
          const [existing] = yield* sql<{
            readonly thread_id: string;
            readonly runtime_request_id: string;
          }>`
              SELECT thread_id, runtime_request_id FROM factory_steering_answers
              WHERE command_id = ${command.commandId}
            `;
          // Already accepted (a replay): it reaches the agent no more, and nothing is recorded.
          const accepted = yield* sql`
              SELECT 1 FROM orchestration_v2_command_receipts WHERE command_id = ${command.commandId}
            `;
          if (existing === undefined && accepted.length > 0) return;
          if (
            existing !== undefined &&
            (existing.thread_id !== running.threadId ||
              existing.runtime_request_id !== runtimeRequestId)
          ) {
            return yield* refuse("This command id already answered another question.");
          }
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
              INSERT INTO factory_steering_answers (
                command_id, request_id, thread_id, runtime_request_id, principal, session_id,
                session_subject, submitted_at
              ) VALUES (
                ${command.commandId}, ${running.requestId}, ${running.threadId},
                ${runtimeRequestId}, ${identity.actorOf(session)}, ${session.sessionId},
                ${session.subject}, ${now}
              )
              ON CONFLICT (command_id) DO UPDATE SET
                principal = excluded.principal, session_id = excluded.session_id,
                session_subject = excluded.session_subject, submitted_at = excluded.submitted_at
              WHERE NOT EXISTS (
                SELECT 1 FROM orchestration_v2_command_receipts r
                WHERE r.command_id = excluded.command_id
              )
            `;
        }).pipe(
          Effect.catchTags({
            SqlError: () => Effect.fail(refuse("The answer could not be recorded. Try again.")),
          }),
        );
      }
      if (!STOCK_SENDS.has(command.type)) return;
      // Fable 02:47 UTC (Q1): while a Stop holds the thread's step, no stock Send reaches it,
      // running or not; only the factory composer lifts it. A replay of an accepted command
      // starts no work, so upstream answers it as before.
      const stopped = enabled ? threadIdOf(command) : null;
      if (stopped !== null) {
        const held = yield* Effect.gen(function* () {
          if ((yield* heldThreadOf(stopped)) === null) return false;
          const replay = yield* sql`
            SELECT 1 FROM orchestration_v2_command_receipts WHERE command_id = ${command.commandId}
          `;
          return replay.length === 0;
        }).pipe(Effect.catchTags({ SqlError: () => Effect.succeed(true) }));
        if (held) return yield* refuse(STOCK_SEND_STOPPED);
      }
      const running = yield* requestFor(command).pipe(
        // Unreadable: refuse, since the factory composer still offers every action.
        Effect.catchTags({ SqlError: () => Effect.succeed({ threadId: "", requestId: "" }) }),
      );
      if (running === null) return;
      return yield* refuse(STOCK_SEND_REFUSED);
    });

    return FactoryStockSendGate.of({
      guard: (command, session) => (dispatch) =>
        command.type === "runtime-request.respond" && enabled
          ? answers.withPermits(1)(Effect.andThen(admit(command, session), dispatch))
          : Effect.andThen(admit(command, session), dispatch),
    });
  }),
);
