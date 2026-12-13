import type { AppLink } from "./appLinks.ts";

type FactoryLink = Extract<AppLink, { readonly kind: "factory" }>;

/** The web's id check for a Factory address: nothing that could select a different record. */
export function validFactoryId(value: string | null): value is string {
  return (
    value !== null &&
    value.length > 0 &&
    value.length <= 200 &&
    value.trim() === value &&
    !/[\p{Cc}\p{Cs}]/u.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

/** A Factory link opens only on a computer this device has; anything else is refused. */
export function factoryLinkTarget(
  link: FactoryLink,
  savedEnvironmentIds: ReadonlySet<string>,
): { readonly kind: "open" } | { readonly kind: "unknown-environment" } {
  return savedEnvironmentIds.has(link.environmentId)
    ? { kind: "open" }
    : { kind: "unknown-environment" };
}
