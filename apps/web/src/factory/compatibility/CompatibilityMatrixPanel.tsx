import { RegistryContext } from "@effect/atom-react";
import type {
  CompatibilityMatrixRow,
  CompatibilityMatrixStatus,
  EnvironmentId,
  InterruptionCapability,
  NativeSteeringCapability,
  ProjectId,
  ProviderFamily,
  WorkerOs,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { factoryProvidersEnvironment, setDeploymentProviderEnabled } from "./compatibilityRpc";

type Translate = ReturnType<typeof useGT>;

export interface CompatibilityMatrixPanelProps {
  readonly rows: ReadonlyArray<CompatibilityMatrixRow>;
  readonly generatedAtMs?: number | null;
  readonly canToggleDeployment?: boolean;
  readonly pendingToggleKeys?: ReadonlySet<string>;
  readonly errorMessage?: string | null;
  readonly onToggleEnabled?: (
    row: CompatibilityMatrixRow,
    nextEnabled: boolean,
  ) => void | Promise<void>;
}

const OS_FILTERS: ReadonlyArray<"all" | WorkerOs> = ["all", "macos", "linux", "windows"];

export function compatibilityRowKey(
  row: Pick<CompatibilityMatrixRow, "family" | "harnessName" | "os">,
): string {
  return `${row.family}:${row.os}:${row.harnessName}`;
}

function statusBadgeClass(status: CompatibilityMatrixStatus): string {
  switch (status) {
    case "qualified":
      return "border-success/35 bg-success/12 text-success";
    case "partial":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
    case "untested":
      return "border-dashed border-muted-foreground/45 bg-muted/60 text-muted-foreground";
    case "failed":
      return "border-destructive/40 bg-destructive/12 text-destructive";
  }
}

function statusLabel(status: CompatibilityMatrixStatus, gt: Translate): string {
  switch (status) {
    case "qualified":
      return gt`qualified`;
    case "partial":
      return gt`partial`;
    case "untested":
      return gt`untested`;
    case "failed":
      return gt`failed`;
  }
}

function familyDisplayName(family: ProviderFamily, gt: Translate): string {
  switch (family) {
    case "anthropic_claude_code":
      return gt`Anthropic (Claude Code)`;
    case "openai_codex":
      return gt`OpenAI (Codex)`;
    case "xai_grok_build":
      return gt`SpaceXSI / Grok (Grok Build)`;
    case "meta_muse_code":
      return gt`Meta / Facebook (Muse Code)`;
    case "google_gemini":
      return gt`Google (Gemini / ACP)`;
  }
}

function steeringLabel(cap: NativeSteeringCapability, gt: Translate): string {
  switch (cap) {
    case "verified":
      return gt`verified`;
    case "fallback_only":
      return gt`fallback only`;
    case "unsupported":
      return gt`unsupported`;
  }
}

function interruptionLabel(cap: InterruptionCapability, gt: Translate): string {
  switch (cap) {
    case "verified":
      return gt`verified`;
    case "bounded_wait_only":
      return gt`bounded wait only`;
    case "unsupported":
      return gt`unsupported`;
  }
}

function osFilterLabel(os: "all" | WorkerOs, gt: Translate): string {
  switch (os) {
    case "all":
      return gt`All OSes`;
    case "macos":
      return gt`macOS`;
    case "linux":
      return gt`Linux`;
    case "windows":
      return gt`Windows`;
  }
}

/**
 * Milestone E (`E-13`) Tested-Only Provider & Platform Compatibility Matrix Panel.
 * Renders one row per `(harness, os)` combination, highlights `untested` cells distinctly,
 * explicitly displays unsupported capabilities and noninteractive builder restrictions, and
 * provides deployment-level provider enable/disable toggles.
 */
export function CompatibilityMatrixPanel(props: CompatibilityMatrixPanelProps) {
  const gt = useGT();
  const {
    rows,
    canToggleDeployment = false,
    pendingToggleKeys,
    errorMessage = null,
    onToggleEnabled,
  } = props;
  const [selectedOs, setSelectedOs] = useState<"all" | WorkerOs>("all");
  const [showUntested, setShowUntested] = useState(true);

  const filteredRows = rows.filter((row) => {
    if (selectedOs !== "all" && row.os !== selectedOs) return false;
    if (!showUntested && (row.status === "untested" || row.profile === null)) return false;
    return true;
  });

  const testedCount = rows.filter((r) => r.status !== "untested" && r.profile !== null).length;
  const untestedCount = rows.length - testedCount;
  const enabledCount = rows.filter((r) => r.enabledForDeployment).length;

  return (
    <section
      aria-label={gt`Provider compatibility matrix`}
      data-testid="compatibility-matrix-panel"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold text-foreground">
              {gt`Provider & platform compatibility matrix`}
            </h3>
            <span
              data-testid="compat-summary-counts"
              className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
            >
              {gt`${testedCount} tested · ${untestedCount} untested · ${enabledCount} enabled`}
            </span>
          </div>
          <p className="text-2xs text-muted-foreground">
            {gt`Tested-only qualification matrix. Unexecuted (harness, OS) cells remain untested; noninteractive harnesses cannot accept interactive builder assignments.`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label={gt`Filter by operating system`}
            className="flex items-center gap-1"
          >
            {OS_FILTERS.map((os) => (
              <button
                key={os}
                type="button"
                data-testid={`compat-filter-os-${os}`}
                aria-pressed={selectedOs === os}
                onClick={() => setSelectedOs(os)}
                className={`rounded border px-2 py-0.5 text-2xs font-medium ${
                  selectedOs === os
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {osFilterLabel(os, gt)}
              </button>
            ))}
          </div>
          <label className="flex cursor-pointer items-center gap-1 rounded border border-border px-2 py-0.5 text-2xs text-muted-foreground">
            <input
              type="checkbox"
              data-testid="compat-toggle-show-untested"
              checked={showUntested}
              onChange={(event) => setShowUntested(event.currentTarget.checked)}
            />
            <span>{gt`Show untested`}</span>
          </label>
        </div>
      </div>

      {errorMessage !== null ? (
        <div
          role="alert"
          data-testid="compat-error-banner"
          className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
        >
          {errorMessage}
        </div>
      ) : null}

      {filteredRows.length === 0 ? (
        <p data-testid="compat-empty-state" className="text-2xs text-muted-foreground">
          {gt`No compatibility matrix rows match the current filter.`}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table
            data-testid="compat-matrix-table"
            className="w-full border-collapse text-left text-2xs"
          >
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="py-1.5 pr-2 font-medium">{gt`Provider & harness`}</th>
                <th className="py-1.5 pr-2 font-medium">{gt`OS`}</th>
                <th className="py-1.5 pr-2 font-medium">{gt`Status`}</th>
                <th className="py-1.5 pr-2 font-medium">{gt`Track & roles`}</th>
                <th className="py-1.5 pr-2 font-medium">{gt`Capabilities`}</th>
                <th className="py-1.5 pr-2 font-medium">{gt`Unsupported notes`}</th>
                <th className="py-1.5 text-right font-medium">{gt`Deployment`}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {filteredRows.map((row) => {
                const rowKey = compatibilityRowKey(row);
                const isUntested = row.status === "untested" || row.profile === null;
                const isPending = pendingToggleKeys?.has(rowKey) ?? false;
                const profile = row.profile;

                return (
                  <tr
                    key={rowKey}
                    data-testid={`compat-row-${row.family}-${row.os}`}
                    data-status={row.status}
                    className={isUntested ? "bg-muted/30" : undefined}
                  >
                    <td className="py-2 pr-2 align-top">
                      <div className="font-semibold text-foreground">
                        {familyDisplayName(row.family, gt)}
                      </div>
                      <div className="font-mono text-3xs text-muted-foreground">
                        {row.harnessName}
                        {profile?.modelId !== undefined && profile?.modelId !== null ? (
                          <span
                            data-testid={`compat-model-${row.family}-${row.os}`}
                            className="ml-1.5 rounded border border-border bg-muted/50 px-1 py-0.25 text-foreground"
                          >
                            {profile.modelId}
                          </span>
                        ) : null}
                      </div>
                    </td>

                    <td className="py-2 pr-2 align-top">
                      <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs uppercase text-muted-foreground">
                        {row.os}
                      </span>
                    </td>

                    <td className="py-2 pr-2 align-top">
                      <span
                        data-testid={`compat-status-${row.family}-${row.os}`}
                        className={`inline-block rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${statusBadgeClass(row.status)}`}
                      >
                        {statusLabel(row.status, gt)}
                      </span>
                    </td>

                    <td className="py-2 pr-2 align-top">
                      {isUntested || profile === null ? (
                        <span
                          data-testid={`compat-untested-cell-${row.family}-${row.os}`}
                          className="italic text-muted-foreground"
                        >
                          {gt`Not yet tested`}
                        </span>
                      ) : (
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              data-testid={`compat-track-${row.family}-${row.os}`}
                              className={`rounded border px-1 py-0.5 font-mono text-3xs ${
                                profile.track === "interactive"
                                  ? "border-info/35 bg-info/10 text-info"
                                  : "border-warning/40 bg-warning-surface text-warning-foreground"
                              }`}
                            >
                              {profile.track}
                            </span>
                            {profile.track === "noninteractive" ? (
                              <span
                                data-testid={`compat-no-builder-badge-${row.family}-${row.os}`}
                                className="rounded border border-destructive/35 bg-destructive/10 px-1 py-0.5 text-3xs text-destructive"
                              >
                                {gt`builder forbidden`}
                              </span>
                            ) : null}
                          </div>
                          <div className="font-mono text-3xs text-muted-foreground">
                            {profile.supportedRoles.length > 0
                              ? profile.supportedRoles.join(", ")
                              : gt`no roles`}
                          </div>
                        </div>
                      )}
                    </td>

                    <td className="py-2 pr-2 align-top">
                      {isUntested || profile === null ? (
                        <span className="font-mono text-muted-foreground">-</span>
                      ) : (
                        <dl className="space-y-0.5 font-mono text-3xs text-muted-foreground">
                          <div>
                            {gt`Steering:`}{" "}
                            <span className="text-foreground">
                              {steeringLabel(profile.nativeSteering, gt)}
                            </span>
                            {profile.safeFallback ? ` (${gt`safe fallback`})` : ""}
                          </div>
                          <div>
                            {gt`Interrupt:`}{" "}
                            <span className="text-foreground">
                              {interruptionLabel(profile.interruption, gt)}
                            </span>
                          </div>
                          <div>
                            {gt`Evidence:`}{" "}
                            <span className="text-foreground">
                              {profile.evidenceAccess ? gt`yes` : gt`no`}
                            </span>
                            {" · "}
                            {gt`Recovery:`}{" "}
                            <span className="text-foreground">
                              {profile.recovery ? gt`yes` : gt`no`}
                            </span>
                          </div>
                        </dl>
                      )}
                    </td>

                    <td className="max-w-xs py-2 pr-2 align-top">
                      {isUntested || profile === null ? (
                        <span className="text-3xs text-muted-foreground">
                          {gt`Run qualification on ${row.os} before enabling.`}
                        </span>
                      ) : profile.unsupportedNotes.length === 0 ? (
                        <span className="text-3xs text-muted-foreground">{gt`None`}</span>
                      ) : (
                        <ul
                          data-testid={`compat-unsupported-${row.family}-${row.os}`}
                          className="list-disc space-y-0.5 pl-3.5 text-3xs text-warning-foreground"
                        >
                          {profile.unsupportedNotes.map((note) => (
                            <li key={note}>{note}</li>
                          ))}
                        </ul>
                      )}
                    </td>

                    <td className="py-2 text-right align-top">
                      {canToggleDeployment && onToggleEnabled !== undefined ? (
                        <button
                          type="button"
                          data-testid={`compat-toggle-enabled-${row.family}-${row.os}`}
                          aria-pressed={row.enabledForDeployment}
                          disabled={isPending}
                          onClick={() => void onToggleEnabled(row, !row.enabledForDeployment)}
                          className={`rounded border px-2 py-0.5 font-mono text-3xs font-medium disabled:opacity-50 ${
                            row.enabledForDeployment
                              ? "border-success/40 bg-success/12 text-success hover:bg-success/20"
                              : "border-border bg-muted text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {isPending
                            ? gt`Saving...`
                            : row.enabledForDeployment
                              ? gt`Enabled`
                              : gt`Disabled`}
                        </button>
                      ) : (
                        <span
                          data-testid={`compat-enabled-badge-${row.family}-${row.os}`}
                          className={`inline-block rounded border px-1.5 py-0.5 font-mono text-3xs ${
                            row.enabledForDeployment
                              ? "border-success/35 bg-success/12 text-success"
                              : "border-border bg-muted text-muted-foreground"
                          }`}
                        >
                          {row.enabledForDeployment ? gt`Enabled` : gt`Disabled`}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export interface ConnectedCompatibilityMatrixPanelProps {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId;
  readonly canToggleDeployment?: boolean;
}

/**
 * Connected Wave 2 container binding `CompatibilityMatrixPanel` to `FACTORY_PROVIDERS_WS_METHODS`.
 * Ready to be mounted inside `apps/web/src/factory/e/FactoryESlot.tsx` in E Wave 2.
 */
export function ConnectedCompatibilityMatrixPanel(props: ConnectedCompatibilityMatrixPanelProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, canToggleDeployment = false } = props;
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const matrixQuery = useEnvironmentQuery(
    factoryProvidersEnvironment.listCompatibilityMatrix({
      environmentId,
      input: {},
    }),
  );

  const rows = matrixQuery.data?.rows ?? [];

  const handleToggleEnabled = async (row: CompatibilityMatrixRow, nextEnabled: boolean) => {
    const key = compatibilityRowKey(row);
    setErrorMessage(null);
    setPendingKeys((prev) => new Set([...prev, key]));
    try {
      await setDeploymentProviderEnabled(registry, environmentId, {
        family: row.family,
        os: row.os,
        ...(projectId !== undefined ? { projectId } : {}),
        enabled: nextEnabled,
      });
      matrixQuery.refresh();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : gt`Failed to update deployment provider toggle.`,
      );
    } finally {
      setPendingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  return (
    <CompatibilityMatrixPanel
      rows={rows}
      generatedAtMs={matrixQuery.data?.generatedAtMs ?? null}
      canToggleDeployment={canToggleDeployment}
      pendingToggleKeys={pendingKeys}
      errorMessage={errorMessage}
      onToggleEnabled={handleToggleEnabled}
    />
  );
}
