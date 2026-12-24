import type { FactoryRolesWhoamiResult, ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { msg } from "gt-i18n";
import type { MessageResolver } from "../../i18n/messages.ts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

const tagged = (error: unknown): error is { _tag: string; message?: unknown; reason?: unknown } =>
  typeof error === "object" && error !== null && "_tag" in error;

/** The server's reason when it refuses this session Factory access; null for any other failure. */
export function accessRefusal(error: unknown): string | null {
  if (!tagged(error)) return null;
  const refused =
    error._tag === "EnvironmentAuthorizationError" ||
    ((error._tag === "FactoryRolesError" ||
      error._tag === "FactoryDecisionError" ||
      error._tag === "FactoryIntakeError") &&
      error.reason === "not_permitted");
  if (!refused) return null;
  return typeof error.message === "string" ? error.message : "";
}

export type FactoryAccess =
  | { readonly kind: "loading" }
  | { readonly kind: "member"; readonly principal: ProjectPrincipal }
  | { readonly kind: "denied"; readonly message: string };

/**
 * Whoami first, then every other read the screen made: one refusal anywhere means access was
 * removed, and nothing read earlier is shown under it.
 */
export function readFactoryAccess(
  results: readonly [
    AsyncResult.AsyncResult<FactoryRolesWhoamiResult, unknown>,
    ...ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>>,
  ],
): FactoryAccess {
  for (const result of results) {
    if (result._tag !== "Failure") continue;
    const message = accessRefusal(Cause.squash(result.cause));
    if (message !== null) return { kind: "denied", message };
  }
  const [whoami] = results;
  return whoami._tag === "Success"
    ? { kind: "member", principal: whoami.value.principal }
    : { kind: "loading" };
}

export function workStatusNotice(
  result: AsyncResult.AsyncResult<unknown, unknown>,
  m: MessageResolver,
  refresh: () => void,
) {
  if (result._tag === "Success") return null;
  if (result._tag === "Initial") return { title: m(msg("Loading the request…")) };
  return {
    title: m(msg("Could not load the request status")),
    retry: { label: m(msg("Retry")), onPress: refresh },
  };
}
