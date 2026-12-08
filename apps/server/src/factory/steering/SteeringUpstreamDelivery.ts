import {
  CommandId,
  RunId,
  ThreadId,
  type FactoryAttemptId,
  type MessageId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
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
  driver: string | null,
  claudeProven = false,
): SteeringDeliveryCapabilities | null => {
  const capabilities = driver === null ? undefined : CAPABILITIES[driver];
  if (capabilities === undefined) return null;
  return driver === "claudeAgent" ? { ...capabilities, sameTurn: claudeProven } : capabilities;
};

export interface UpstreamSteerTarget {
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

/** What the adapter needs from upstream; the layer below provides the real one. */
export interface UpstreamSteerPort {
  readonly target: (
    attemptId: FactoryAttemptId,
  ) => Effect.Effect<UpstreamSteerTarget | null, SteeringDeliveryError>;
  readonly driverOf: (
    target: UpstreamSteerTarget,
  ) => Effect.Effect<string | null, SteeringDeliveryError>;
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
    readonly providerTurnId: string;
    readonly deliveryId: string;
    readonly content: string;
  }) => Effect.Effect<"steered" | "refused", SteeringDeliveryError>;
  /**
   * One new run on the target's thread, queued behind any unended run, with the target run's
   * model, naming the runs already waiting or running there when it was queued. `refused` when
   * upstream would not take it. Repeating `messageId` replays the first.
   */
  readonly continueAfter: (input: {
    readonly target: UpstreamSteerTarget;
    readonly messageId: MessageId;
    readonly text: string;
  }) => Effect.Effect<
    { readonly runId: RunId; readonly queuedAheadRunIds: ReadonlyArray<RunId> } | "refused",
    SteeringDeliveryError
  >;
  /** Whether that run on the target's thread has ended (or is gone). */
  readonly runEnded: (input: {
    readonly target: UpstreamSteerTarget;
    readonly runId: RunId;
  }) => Effect.Effect<boolean, SteeringDeliveryError>;
  /** Read only: whether upstream committed the command a message id was sent as. */
  readonly commandReceived: (
    messageId: MessageId,
  ) => Effect.Effect<SteeringContinuationHeld, SteeringDeliveryError>;
}

export const make = (port: UpstreamSteerPort): SteeringDeliveryAdapter["Service"] => ({
  capabilities: Effect.fn("SteeringUpstreamDelivery.capabilities")(function* ({ attemptId }) {
    const target = yield* port.target(attemptId);
    if (target === null) return null;
    return capabilitiesOf(yield* port.driverOf(target), yield* port.claudeProven(target));
  }),
  // Pending until the provider's own receipt reaches FactorySteerSignals.
  deliver: Effect.fn("SteeringUpstreamDelivery.deliver")(function* (input) {
    if (input.turnEpoch === null) return { _tag: "Refused" } as const;
    const target = yield* port.target(input.attemptId);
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
      providerTurnId,
      deliveryId: input.deliveryId,
      content: input.content,
    });
    return result === "steered" ? ({ _tag: "Pending" } as const) : ({ _tag: "Refused" } as const);
  }),
  continueTurn: Effect.fn("SteeringUpstreamDelivery.continueTurn")(function* (input) {
    const target = yield* port.target(input.attemptId);
    if (target === null || input.deliveries.length === 0) return { _tag: "Refused" } as const;
    if (capabilitiesOf(yield* port.driverOf(target))?.nextTurn !== true) {
      return { _tag: "Refused" } as const;
    }
    const sent = yield* port.continueAfter({
      target,
      messageId: factoryContinuationMessageId(input),
      text: continuationText(input.deliveries.map((delivery) => delivery.content)),
    });
    return sent === "refused" ? ({ _tag: "Refused" } as const) : { _tag: "Dispatched", ...sent };
  }),
  continuationEnded: Effect.fn("SteeringUpstreamDelivery.continuationEnded")(function* (input) {
    const target = yield* port.target(input.attemptId);
    return target === null ? true : yield* port.runEnded({ target, runId: input.runId });
  }),
  continuationSent: (input) => port.commandReceived(factoryContinuationMessageId(input)),
});

const STEP_PREFIX = "step:";

/** The real upstream port; the composer reads targets and drivers through it too. */
export const makePort = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const instances = yield* ProviderInstanceRegistry;
  // Absent (a CLI or test layer without the runner), no Claude session counts as proven.
  const sessions = yield* Effect.serviceOption(ClaudeSteerObserver.ClaudeSteerSessions);
  // Absent, upstream cannot say whether it holds a continuation, so a replay waits.
  const receipts = yield* Effect.serviceOption(CommandReceiptStore.CommandReceiptStoreV2);
  const fail = (operation: string) => (cause: unknown) =>
    new SteeringDeliveryError({ operation, cause });

  return {
    // LP's mapping: the attempt names its upstream run, its step is `step:<threadId>`.
    target: (attemptId) =>
      sql<{ readonly run_id: string; readonly step_id: string }>`
          SELECT run_id, step_id FROM factory_attempts WHERE attempt_id = ${attemptId}
        `.pipe(
        Effect.map(([row]) =>
          row === undefined || !row.step_id.startsWith(STEP_PREFIX)
            ? null
            : {
                threadId: ThreadId.make(row.step_id.slice(STEP_PREFIX.length)),
                runId: RunId.make(row.run_id),
              },
        ),
        Effect.mapError(fail("target")),
      ),
    driverOf: (target) =>
      threads.getThreadRecords(target.threadId, ["runs"]).pipe(
        Effect.flatMap((records) => {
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
    providerTurnOf: (attemptId, turnEpoch) =>
      sql<{ readonly native_turn_ref: string }>`
          SELECT native_turn_ref FROM factory_turns
          WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
        `.pipe(
        Effect.map(([row]) => row?.native_turn_ref ?? null),
        Effect.mapError(fail("providerTurnOf")),
      ),
    steer: Effect.fn("SteeringUpstreamDelivery.steer")(
      function* ({ target, providerTurnId, deliveryId, content }) {
        const records = yield* threads.getThreadRecords(target.threadId, ["runs"]);
        const run = records.runs.find((candidate) => candidate.id === target.runId);
        if (run === undefined) return "refused" as const;
        const messageId = factorySteerMessageId({ providerTurnId, deliveryId });
        return yield* threads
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
            Effect.as("steered" as const),
            Effect.catchTags({
              // Sol R4-1: upstream can raise this after it accepted the steer (work after its
              // commit), so its own receipt says which it was. Absent stays Refused (known defect).
              OrchestratorDispatchError: () =>
                Option.isNone(receipts)
                  ? Effect.succeed("refused" as const)
                  : receipts.value
                      .getByCommandId(CommandId.make(messageId))
                      .pipe(
                        Effect.map((receipt) =>
                          Option.isSome(receipt) && receipt.value.status === "accepted"
                            ? ("steered" as const)
                            : ("refused" as const),
                        ),
                      ),
              OrchestratorCommandRejectedError: () => Effect.succeed("refused" as const),
              OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed("refused" as const),
              ThreadManagementProviderInstanceDisabledError: () =>
                Effect.succeed("refused" as const),
            }),
          );
      },
      Effect.mapError(fail("steer")),
    ),
    continueAfter: Effect.fn("SteeringUpstreamDelivery.continueAfter")(
      function* ({ target, messageId, text }) {
        const records = yield* threads.getThreadRecords(target.threadId, ["runs"]);
        const run = records.runs.find((candidate) => candidate.id === target.runId);
        if (run === undefined) return "refused" as const;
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
        return yield* threads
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
            Effect.map((result) => ({
              runId: result.run.id,
              queuedAheadRunIds: ahead(result.run.id, result.run.ordinal),
            })),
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
                threads
                  .getThreadRecords(target.threadId, ["runs", "messages"], {
                    messageIds: [messageId],
                  })
                  .pipe(
                    Effect.map((after) => {
                      const runId = after.messages.find(
                        (message) => message.id === messageId,
                      )?.runId;
                      const queued = after.runs.find((candidate) => candidate.id === runId);
                      return queued === undefined
                        ? ("refused" as const)
                        : { runId: queued.id, queuedAheadRunIds: ahead(queued.id, queued.ordinal) };
                    }),
                  ),
            }),
          );
      },
      Effect.mapError(fail("continueAfter")),
    ),
    runEnded: ({ target, runId }) =>
      threads.getThreadRecords(target.threadId, ["runs"]).pipe(
        Effect.map((records) => {
          const run = records.runs.find((candidate) => candidate.id === runId);
          return run === undefined || !UNENDED_RUN.has(run.status);
        }),
        Effect.mapError(fail("runEnded")),
      ),
    // Fable 23:40 UTC (R3-1): read only and never a send, so an archived thread still answers.
    commandReceived: Effect.fn("SteeringUpstreamDelivery.commandReceived")(
      function* (messageId: MessageId) {
        if (Option.isNone(receipts)) return yield* Effect.fail("no command receipt store");
        const receipt = yield* receipts.value.getByCommandId(CommandId.make(messageId));
        if (Option.isNone(receipt)) return { _tag: "Absent" } as const;
        if (receipt.value.status === "rejected") return { _tag: "Rejected" } as const;
        const records = yield* threads.getThreadRecords(
          receipt.value.threadId,
          ["runs", "messages"],
          { messageIds: [messageId] },
        );
        const runId = records.messages.find((message) => message.id === messageId)?.runId;
        const run = records.runs.find((candidate) => candidate.id === runId);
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
  } satisfies UpstreamSteerPort;
});

export const layer = Layer.effect(SteeringDeliveryAdapter, Effect.map(makePort, make));
