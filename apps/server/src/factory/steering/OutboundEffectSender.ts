import type { FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import type { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class OutboundSendError extends Schema.TaggedError<OutboundSendError>()(
  "OutboundSendError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Outbound effect sender failed (${this.operation}).`;
  }
}

export interface OutboundEffect {
  readonly effectKey: SteeringEffectKey;
  readonly effectType: string;
  readonly requestId: FactoryRequestId;
  readonly stepId: FactoryStepId;
  readonly payload: string;
}

/** What the remote system offers for one effect type (plan 3.6 "no blind retry"). */
export interface OutboundEffectCapabilities {
  /** Resending with the same effect key cannot produce a second effect. */
  readonly idempotent: boolean;
  /** The remote can be asked whether the effect happened. */
  readonly readback: boolean;
}

/**
 * B1-15: the only holder of publication credentials. `send` resolves `Rejected` only when the
 * remote definitively refused and nothing happened; a timeout or unclear failure is an error.
 */
export class OutboundEffectSender extends Context.Service<
  OutboundEffectSender,
  {
    readonly capabilities: (effectType: string) => OutboundEffectCapabilities | null;
    readonly send: (
      effect: OutboundEffect,
    ) => Effect.Effect<
      { readonly _tag: "Confirmed"; readonly remoteRef: string } | { readonly _tag: "Rejected" },
      OutboundSendError
    >;
    readonly readback: (effect: OutboundEffect) => Effect.Effect<
      | { readonly _tag: "Sent"; readonly remoteRef: string }
      /** Only when the original send can no longer take effect; mere absence is Unknown. */
      | { readonly _tag: "NotSent" }
      | { readonly _tag: "Unknown" },
      OutboundSendError
    >;
  }
>()("t3/factory/steering/OutboundEffectSender") {}
