import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** The one thing a `factory_setup` call may do; each check below admits only its own. */
export type FactorySetupGrant =
  | "read_setup"
  | "bind_repository"
  | "set_verifier"
  | "set_verifier_secrets"
  | "publish_recommended_workflow";

/**
 * The machine owner acting through `factory_setup` from the `anduril` CLI. The tool provides this
 * only to a session the CLI issued on this machine, never to an agent turn, and only for the call's
 * own grant. No session can carry it. It never removes approval gates or edits prompt templates.
 */
export class FactoryOwnerCaller extends Context.Service<
  FactoryOwnerCaller,
  { readonly actorId: SteeringAuthorId; readonly grant: FactorySetupGrant }
>()("t3/factory/roles/FactoryOwnerCaller") {}

export const current = Effect.serviceOption(FactoryOwnerCaller).pipe(Effect.map(Option.getOrNull));
