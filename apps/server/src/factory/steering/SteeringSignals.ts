import type {
  CommandId,
  MessageId,
  ProviderDriverKind,
  SteeringDeliveryLevel,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import { forkParked } from "../../serverActivation.ts";
import { factorySteerDelivery } from "./SteeringMessageIds.ts";
import { SteeringRouting } from "./SteeringRouting.ts";

interface SteerUpdate {
  readonly driver: ProviderDriverKind;
  readonly messageId: MessageId;
  readonly status: "pending" | "completed" | "cancelled";
  readonly nativeReceipt?: true | undefined;
}

/**
 * The provider event ingestor reports each steer update here. Stock (no factory) does nothing; a
 * failure here never fails ingestion.
 */
export class FactorySteerSignals extends Context.Reference<{
  readonly steerUpdated: (update: SteerUpdate) => Effect.Effect<void>;
}>("t3/factory/steering/FactorySteerSignals", {
  defaultValue: () => ({ steerUpdated: () => Effect.void }),
}) {}

interface ProvenReceipt {
  readonly providerTurnId: string;
  readonly commandId: CommandId;
  readonly deliveryId: string;
  readonly level: SteeringDeliveryLevel;
}

/**
 * The ingestor sits under routing's own dependencies, so it only records a receipt; the
 * acknowledger hands it to routing. One store: provide this same layer to every user.
 */
class SteerReceipts extends Context.Service<
  SteerReceipts,
  {
    // Kept until the acknowledger has handed them over, so a turn end can apply them first.
    readonly pending: Ref.Ref<ReadonlyArray<ProvenReceipt>>;
    readonly wake: Queue.Queue<void>;
  }
>()("t3/factory/steering/SteeringSignals/SteerReceipts") {}

export const layerReceipts = Layer.effect(
  SteerReceipts,
  Effect.all({
    pending: Ref.make<ReadonlyArray<ProvenReceipt>>([]),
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
        const receipt = { ...delivery, level };
        yield* Ref.update(receipts.pending, (pending) => [...pending, receipt]);
        yield* Queue.offer(receipts.wake, undefined);
      }),
    };
  }),
);

const acknowledgement = ({ commandId, deliveryId, level }: ProvenReceipt) => ({
  commandId,
  deliveryId,
  level,
});

/**
 * Hands the receipts for one provider turn to routing; a repeat changes nothing. That turn's end
 * calls this first, so a receipt seen before the end counts for it. The worker owns the rest.
 */
export const pendingAcknowledger = Effect.gen(function* () {
  const receipts = yield* SteerReceipts;
  const routing = yield* SteeringRouting;
  return Effect.fn("SteeringSignals.acknowledgePending")(function* (providerTurnId: string) {
    for (const receipt of yield* Ref.get(receipts.pending)) {
      if (receipt.providerTurnId === providerTurnId) {
        yield* routing.acknowledge(acknowledgement(receipt));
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
    const handed: Array<ProvenReceipt> = [];
    for (const receipt of yield* Ref.get(receipts.pending)) {
      yield* routing.acknowledge(acknowledgement(receipt)).pipe(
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
