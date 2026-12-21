import { CommandId, FactoryRequestId, ProjectId } from "@t3tools/contracts";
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
import { requestPause } from "../collaboration/RequestSettled.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { BUILDER_UNMETERED_TURN, isBuilderThread } from "../builder/BuilderSessions.ts";
import { attemptRunOf, meteredRequestOf, reservedDispatch } from "../execution/DispatchIdentity.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { isExecutionStopped } from "../execution/ExecutionLedgerStore.ts";
import { CONTROLS_UNREADABLE, readControlMode } from "./FactoryDrainControl.ts";
import {
  buildsRefusal,
  finishedWorkOf,
  makeLinkedStartHold,
  serverTurnRefusal,
} from "./chatTurns.ts";
import { FACTORY_STEP_ENDED, LAUNCH_ON_REPLAY } from "./FactoryStockSendGate.ts";
import { makeIsDescendant, makeRequestOf, type ThreadRequest } from "./requestMembership.ts";
import { carriesHeader, HEADER_REFUSED } from "./SteeringDeliveredText.ts";
import { factoryContinuationAttemptOf, isFactorySteerMessage } from "./SteeringMessageIds.ts";
import { makeHeldThreadOf } from "./SteeringStopHolds.ts";

/** Commands that hand an agent new text, as for a client's stock Send, plus an answer to it. */
const AGENT_SENDS = new Set([
  "message.dispatch",
  "runtime-request.respond",
  "queued-run.edit",
  "queued-message.promote-to-steer",
  ...LAUNCH_ON_REPLAY,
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
  | "build_ended"
  | "schedule_running"
  | "request_settled"
  | "request_deferred";

const REFUSALS: Record<Refusal | "unrecorded", string> = {
  frozen:
    "The factory is frozen, so scheduled messages, agent sends and delegations in a factory request are refused until it lifts.",
  outside_request:
    "This thread belongs to a running factory request that this agent is not part of, so it cannot send to it.",
  not_descendant:
    "An agent in a running factory request may send only to its own subagents. Results reach the parent through the task's completion.",
  not_author:
    "An agent may change only queued messages it sent itself, never one a person or the server queued.",
  forged_header: HEADER_REFUSED,
  step_stopped:
    "A person stopped this step. Only a person can let it run again, from the factory composer.",
  build_ended: FACTORY_STEP_ENDED,
  schedule_running:
    "This thread belongs to a running factory request, so a scheduled task cannot send to it.",
  request_settled:
    "This factory request was settled, so scheduled messages, agent sends and delegations are refused until a project owner reopens it.",
  request_deferred:
    "This factory request is deferred, so scheduled messages, agent sends and delegations are refused until its time comes or someone resumes it.",
  unrecorded: "The send could not be recorded, so it was not sent. Try again.",
};

/** A refusal whose text depends on the control that holds, such as which Build switch is off. */
interface Held {
  readonly code: "builds_off" | "linked_start_held";
  readonly text: string;
}
const codeOf = (refusal: Refusal | Held) => (typeof refusal === "string" ? refusal : refusal.code);
const textOf = (refusal: Refusal | "unrecorded" | Held) =>
  typeof refusal === "string" ? REFUSALS[refusal] : refusal.text;

/** A restart continuation runs on the original turn's dispatch, so only the dollar cap bounds it. */
const CONTINUATION_OVER_BUDGET =
  "Factory did not continue this turn after the server restarted, because this request has reached its spending limit. A project owner can raise the limit, then start again.";
const CONTINUATION_SETTLED =
  "Factory did not continue this turn after the server restarted, because a project owner settled this request. Reopen it to continue.";
const CONTINUATION_DEFERRED =
  "Factory did not continue this turn after the server restarted, because this request is deferred. Start it again once the deferral ends.";

const BUILDER_UNMETERED = BUILDER_UNMETERED_TURN;

/** A correction carried to its own turn is charged with the corrected step's dispatch. */
const CARRIED_REFUSALS = {
  finished:
    "Factory did not start this correction as its own turn, because its step had already finished. Send it again for the step's next run.",
  over_budget:
    "Factory did not start this correction as its own turn, because this request has reached its spending limit. A project owner can raise the limit, then send it again.",
  settled:
    "Factory did not start this correction as its own turn, because a project owner settled this request. Reopen it to continue.",
  deferred:
    "Factory did not start this correction as its own turn, because this request is deferred. Send it again once the deferral ends.",
  unreadable:
    "Factory did not start this correction as its own turn, because it could not read the step's spending. Send it again.",
} as const;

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
    | "parentThreadId"
    | "creationSource"
    | "restartContinuationOfRunId",
): string | null => {
  const value: unknown = (command as unknown as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
};

/** Only for a `message.dispatch`, which has these fields. */
const asServerMessage = (command: DispatchedCommand) =>
  command as unknown as Parameters<typeof serverTurnRefusal>[0];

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
    const linkedStart = yield* makeLinkedStartHold;
    const budget = yield* BudgetEnforcementPort;

    const spentPast = (projectId: string, requestId: string) =>
      Effect.map(
        budget.getBudgetUsage({
          projectId: ProjectId.make(projectId),
          requestId: FactoryRequestId.make(requestId),
        }),
        ({ projectBudget, requestBudget }) =>
          [projectBudget, requestBudget].some(
            (usage) => usage !== null && usage.spentCostUsd >= usage.cap.maxCostUsd,
          ),
      );
    const projectOf = (threadId: string) =>
      Effect.map(
        sql<{ readonly project_id: string }>`
          SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        `,
        ([thread]) => thread?.project_id,
      );

    const continuationRefusal = Effect.fn("FactoryAgentSendGate.continuationRefusal")(function* (
      threadId: string,
      runId: string,
    ) {
      const projectId = yield* projectOf(threadId);
      if (projectId === undefined) return null;
      const metered = yield* meteredRequestOf(sql, projectId, threadId, runId);
      if (!metered) return null;
      if ((yield* heldThreadOf(threadId)) !== null) return REFUSALS.step_stopped;
      const [binding] = yield* sql<{
        status: string;
      }>`SELECT status FROM factory_execution_correlations
          WHERE request_id=${metered.requestId} AND project_id=${projectId}`;
      if (metered.settled || (binding && isExecutionStopped(binding.status)))
        return "Factory did not continue this turn because its build ended. Start a new build to try again.";
      return metered.requestId && (yield* spentPast(projectId, metered.requestId))
        ? CONTINUATION_OVER_BUDGET
        : null;
    });

    const pauseOn = Effect.fn("FactoryAgentSendGate.pauseOn")(function* (threadId: string) {
      const request = yield* requestOf(threadId);
      return request === null ? null : yield* requestPause(sql, request.requestId);
    });

    /** Builds off refuse another turn of an idle chat. A chat's first turn still runs. */
    const buildsOffFor = Effect.fn("FactoryAgentSendGate.buildsOffFor")(function* (
      threadId: string,
    ) {
      const begun = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} LIMIT 1`;
      if (begun.length === 0) return null;
      const projectId = (yield* projectOf(threadId)) ?? "";
      const buildsOff = yield* buildsRefusal(threadId, projectId, "agent").pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      return buildsOff === null ? null : { code: "builds_off" as const, text: buildsOff };
    });

    /**
     * A linked computer's workflow or Team task sends its later turns into the chat it already has
     * here. They meet what its first turn met, also in a chat that is no factory request, such as
     * one opened under a drain. An answer only lets a turn go on, so a drain leaves it alone.
     */
    const linkedHold = Effect.fn("FactoryAgentSendGate.linkedHold")(function* (
      command: DispatchedCommand,
      target: string,
      scope: McpInvocationContext.McpInvocationScope,
    ) {
      if (scope.client?.linked !== true || command.type === "queued-run.cancel") return null;
      const [chat] = yield* sql<{ readonly project_id: string; readonly workflow: string }>`
        SELECT project_id, json_extract(payload_json, '$.workflowRun.workflow') AS workflow
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${target} AND json_extract(payload_json, '$.workflowRun') IS NOT NULL`;
      if (chat === undefined) return null;
      const text = yield* command.type === "runtime-request.respond"
        ? linkedStart.reason
        : linkedStart.refusal(chat.workflow, chat.project_id);
      return text === null ? null : { code: "linked_start_held" as const, text };
    });

    const carriedRefusal = Effect.fn("FactoryAgentSendGate.carriedRefusal")(function* (
      threadId: string,
      attemptId: string,
    ) {
      const pause = yield* pauseOn(threadId);
      if (pause !== null) return CARRIED_REFUSALS[pause];
      const projectId = yield* projectOf(threadId);
      const corrected = yield* attemptRunOf(sql, attemptId);
      if (projectId === undefined || corrected === undefined) return null;
      const metered = yield* meteredRequestOf(sql, projectId, threadId, corrected);
      if (metered === undefined) return null;
      if (metered.settled) return CARRIED_REFUSALS.finished;
      return metered.requestId !== null && (yield* spentPast(projectId, metered.requestId))
        ? CARRIED_REFUSALS.over_budget
        : null;
    });

    // Builder containment R1: a background wake, a usage-limit resume or any other send the
    // provider or server makes on a builder thread names no reservation, so nothing prices it.
    const unmeteredBuilderTurn = Effect.fn("FactoryAgentSendGate.unmeteredBuilderTurn")(function* (
      command: DispatchedCommand,
    ) {
      const source = field(command, "creationSource");
      const threadId = field(command, "threadId");
      if (command.type !== "message.dispatch" || threadId === null) return null;
      // A send that names no source could be anything, so it is checked like a wake.
      if (source !== null && source !== "provider" && source !== "server") return null;
      const builder = yield* isBuilderThread(threadId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      if (!builder) return null;
      // A replay of an accepted dispatch starts nothing new; its turn is already bound.
      const replay = yield* sql`
        SELECT 1 FROM orchestration_v2_command_receipts WHERE command_id = ${command.commandId}
          AND thread_id = ${threadId} AND command_type = ${command.type} AND status = 'accepted'
      `;
      if (replay.length > 0) return null;
      const messageId = field(command, "messageId");
      // A correction steered into the step's open turn is charged with that turn's dispatch.
      const mode: unknown = (command as unknown as Record<string, unknown>).dispatchMode;
      if (
        messageId !== null &&
        isFactorySteerMessage(messageId) &&
        typeof mode === "object" &&
        mode !== null &&
        "type" in mode &&
        mode.type === "steer_active"
      )
        return null;
      const projectId = yield* projectOf(threadId);
      if (projectId === undefined || messageId === null) return BUILDER_UNMETERED;
      if ((yield* reservedDispatch(sql, projectId, messageId, threadId)) !== undefined) return null;
      return yield* serverTurnRefusal(asServerMessage(command), projectId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    });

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
      request: Pick<ThreadRequest, "running" | "factoryStep">,
    ) {
      const queued = QUEUE_CHANGES[command.type];
      if (command.type !== "queued-run.cancel" && request.factoryStep && !request.running) {
        return (yield* heldThreadOf(target)) === null
          ? ("build_ended" as const)
          : ("step_stopped" as const);
      }
      // A cancel starts no work, so freeze leaves it to the author check alone.
      if (command.type !== "queued-run.cancel" && (yield* readControlMode(sql)) === "freeze") {
        return "frozen" as const;
      }
      // Fable 02:47 UTC (Q1): a person's Stop holds its step against agents too; a cancel starts
      // no work.
      if (command.type !== "queued-run.cancel" && (yield* heldThreadOf(target)) !== null) {
        return "step_stopped" as const;
      }
      // Settle cancelled the request's work and a deferral holds it; any send but a cancel would
      // start it again.
      if (command.type !== "queued-run.cancel") {
        const pause = yield* pauseOn(target);
        if (pause !== null) return `request_${pause}` as const;
      }
      // Resume names no run whose authorship we can check. An agent can start its own item by ID.
      if (command.type === "queue.resume") return "not_author" as const;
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
      if (command.type === "queued-run.cancel") return null;
      if (!request.running) return yield* buildsOffFor(target);
      if (sender === target) return null;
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
      const replay = yield* sql`
        SELECT 1 FROM orchestration_v2_command_receipts WHERE command_id = ${command.commandId}
          AND thread_id = ${target} AND command_type = ${command.type} AND status = 'accepted'
      `;
      if (replay.length > 0 && !LAUNCH_ON_REPLAY.has(command.type)) return null;
      const request = yield* requestOf(target);
      if (request === null) {
        // Projection loss must not bypass a durable Stop on a mapped thread.
        return command.type !== "queued-run.cancel" && (yield* heldThreadOf(target)) !== null
          ? ("step_stopped" as const)
          : yield* linkedHold(command, target, scope);
      }
      const sender = scope.thread?.threadId ?? null;
      // Fable, 17:50 UTC: no agent text or answer may pass for a factory correction.
      const refusal = carriesHeader(command)
        ? ("forged_header" as const)
        : ((yield* decide(command, sender, target, request)) ??
          (yield* linkedHold(command, target, scope)));
      if (replay.length > 0) return refusal;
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
          ${refusal === null ? "allowed" : "refused"}, ${refusal && codeOf(refusal)}, ${subject.itemAuthor},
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
          AND thread_id = ${target} AND command_type = ${command.type} AND status = 'accepted'
      `;
      if (replay.length > 0) return null;
      const held = yield* heldThreadOf(target);
      const request = held === null ? yield* requestOf(target) : null;
      const pause = request === null ? null : yield* requestPause(sql, request.requestId);
      const reason =
        held !== null
          ? "step_stopped"
          : request?.factoryStep && !request.running
            ? "build_ended"
            : pause !== null
              ? (`request_${pause}` as const)
              : request?.running
                ? "request_running"
                : request !== null && (yield* readControlMode(sql)) === "freeze"
                  ? "frozen"
                  : request !== null
                    ? yield* buildsOffFor(target)
                    : null;
      if (reason === null) return null;
      const refusedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO factory_steering_schedule_refusals (
          command_id, scheduled_task_id, thread_id, reason, refused_at
        ) VALUES (${command.commandId}, ${scheduledTaskId}, ${target}, ${typeof reason === "string" ? reason : reason.code},
          ${refusedAt})
        ON CONFLICT (command_id) DO NOTHING
      `;
      return reason === "request_running" ? ("schedule_running" as const) : reason;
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
            cause: textOf(refusal),
          });
        }
        const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
        if (Option.isNone(scope)) {
          const carriedFor =
            command.type === "message.dispatch" && field(command, "creationSource") === "server"
              ? factoryContinuationAttemptOf(field(command, "messageId"))
              : null;
          const carriedOn = carriedFor === null ? null : field(command, "threadId");
          if (carriedFor !== null && carriedOn !== null) {
            const refusal = yield* carriedRefusal(carriedOn, carriedFor).pipe(
              Effect.orElseSucceed(() => CARRIED_REFUSALS.unreadable),
            );
            if (refusal === null) return yield* dispatch;
            return yield* new OrchestratorCommandRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              cause: refusal,
            });
          }
          const continued =
            command.type === "message.dispatch" && field(command, "creationSource") === "server"
              ? field(command, "restartContinuationOfRunId")
              : null;
          const continuedOn = continued === null ? null : field(command, "threadId");
          if (continued === null || continuedOn === null) {
            // A failed read refuses, like the gate's other checks.
            const unmetered = yield* unmeteredBuilderTurn(command).pipe(
              Effect.orElseSucceed(() =>
                finishedWorkOf(asServerMessage(command)) === null
                  ? BUILDER_UNMETERED
                  : CONTROLS_UNREADABLE,
              ),
            );
            if (unmetered === null) return yield* dispatch;
            return yield* new OrchestratorCommandRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              cause: unmetered,
            });
          }
          // A failed read refuses, like the gate's other checks.
          const refusal = yield* Effect.gen(function* () {
            const pause = yield* pauseOn(continuedOn);
            if (pause !== null) {
              return pause === "settled" ? CONTINUATION_SETTLED : CONTINUATION_DEFERRED;
            }
            return yield* continuationRefusal(continuedOn, continued);
          }).pipe(Effect.orElseSucceed(() => CONTINUATION_OVER_BUDGET));
          if (refusal === null) return yield* dispatch;
          return yield* new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            cause: refusal,
          });
        }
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
          // A delegation would start new work in a request that is settled or deferred. A failed
          // read refuses.
          const parentPause =
            parent === null
              ? null
              : yield* pauseOn(parent).pipe(
                  Effect.catchTags({ SqlError: () => Effect.succeed("settled" as const) }),
                );
          if (parentPause !== null) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              cause: REFUSALS[`request_${parentPause}`],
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
            cause: textOf(refusal),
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
).pipe(Layer.provide(BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer))));
