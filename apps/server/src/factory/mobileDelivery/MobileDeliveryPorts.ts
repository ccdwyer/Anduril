import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { MobileArtifactRecord } from "./MobileArtifactStore.ts";

export type MobileBuildVerdict =
  | { readonly verified: true }
  | { readonly verified: false; readonly reason: string };

/** The verifier's current read of a request's candidate. A failed read is never verified. */
export class MobileDeliveryProof extends Context.Service<
  MobileDeliveryProof,
  {
    /** Revision of the request's current, verified candidate, if it has one. */
    readonly candidateRevision: (requestId: string) => Effect.Effect<Option.Option<string>>;
    /** Whether this artifact is that candidate's build and its proof reads verified now. */
    readonly currentVerdict: (input: {
      readonly requestId: string;
      readonly artifact: MobileArtifactRecord;
      readonly viewerActorId: string;
    }) => Effect.Effect<MobileBuildVerdict>;
  }
>()("t3/factory/mobileDelivery/MobileDeliveryPorts/MobileDeliveryProof") {}

/** Who an authenticated session belongs to, and whether it is a phone or tablet. */
export class MobileDeviceDirectory extends Context.Service<
  MobileDeviceDirectory,
  {
    readonly lookup: (sessionId: AuthSessionId) => Effect.Effect<
      Option.Option<{
        readonly subject: string;
        readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
        readonly mobile: boolean;
      }>
    >;
  }
>()("t3/factory/mobileDelivery/MobileDeliveryPorts/MobileDeviceDirectory") {}
