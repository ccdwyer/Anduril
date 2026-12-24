import type { CommandId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { requestPause } from "../collaboration/RequestSettled.ts";
import {
  buildsRefusal,
  STOCK_SEND_DEFERRED,
  STOCK_SEND_SETTLED,
  STOCK_SEND_STOPPED,
  takesTypedMessage,
} from "./chatTurns.ts";
import { CONTROLS_UNREADABLE, FACTORY_FROZEN, readControlMode } from "./FactoryDrainControl.ts";
import { begunByPerson, makeRequestOf, type ThreadRequest } from "./requestMembership.ts";
import { carriesHeader, HEADER_REFUSED } from "./SteeringDeliveredText.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";
import { makeHeldThreadOf } from "./SteeringStopHolds.ts";

// Orchestrator replays start the next queued run. ThreadLaunchService retries
// workspace preparation even when dispatch returned an existing receipt.
export const LAUNCH_ON_REPLAY: ReadonlySet<string> = new Set([
  "queue.resume",
  "queued-run.start",
  "prepared-run.retry",
]);

/**
 * Client commands that hand an agent new text: a message (a guest's pending message reaches the
 * agent only this way), an edited or started queued message, a queued message promoted to a
 * steer, or a retried launch. Stop, answers to the agent's own questions and queue cancels are
 * not among them.
 */
const STOCK_SENDS = new Set([
  "message.dispatch",
  "delegated_task.request",
  "queued-run.edit",
  "queued-message.promote-to-steer",
  ...LAUNCH_ON_REPLAY,
]);

/** Shown to the client as is; it points the PM to the factory composer. */
export const STOCK_SEND_REFUSED =
  "This thread belongs to a running factory request. Send corrections from the factory composer.";

/** Shown as is. An app sends here only where it shows no factory composer. */
export const AGENT_STILL_WORKING =
  "An agent is still working on this request, so your message was not sent. Send it again when the agent has finished.";

export { STOCK_SEND_STOPPED };

/** Shown as is: only the Factory may start another turn on a step's thread, as one it prices. */
export const FACTORY_STEP_ENDED =
  "This chat belongs to a Factory step that has ended, so your message was not sent. Continue on the Factory Board or in the request's chat.";

/** Shown to the client as is when the question closed before the answer arrived. */
export const ANSWER_TOO_LATE =
  "This answer came too late, so it was not sent. The builder had already stopped or moved on. Open the Factory board to check the build or start it again.";

const ALREADY_ANSWERED = "This question was already answered, so this answer was not sent.";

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

const threadIdOf = (command: ClientCommand): string | null => {
  if (command.type === "delegated_task.request")
    return "parentThreadId" in command && typeof command.parentThreadId === "string"
      ? command.parentThreadId
      : null;
  return "threadId" in command && typeof command.threadId === "string" ? command.threadId : null;
};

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

    const projectOf = (threadId: string) =>
      Effect.map(
        sql<{ readonly project_id: string | null }>`
          SELECT json_extract(payload_json, '$.projectId') AS project_id
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`,
        ([thread]) => thread?.project_id ?? "",
      );

    const answers = yield* Semaphore.make(1);
    // A send to a Factory request's thread starts an agent turn, so it waits for builds too.
    const buildsOff = Effect.fn("FactoryStockSendGate.buildsOff")(
      function* (command: ClientCommand, threadId: string) {
        // The client path stamps every message a person's, and a queued one is theirs to change or
        // start. A retry sends the run's own message, and a delegation is no message.
        const typed =
          command.type === "prepared-run.retry"
            ? "runId" in command && (yield* begunByPerson(threadId, String(command.runId)))
            : command.type !== "delegated_task.request";
        return yield* buildsRefusal(
          threadId,
          yield* projectOf(threadId),
          typed ? "person" : "server",
        );
      },
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const agentWorks = Effect.fn("FactoryStockSendGate.agentWorks")(
      function* (command: ClientCommand, threadId: string, request: ThreadRequest) {
        if (!request.running) return null;
        if (
          command.type !== "delegated_task.request" &&
          // A paused queue is no work: like an idle chat, it takes a message or Resume.
          ((!request.working && !request.factoryStep) ||
            (yield* takesTypedMessage(threadId, yield* projectOf(threadId))))
        )
          return null;
        return request.factoryStep ? STOCK_SEND_REFUSED : AGENT_STILL_WORKING;
      },
      Effect.provideService(SqlClient.SqlClient, sql),
    );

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
          const runtimeRequestId = String(command.requestId);
          const threadId = enabled ? threadIdOf(command) : null;
          // Only a builder's thread: every other chat keeps the stock answer. No ledger, no builder.
          const builder = yield* sql`
              SELECT 1 FROM factory_dispatch_outbox WHERE thread_id = ${threadId} LIMIT 1
            `.pipe(Effect.orElseSucceed(() => []));
          const [closed] = builder.length
            ? yield* sql<{ readonly status: string }>`
              SELECT status FROM orchestration_v2_projection_runtime_requests
              WHERE runtime_request_id = ${runtimeRequestId} AND thread_id = ${threadId}
                AND kind = 'user_input' AND status <> 'pending'
                AND NOT EXISTS (SELECT 1 FROM orchestration_v2_command_receipts
                  WHERE command_id = ${command.commandId})
            `
            : [];
          if (closed)
            return yield* refuse(closed.status === "resolved" ? ALREADY_ANSWERED : ANSWER_TOO_LATE);
          const running = yield* requestFor(command);
          if (running === null) return;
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
      // running or not; only the factory composer lifts it.
      const target = enabled ? threadIdOf(command) : null;
      if (target === null) return;
      const refusal = yield* Effect.gen(function* () {
        const held = yield* heldThreadOf(target);
        const request = held === null ? yield* requestOf(target) : null;
        const pause = request === null ? null : yield* requestPause(sql, request.requestId);
        const busy =
          request === null || pause !== null ? null : yield* agentWorks(command, target, request);
        const reason =
          held !== null
            ? STOCK_SEND_STOPPED
            : request?.factoryStep && !request.running
              ? FACTORY_STEP_ENDED
              : pause !== null
                ? pause === "settled"
                  ? STOCK_SEND_SETTLED
                  : STOCK_SEND_DEFERRED
                : busy !== null
                  ? busy
                  : request !== null && (yield* readControlMode(sql)) === "freeze"
                    ? FACTORY_FROZEN
                    : request !== null
                      ? yield* buildsOff(command, target)
                      : null;
        // Judged here, so the scan for messages that went past this gate must not list it.
        if (reason === null && request?.running && "messageId" in command)
          yield* sql`INSERT INTO factory_steering_unheld_seen (message_id)
            VALUES (${String(command.messageId)}) ON CONFLICT (message_id) DO NOTHING`;
        if (reason === null || LAUNCH_ON_REPLAY.has(command.type)) return reason;
        const replay = yield* sql`
          SELECT 1 FROM orchestration_v2_command_receipts
          WHERE command_id = ${command.commandId} AND thread_id = ${target}
            AND command_type = ${command.type} AND status = 'accepted'
        `;
        return replay.length > 0 ? null : reason;
      }).pipe(
        Effect.catchTags({
          SqlError: () => Effect.succeed(CONTROLS_UNREADABLE),
        }),
      );
      if (refusal !== null) return yield* refuse(refusal);
    });

    return FactoryStockSendGate.of({
      guard: (command, session) => (dispatch) =>
        command.type === "runtime-request.respond" && enabled
          ? answers.withPermits(1)(Effect.andThen(admit(command, session), dispatch))
          : Effect.andThen(admit(command, session), dispatch),
    });
  }),
);
