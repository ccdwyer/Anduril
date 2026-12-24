import type { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { FactoryAttemptId } from "@t3tools/contracts/factory";
import type { SteeringDeliveryLevel } from "@t3tools/contracts/factorySteering";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import { forkParked } from "../../serverActivation.ts";
import { factorySteerDelivery } from "./SteeringMessageIds.ts";
import { SteeringRouting, type SteeringLateReason } from "./SteeringRouting.ts";

interface SteerUpdate {
  readonly driver: ProviderDriverKind;
  readonly messageId: MessageId;
  readonly status: "pending" | "completed" | "cancelled";
  readonly nativeReceipt?: true | undefined;
}

/**
 * The ingestor reports native receipts after validating the committed steer and its recipient. Stock (no factory) does nothing; a
 * failure here never fails ingestion.
 */
export class FactorySteerSignals extends Context.Reference<{
  readonly steerUpdated: (update: SteerUpdate) => Effect.Effect<void>;
}>("t3/factory/steering/FactorySteerSignals", {
  defaultValue: () => ({ steerUpdated: () => Effect.void }),
}) {}

interface ObservedHandOff {
  readonly providerTurnId: string;
  readonly commandId: CommandId;
  readonly deliveryId: string;
}

/** A native receipt, or what the Claude observer saw after the turn ended (Fable Q8). */
export type SteerObservation =
  | (ObservedHandOff & { readonly kind: "receipt"; readonly level: SteeringDeliveryLevel })
  | (ObservedHandOff & { readonly kind: "late"; readonly reason: SteeringLateReason });

/**
 * When it was seen, before the agent's reply to it: the hand-off reached the agent then, however
 * late the acknowledger writes it (Q4: the Applied window opens at that time).
 */
type Observed = SteerObservation & { readonly observedAtMs: number };

/**
 * The ingestor sits under routing's own dependencies, so it only records a receipt; the
 * acknowledger hands it to routing. One store: provide this same layer to every user.
 */
class SteerReceipts extends Context.Service<
  SteerReceipts,
  {
    // Kept until the acknowledger has handed them over, so a turn end can apply them first.
    readonly pending: Ref.Ref<ReadonlyArray<Observed>>;
    readonly wake: Queue.Queue<void>;
  }
>()("t3/factory/steering/SteeringSignals/SteerReceipts") {}

export const layerReceipts = Layer.effect(
  SteerReceipts,
  Effect.all({
    pending: Ref.make<ReadonlyArray<Observed>>([]),
    wake: Queue.unbounded<void>(),
  }),
);

/**
 * A-2: only a native receipt proves it. Codex sets it when it records the userMessage with our
 * client id; its failed-steer completion carries none, so stays Pending. Claude is never handed a
 * factory steer until its prompts bind to a turn (Sol S11); its level waits for that work.
 */
const levelFor = (driver: string) =>
  driver === "codex"
    ? ("recorded" as const)
    : driver === "claudeAgent"
      ? ("accepted" as const)
      : null;

export const layer = Layer.effect(
  FactorySteerSignals,
  Effect.gen(function* () {
    const receipts = yield* SteerReceipts;
    return {
      steerUpdated: Effect.fn("FactorySteerSignals.steerUpdated")(function* (update) {
        if (update.status !== "completed" || update.nativeReceipt !== true) return;
        const delivery = factorySteerDelivery(update.messageId);
        const level = levelFor(update.driver);
        if (delivery === null || level === null) return;
        yield* record(receipts, { ...delivery, kind: "receipt", level });
      }),
    };
  }),
);

const record = Effect.fn("SteeringSignals.record")(function* (
  receipts: SteerReceipts["Service"],
  observation: SteerObservation,
) {
  const observedAtMs = yield* Clock.currentTimeMillis;
  // Replays wake a failed hand-off without moving its first observed time or queuing a second copy.
  yield* Ref.update(receipts.pending, (pending) =>
    observation.kind === "receipt" &&
    pending.some(
      (entry) =>
        entry.kind === "receipt" &&
        entry.level === observation.level &&
        entry.providerTurnId === observation.providerTurnId &&
        entry.deliveryId === observation.deliveryId &&
        entry.commandId === observation.commandId,
    )
      ? pending
      : [...pending, { ...observation, observedAtMs }],
  );
  yield* Queue.offer(receipts.wake, undefined);
});

/** For the Claude observer, which sits in the provider layers beside the ingestor. */
export const makeObserve = Effect.gen(function* () {
  const receipts = yield* SteerReceipts;
  return (observation: SteerObservation) => record(receipts, observation);
});

type ClosingTurn = {
  readonly attemptId: FactoryAttemptId;
  readonly turnEpoch: number;
};

const handTo = (
  routing: SteeringRouting["Service"],
  observation: Observed,
  closingTurn?: ClosingTurn,
) =>
  observation.kind === "receipt"
    ? routing.acknowledge({
        commandId: observation.commandId,
        deliveryId: observation.deliveryId,
        level: observation.level,
        observedAtMs: observation.observedAtMs,
        ...(closingTurn === undefined ? {} : { closingTurn }),
      })
    : routing.observeLate({
        commandId: observation.commandId,
        deliveryId: observation.deliveryId,
        reason: observation.reason,
      });

/**
 * Hands the receipts for one provider turn to routing; a repeat changes nothing. That turn's end
 * calls this first, so a receipt seen before the end counts for it. The worker owns the rest.
 */
export const pendingAcknowledger = Effect.gen(function* () {
  const receipts = yield* SteerReceipts;
  const routing = yield* SteeringRouting;
  return Effect.fn("SteeringSignals.acknowledgePending")(function* (
    providerTurnId: string,
    closingTurn?: ClosingTurn,
  ) {
    for (const receipt of yield* Ref.get(receipts.pending)) {
      if (receipt.providerTurnId === providerTurnId) {
        yield* handTo(routing, receipt, closingTurn);
      }
    }
  });
});

/** A receipt lost to a crash before this runs leaves the steer Pending, so its turn end blocks it. */
export const startAcknowledger = Effect.gen(function* () {
  const receipts = yield* SteerReceipts;
  const routing = yield* SteeringRouting;
  // A receipt whose write failed stays pending for the next wake or the turn end to retry.
  const handOver = Effect.gen(function* () {
    const handed: Array<Observed> = [];
    for (const receipt of yield* Ref.get(receipts.pending)) {
      yield* handTo(routing, receipt).pipe(
        Effect.andThen(Effect.sync(() => handed.push(receipt))),
        Effect.catchCause((cause) =>
          Effect.logWarning("factory.steering.acknowledge-failed", { ...receipt, cause }),
        ),
      );
    }
    yield* Ref.update(receipts.pending, (pending) =>
      pending.filter((receipt) => !handed.includes(receipt)),
    );
  });
  yield* forkParked(Effect.forever(Queue.take(receipts.wake).pipe(Effect.andThen(handOver))));
});

export const layerAcknowledger = Layer.effectDiscard(startAcknowledger);
