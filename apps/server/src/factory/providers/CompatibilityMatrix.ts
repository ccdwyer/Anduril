import type { WorkerOs } from "@t3tools/contracts/factoryFleet";
import type { CompatibilityMatrixRow, ProviderFamily } from "@t3tools/contracts/factoryProviders";

export interface CompatibilityMatrixSummary {
  readonly totalRows: number;
  readonly qualifiedCount: number;
  readonly partialCount: number;
  readonly failedCount: number;
  readonly untestedCount: number;
  readonly enabledCount: number;
  readonly testedFamilies: ReadonlyArray<ProviderFamily>;
  readonly untestedFamilies: ReadonlyArray<ProviderFamily>;
}

export interface RenderCompatibilityMatrixOptions {
  readonly title?: string;
  readonly executionLabel?: string;
  readonly generatedAtIso?: string;
  readonly includeNotesSection?: boolean;
}

const escapeCell = (value: string): string => value.replace(/\|/g, "\\|").replace(/\n/g, " ");

const formatBool = (value: boolean): string => (value ? "yes" : "no");

/** Summarizes tested vs untested coverage across a compatibility matrix snapshot. */
export const summarizeCompatibilityMatrix = (
  rows: ReadonlyArray<CompatibilityMatrixRow>,
): CompatibilityMatrixSummary => {
  let qualifiedCount = 0;
  let partialCount = 0;
  let failedCount = 0;
  let untestedCount = 0;
  let enabledCount = 0;
  const testedFamilies = new Set<ProviderFamily>();
  const allFamilies = new Set<ProviderFamily>();

  for (const row of rows) {
    allFamilies.add(row.family);
    if (row.enabledForDeployment) enabledCount += 1;
    if (row.status === "untested" || row.profile === null) {
      untestedCount += 1;
    } else {
      testedFamilies.add(row.family);
      if (row.status === "qualified") qualifiedCount += 1;
      else if (row.status === "partial") partialCount += 1;
      else failedCount += 1;
    }
  }

  const untestedFamilies = [...allFamilies].filter((f) => !testedFamilies.has(f)).toSorted();

  return {
    totalRows: rows.length,
    qualifiedCount,
    partialCount,
    failedCount,
    untestedCount,
    enabledCount,
    testedFamilies: [...testedFamilies].toSorted(),
    untestedFamilies,
  };
};

const sortMatrixRows = (
  rows: ReadonlyArray<CompatibilityMatrixRow>,
): ReadonlyArray<CompatibilityMatrixRow> => {
  const osOrder: Readonly<Record<WorkerOs, number>> = { macos: 0, linux: 1, windows: 2 };
  return [...rows].toSorted((a, b) => {
    if (a.family !== b.family) return a.family.localeCompare(b.family);
    if (a.os !== b.os) return osOrder[a.os] - osOrder[b.os];
    return a.harnessName.localeCompare(b.harnessName);
  });
};

/**
 * Generates a strictly tested-only Markdown compatibility matrix (`E-13`).
 * Every unexecuted `(harness, os)` combination explicitly displays `untested` with `—` for all
 * capability columns — never extrapolating or claiming untested combinations pass.
 */
export const renderCompatibilityMatrixMarkdown = (
  rows: ReadonlyArray<CompatibilityMatrixRow>,
  options?: RenderCompatibilityMatrixOptions,
): string => {
  const sorted = sortMatrixRows(rows);
  const summary = summarizeCompatibilityMatrix(sorted);
  const title = options?.title ?? "Provider & Platform Compatibility Matrix (E-13)";
  const executionLabel =
    options?.executionLabel ??
    "Persisted qualification ledger (tested-only; unexecuted cells stay untested)";
  const generatedLine =
    options?.generatedAtIso !== undefined ? `- **Generated:** \`${options.generatedAtIso}\`` : null;

  const lines: Array<string> = [
    `# ${title}`,
    "",
    `> **Source:** ${executionLabel}`,
    "> **Rule (`E-1`, `E-2`, `E-13`, `R22`):** Qualification reports what each harness can actually do, never claims equality. Any `(harness, os)` pair that has not completed qualification reads `untested`. Any harness stamped `noninteractive` is hard-refused for interactive `builder` role assignments.",
    "",
    "## Coverage Summary",
    "",
    `- **Total \`(harness, os)\` cells:** ${summary.totalRows}`,
    `- **Qualified:** ${summary.qualifiedCount} · **Partial:** ${summary.partialCount} · **Failed:** ${summary.failedCount} · **Untested:** ${summary.untestedCount}`,
    `- **Deployment-enabled cells:** ${summary.enabledCount}`,
    ...(generatedLine !== null ? [generatedLine] : []),
    "",
    "## Tested-Only Compatibility Table",
    "",
    "| Provider Family | Harness | OS | Status | Deployment | Track | Roles | Native Steering | Safe Fallback | Interruption | Evidence | Recovery | Model ID | Evidence Digest |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];

  for (const row of sorted) {
    const deploymentState = row.enabledForDeployment ? "enabled" : "disabled";
    if (row.status === "untested" || row.profile === null) {
      lines.push(
        `| \`${row.family}\` | ${escapeCell(row.harnessName)} | \`${row.os}\` | \`untested\` | ${deploymentState} | - | - | - | - | - | - | - | - | - |`,
      );
      continue;
    }

    const p = row.profile;
    const rolesCell = p.supportedRoles.length > 0 ? p.supportedRoles.join(", ") : "none";
    const modelCell =
      p.modelId !== undefined && p.modelId !== null ? `\`${escapeCell(p.modelId)}\`` : "-";
    const digestCell = `\`${p.evidenceDigestSha256.slice(0, 12)}\``;
    lines.push(
      `| \`${row.family}\` | ${escapeCell(row.harnessName)} | \`${row.os}\` | \`${row.status}\` | ${deploymentState} | \`${p.track}\` | ${escapeCell(rolesCell)} | \`${p.nativeSteering}\` | ${formatBool(p.safeFallback)} | \`${p.interruption}\` | ${formatBool(p.evidenceAccess)} | ${formatBool(p.recovery)} | ${modelCell} | ${digestCell} |`,
    );
  }

  if (options?.includeNotesSection !== false) {
    const notedRows = sorted.filter(
      (row) => row.profile !== null && row.profile.unsupportedNotes.length > 0,
    );
    lines.push("", "## Explicit Unsupported Capabilities & Notes", "");
    if (notedRows.length === 0) {
      lines.push("_No unsupported capability notes recorded for currently tested rows._");
    } else {
      for (const row of notedRows) {
        lines.push(
          `### \`${row.family}\` · ${row.harnessName} (\`${row.os}\`, track: \`${row.profile!.track}\`)`,
        );
        for (const note of row.profile!.unsupportedNotes) {
          lines.push(`- ${note}`);
        }
        lines.push("");
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
};
