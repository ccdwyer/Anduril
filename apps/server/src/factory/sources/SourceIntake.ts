import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import type {
  VerifiedDelivery,
  VerifiedDeliveryReply,
} from "../intake/webhooks/VerifiedDeliveryObservers.ts";
import {
  normalizeSourceDelivery,
  parseSourceBindingConfig,
  sourceKindForPlugin,
} from "./SourceEvents.ts";
import { SourceIdentity, layer as identityLayer } from "./SourceIdentity.ts";
import { SourceIntakeStore, layer as storeLayer } from "./SourceIntakeStore.ts";
import { SourceRequestSync } from "./SourceRequestSync.ts";

export const SOURCES_OBSERVER_NAME = "factory.sources";

export class SourceIntakeError extends Schema.TaggedError<SourceIntakeError>()(
  "SourceIntakeError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class SourceIntake extends Context.Service<
  SourceIntake,
  {
    /**
     * Runs after the entrance verified the signature. Unreadable, ignored and refused-sender
     * deliveries succeed so the source does not retry them; only an unavailable member or store
     * lookup fails, which makes the entrance answer 503 and the source redeliver.
     */
    readonly observe: (
      delivery: VerifiedDelivery,
    ) => Effect.Effect<void | { readonly reply: VerifiedDeliveryReply }, SourceIntakeError>;
  }
>()("t3/factory/sources/SourceIntake") {}

const make = Effect.gen(function* () {
  const identity = yield* SourceIdentity;
  const store = yield* SourceIntakeStore;
  // Absent until request intake (M1) provides the port; then the sweep opens what was recorded.
  const sync = yield* Effect.serviceOption(SourceRequestSync);

  const observe: SourceIntake["Service"]["observe"] = Effect.fn("SourceIntake.observe")(
    function* (delivery) {
      const source = sourceKindForPlugin(delivery.pluginName);
      if (source === undefined) return;
      const normalized = normalizeSourceDelivery(
        source,
        delivery.rawBody,
        parseSourceBindingConfig(delivery.config),
      );
      if (normalized._tag === "UrlVerification") {
        return { reply: { status: 200, body: { challenge: normalized.challenge } } } as const;
      }
      if (normalized._tag !== "Event") return;
      const sender = yield* identity
        .resolveSender(delivery.projectId, normalized.event.sender)
        .pipe(
          Effect.mapError(
            (cause) =>
              new SourceIntakeError({
                message: "Project members could not be read; retry later.",
                cause,
              }),
          ),
        );
      const recorded = yield* store
        .recordEvent({
          projectId: delivery.projectId,
          event: normalized.event,
          sender,
          receivedAtMs: delivery.receivedAtMs,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new SourceIntakeError({
                message: "The source event could not be recorded; retry later.",
                cause,
              }),
          ),
        );
      if (Option.isSome(sync) && recorded.sourceRequestId !== null) {
        yield* sync.value
          .syncThread(delivery.projectId, normalized.event.threadKey)
          .pipe(
            Effect.mapError(
              (error) =>
                new SourceIntakeError({ message: `${error.message} The source will redeliver.` }),
            ),
          );
      }
    },
  );

  return SourceIntake.of({ observe });
});

export const layer: Layer.Layer<SourceIntake, never, SourceIdentity | SourceIntakeStore> =
  Layer.effect(SourceIntake, make);

/** The observer with its store and identity, for the runtime's observer list. */
export const liveLayer: Layer.Layer<SourceIntake, never, SqlClient.SqlClient | ProjectRolePort> =
  layer.pipe(Layer.provide(Layer.mergeAll(storeLayer, identityLayer)));
