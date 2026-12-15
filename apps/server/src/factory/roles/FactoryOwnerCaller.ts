import type { SteeringAuthorId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * The machine owner acting through `factory_setup`, which provides this only after
 * `McpToolAccess.writesOwnerWork` confirmed the caller holds this environment's broadest access
 * and is not a peer link. No session can carry it, so a session-based RPC never reaches it.
 * Factory access checks treat it as a project owner and global operator.
 */
export class FactoryOwnerCaller extends Context.Service<
  FactoryOwnerCaller,
  { readonly actorId: SteeringAuthorId }
>()("t3/factory/roles/FactoryOwnerCaller") {}

export const current = Effect.serviceOption(FactoryOwnerCaller).pipe(Effect.map(Option.getOrNull));
