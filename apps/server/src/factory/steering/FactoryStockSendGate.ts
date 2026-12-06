import { type CommandId, OrchestrationV2DispatchCommandError } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";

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

/** Upstream run states that mean the request is running, or about to: a queued run starts next. */
const ACTIVE_RUN_STATES = ["queued", "preparing", "starting", "running", "waiting"];

/** Shown to the client as is; it points the PM to the factory composer. */
export const STOCK_SEND_REFUSED =
  "This thread belongs to a running factory request. Send corrections from the factory composer.";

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

    /**
     * From upstream's projection, which commits with each command; never the factory's ingest.
     * The request: the lineage root (or a workflow step's whole run) and every subagent under it.
     * A fork or side chat keeps its source's root id but, as in factory placement, stands alone.
     */
    const runningRequestOf = Effect.fn("FactoryStockSendGate.runningRequestOf")(function* (
      threadId: string,
    ) {
      const [row] = yield* sql<{ readonly request_id: string; readonly running: number }>`
        WITH target AS (
          SELECT CASE
            WHEN json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
              THEN json_extract(payload_json, '$.lineage.rootThreadId')
            ELSE thread_id END AS root_thread_id
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        ),
        root AS (
          SELECT t.thread_id,
            CASE WHEN json_extract(t.payload_json, '$.lineage.workflowStep') = 1
              THEN json_extract(t.payload_json, '$.workflowRun.runId') END AS workflow_run_id
          FROM orchestration_v2_projection_threads t JOIN target
            ON t.thread_id = target.root_thread_id
        ),
        request_roots AS (
          SELECT thread_id FROM root
          UNION
          SELECT t.thread_id FROM orchestration_v2_projection_threads t JOIN root
            ON root.workflow_run_id IS NOT NULL
              AND json_extract(t.payload_json, '$.lineage.workflowStep') = 1
              AND json_extract(t.payload_json, '$.workflowRun.runId') = root.workflow_run_id
        ),
        request_threads AS (
          SELECT thread_id FROM request_roots
          UNION
          SELECT t.thread_id FROM orchestration_v2_projection_threads t
          WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            AND json_extract(t.payload_json, '$.lineage.rootThreadId') IN
              (SELECT thread_id FROM request_roots)
        )
        SELECT
          COALESCE('workflow:' || root.workflow_run_id, root.thread_id) AS request_id,
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs r
            WHERE r.thread_id IN (SELECT thread_id FROM request_threads)
              AND r.status IN ${sql.in(ACTIVE_RUN_STATES)}
          ) AS running
        FROM root
        -- A root the drain kept stock is no factory request.
        WHERE NOT EXISTS (
          SELECT 1 FROM factory_stock_threads s WHERE s.thread_id = root.thread_id
        )
      `;
      return row !== undefined && row.running === 1 ? row.request_id : null;
    });

    const requestFor = Effect.fn("FactoryStockSendGate.requestFor")(function* (
      command: ClientCommand,
    ) {
      const threadId = threadIdOf(command);
      if (!enabled || threadId === null) return null;
      const requestId = yield* runningRequestOf(threadId);
      return requestId === null ? null : { threadId, requestId };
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
