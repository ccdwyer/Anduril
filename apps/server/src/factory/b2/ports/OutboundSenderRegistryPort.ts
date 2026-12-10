import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type {
  OutboundEffect,
  OutboundEffectCapabilities,
  OutboundEffectSender,
  OutboundSendError,
} from "../../steering/OutboundEffectSender.ts";

export interface RegisteredOutboundEffectHandler {
  readonly effectType: string;
  readonly capabilities: OutboundEffectCapabilities;
  readonly send: (
    effect: OutboundEffect,
  ) => Effect.Effect<
    { readonly _tag: "Confirmed"; readonly remoteRef: string } | { readonly _tag: "Rejected" },
    OutboundSendError
  >;
  readonly readback: (
    effect: OutboundEffect,
  ) => Effect.Effect<
    | { readonly _tag: "Sent"; readonly remoteRef: string }
    | { readonly _tag: "NotSent" }
    | { readonly _tag: "Unknown" },
    OutboundSendError
  >;
}

/**
 * B2-9 / B2-10 port: registers per-`effectType` outbound senders (e.g. `preview.web`,
 * `preview.eas_update`, `build.eas_submit`) into a composite `OutboundEffectSender` without
 * modifying `OutboundDispatcher.ts`.
 */
export class OutboundSenderRegistryPort extends Context.Service<
  OutboundSenderRegistryPort,
  {
    readonly register: (handler: RegisteredOutboundEffectHandler) => Effect.Effect<void>;
    readonly unregister: (effectType: string) => Effect.Effect<void>;
    readonly get: (
      effectType: string,
    ) => Effect.Effect<Option.Option<RegisteredOutboundEffectHandler>>;
    readonly listEffectTypes: () => Effect.Effect<ReadonlyArray<string>>;
    readonly sender: OutboundEffectSender["Service"];
  }
>()("t3/factory/b2/ports/OutboundSenderRegistryPort") {}
