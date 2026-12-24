import {
  FACTORY_WS_METHODS,
  type FactoryActivityProjection,
  type FactoryActivityStreamItem,
} from "@t3tools/contracts/factory";
import { foldFactoryEvents } from "@t3tools/shared/factoryActivity";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

/** B1 live progress on the client: one request's projection, folded from the activity stream. */
export interface FactoryActivityClientState {
  readonly projection: FactoryActivityProjection;
  /** Server clock minus this client's clock, measured at the latest frame. */
  readonly serverOffsetMs: number;
  /** This client's clock when the latest frame arrived. */
  readonly receivedAt: number;
}

/** A snapshot replaces the projection; an event batch folds onto it. */
export function applyFactoryActivityItem(
  state: FactoryActivityClientState | null,
  item: FactoryActivityStreamItem,
  receivedAt: number,
): FactoryActivityClientState {
  const projection =
    item.type === "snapshot" ? item.projection : foldFactoryEvents(item.events, state?.projection);
  return { projection, serverOffsetMs: item.serverNow - receivedAt, receivedAt };
}

const ACTIVITY_RETRY = Schedule.max([
  Schedule.exponential("1 second").pipe(
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.seconds(30))),
    ),
  ),
  Schedule.recurs(6),
]);

const isRefusal = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  typeof error.message === "string" &&
  error.message.startsWith("not_permitted:");

/**
 * A dropped stream resubscribes with growing delays, then reports the failure for a manual retry.
 * A refusal is final at once. Every subscription restarts from a snapshot.
 */
export const retryFactoryActivity = <A, E, R>(items: Stream.Stream<A, E, R>) =>
  items.pipe(
    Stream.map((item): { readonly item: A } | { readonly refused: E } => ({ item })),
    Stream.catchIf(isRefusal, (refused) => Stream.make({ refused })),
    Stream.retry(ACTIVITY_RETRY),
    Stream.mapEffect((step) =>
      "refused" in step ? Effect.fail(step.refused) : Effect.succeed(step.item),
    ),
  );

export function createFactoryActivityEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // Only the request id is sent, so every connect and reconnect starts from a snapshot.
    activity: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:factory:activity",
      tag: FACTORY_WS_METHODS.subscribeActivity,
      idleTtlMs: 0,
      transform: (items) =>
        retryFactoryActivity(items).pipe(
          Stream.mapEffect((item) =>
            Clock.currentTimeMillis.pipe(Effect.map((receivedAt) => ({ item, receivedAt }))),
          ),
          // `scan` emits its seed first; dropping it keeps the panel loading until the snapshot.
          Stream.scan(
            (): FactoryActivityClientState | null => null,
            (state, { item, receivedAt }) => applyFactoryActivityItem(state, item, receivedAt),
          ),
          Stream.filter((state): state is FactoryActivityClientState => state !== null),
        ),
    }),
  };
}
