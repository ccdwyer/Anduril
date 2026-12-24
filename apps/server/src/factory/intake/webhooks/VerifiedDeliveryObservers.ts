import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IntakeNormalizedEvent } from "@t3tools/factory-intake-sdk";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/** A delivery the entrance has verified and parsed, before it is stored. */
export interface VerifiedDelivery {
  readonly projectId: ProjectId;
  readonly pluginName: string;
  /** The exact signed bytes. Observers may read vendor fields the normalized events leave out. */
  readonly rawBody: Uint8Array;
  readonly payloadSha256: string;
  readonly receivedAtMs: number;
  readonly events: ReadonlyArray<IntakeNormalizedEvent>;
  /** The project's binding config for this plugin. Secrets are never in it. */
  readonly config: Readonly<Record<string, unknown>>;
}

/** An answer body an observer can ask for, such as Slack's URL check challenge. */
export interface VerifiedDeliveryReply {
  readonly status: 200;
  readonly body: Readonly<Record<string, string>>;
}

export interface VerifiedDeliveryObserver {
  /** Shown in the log when the observer refuses a delivery. */
  readonly name: string;
  /**
   * Must be idempotent: a refused delivery is redelivered whole, and a delivery can also be
   * redelivered after it succeeded. Failing makes the entrance answer 503 without storing anything.
   * A returned reply is sent only once the delivery is verified and stored; the first one wins.
   */
  readonly observe: (
    delivery: VerifiedDelivery,
  ) => Effect.Effect<
    void | { readonly reply: VerifiedDeliveryReply },
    { readonly message: string }
  >;
}

/**
 * Optional consumers of verified webhook deliveries (error watch M7-1, sources M6-3). They run
 * after signature verification and parsing and before intake stores the batch, so a fault in
 * one refuses the delivery instead of losing it. When none are bound the entrance behaves as before.
 */
export class VerifiedDeliveryObservers extends Context.Service<
  VerifiedDeliveryObservers,
  { readonly observers: ReadonlyArray<VerifiedDeliveryObserver> }
>()("t3/factory/intake/webhooks/VerifiedDeliveryObservers") {}
