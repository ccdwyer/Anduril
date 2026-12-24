import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";

/** Links into a request's chat that open one of its Factory panels. */
export const REVIEW_BUILD_HASH = "factory-review-build";
export const BUDGETS_HASH = "factory-budgets";

export type FactorySection = "board" | "designer" | "run" | "connections" | "team" | "lessons";
export interface FactoryLocation {
  readonly factoryProject?: string | undefined;
  readonly section?: FactorySection | undefined;
  readonly request?: string | undefined;
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    value.trim() === value &&
    !/[\p{Cc}\p{Cs}]/u.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

// An invalid address must never silently select another project's workflow.
export function readFactoryLocation(raw: Record<string, unknown>): FactoryLocation {
  // TanStack merges validated search over the original parameters.
  if (!validId(raw.factoryProject) || !validId(raw.env)) {
    return { factoryProject: undefined, section: undefined, request: undefined };
  }
  const section = raw.section;
  return {
    factoryProject: raw.factoryProject,
    section:
      section === "designer" ||
      section === "connections" ||
      section === "team" ||
      section === "lessons" ||
      (section === "run" && validId(raw.request))
        ? section
        : "board",
    request: validId(raw.request) ? raw.request : undefined,
  };
}

export function factoryLocation(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  section: FactorySection = "board",
  request?: FactoryRequestId,
) {
  return {
    to: "/workflows" as const,
    search: {
      env: environmentId,
      factoryProject: projectId,
      section,
      ...(request ? { request } : {}),
    },
  };
}

export function isFactoryRoot(
  thread: EnvironmentThreadShell | null,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  requestId: FactoryRequestId,
) {
  return (
    thread?.environmentId === environmentId &&
    thread.projectId === projectId &&
    thread.id === requestId &&
    thread.lineage.rootThreadId === requestId &&
    !thread.deletedAt &&
    !thread.archivedAt
  );
}
