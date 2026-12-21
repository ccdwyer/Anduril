import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { BUILDER_UNMETERED_TURN, isBuilderThread } from "../builder/BuilderSessions.ts";
import { requestPause } from "../collaboration/RequestSettled.ts";
import { buildsDecision, buildsOffMessage } from "../execution/BuildsSwitch.ts";
import { TEAM_REQUEST_WORKFLOW, WORKFLOW_TURN_ID } from "../../workflows/WorkflowAgents.ts";
import {
  CONTROLS_UNREADABLE,
  FACTORY_FROZEN,
  makeStartHold,
  readControlMode,
} from "./FactoryDrainControl.ts";
import {
  begunOutsideBuild,
  isPersonsOwn,
  workBegunOutsideBuild,
  makeRequestOf,
  partOfBuild,
} from "./requestMembership.ts";
import { makeHeldThreadOf } from "./SteeringStopHolds.ts";

/** Shown to the client as is once a project owner settled the request. */
export const STOCK_SEND_SETTLED =
  "This factory request was settled. A project owner can reopen it to continue.";

/** Shown to the client as is while the request is deferred. */
export const STOCK_SEND_DEFERRED =
  "This factory request is deferred. Send again once its time comes or someone resumes it.";

/** Shown to the client as is while a person's Stop holds the thread's step (Fable 02:47 UTC). */
export const STOCK_SEND_STOPPED =
  "This step was stopped. Let it run again from the factory composer.";

type Sender = Pick<TurnMessage, "createdBy" | "scheduledTaskId">;

/** Who asks for the turn. A scheduled task's message counts as an agent's. */
type TurnSender = "person" | "agent" | "server";

const senderOf = (message: Sender): TurnSender =>
  message.scheduledTaskId !== undefined || message.createdBy === "agent"
    ? "agent"
    : message.createdBy === "user"
      ? "person"
      : "server";

/** Whether a project we know has no owner. An unknown one may have one. */
const nobodyOwns = Effect.fn("Factory.nobodyOwns")(function* (projectId: string) {
  if (projectId === "") return false;
  const sql = yield* SqlClient.SqlClient;
  const owners = yield* sql`SELECT 1 FROM factory_project_memberships
    WHERE project_id = ${projectId} AND role = 'owner' LIMIT 1`;
  return owners.length === 0;
});

/**
 * Why builds being off holds back another turn of this chat. Where nobody owns the project nobody
 * can turn builds on, so there the switch holds back neither what a person typed in their own chat
 * nor an agent's message.
 */
export const buildsRefusal = Effect.fn("Factory.buildsRefusal")(function* (
  threadId: string,
  projectId: string,
  sender: TurnSender,
) {
  const sql = yield* SqlClient.SqlClient;
  const off = yield* buildsDecision(sql, projectId);
  if (off === null) return null;
  const mayPass = sender === "person" ? yield* isPersonsOwn(threadId) : sender !== "server";
  return mayPass && (yield* nobodyOwns(projectId)) ? null : buildsOffMessage(off);
});

/**
 * Whether a person's own chat takes a typed message while an agent works, as with Factory off, to
 * join the running turn or wait for it. That needs a project nobody owns: an owned one has the
 * factory composer for it.
 */
export const takesTypedMessage = Effect.fn("Factory.takesTypedMessage")(function* (
  threadId: string,
  projectId: string,
) {
  return (yield* isPersonsOwn(threadId)) && (yield* nobodyOwns(projectId));
});

/**
 * Why a linked computer may start no turn here, in a new chat or in one its workflow already has: a
 * workflow step meets the freeze, as one of this computer's own does. A Team task also meets a
 * drain, and builds off where somebody owns the project.
 */
export const makeLinkedStartHold = Effect.gen(function* () {
  const { factoryOn, reason, teamReason } = yield* makeStartHold;
  const sql = yield* SqlClient.SqlClient;
  // No chat of the task counts as a person's own, so there is none to name.
  const builds = (projectId: string): Effect.Effect<string | null> =>
    factoryOn
      ? buildsRefusal("", projectId, "agent").pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orElseSucceed(() => CONTROLS_UNREADABLE),
        )
      : Effect.succeed(null);
  const refusal = Effect.fn("Factory.linkedStartRefusal")(function* (
    workflow: string,
    projectId: string,
  ) {
    if (workflow !== TEAM_REQUEST_WORKFLOW) return yield* reason;
    return (yield* teamReason) ?? (yield* builds(projectId));
  });
  return { reason, teamReason, builds, refusal };
});

/** What a message meets in this chat: someone's Stop, a pause of its request, freeze or builds off. */
const chatPause = Effect.fn("Factory.chatPause")(function* (
  threadId: string,
  projectId: string,
  sender: TurnSender,
) {
  const sql = yield* SqlClient.SqlClient;
  if ((yield* (yield* makeHeldThreadOf)(threadId)) !== null) return STOCK_SEND_STOPPED;
  const request = yield* (yield* makeRequestOf)(threadId);
  if (request === null) return BUILDER_UNMETERED_TURN;
  const pause = yield* requestPause(sql, request.requestId);
  if (pause !== null) return pause === "settled" ? STOCK_SEND_SETTLED : STOCK_SEND_DEFERRED;
  if ((yield* readControlMode(sql)) === "freeze") return FACTORY_FROZEN;
  return yield* buildsRefusal(threadId, projectId, sender);
});

/**
 * Why a person's own chat may not take a turn Factory did not price: a restart continuation or
 * their late answer. No build may, and a chat meets what a typed message meets there. Asked
 * inside the command that starts the turn, so an earlier look never decides.
 */
export const chatTurnRefusal = Effect.fn("Factory.chatTurnRefusal")(function* (
  threadId: string,
  projectId: string,
  continuedRunId: string | undefined,
) {
  if (yield* partOfBuild(threadId)) return BUILDER_UNMETERED_TURN;
  // A build's agent can message a person's chat; that work must not go on without a price.
  if (continuedRunId !== undefined && !(yield* begunOutsideBuild(threadId, continuedRunId)))
    return BUILDER_UNMETERED_TURN;
  return yield* chatPause(threadId, projectId, "person");
});

/**
 * Whether a workflow run, here or on a linked computer, opened this chat or the one it is a
 * subagent of. A fork is no step, though it keeps the step's root.
 */
const inWorkflowStep = Effect.fn("Factory.inWorkflowStep")(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const steps = yield* sql`
    WITH RECURSIVE up (thread_id, payload_json) AS (
      SELECT thread_id, payload_json
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      UNION
      SELECT t.thread_id, t.payload_json
      FROM orchestration_v2_projection_threads t JOIN up
        ON t.thread_id = json_extract(up.payload_json, '$.lineage.parentThreadId')
      WHERE json_extract(up.payload_json, '$.lineage.relationshipToParent') = 'subagent'
    )
    SELECT 1 FROM up WHERE json_extract(payload_json, '$.workflowRun') IS NOT NULL LIMIT 1`;
  return steps.length > 0;
});

/**
 * Why a step's turn in a chat outside Factory, such as one a linked computer opened under a drain,
 * may not start or go on now. It was accepted before, so only a freeze holds it.
 */
export const stepFreezeRefusal = Effect.fn("Factory.stepFreezeRefusal")(function* (
  threadId: string,
) {
  if (!(yield* inWorkflowStep(threadId))) return null;
  return (yield* readControlMode(yield* SqlClient.SqlClient)) === "freeze" ? FACTORY_FROZEN : null;
});

/** A paused queue. After someone's Stop it has no reason, like the pause a Stop makes itself. */
type QueuePause = Pick<OrchestrationV2Run, "queueHeld" | "queueHeldReason">;

/**
 * How a message is paused now that it is next in the queue, or null if it may start. Sending it
 * was judged before a freeze, a deferral or an owner that came while it waited.
 */
export const waitingMessagePause = Effect.fn("Factory.waitingMessagePause")(function* (
  message: TurnMessage,
  projectId: string,
) {
  const refusal = (yield* isBuilderThread(message.threadId))
    ? yield* chatPause(message.threadId, projectId, senderOf(message))
    : BUILDER_UNMETERED_TURN;
  const pause = (queueHeldReason?: QueuePause["queueHeldReason"]): QueuePause => ({
    queueHeld: true,
    queueHeldReason,
  });
  switch (refusal) {
    case null:
      return null;
    // Outside a Factory request a freeze holds what nobody typed, and a workflow's step.
    case BUILDER_UNMETERED_TURN: {
      const frozen =
        senderOf(message) === "person"
          ? (yield* stepFreezeRefusal(message.threadId)) !== null
          : (yield* readControlMode(yield* SqlClient.SqlClient)) === "freeze";
      return frozen ? pause("frozen") : null;
    }
    case STOCK_SEND_STOPPED:
      return pause();
    case STOCK_SEND_SETTLED:
      return pause("settled");
    case STOCK_SEND_DEFERRED:
      return pause("deferred");
    case FACTORY_FROZEN:
      return pause("frozen");
    default:
      return pause("builds_off");
  }
});

/** Whether a person typed the message, so it passes one that waits for a freeze to end. */
export const typedByPerson = (message: Sender) => senderOf(message) === "person";

/**
 * How a message nobody typed waits instead of starting an idle chat, or null if it may start. The
 * rest is refused before it gets here (a Factory chat's other messages, and the workflow engine's,
 * which sends its own again) or goes on with a turn that had begun (a restart, a usage limit).
 */
export const idleMessagePause = Effect.fn("Factory.idleMessagePause")(function* (
  message: ServerMessage,
  projectId: string,
) {
  if (
    typedByPerson(message) ||
    fromWorkflowEngine(message) ||
    message.restartContinuationOfRunId !== undefined ||
    message.usageLimitContinuationOfRunId !== undefined ||
    message.idleCompaction !== undefined ||
    (finishedWorkOf(message) === null && (yield* isBuilderThread(message.threadId)))
  )
    return null;
  return yield* waitingMessagePause(message, projectId);
});

/** What a message held with its queue shows, also once the message that Factory paused is gone. */
export const inheritedPause = (runs: ReadonlyArray<OrchestrationV2Run>) => {
  const paused = runs.find((run) => run.status === "queued" && run.queueHeldReason !== undefined);
  return paused === undefined ? {} : { queueHeldReason: paused.queueHeldReason };
};

/** Why a waiting message may not join the running turn either. */
export const QUEUED_BY_FACTORY =
  "Factory holds new work in this chat, so the message stays queued.";

/** The pause when the look itself failed. */
export const UNCHECKED_PAUSE: QueuePause = { queueHeld: true, queueHeldReason: "unchecked" };

/** Kept in the chat, so it tells the past: the reason may be over when somebody reads it. */
const ENDED_BECAUSE = {
  stopped: "someone had stopped this step",
  settled: "its request was settled",
  deferred: "its request was deferred",
  frozen: "Factory was frozen",
  builds_off: "builds were off",
  unchecked: "Factory's settings couldn't be checked",
} satisfies Record<NonNullable<QueuePause["queueHeldReason"]> | "stopped", string>;

type RestartedMessageHold =
  | (QueuePause & { readonly ended?: undefined })
  | { readonly ended: string };

/**
 * What a restart does with an agent's or a schedule's message whose turn had not begun: null sends
 * it again, a pause keeps it until somebody presses Resume. A workflow step's turn ends instead, so
 * its run pauses where it was started; a message left here could be sent after that run is over.
 */
export const restartedMessageHold = Effect.fn("Factory.restartedMessageHold")(
  function* (
    { id, projectId }: Pick<OrchestrationV2AppThread, "id" | "projectId">,
    message: OrchestrationV2ConversationMessage,
  ): Effect.fn.Return<RestartedMessageHold | null, SqlError, SqlClient.SqlClient> {
    const { factoryOn } = yield* makeStartHold;
    // A running build goes on after a restart, and nobody could resume a queue in its chats.
    if (!factoryOn || (yield* (yield* makeRequestOf)(id))?.factoryStep) return null;
    const pause = yield* waitingMessagePause({ ...message, messageId: message.id }, projectId).pipe(
      Effect.orElseSucceed(() => UNCHECKED_PAUSE),
    );
    if (pause === null || !(yield* inWorkflowStep(id))) return pause;
    const why = ENDED_BECAUSE[pause.queueHeldReason ?? "stopped"];
    return { ended: `Not sent again after a restart, because ${why}.` };
  },
  Effect.orElseSucceed((): RestartedMessageHold => UNCHECKED_PAUSE),
);

/** The parts of a message that show who sent it. */
interface TurnMessage {
  readonly threadId: string;
  readonly messageId: string;
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
}

/** What else tells the server's own messages apart. */
interface ServerMessage extends TurnMessage {
  readonly commandId: string;
  readonly delegatedCompletion?: { readonly parentRunId: string } | undefined;
  readonly restartContinuationOfRunId?: string | undefined;
  readonly usageLimitContinuationOfRunId?: string | undefined;
  readonly idleCompaction?: unknown;
}

/** Names the send of a background command's result, which only its own chat's provider reports. */
export const backgroundResultCommandId = (messageId: string) =>
  CommandId.make(`provider-continuation:${messageId}`);

/**
 * The turn whose finished work this message reports, `null` in it when the provider does not say
 * which; or null for any other message.
 */
export const finishedWorkOf = (
  message: ServerMessage,
): { readonly runId: string | null } | null => {
  if (message.createdBy !== "agent") return null;
  if (message.delegatedCompletion !== undefined)
    return message.creationSource === "server"
      ? { runId: message.delegatedCompletion.parentRunId }
      : null;
  return (message.creationSource === "server" || message.creationSource === "provider") &&
    message.commandId === backgroundResultCommandId(message.messageId)
    ? { runId: null }
    : null;
};

/** The server stamps an app's message `user` and a tool's `agent`, whatever they send. */
const fromWorkflowEngine = (message: TurnMessage) =>
  message.createdBy === "system" &&
  message.creationSource === "server" &&
  message.messageId.startsWith(WORKFLOW_TURN_ID);

/**
 * Why a server's or a provider's message may not start an unpriced turn in a Factory chat. A
 * person's own chat hears of work it began itself, a helper's or a background command's; whether
 * that starts a turn now or waits is `idleMessagePause`'s to say. The rest is the engine's.
 */
export const serverTurnRefusal = Effect.fn("Factory.serverTurnRefusal")(function* (
  message: ServerMessage,
  projectId: string,
) {
  const work = finishedWorkOf(message);
  if (work === null) return yield* workflowTurnRefusal(message, projectId);
  return !(yield* partOfBuild(message.threadId)) &&
    (yield* workBegunOutsideBuild(message.threadId, work.runId))
    ? null
    : BUILDER_UNMETERED_TURN;
});

/**
 * Why the workflow engine may not send a further unpriced turn to a chat it opened itself: to ask
 * for a missing result, or for a later step. Its first turn there needs no price either, and each
 * step limits its own turns. A Team request is Factory's own work, so it stays priced.
 */
export const workflowTurnRefusal = Effect.fn("Factory.workflowTurnRefusal")(function* (
  message: TurnMessage,
  projectId: string,
) {
  if (!fromWorkflowEngine(message)) return BUILDER_UNMETERED_TURN;
  const sql = yield* SqlClient.SqlClient;
  const [chat] = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_threads t
    JOIN factory_thread_roles role ON role.thread_id = t.thread_id
    WHERE t.thread_id = ${message.threadId} AND role.creation_path = 'server/root'
      AND json_extract(t.payload_json, '$.lineage.workflowStep') IS 1
      AND json_extract(t.payload_json, '$.workflowRun.workflow') <> ${TEAM_REQUEST_WORKFLOW}
      AND NOT EXISTS (SELECT 1 FROM factory_thread_spawners s WHERE s.thread_id = t.thread_id)`;
  return chat === undefined
    ? BUILDER_UNMETERED_TURN
    : yield* chatPause(message.threadId, projectId, "server");
});

/** What a failed check answers. It refuses every turn, but some senders may send theirs again. */
export const uncheckedTurnRefusal = (message: ServerMessage) =>
  fromWorkflowEngine(message) || finishedWorkOf(message) !== null
    ? CONTROLS_UNREADABLE
    : BUILDER_UNMETERED_TURN;

/**
 * Whether a refused result will be refused every time: a chat's origin and its turns' never change.
 * Any other failure, such as a check that could not be read, may pass later.
 */
export const isLastingRefusal = (error: unknown) =>
  Predicate.isTagged(error, "OrchestratorCommandRejectedError") &&
  Predicate.hasProperty(error, "cause") &&
  error.cause === BUILDER_UNMETERED_TURN;

/**
 * A pause or a failed read ends, and the engine then sends the same turn again, so that refusal
 * must not be kept. One for a turn that is not allowed is.
 */
export const isPassingWorkflowRefusal = (message: TurnMessage, refusal: string) =>
  refusal !== BUILDER_UNMETERED_TURN && fromWorkflowEngine(message);
