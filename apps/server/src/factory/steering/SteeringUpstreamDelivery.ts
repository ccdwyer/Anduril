import {
  CommandId,
  RunId,
  ThreadId,
  type MessageId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { buildsDecision } from "../execution/BuildsSwitch.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { requestPause } from "../collaboration/RequestSettled.ts";
import * as ClaudeSteerObserver from "./ClaudeSteerObserver.ts";
import {
  SteeringDeliveryAdapter,
  SteeringDeliveryError,
  type SteeringContinuationHeld,
  type SteeringDeliveryCapabilities,
} from "./SteeringDeliveryAdapter.ts";
import { continuationText } from "./SteeringDeliveredText.ts";
import { factoryContinuationMessageId, factorySteerMessageId } from "./SteeringMessageIds.ts";

/**
 * A-2, per harness. Claude steers go only to a session that echoes its prompts (Fable Q8). A next
 * turn is a new run in the same step, once the attempt has ended (B1-14, Fable 15:39 UTC); for
 * Claude, only with hand-offs its own queue does not hold (section 3).
 */
const CAPABILITIES: Readonly<Record<string, SteeringDeliveryCapabilities>> = {
  claudeAgent: { sameTurn: false, nextTurn: true, waitsForTools: true },
  codex: { sameTurn: true, nextTurn: true, waitsForTools: false },
};

/** Upstream runs that have not ended: a continuation queued behind one runs after it. */
const UNENDED_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** What routing believes a harness can take; null for a driver it never hands a steer. */
export const capabilitiesOf = (
  driver: string | null | undefined,
  claudeProven = false,
): SteeringDeliveryCapabilities | null => {
  const capabilities = driver == null ? undefined : CAPABILITIES[driver];
  if (capabilities === undefined) return null;
  return driver === "claudeAgent" ? { ...capabilities, sameTurn: claudeProven } : capabilities;
};

export interface UpstreamSteerTarget {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** Absent on legacy layers. A missing binding under project roles denies writes. */
  readonly projectId?: ProjectId | null;
  readonly requestId?: FactoryRequestId;
  readonly attemptId?: FactoryAttemptId;
}

/** What the adapter needs from upstream; the layer below provides the real one. */
export interface UpstreamSteerPort {
  readonly target: (
    attemptId: FactoryAttemptId,
    expected?: { readonly requestId: FactoryRequestId; readonly stepId: FactoryStepId },
  ) => Effect.Effect<UpstreamSteerTarget | null, SteeringDeliveryError>;
  /** An unknown driver is null. Closed or out-of-project threads are omitted entirely. */
  readonly driverOf: (
    target: UpstreamSteerTarget,
  ) => Effect.Effect<string | null | undefined, SteeringDeliveryError>;
  /** Whether the target's Claude session has echoed a prompt it sent anyway. */
  readonly claudeProven: (target: UpstreamSteerTarget) => Effect.Effect<boolean>;
  /** The provider turn a factory turn epoch is, so upstream joins that turn or none. */
  readonly providerTurnOf: (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
  ) => Effect.Effect<string | null, SteeringDeliveryError>;
  /** `refused` when upstream would not put the message into that turn as a steer. */
  readonly steer: (input: {
    readonly target: UpstreamSteerTarget;
    readonly commandId: CommandId;
    readonly providerTurnId: string;
    readonly deliveryId: string;
    readonly content: string;
  }) => Effect.Effect<"steered" | "refused" | "not_permitted", SteeringDeliveryError>;
  /**
   * One new run on the target's thread, queued behind any unended run, with the target run's
   * model, naming the runs already waiting or running there when it was queued. `refused` when
   * upstream would not take it. Repeating `messageId` replays the first.
   */
  readonly continueAfter: (input: {
    readonly target: UpstreamSteerTarget;
    readonly commandIds: ReadonlyArray<CommandId>;
    readonly messageId: MessageId;
    readonly text: string;
  }) => Effect.Effect<
    | { readonly runId: RunId; readonly queuedAheadRunIds: ReadonlyArray<RunId> }
    | "refused"
    | "builds_disabled",
    SteeringDeliveryError
  >;
  /** Whether a restart continuation of the target run has yet to end. */
  readonly restartContinues?: (
    target: UpstreamSteerTarget,
  ) => Effect.Effect<boolean, SteeringDeliveryError>;
  /** Whether that run on the target's thread has ended (or is gone). */
  readonly runEnded: (input: {
    readonly target: UpstreamSteerTarget;
    readonly runId: RunId;
  }) => Effect.Effect<boolean, SteeringDeliveryError>;
  /** Read only: whether the provider recorded that hand-off's steer in turn `turnEpoch`. */
  readonly steerRecorded?: (input: {
    readonly attemptId: FactoryAttemptId;
    readonly turnEpoch: number;
    readonly deliveryId: string;
  }) => Effect.Effect<boolean, SteeringDeliveryError>;
  /** Read only: whether upstream committed the command a message id was sent as. */
  readonly commandReceived: (
    messageId: MessageId,
    target: UpstreamSteerTarget,
    textSha256?: string,
  ) => Effect.Effect<SteeringContinuationHeld, SteeringDeliveryError>;
}

export const make = (port: UpstreamSteerPort): SteeringDeliveryAdapter["Service"] => ({
  ...(port.steerRecorded === undefined ? {} : { steerRecorded: port.steerRecorded }),
  capabilities: Effect.fn("SteeringUpstreamDelivery.capabilities")(function* (input) {
    const target = yield* port.target(input.attemptId, input);
    if (target === null) return null;
    return capabilitiesOf(yield* port.driverOf(target), yield* port.claudeProven(target));
  }),
  // Pending until the provider's own receipt reaches FactorySteerSignals.
  deliver: Effect.fn("SteeringUpstreamDelivery.deliver")(function* (input) {
    if (input.turnEpoch === null) return { _tag: "Refused" } as const;
    const target = yield* port.target(input.attemptId, input);
    if (target === null) return { _tag: "Refused" } as const;
    // Only a harness that binds a steer to its turn is ever handed one (Sol S11).
    const driver = yield* port.driverOf(target);
    if (capabilitiesOf(driver, yield* port.claudeProven(target))?.sameTurn !== true) {
      return { _tag: "Refused" } as const;
    }
    const providerTurnId = yield* port.providerTurnOf(input.attemptId, input.turnEpoch);
    if (providerTurnId === null) return { _tag: "Refused" } as const;
    const result = yield* port.steer({
      target,
      commandId: input.commandId,
      providerTurnId,
      deliveryId: input.deliveryId,
      content: input.content,
    });
    if (result === "not_permitted") return { _tag: "Refused", allowNextTurn: false } as const;
    return result === "steered" ? ({ _tag: "Pending" } as const) : ({ _tag: "Refused" } as const);
  }),
  continueTurn: Effect.fn("SteeringUpstreamDelivery.continueTurn")(function* (input) {
    const target = yield* port.target(input.attemptId, input);
    if (target === null || input.deliveries.length === 0) return { _tag: "Refused" } as const;
    if (capabilitiesOf(yield* port.driverOf(target))?.nextTurn !== true) {
      return { _tag: "Refused" } as const;
    }
    const sent = yield* port.continueAfter({
      target,
      commandIds: input.deliveries.map((delivery) => delivery.commandId),
      messageId: factoryContinuationMessageId(input),
      text: continuationText(input.deliveries.map((delivery) => delivery.content)),
    });
    if (sent === "builds_disabled") return { _tag: "Refused", reason: "builds_disabled" } as const;
    return sent === "refused" ? ({ _tag: "Refused" } as const) : { _tag: "Dispatched", ...sent };
  }),
  ...(port.restartContinues === undefined
    ? {}
    : {
        restartContinues: Effect.fn("SteeringUpstreamDelivery.restartContinues")(function* (input) {
          const target = yield* port.target(input.attemptId);
          return target !== null && (yield* port.restartContinues!(target));
        }),
      }),
  continuationEnded: Effect.fn("SteeringUpstreamDelivery.continuationEnded")(function* (input) {
    const target = yield* port.target(input.attemptId);
    return target !== null && (yield* port.runEnded({ target, runId: input.runId }));
  }),
  continuationSent: Effect.fn("SteeringUpstreamDelivery.continuationSent")(function* (input) {
    const target = yield* port.target(input.attemptId);
    if (target === null)
      return yield* new SteeringDeliveryError({ operation: "continuationTarget" });
    return yield* port.commandReceived(
      factoryContinuationMessageId(input),
      target,
      input.textSha256,
    );
  }),
});

// Only the continuation's own server message can identify its new run during recovery.
const continuationRun = (
  records: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  target: UpstreamSteerTarget,
  messageId: MessageId,
  textSha256?: string,
) => {
  const message = records.messages.find((candidate) => candidate.id === messageId);
  if (
    message?.role !== "user" ||
    message.createdBy !== "system" ||
    message.creationSource !== "server" ||
    message.threadId !== target.threadId ||
    (textSha256 !== undefined && sha256Hex(message.text) !== textSha256) ||
    message.runId === target.runId
  )
    return undefined;
  return records.runs.find(
    (run) =>
      run.id === message.runId &&
      run.threadId === target.threadId &&
      run.userMessageId === messageId,
  );
};

const STEP_PREFIX = "step:";

const canReceive = (
  target: UpstreamSteerTarget,
  thread: OrchestrationV2ThreadProjection["thread"],
) =>
  thread?.archivedAt == null &&
  thread?.deletedAt == null &&
  (target.projectId === undefined || thread?.projectId === target.projectId);

/** The real upstream port; the composer reads targets and drivers through it too. */
export const makePort = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const instances = yield* ProviderInstanceRegistry;
  const roles = yield* Effect.serviceOption(ProjectRolePort);
  // Absent (a CLI or test layer without the runner), no Claude session counts as proven.
  const sessions = yield* Effect.serviceOption(ClaudeSteerObserver.ClaudeSteerSessions);
  // Absent, upstream cannot say whether it holds a continuation, so a replay waits.
  const receipts = yield* Effect.serviceOption(CommandReceiptStore.CommandReceiptStoreV2);
  const fail = (operation: string) => (cause: unknown) =>
    new SteeringDeliveryError({ operation, cause });

  // A tool wait or freeze can outlive the sender's membership. A confirmed
  // correction proceeds under the principal who reviewed the changed intent.
  const canSend = Effect.fn("SteeringUpstreamDelivery.canSend")(function* (
    target: UpstreamSteerTarget,
    commandIds: ReadonlyArray<CommandId>,
  ) {
    // Settle cancelled the request's work and a deferral holds it: no steer, continuation, lift or
    // carry restarts it.
    if (target.requestId && (yield* requestPause(sql, target.requestId)) !== null) return false;
    if (Option.isNone(roles)) return true;
    if (!target.requestId || !target.attemptId) return false;
    const rows = yield* sql<{ actor: string }>`
      SELECT COALESCE(confirmed_by,author) AS actor FROM factory_steering_commands
      WHERE command_id IN ${sql.in(commandIds)} AND request_id=${target.requestId}
        AND step_id=${STEP_PREFIX + target.threadId} AND target_attempt_id=${target.attemptId}
    `;
    if (rows.length !== commandIds.length) return false;
    for (const actor of new Set(rows.map((row) => row.actor))) {
      if (
        !(yield* roles.value.canAccessRequest(
          SteeringAuthorId.make(actor),
          target.requestId,
          "steer",
        ))
      )
        return false;
    }
    return true;
  });

  const port: UpstreamSteerPort = {
    // LP's mapping: the attempt names its upstream run, its step is `step:<threadId>`.
    target: Effect.fn("SteeringUpstreamDelivery.target")(
      function* (attemptId, expected) {
        const [row] = yield* sql<{
          readonly run_id: string;
          readonly step_id: string;
          readonly request_id: string;
        }>`
        SELECT run_id, step_id, request_id FROM factory_attempts WHERE attempt_id = ${attemptId}
      `;
        if (
          row === undefined ||
          !row.step_id.startsWith(STEP_PREFIX) ||
          row.step_id === STEP_PREFIX ||
          (expected !== undefined &&
            (row.request_id !== expected.requestId || row.step_id !== expected.stepId))
        )
          return null;
        const target = {
          threadId: ThreadId.make(row.step_id.slice(STEP_PREFIX.length)),
          runId: RunId.make(row.run_id),
        };
        if (!expected || Option.isNone(roles)) return target;
        const project = yield* roles.value.getProjectForRequest(expected.requestId);
        return {
          ...target,
          projectId: Option.getOrNull(project),
          requestId: expected.requestId,
          attemptId,
        };
      },
      Effect.mapError(fail("target")),
    ),
    driverOf: (target) =>
      threads.getThreadRecords(target.threadId, ["runs"]).pipe(
        Effect.flatMap((records) => {
          if (!canReceive(target, records.thread)) return Effect.undefined;
          const run = records.runs.find((candidate) => candidate.id === target.runId);
          return run === undefined
            ? Effect.succeed(null)
            : instances
                .getInstance(run.providerInstanceId)
                .pipe(Effect.map((instance) => instance?.driverKind ?? null));
        }),
        Effect.mapError(fail("driverOf")),
      ),
    claudeProven: (target) =>
      Option.isNone(sessions)
        ? Effect.succeed(false)
        : ClaudeSteerObserver.sameTurnProven(target.threadId).pipe(
            Effect.provideService(ClaudeSteerObserver.ClaudeSteerSessions, sessions.value),
          ),
    // Only a native receipt completes a factory steer's message (the ingestor's steer.updated).
    steerRecorded: ({ attemptId, turnEpoch, deliveryId }) =>
      sql<{ readonly native_turn_ref: string | null }>`
        SELECT native_turn_ref FROM factory_turns
        WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
      `.pipe(
        Effect.flatMap(([turn]) => {
          if (!turn?.native_turn_ref) return Effect.succeed(false);
          const messageId = factorySteerMessageId({
            providerTurnId: turn.native_turn_ref,
            deliveryId,
          });
          return sql`
            SELECT 1 FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id = ${derive.userTurnItem({ messageId })}
              AND type = 'user_message' AND status = 'completed'
          `.pipe(Effect.map((rows) => rows.length > 0));
        }),
        Effect.mapError(fail("steerRecorded")),
      ),
    providerTurnOf: (attemptId, turnEpoch) =>
      sql<{ readonly native_turn_ref: string }>`
          SELECT t.native_turn_ref FROM factory_turns t
          JOIN factory_attempts a ON a.attempt_id = t.attempt_id
          WHERE t.attempt_id = ${attemptId} AND t.turn_epoch = ${turnEpoch}
            AND a.active = 1 AND a.turn_open = 1 AND a.turn_epoch = t.turn_epoch
        `.pipe(
        Effect.map(([row]) => row?.native_turn_ref ?? null),
        Effect.mapError(fail("providerTurnOf")),
      ),
    steer: Effect.fn("SteeringUpstreamDelivery.steer")(
      function* ({ target, commandId, providerTurnId, deliveryId, content }) {
        const records = yield* threads.getThreadRecords(target.threadId, ["runs"]);
        if (!canReceive(target, records.thread)) return "refused" as const;
        const run = records.runs.find((candidate) => candidate.id === target.runId);
        if (run === undefined) return "refused" as const;
        if (!(yield* canSend(target, [commandId]))) return "not_permitted" as const;
        const messageId = factorySteerMessageId({ providerTurnId, deliveryId });
        const outcome = yield* threads
          .dispatch({
            type: "message.dispatch",
            // The same id as the message, so a repeated hand-off replays its receipt.
            commandId: CommandId.make(messageId),
            threadId: target.threadId,
            messageId,
            text: content,
            attachments: [],
            // The run's own selection, so the picker (or its provider being off) cannot touch it.
            modelSelection: run.modelSelection,
            dispatchMode: { type: "steer_active", targetRunId: target.runId },
            deliveryIntent: "steer",
            createdBy: "user",
            creationSource: "server",
          })
          .pipe(
            Effect.map(({ replayed }) => (replayed ? ("readback" as const) : ("steered" as const))),
            Effect.catchTags({
              // Dispatch can fail after commit. A refusal enables automatic continuation,
              // so an unreadable or mismatched receipt must stay an adapter error.
              OrchestratorDispatchError: Effect.fn("SteeringUpstreamDelivery.recoverSteer")(
                function* (error) {
                  if (Option.isNone(receipts)) return yield* error;
                  const receipt = yield* receipts.value.getByCommandId(CommandId.make(messageId));
                  if (
                    Option.isNone(receipt) ||
                    receipt.value.commandId !== CommandId.make(messageId) ||
                    receipt.value.threadId !== target.threadId ||
                    receipt.value.commandType !== "message.dispatch"
                  )
                    return yield* error;
                  return receipt.value.status === "rejected"
                    ? ("refused" as const)
                    : ("readback" as const);
                },
              ),
              OrchestratorCommandRejectedError: () => Effect.succeed("refused" as const),
              OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed("refused" as const),
              ThreadManagementProviderInstanceDisabledError: () =>
                Effect.succeed("refused" as const),
            }),
          );
        if (outcome !== "readback") return outcome;
        const after = yield* threads.getThreadRecords(target.threadId, ["messages"], {
          messageIds: [messageId],
        });
        if (
          !after.messages.some(
            (message) =>
              message.id === messageId &&
              message.runId === target.runId &&
              message.threadId === target.threadId &&
              message.role === "user" &&
              message.createdBy === "user" &&
              message.creationSource === "server" &&
              message.text === content,
          )
        )
          return yield* Effect.fail("steer projection does not match dispatch");
        return "steered" as const;
      },
      Effect.mapError(fail("steer")),
    ),
    continueAfter: Effect.fn("SteeringUpstreamDelivery.continueAfter")(
      function* ({ target, commandIds, messageId, text }) {
        const records = yield* threads.getThreadRecords(target.threadId, ["runs"]);
        if (!canReceive(target, records.thread)) return "refused" as const;
        const run = records.runs.find((candidate) => candidate.id === target.runId);
        if (run === undefined) return "refused" as const;
        if (!(yield* canSend(target, commandIds))) return "refused" as const;
        // A continuation starts a new builder turn, so it waits for builds like any other. A
        // switch that couldn't be read is an error, which is asked again, not a final refusal.
        const off = yield* buildsDecision(sql, records.thread.projectId);
        if (off === "unchecked") return yield* Effect.fail("builds switch could not be read");
        if (off) return "builds_disabled" as const;
        // Change B: what waits or runs on the thread as it is queued, read before it is.
        const waiting = records.runs
          .filter((other) => other.id !== target.runId && UNENDED_RUN.has(other.status))
          .toSorted((left, right) => left.ordinal - right.ordinal);
        // Ahead of it: those still waiting or running before it in the thread's order. A replay
        // finds its own run, and any queued behind it since, already there.
        const ahead = (runId: RunId, ordinal: number) =>
          waiting
            .filter((other) => other.id !== runId && other.ordinal < ordinal)
            .map((other) => other.id);
        const after = yield* threads
          .sendToThread({
            projectId: records.thread.projectId,
            commandId: CommandId.make(messageId),
            threadId: target.threadId,
            messageId,
            text,
            attachments: [],
            modelSelection: run.modelSelection,
            mode: "queue",
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(
            Effect.flatMap(() =>
              threads.getThreadRecords(target.threadId, ["runs", "messages"], {
                messageIds: [messageId],
              }),
            ),
            Effect.catchTags({
              // Sol R4-1: a dispatch error is no refusal; it may leave no receipt, so routing
              // counts it and asks upstream again.
              OrchestratorCommandRejectedError: () => Effect.succeed("refused" as const),
              OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed("refused" as const),
              ThreadManagementProviderInstanceDisabledError: () =>
                Effect.succeed("refused" as const),
              ThreadManagementThreadArchivedError: () => Effect.succeed("refused" as const),
              // Queued, then cancelled before upstream read it back: the run still exists, so
              // the continuation records it and its end settles the hand-offs.
              ThreadManagementDurableRunProjectionError: () =>
                threads.getThreadRecords(target.threadId, ["runs", "messages"], {
                  messageIds: [messageId],
                }),
            }),
          );
        if (after === "refused") return after;
        const queued = continuationRun(after, target, messageId, sha256Hex(text));
        if (!queued) return yield* Effect.fail("continuation projection does not match dispatch");
        return { runId: queued.id, queuedAheadRunIds: ahead(queued.id, queued.ordinal) };
      },
      Effect.mapError(fail("continueAfter")),
    ),
    restartContinues: (target) =>
      threads.getThreadRecords(target.threadId, ["runs"]).pipe(
        Effect.map(({ runs }) =>
          runs.some(
            (run) => run.restartContinuationOfRunId === target.runId && UNENDED_RUN.has(run.status),
          ),
        ),
        Effect.mapError(fail("restartContinues")),
      ),
    runEnded: ({ target, runId }) =>
      threads.getThreadRecords(target.threadId, []).pipe(
        // A cancelled run can still owe a restart. Only confirmed completion allows rerouting.
        Effect.flatMap(({ thread }) =>
          threads.waitForThread({
            projectId: thread.projectId,
            threadId: target.threadId,
            runId,
            timeoutMs: 1,
          }),
        ),
        Effect.map(
          ({ run, timedOut }) => !timedOut && run !== null && !UNENDED_RUN.has(run.status),
        ),
        Effect.mapError(fail("runEnded")),
      ),
    // Fable 23:40 UTC (R3-1): read only and never a send, so an archived thread still answers.
    commandReceived: Effect.fn("SteeringUpstreamDelivery.commandReceived")(
      function* (messageId: MessageId, target: UpstreamSteerTarget, textSha256?: string) {
        if (Option.isNone(receipts)) return yield* Effect.fail("no command receipt store");
        const receipt = yield* receipts.value.getByCommandId(CommandId.make(messageId));
        if (Option.isNone(receipt)) return { _tag: "Absent" } as const;
        if (
          receipt.value.commandId !== CommandId.make(messageId) ||
          receipt.value.threadId !== target.threadId ||
          receipt.value.commandType !== "message.dispatch"
        )
          return yield* Effect.fail("continuation receipt does not match dispatch");
        if (receipt.value.status === "rejected") return { _tag: "Rejected" } as const;
        const records = yield* threads.getThreadRecords(
          receipt.value.threadId,
          ["runs", "messages"],
          { messageIds: [messageId] },
        );
        const run = continuationRun(records, target, messageId, textSha256);
        // Accepted, but its run cannot be named yet: routing asks again later.
        if (run === undefined) return yield* Effect.fail("accepted, its run not readable yet");
        return {
          _tag: "Held",
          runId: run.id,
          queuedAheadRunIds: records.runs
            .filter(
              (other) =>
                other.id !== run.id && UNENDED_RUN.has(other.status) && other.ordinal < run.ordinal,
            )
            .toSorted((left, right) => left.ordinal - right.ordinal)
            .map((other) => other.id),
        } as const;
      },
      Effect.mapError(fail("commandReceived")),
    ),
  };
  return port;
});

export const layer = Layer.effect(SteeringDeliveryAdapter, Effect.map(makePort, make));
