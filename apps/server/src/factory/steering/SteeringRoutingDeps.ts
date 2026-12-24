import type { FactoryAttemptId } from "@t3tools/contracts/factory";
import type * as Effect from "effect/Effect";
import type * as FiberSet from "effect/FiberSet";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type * as FactoryDrainControl from "./FactoryDrainControl.ts";
import type * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import type * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";
import type {
  ContinuationOwner,
  HeldOffer,
  RoutingError,
  SteeringRoutingStoreError,
  WaitInterval,
} from "./SteeringRoutingModel.ts";

/** Cross-section steering helpers are looked up on the shared bag when called, after their owner is bound. */
export type LooseFn = (...args: ReadonlyArray<any>) => Effect.Effect<any, RoutingError, never>;

export interface RoutingBag {
  readonly sql: SqlClient.SqlClient;
  readonly coordinator: SteeringCoordinatorPort.SteeringCoordinatorPort["Service"];
  readonly adapter: SteeringDeliveryAdapter.SteeringDeliveryAdapter["Service"];
  readonly control: FactoryDrainControl.FactoryDrainControl["Service"];
  readonly appendEvent: LooseFn;
  readonly deliverStop: LooseFn;
  readonly headerBindingOf: LooseFn;
  readonly classificationWaitMs: number;
  readonly offerHoldBoundMs: number;
  readonly waits: FiberSet.FiberSet<boolean>;
  readonly followUpFibers: FiberSet.FiberSet<void>;
  readonly offerHoldFibers: FiberSet.FiberSet<void>;
  readonly heldOffers: Map<string, HeldOffer>;
  readonly wakeHeldOffers: (
    predicate?: (entry: HeldOffer) => boolean,
  ) => Effect.Effect<void, never, never>;
  readonly owners: Map<string, ContinuationOwner>;
  readonly waitedBefore: Map<string, ReadonlyArray<WaitInterval>>;
  readonly store: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, Exclude<E, SqlError.SqlError> | SteeringRoutingStoreError, R>;
  readonly deliveredContent: LooseFn;
  readonly classificationStatus: LooseFn;
  readonly readCommand: LooseFn;
  readonly eventFor: LooseFn;
  readonly options: { readonly toolWaitBoundMs: number };
  readonly block: LooseFn;
  readonly blockEvent: LooseFn;
  readonly markDuplicate: LooseFn;
  readonly recordDelivered: LooseFn;
  readonly settled: LooseFn;
  readonly blocked: LooseFn;
  readonly settleFollowUp: LooseFn;
  readonly triggerFollowUp: LooseFn;
  readonly followUpRevisions: LooseFn;
  readonly route: LooseFn;
  readonly acknowledge: LooseFn;
  readonly observeLate: LooseFn;
  readonly startOfferHold: LooseFn;
  readonly startContinuation: (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    liftThrough?: number,
    waited?: { readonly fromMs: number; readonly toMs: number } | null,
  ) => Effect.Effect<void, never, never>;
  readonly joinContinuation: LooseFn;
  readonly routeToCurrent: LooseFn;
  readonly unmarkUnsent: LooseFn;
  readonly carryReleased: LooseFn;
}
