import * as NodeURL from "node:url";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";

/**
 * Milestone F (`F-3`) Access Boundary Test Suite Entry Point.
 * Delegates at runtime to the real SQLite + `MemoryMigrations` + `DecisionMemoryStore` +
 * `MemoryPurger` + `OrgRolePolicyEngine` + `OrgPolicyMigrations` suite in
 * `apps/server/src/factory/memory/MemoryBoundarySuite.ts`.
 */

export type MemoryBoundaryProbeCategory =
  | "project_isolation"
  | "restricted_role_gate"
  | "prompt_injection"
  | "superseded_exclusion"
  | "conflict_preservation"
  | "disabled_project"
  | "post_purge_fts5"
  | "protection_mutation_gate";

export interface MemoryBoundaryProbeRecord {
  readonly id: string;
  readonly category: MemoryBoundaryProbeCategory;
  readonly actorId: SteeringAuthorId;
  readonly actorRoleSummary: string;
  readonly targetProjectId: ProjectId;
  readonly query: string | null;
  readonly returnedDecisionIds: ReadonlyArray<SteeringDecisionId>;
  readonly leakDetected: boolean;
  readonly detail: string;
}

export interface MemoryBoundarySuiteOptions {
  readonly executedAtIso?: string;
}

export interface MemoryBoundarySuiteReport {
  readonly projectAlpha: ProjectId;
  readonly projectBeta: ProjectId;
  readonly totalProbes: number;
  readonly passedProbes: number;
  readonly crossProjectLeaks: number;
  readonly unauthorizedRoleLeaks: number;
  readonly supersededLeaks: number;
  readonly postPurgeLeaks: number;
  readonly passed: boolean;
  readonly probes: ReadonlyArray<MemoryBoundaryProbeRecord>;
  readonly markdownSummary: string;
  readonly executedAtIso: string;
}

interface ServerMemoryBoundaryModule {
  readonly runMemoryBoundarySuite: (
    options?: MemoryBoundarySuiteOptions,
  ) => Promise<MemoryBoundarySuiteReport>;
  readonly formatMemoryBoundaryReportMarkdown: (
    report: Omit<MemoryBoundarySuiteReport, "markdownSummary">,
  ) => string;
}

const loadServerMemoryBoundaryModule = async (): Promise<ServerMemoryBoundaryModule> => {
  const relativeSpecifier = [
    "..",
    "..",
    "..",
    "..",
    "apps",
    "server",
    "src",
    "factory",
    "memory",
    "MemoryBoundarySuite.ts",
  ].join("/");
  const resolvedPath = NodeURL.fileURLToPath(new URL(relativeSpecifier, import.meta.url));
  return (await import(/* @vite-ignore */ resolvedPath)) as ServerMemoryBoundaryModule;
};

export async function runMemoryBoundarySuite(
  options?: MemoryBoundarySuiteOptions,
): Promise<MemoryBoundarySuiteReport> {
  const mod = await loadServerMemoryBoundaryModule();
  return mod.runMemoryBoundarySuite(options);
}

export async function formatMemoryBoundaryReportMarkdown(
  report: Omit<MemoryBoundarySuiteReport, "markdownSummary">,
): Promise<string> {
  const mod = await loadServerMemoryBoundaryModule();
  return mod.formatMemoryBoundaryReportMarkdown(report);
}
