import {
  FACTORY_WS_METHODS,
  type FactoryActivityProjection,
  type FactoryActivityStreamItem,
} from "@t3tools/contracts";
import { foldFactoryEvents } from "@t3tools/shared/factoryActivity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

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
        items.pipe(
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
