import { CommandId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { derive } from "@t3tools/provider-core/server/IdAllocator";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { OrchestratorCommandRejectedError } from "../../orchestration-v2/Orchestrator.ts";
import { readControlMode } from "./FactoryDrainControl.ts";
import { makeIsDescendant, makeRequestOf } from "./requestMembership.ts";
import { carriesHeader, HEADER_REFUSED } from "./SteeringDeliveredText.ts";
import { makeHeldThreadOf } from "./SteeringStopHolds.ts";

/** Commands that hand an agent new text, as for a client's stock Send, plus an answer to it. */
const AGENT_SENDS = new Set([
  "message.dispatch",
  "runtime-request.respond",
  "queued-run.edit",
  "queued-run.start",
  "queued-message.promote-to-steer",
  "prepared-run.retry",
]);

/** Commands that change a queued item; an agent may change only the ones it wrote (16:05 UTC). */
const QUEUE_CHANGES: Record<string, "runId" | "queuedRunId"> = {
  "queued-run.edit": "runId",
  "queued-run.start": "runId",
  "queued-run.cancel": "runId",
  "queued-message.promote-to-steer": "queuedRunId",
};

type Refusal =
  | "frozen"
  | "outside_request"
  | "not_descendant"
  | "not_author"
  | "forged_header"
  | "step_stopped"
  | "schedule_running";

const REFUSALS: Record<Refusal | "unrecorded", string> = {
  frozen:
    "The factory is frozen, so agent sends and delegations in a factory request are refused until it lifts.",
  outside_request:
    "This thread belongs to a running factory request that this agent is not part of, so it cannot send to it.",
  not_descendant:
    "An agent in a running factory request may send only to its own subagents. Results reach the parent through the task's completion.",
  not_author:
    "An agent may change only queued messages it sent itself, never one a person or the server queued.",
  forged_header: HEADER_REFUSED,
  step_stopped:
    "A person stopped this step. Only a person can let it run again, from the factory composer.",
  schedule_running:
    "This thread belongs to a running factory request, so a scheduled task cannot send to it.",
  unrecorded: "The send could not be recorded, so it was not sent. Try again.",
};

/** The id prefix upstream gives a delegation's first prompt. */
const DELEGATION_PROMPT = derive
  .delegatedTaskMessage({ commandId: CommandId.make("x") })
  .slice(0, -1);

interface DispatchedCommand {
  readonly type: string;
  readonly commandId: CommandId;
}

const field = (
  command: DispatchedCommand,
  key:
    | "threadId"
    | "messageId"
    | "runId"
    | "queuedRunId"
    | "createdBy"
    | "requestId"
    | "scheduledTaskId"
    | "parentThreadId",
): string | null => {
  const value: unknown = (command as unknown as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
};

export interface UnrecordedAgentMessage {
  readonly threadId: string;
  readonly messageId: string;
  readonly createdAt: string;
}

/**
 * Fable's agent-send rulings (Q10, 2026-12-06 15:29 and 16:05 UTC). In a running factory request
 * an agent may send only to its own subagents or itself, and other MCP callers are refused; freeze
 * refuses every agent send, and a queued item changes only by its agent author. All are recorded.
 */
export class FactoryAgentSendGate extends Context.Service<
  FactoryAgentSendGate,
  {
    /** Runs the dispatch unless an MCP caller may not send it; MCP calls only. */
    readonly guard: (
      command: DispatchedCommand,
    ) => <A, E, R>(
      dispatch: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OrchestratorCommandRejectedError, R>;
    /** Agent messages that landed in a factory request with no allowed send on record. */
    readonly unrecordedAgentMessages: Effect.Effect<
      ReadonlyArray<UnrecordedAgentMessage>,
      SqlError.SqlError
    >;
  }
>()("t3/factory/steering/FactoryAgentSendGate") {}

const passThrough: FactoryAgentSendGate["Service"] = {
  guard: () => (dispatch) => dispatch,
  unrecordedAgentMessages: Effect.succeed([]),
};

/** The gate when the runtime provides one, else one that passes everything. */
export const optional = Effect.map(
  Effect.serviceOption(FactoryAgentSendGate),
  Option.getOrElse(() => passThrough),
);

export const layer = Layer.effect(
  FactoryAgentSendGate,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    const requestOf = yield* makeRequestOf;
    const isDescendant = yield* makeIsDescendant;
    const heldThreadOf = yield* makeHeldThreadOf;

    const wroteQueuedItem = Effect.fn("FactoryAgentSendGate.wroteQueuedItem")(function* (
      target: string,
      runId: string | null,
      sender: string | null,
    ) {
      if (runId === null || sender === null) return false;
      const rows = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_runs r
        JOIN orchestration_v2_projection_messages m
          ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
        WHERE r.run_id = ${runId} AND r.thread_id = ${target}
          AND json_extract(m.payload_json, '$.createdBy') = 'agent'
          AND json_extract(m.payload_json, '$.senderThreadId') = ${sender}
      `;
      return rows.length > 0;
    });

    const decide = Effect.fn("FactoryAgentSendGate.decide")(function* (
      command: DispatchedCommand,
      sender: string | null,
      target: string,
      running: boolean,
    ) {
      const queued = QUEUE_CHANGES[command.type];
      // A cancel starts no work, so freeze leaves it to the author check alone.
      if (command.type !== "queued-run.cancel" && (yield* readControlMode(sql)) === "freeze") {
        return "frozen" as const;
      }
      // Fable 02:47 UTC (Q1): a person's Stop holds its step against agents too; a cancel starts
      // no work.
      if (command.type !== "queued-run.cancel" && (yield* heldThreadOf(target)) !== null) {
        return "step_stopped" as const;
      }
      // A cancel in one of the agent's own subagents' queues is control from above, like Stop.
      const cancelsBelow =
        command.type === "queued-run.cancel" &&
        sender !== null &&
        (yield* isDescendant(target, sender));
      if (
        queued !== undefined &&
        !cancelsBelow &&
        !(yield* wroteQueuedItem(target, field(command, queued), sender))
      ) {
        return "not_author" as const;
      }
      if (command.type === "queued-run.cancel" || !running || sender === target) return null;
      if (sender === null) return "outside_request" as const;
      if (yield* isDescendant(target, sender)) return null;
      const senderRequest = yield* requestOf(sender);
      const targetRequest = yield* requestOf(target);
      return senderRequest?.requestId === targetRequest?.requestId
        ? ("not_descendant" as const)
        : ("outside_request" as const);
    });

    /** The sender's working revision is the one its current attempt started under. */
    const revisions = Effect.fn("FactoryAgentSendGate.revisions")(function* (
      requestId: string,
      sender: string | null,
      target: string,
    ) {
      const [current] = yield* sql<{ readonly intent_revision: number }>`
        SELECT intent_revision FROM factory_requests WHERE request_id = ${requestId}
      `;
      const [senderAttempt] =
        sender === null
          ? []
          : yield* sql<{ readonly intent_revision: number | null }>`
              SELECT a.intent_revision FROM factory_threads t
              JOIN factory_attempts a
                ON a.request_id = t.request_id AND a.step_id = t.step_id AND a.active = 1
              WHERE t.thread_id = ${sender}
            `;
      const [targetThread] = yield* sql<{ readonly step_id: string }>`
        SELECT step_id FROM factory_threads WHERE thread_id = ${target}
      `;
      const currentRevision = current?.intent_revision ?? 0;
      const senderRevision = senderAttempt?.intent_revision ?? null;
      return {
        currentRevision,
        senderRevision,
        // Unknown counts as behind.
        stale: senderRevision === null || senderRevision < currentRevision,
        targetStepId: targetThread?.step_id ?? null,
      };
    });

    /**
     * The message a command sends or the queued message it changes, and that item's author. An
     * answer by message lands under upstream's `async-answer:` id, marked as a person's.
     */
    const subjectOf = Effect.fn("FactoryAgentSendGate.subjectOf")(function* (
      command: DispatchedCommand,
    ) {
      if (command.type === "runtime-request.respond") {
        const requestId = field(command, "requestId");
        return {
          messageId: requestId === null ? null : `async-answer:${requestId}`,
          itemAuthor: null,
          answerKind: "decision" in command ? "approval" : "question",
        };
      }
      const queued = QUEUE_CHANGES[command.type];
      const runId = queued === undefined ? null : field(command, queued);
      if (runId === null) {
        return { messageId: field(command, "messageId"), itemAuthor: null, answerKind: null };
      }
      const [run] = yield* sql<{
        readonly message_id: string | null;
        readonly created_by: string | null;
        readonly sender_thread_id: string | null;
      }>`
        SELECT json_extract(r.payload_json, '$.userMessageId') AS message_id,
          json_extract(m.payload_json, '$.createdBy') AS created_by,
          json_extract(m.payload_json, '$.senderThreadId') AS sender_thread_id
        FROM orchestration_v2_projection_runs r
        LEFT JOIN orchestration_v2_projection_messages m
          ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
        WHERE r.run_id = ${runId}
      `;
      return {
        messageId: run?.message_id ?? null,
        itemAuthor: run?.created_by === "agent" ? run.sender_thread_id : (run?.created_by ?? null),
        answerKind: null,
      };
    });

    const admit = Effect.fn("FactoryAgentSendGate.admit")(function* (
      command: DispatchedCommand,
      scope: McpInvocationContext.McpInvocationScope,
    ) {
      const target = field(command, "threadId");
      if (target === null) return null;
      // A replay starts no work; upstream answers it from the receipt.
      const replay = yield* sql`
        SELECT 1 FROM orchestration_v2_command_receipts WHERE command_id = ${command.commandId}
      `;
      if (replay.length > 0) return null;
      const request = yield* requestOf(target);
      if (request === null) return null;
      const sender = scope.thread?.threadId ?? null;
      // Fable, 17:50 UTC: no agent text or answer may pass for a factory correction.
      const refusal = carriesHeader(command)
        ? ("forged_header" as const)
        : yield* decide(command, sender, target, request.running);
      const revision = yield* revisions(request.requestId, sender, target);
      const subject = yield* subjectOf(command);
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO factory_steering_agent_sends (
          command_id, command_type, request_id, target_thread_id, target_step_id, message_id,
          sender_thread_id, outcome, refusal, item_author, answer_kind, sender_intent_revision,
          current_intent_revision, stale, recorded_at
        ) VALUES (
          ${command.commandId}, ${command.type}, ${request.requestId}, ${target},
          ${revision.targetStepId}, ${subject.messageId}, ${sender},
          ${refusal === null ? "allowed" : "refused"}, ${refusal}, ${subject.itemAuthor},
          ${subject.answerKind}, ${revision.senderRevision}, ${revision.currentRevision},
          ${revision.stale ? 1 : 0}, ${now}
        )
        ON CONFLICT (command_id) DO UPDATE SET
          command_type = excluded.command_type, request_id = excluded.request_id,
          target_thread_id = excluded.target_thread_id, target_step_id = excluded.target_step_id,
          message_id = excluded.message_id, sender_thread_id = excluded.sender_thread_id,
          outcome = excluded.outcome, refusal = excluded.refusal,
          item_author = excluded.item_author, answer_kind = excluded.answer_kind,
          sender_intent_revision = excluded.sender_intent_revision,
          current_intent_revision = excluded.current_intent_revision, stale = excluded.stale,
          recorded_at = excluded.recorded_at
      `;
      return refusal;
    });

    /** Any other agent command into a factory request, such as a task, may not carry one either. */
    const forgesHeader = Effect.fn("FactoryAgentSendGate.forgesHeader")(function* (
      command: DispatchedCommand,
    ) {
      // A delegation names its parent; the task runs in that parent's request.
      const target = field(command, "threadId") ?? field(command, "parentThreadId");
      if (!carriesHeader(command) || target === null) return false;
      const request = yield* requestOf(target).pipe(
        Effect.catchTags({ SqlError: () => Effect.succeed({ requestId: "" }) }),
      );
      return request !== null;
    });

    /**
     * Sol S2 (Fable 04:21 UTC): a schedule's prompt, sent with no session, may not reach a held step
     * or a running request; a replay of an accepted command passes. The refusal is recorded by
     * thread, for the sweep to show on its step once it has one (Sol H3). Run in one transaction (H2).
     */
    const scheduleRefusal = Effect.fn("FactoryAgentSendGate.scheduleRefusal")(function* (
      command: DispatchedCommand,
      scheduledTaskId: string,
    ) {
      const target = field(command, "threadId");
      if (target === null) return null;
      const replay = yield* sql`
        SELECT 1 FROM orchestration_v2_command_receipts WHERE command_id = ${command.commandId}
      `;
      if (replay.length > 0) return null;
      const reason =
        (yield* heldThreadOf(target)) !== null
          ? ("step_stopped" as const)
          : (yield* requestOf(target))?.running === true
            ? ("request_running" as const)
            : null;
      if (reason === null) return null;
      const refusedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO factory_steering_schedule_refusals (
          command_id, scheduled_task_id, thread_id, reason, refused_at
        ) VALUES (${command.commandId}, ${scheduledTaskId}, ${target}, ${reason}, ${refusedAt})
        ON CONFLICT (command_id) DO NOTHING
      `;
      return reason === "step_stopped" ? ("step_stopped" as const) : ("schedule_running" as const);
    });

    const guard: FactoryAgentSendGate["Service"]["guard"] = (command) => (dispatch) =>
      Effect.gen(function* () {
        if (!enabled) return yield* dispatch;
        const scheduledTaskId =
          command.type === "message.dispatch" ? field(command, "scheduledTaskId") : null;
        if (scheduledTaskId !== null) {
          const refusal = yield* sql
            .withTransaction(scheduleRefusal(command, scheduledTaskId))
            .pipe(Effect.catchTags({ SqlError: () => Effect.succeed("unrecorded" as const) }));
          if (refusal === null) return yield* dispatch;
          return yield* new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            cause: REFUSALS[refusal],
          });
        }
        const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
        if (Option.isNone(scope)) return yield* dispatch;
        // A message a person or the server wrote, or a schedule's prompt, is not an agent's send.
        const agentSend =
          (AGENT_SENDS.has(command.type) || command.type in QUEUE_CHANGES) &&
          !(
            command.type === "message.dispatch" &&
            (field(command, "createdBy") !== "agent" || field(command, "scheduledTaskId") !== null)
          );
        if (!agentSend) {
          // A delegation starts a run under its parent: refused while a Stop holds that step.
          const parent =
            command.type === "delegated_task.request" ? field(command, "parentThreadId") : null;
          const parentHeld =
            parent === null
              ? false
              : yield* heldThreadOf(parent).pipe(
                  Effect.map((held) => held !== null),
                  Effect.catchTags({ SqlError: () => Effect.succeed(true) }),
                );
          if (parentHeld) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              cause: REFUSALS.step_stopped,
            });
          }
          // Fable Q10 (16:05 UTC): freeze refuses a delegation from a factory request too; it
          // would start new work there. A failed read refuses.
          const parentFrozen =
            parent === null
              ? false
              : yield* Effect.gen(function* () {
                  if ((yield* readControlMode(sql)) !== "freeze") return false;
                  return (yield* requestOf(parent)) !== null;
                }).pipe(Effect.catchTags({ SqlError: () => Effect.succeed(true) }));
          if (parentFrozen) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              cause: REFUSALS.frozen,
            });
          }
          if (!(yield* forgesHeader(command))) return yield* dispatch;
          return yield* new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            cause: HEADER_REFUSED,
          });
        }
        const refusal = yield* admit(command, scope.value).pipe(
          Effect.catchTags({ SqlError: () => Effect.succeed("unrecorded" as const) }),
        );
        if (refusal !== null) {
          return yield* new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            cause: REFUSALS[refusal],
          });
        }
        return yield* dispatch;
      });

    const unrecordedAgentMessages = Effect.gen(function* () {
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly message_id: string;
        readonly created_at: string;
      }>`
        SELECT m.thread_id, m.message_id, m.created_at
        FROM orchestration_v2_projection_messages m
        WHERE m.role = 'user'
          AND json_extract(m.payload_json, '$.createdBy') = 'agent'
          AND json_extract(m.payload_json, '$.creationSource') = 'mcp'
          AND NOT EXISTS (
            SELECT 1 FROM factory_steering_agent_sends s
            WHERE s.message_id = m.message_id AND s.outcome = 'allowed'
          )
          -- A schedule's prompt keeps the agent author, but the gate does not count it a send.
          AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
          -- A delegation's first prompt is the task itself, not a send this rule covers.
          AND substr(m.message_id, 1, ${DELEGATION_PROMPT.length}) <> ${DELEGATION_PROMPT}
        ORDER BY m.created_at, m.message_id
      `;
      const unrecorded: Array<UnrecordedAgentMessage> = [];
      for (const row of rows) {
        const request = yield* requestOf(row.thread_id);
        if (request === null) continue;
        // t3_thread_launch gives its prompt the thread's own id (as CLI-started trials use it).
        // That prompt founds its own request, so it is no send into one (Sol L1: by id, never by
        // order). Into a subagent or a workflow step, which join a request, it still counts.
        if (row.message_id === row.thread_id && request.requestId === row.thread_id) continue;
        unrecorded.push({
          threadId: row.thread_id,
          messageId: row.message_id,
          createdAt: row.created_at,
        });
      }
      return unrecorded as ReadonlyArray<UnrecordedAgentMessage>;
    });

    return FactoryAgentSendGate.of({ guard, unrecordedAgentMessages });
  }),
);
