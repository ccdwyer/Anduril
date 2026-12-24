import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkerOs } from "@t3tools/contracts/factoryFleet";
import type {
  CompatibilityMatrixRow,
  CompatibilityMatrixStatus,
  InterruptionCapability,
  NativeSteeringCapability,
  ProviderFamily,
} from "@t3tools/contracts/factoryProviders";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import { factoryProvidersEnvironment, setDeploymentProviderEnabled } from "./compatibilityRpc";

type Translate = ReturnType<typeof useGT>;

export interface CompatibilityMatrixPanelProps {
  readonly rows: ReadonlyArray<CompatibilityMatrixRow>;
  readonly generatedAtMs?: number | null;
  readonly canToggleDeployment?: boolean;
  readonly pendingToggleKeys?: ReadonlySet<string>;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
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

  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const filteredRows = rows.filter((row) => {
    if (selectedOs !== "all" && row.os !== selectedOs) return false;
    if (!showUntested && (row.status === "untested" || row.profile === null)) return false;
    return (
      !term ||
      [
        row.family,
        familyDisplayName(row.family, gt),
        row.harnessName,
        row.profile?.modelId,
        row.status,
        row.profile?.track,
        ...(row.profile?.supportedRoles ?? []),
        ...(row.profile?.unsupportedNotes ?? []),
      ].some((value) => value?.toLowerCase().includes(term))
    );
  });

  const pendingScopes = new Set(
    rows
      .filter((row) => pendingToggleKeys?.has(compatibilityRowKey(row)))
      .map((row) => `${row.family}:${row.os}`),
  );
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
            {gt`Records may come from simulations. Production requires live qualification. Deployment changes affect every harness in the provider family on that OS.`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            type="search"
            size="compact"
            aria-label={gt`Search compatibility`}
            placeholder={gt`Find a model, harness, role or limitation`}
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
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

      <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span role="status">
          {props.refreshing
            ? gt`Loading compatibility records…`
            : gt`Showing ${filteredRows.length} of ${rows.length}`}
        </span>
        {props.generatedAtMs != null && (
          <span>{gt`Snapshot ${new Date(props.generatedAtMs).toLocaleString()}`}</span>
        )}
        {(search || selectedOs !== "all" || !showUntested) && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setSearch("");
              setSelectedOs("all");
              setShowUntested(true);
            }}
          >{gt`Reset filters`}</Button>
        )}
        {props.onRefresh && (
          <Button
            size="sm"
            variant="outline"
            disabled={props.refreshing}
            onClick={props.onRefresh}
          >{gt`Refresh records`}</Button>
        )}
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

      {rows.length === 0 && (props.refreshing || errorMessage) ? null : filteredRows.length ===
        0 ? (
        <p data-testid="compat-empty-state" className="text-2xs text-muted-foreground">
          {rows.length
            ? gt`No compatibility matrix rows match the current filter.`
            : gt`No compatibility records received. Refresh to check again.`}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table
            data-testid="compat-matrix-table"
            className="w-full min-w-180 border-collapse text-left text-xs"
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
                const isPending = pendingScopes.has(`${row.family}:${row.os}`);
                const profile = row.profile;

                return (
                  <tr
                    key={rowKey}
                    data-testid={`compat-row-${row.family}-${row.os}`}
                    data-status={row.status}
                    className={isUntested ? "bg-muted/30" : undefined}
                  >
                    <td className="min-w-40 py-2 pr-2 align-top [overflow-wrap:anywhere]">
                      <div className="font-semibold text-foreground">
                        {familyDisplayName(row.family, gt)}
                      </div>
                      <div className="font-mono text-2xs text-muted-foreground">
                        {row.harnessName}
                        {profile?.modelId !== undefined && profile?.modelId !== null ? (
                          <span
                            data-testid={`compat-model-${row.family}-${row.os}`}
                            className="mt-1 block w-fit rounded border border-border bg-muted/50 px-1 py-0.25 text-foreground"
                          >
                            {profile.modelId}
                          </span>
                        ) : profile ? (
                          <span className="block text-warning-foreground">{gt`Model not recorded`}</span>
                        ) : null}
                      </div>
                      {!isUntested && profile && (
                        <details className="mt-1 max-w-52">
                          <summary className="cursor-pointer text-info">{gt`Qualification evidence`}</summary>
                          <p>{gt`Tested ${new Date(profile.qualifiedAtMs).toLocaleString()}`}</p>
                          <p>{gt`This record does not identify whether the test was live or simulated.`}</p>
                          <p>{gt`Evidence SHA-256`}</p>
                          <code className="block select-all break-all">
                            {profile.evidenceDigestSha256}
                          </code>
                        </details>
                      )}
                    </td>

                    <td className="py-2 pr-2 align-top">
                      <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-2xs uppercase text-muted-foreground">
                        {row.os}
                      </span>
                    </td>

                    <td className="py-2 pr-2 align-top">
                      <span
                        data-testid={`compat-status-${row.family}-${row.os}`}
                        className={`inline-block rounded border px-1.5 py-0.5 font-mono text-2xs font-medium ${statusBadgeClass(row.status)}`}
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
                              className={`rounded border px-1 py-0.5 font-mono text-2xs ${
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
                                className="rounded border border-destructive/35 bg-destructive/10 px-1 py-0.5 text-2xs text-destructive"
                              >
                                {gt`interactive builder forbidden`}
                              </span>
                            ) : null}
                          </div>
                          <div className="font-mono text-2xs text-muted-foreground">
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
                        <dl className="space-y-0.5 font-mono text-2xs text-muted-foreground">
                          <div>
                            {gt`Steering:`}{" "}
                            <span className="text-foreground">
                              {steeringLabel(profile.nativeSteering, gt)}
                            </span>
                            {profile.safeFallback
                              ? ` (${gt`safe fallback`})`
                              : ` (${gt`no safe fallback`})`}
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

                    <td className="max-w-xs py-2 pr-2 align-top [overflow-wrap:anywhere]">
                      {isUntested || profile === null ? (
                        <span className="text-2xs text-muted-foreground">
                          {gt`Run qualification on ${row.os} before enabling.`}
                        </span>
                      ) : row.status === "failed" || !profile.modelId ? (
                        <div className="text-destructive">
                          {gt`Blocked. Qualify the exact model again.`}{" "}
                          {profile.unsupportedNotes.join(" ")}
                        </div>
                      ) : profile.unsupportedNotes.length === 0 ? (
                        <span className="text-2xs text-muted-foreground">{gt`No notes recorded`}</span>
                      ) : (
                        <ul
                          data-testid={`compat-unsupported-${row.family}-${row.os}`}
                          className="list-disc space-y-0.5 pl-3.5 text-2xs text-warning-foreground"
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
                          aria-label={gt`Deployment for all ${familyDisplayName(row.family, gt)} harnesses on ${osFilterLabel(row.os, gt)}`}
                          disabled={
                            isPending ||
                            props.refreshing ||
                            (!row.enabledForDeployment &&
                              (isUntested || row.status === "failed" || !profile?.modelId))
                          }
                          onClick={() => void onToggleEnabled(row, !row.enabledForDeployment)}
                          className={`rounded border px-2 py-0.5 font-mono text-2xs font-medium disabled:opacity-50 ${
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
                          className={`inline-block rounded border px-1.5 py-0.5 font-mono text-2xs ${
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
    } catch {
      setErrorMessage(
        gt`Could not confirm the change. Refresh records before retrying. Only global operators can change deployment settings.`,
      );
      matrixQuery.refresh();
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
      refreshing={matrixQuery.isPending}
      onRefresh={() => {
        setErrorMessage(null);
        matrixQuery.refresh();
      }}
      canToggleDeployment={canToggleDeployment && matrixQuery.isSuccess}
      pendingToggleKeys={pendingKeys}
      errorMessage={
        matrixQuery.error
          ? gt`Could not load compatibility records. Check your connection and refresh.`
          : errorMessage
      }
      onToggleEnabled={handleToggleEnabled}
    />
  );
}
