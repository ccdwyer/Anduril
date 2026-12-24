import type { MessageResolver } from "../../i18n/messages";
import { RegistryContext } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type {
  DecisionConflictPair,
  DecisionRetrievalResult,
  MemoryProtectionLevel,
  ScopedDecisionItem,
} from "@t3tools/contracts/factoryMemory";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { formatFullTimestamp } from "../../timestampFormat";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import {
  deleteMemoryDecision,
  factoryMemoryEnvironment,
  setMemoryDecisionProtection,
  setProjectMemoryRetrievalEnabled,
} from "./memoryRpc";

type Translate = ReturnType<typeof useGT>;

export interface DecisionMemoryPanelProps {
  readonly projectId: ProjectId;
  readonly result: DecisionRetrievalResult;
  readonly loading?: boolean;
  readonly onRefresh?: () => void;
  readonly queryError?: string | null;
  readonly supersededTrail?: ReadonlyArray<ScopedDecisionItem>;
  readonly canManageMemory?: boolean;
  readonly onToggleRetrievalEnabled?: (enabled: boolean) => void | Promise<void>;
  readonly onSetProtection?: (
    decisionId: SteeringDecisionId,
    protectionLevel: MemoryProtectionLevel,
  ) => void | Promise<void>;
  readonly onDeleteDecision?: (
    decisionId: SteeringDecisionId,
    reason: string,
  ) => void | Promise<void>;
  readonly onOpenThread?: (threadId: ThreadId) => void;
}

export interface DecisionMemoryPanelConnectedProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly query?: string;
  readonly onOpenThread?: (threadId: ThreadId) => void;
}

export function canManageProjectMemory(
  roles: ReadonlyArray<FactoryProjectRole> | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  return roles.includes("owner") || roles.includes("operator") || roles.includes("workflow_admin");
}

function protectionBadgeLabel(level: MemoryProtectionLevel, gt: Translate): string {
  return level === "project_restricted" ? gt`Restricted` : gt`Standard`;
}

function protectionBadgeClass(level: MemoryProtectionLevel): string {
  return level === "project_restricted"
    ? "border-warning/50 bg-warning/15 text-foreground"
    : "border-info/40 bg-info/10 text-foreground";
}

function ConflictWarningSection(props: {
  readonly conflicts: ReadonlyArray<DecisionConflictPair>;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const gt = useGT();
  const { conflicts, onOpenThread } = props;
  if (conflicts.length === 0) return null;

  return (
    <div
      data-testid="memory-conflict-warning"
      role="alert"
      className="space-y-2.5 rounded-md border border-warning/60 bg-warning/10 p-3"
    >
      <div className="space-y-0.5">
        <h4 className="font-semibold text-foreground">
          {gt`Conflicting Project Decisions Detected`} ({conflicts.length})
        </h4>
        <p className="text-2xs text-muted-foreground">
          {gt`Review each source before acting. A match shows the whole conflict group.`}
        </p>
      </div>

      {conflicts.map((pair) => (
        <div
          key={pair.conflictGroupKey}
          data-testid={`memory-conflict-pair-${pair.conflictGroupKey}`}
          className="space-y-2 rounded border border-warning/40 bg-background/80 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-3xs">
            <span className="font-mono font-semibold text-foreground">
              {gt`Conflict group`}: {pair.conflictGroupKey}
            </span>
            <span
              data-testid={`memory-conflict-scope-${pair.conflictGroupKey}`}
              className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-muted-foreground"
            >
              {gt`Scope`}: {pair.scopeSummary}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {pair.competingDecisions.map((decision) => (
              <article
                key={decision.decisionId}
                data-testid={`memory-conflict-card-${decision.decisionId}`}
                className="space-y-1.5 rounded border border-warning/35 bg-background p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-mono text-3xs font-semibold text-foreground">
                    {decision.decisionId}
                  </span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-3xs ${protectionBadgeClass(decision.protectionLevel)}`}
                  >
                    {protectionBadgeLabel(decision.protectionLevel, gt)}
                  </span>
                </div>
                <p className="text-xs font-medium text-foreground">{decision.rationale}</p>
                <div className="flex flex-wrap gap-1">
                  {decision.scopeKeys.map((scope) => (
                    <span
                      key={scope}
                      className="rounded border border-border bg-muted/30 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
                    >
                      {scope}
                    </span>
                  ))}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-3xs text-muted-foreground">
                  <span>
                    {gt`Owner`}: <span className="font-mono">{decision.ownerId}</span>
                  </span>
                  <span>
                    {gt`Intent rev`}: <span className="font-mono">r{decision.intentRevision}</span>
                  </span>
                  {onOpenThread ? (
                    <button
                      type="button"
                      onClick={() => onOpenThread(decision.sourceThreadId)}
                      className="font-mono text-info underline hover:opacity-80"
                    >
                      {decision.sourceThreadId}
                    </button>
                  ) : (
                    <span className="font-mono">{decision.sourceThreadId}</span>
                  )}
                </div>
              </article>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Milestone F (`F-1` / `F-2`) Scoped Decision Memory Context Panel.
 * Displays project-scoped decisions, rationale, alternatives considered, owner, source thread link,
 * intent revision, protection badges, supersession trail, per-project enable/disable toggle, and
 * explicit side-by-side dual-card conflict warnings whenever competing decisions exist.
 */
export function DecisionMemoryPanel(props: DecisionMemoryPanelProps) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const {
    projectId,
    result,
    queryError: failure = null,
    loading = false,
    onRefresh,
    supersededTrail = [],
    canManageMemory = false,
    onToggleRetrievalEnabled,
    onSetProtection,
    onDeleteDecision,
    onOpenThread,
  } = props;

  const [toggling, setToggling] = useState(false);
  const [busyDecisionId, setBusyDecisionId] = useState<SteeringDecisionId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<SteeringDecisionId | null>(null);
  const [deleteReason, setDeleteReason] = useState("");

  const [filter, setFilter] = useState("");
  const busy = toggling || busyDecisionId !== null;
  const isVisible = (item: ScopedDecisionItem) =>
    item.projectId === projectId &&
    (canManageMemory || item.protectionLevel === "project_standard");
  const isCurrent = (item: ScopedDecisionItem) =>
    isVisible(item) && item.state === "current" && item.supersededBy === null;
  const invalid =
    result.projectId !== projectId ||
    !result.currentDecisions.every(isCurrent) ||
    result.conflicts.some((pair) => !pair.competingDecisions.every(isCurrent)) ||
    supersededTrail.some((item) => !isVisible(item) || item.state !== "superseded");
  const queryError =
    failure ??
    (invalid
      ? gt`These decisions no longer match this project or your access. Refresh to check again.`
      : null);
  const term = filter.trim().toLowerCase();
  const matches = (item: ScopedDecisionItem) =>
    !term ||
    [
      item.decisionId,
      item.conflictGroupKey ?? "",
      item.ownerId,
      item.sourceThreadId,
      item.rationale,
      ...item.scopeKeys,
      ...item.alternativesConsidered,
    ].some((value) => value.toLowerCase().includes(term));
  const decisions = result.currentDecisions.filter(matches);
  const confirming =
    canManageMemory &&
    onDeleteDecision !== undefined &&
    result.retrievalEnabled &&
    decisions.some((decision) => decision.decisionId === pendingDeleteId);
  const conflicts = result.conflicts.filter((pair) => pair.competingDecisions.some(matches));

  const handleToggleRetrieval = async () => {
    if (!canManageMemory || !onToggleRetrievalEnabled) return;
    setToggling(true);
    setActionError(null);
    try {
      await onToggleRetrievalEnabled(!result.retrievalEnabled);
    } catch (error) {
      setActionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to update decision memory retrieval setting.`,
      );
    } finally {
      setToggling(false);
    }
  };

  const handleToggleProtection = async (decision: ScopedDecisionItem) => {
    if (!canManageMemory || !onSetProtection) return;
    const nextLevel: MemoryProtectionLevel =
      decision.protectionLevel === "project_restricted" ? "project_standard" : "project_restricted";
    setBusyDecisionId(decision.decisionId);
    setActionError(null);
    try {
      await onSetProtection(decision.decisionId, nextLevel);
    } catch (error) {
      setActionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to update decision protection level.`,
      );
    } finally {
      setBusyDecisionId(null);
    }
  };

  const handleRequestDelete = (decision: ScopedDecisionItem) => {
    if (!canManageMemory || !onDeleteDecision) return;
    setActionError(null);
    setPendingDeleteId(decision.decisionId);
    setDeleteReason("");
  };

  const handleCancelDelete = () => {
    setPendingDeleteId(null);
    setActionError(null);
    setDeleteReason("");
  };

  const handleConfirmDelete = async (decision: ScopedDecisionItem) => {
    if (!canManageMemory || !onDeleteDecision) return;
    const trimmedReason = deleteReason.trim();
    if (trimmedReason.length === 0) return;
    setBusyDecisionId(decision.decisionId);
    setActionError(null);
    try {
      await onDeleteDecision(decision.decisionId, trimmedReason);
      setPendingDeleteId(null);
      setDeleteReason("");
    } catch (error) {
      setActionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to purge decision from memory.`,
      );
    } finally {
      setBusyDecisionId(null);
    }
  };

  return (
    <section
      data-testid="decision-memory-panel"
      aria-label={gt`Project decision memory`}
      className="min-w-0 space-y-3 rounded-md border border-border bg-background p-3 text-xs wrap-anywhere"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold text-foreground">{gt`Scoped Decision Memory`}</h3>
            <span
              data-testid="memory-project-badge"
              className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
            >
              {projectId}
            </span>
          </div>
          <p className="text-2xs text-muted-foreground">
            {gt`Only current decisions appear here. To correct one, record a replacement in the source workflow.`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onRefresh ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || (loading && !queryError) || (confirming && !queryError)}
              onClick={() => {
                handleCancelDelete();
                setActionError(null);
                onRefresh();
              }}
            >{gt`Refresh`}</Button>
          ) : null}
          {!loading && queryError === null ? (
            <span
              data-testid="memory-retrieval-status-badge"
              className={`rounded border px-2 py-0.5 font-mono text-3xs ${
                result.retrievalEnabled
                  ? "border-success/40 bg-success/10 text-foreground"
                  : "border-border bg-muted text-muted-foreground"
              }`}
            >
              {result.retrievalEnabled ? gt`Retrieval enabled` : gt`Retrieval disabled`}
            </span>
          ) : null}

          {!loading && queryError === null && canManageMemory && onToggleRetrievalEnabled ? (
            <Button
              size="sm"
              variant="outline"
              type="button"
              role="switch"
              aria-checked={result.retrievalEnabled}
              data-testid="memory-retrieval-toggle"
              disabled={busy || confirming}
              onClick={() => void handleToggleRetrieval()}
            >
              {toggling
                ? gt`Updating…`
                : result.retrievalEnabled
                  ? gt`Disable retrieval`
                  : gt`Enable retrieval`}
            </Button>
          ) : null}
        </div>
      </div>

      {actionError && !queryError ? (
        <div
          data-testid="memory-action-error"
          role="alert"
          className="rounded border border-destructive/50 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
        >
          {actionError}
        </div>
      ) : null}

      {queryError !== null ? (
        <div
          data-testid="memory-query-error"
          role="alert"
          className="rounded border border-destructive/50 bg-destructive/10 p-3 text-2xs text-destructive"
        >
          {queryError}
        </div>
      ) : loading ? (
        <p role="status" data-testid="memory-loading">{gt`Checking decision memory…`}</p>
      ) : !result.retrievalEnabled ? (
        <div
          data-testid="memory-retrieval-disabled-state"
          className="rounded border border-border bg-muted/20 p-3 text-2xs text-muted-foreground"
        >
          {gt`Decision memory retrieval is disabled for this project. Stored decisions remain preserved and will resume when re-enabled.`}
        </div>
      ) : (
        <>
          {result.currentDecisions.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  type="search"
                  size="sm"
                  aria-label={gt`Filter retrieved decisions`}
                  placeholder={gt`Filter by text, owner, scope, thread or conflict group`}
                  value={filter}
                  disabled={busy || confirming}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </div>
              <span
                role="status"
                className="text-muted-foreground"
              >{gt`${{ shown: decisions.length }} of ${{ total: result.currentDecisions.length }} decisions`}</span>
              {filter ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || confirming}
                  onClick={() => setFilter("")}
                >{gt`Clear`}</Button>
              ) : null}
            </div>
          ) : null}
          <ConflictWarningSection conflicts={conflicts} onOpenThread={onOpenThread} />

          {decisions.length === 0 ? (
            <div
              data-testid="memory-empty-state"
              className="rounded border border-dashed border-border p-3 text-center text-2xs text-muted-foreground"
            >
              {term
                ? gt`No matches. Clear the filter to see all retrieved decisions.`
                : gt`No active scoped decisions retrieved for this project.`}
            </div>
          ) : (
            <div className="space-y-2" data-testid="memory-decision-list">
              {decisions.map((decision) => {
                const isBusy = busyDecisionId === decision.decisionId;
                return (
                  <article
                    key={decision.decisionId}
                    data-testid={`memory-decision-card-${decision.decisionId}`}
                    className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-3xs font-semibold text-foreground">
                          {decision.decisionId}
                        </span>
                        <span
                          data-testid={`memory-protection-badge-${decision.decisionId}`}
                          className={`rounded border px-1.5 py-0.5 font-mono text-3xs ${protectionBadgeClass(decision.protectionLevel)}`}
                        >
                          {protectionBadgeLabel(decision.protectionLevel, gt)}
                        </span>
                        <span
                          data-testid={`memory-intent-rev-${decision.decisionId}`}
                          className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
                        >
                          {gt`Intent rev`} {decision.intentRevision}
                        </span>
                      </div>

                      {canManageMemory ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {onSetProtection ? (
                            <Button
                              size="sm"
                              variant="outline"
                              type="button"
                              data-testid={`memory-protection-toggle-${decision.decisionId}`}
                              disabled={busy || confirming}
                              onClick={() => void handleToggleProtection(decision)}
                            >
                              {decision.protectionLevel === "project_restricted"
                                ? gt`Make standard`
                                : gt`Mark restricted`}
                            </Button>
                          ) : null}
                          {onDeleteDecision ? (
                            <Button
                              size="sm"
                              variant="destructive-outline"
                              type="button"
                              data-testid={`memory-delete-button-${decision.decisionId}`}
                              disabled={busy || confirming}
                              onClick={() => handleRequestDelete(decision)}
                            >
                              {gt`Purge`}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    {canManageMemory &&
                    pendingDeleteId === decision.decisionId &&
                    onDeleteDecision ? (
                      <div
                        data-testid={`memory-delete-confirm-panel-${decision.decisionId}`}
                        className="space-y-1.5 rounded border border-destructive/50 bg-destructive/5 p-2"
                      >
                        <p className="text-3xs font-medium text-destructive">
                          {gt`Permanently remove this decision from memory and search. The source thread stays intact. The audit log keeps your reason, so omit sensitive details.`}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Input
                            size="sm"
                            type="text"
                            data-testid={`memory-delete-reason-input-${decision.decisionId}`}
                            value={deleteReason}
                            disabled={busy}
                            onChange={(event) => setDeleteReason(event.target.value)}
                            aria-label={gt`Reason for purging decision`}
                            placeholder={gt`Reason for purging decision`}
                          />
                          <Button
                            size="sm"
                            variant="destructive"
                            type="button"
                            data-testid={`memory-delete-confirm-button-${decision.decisionId}`}
                            disabled={busy || deleteReason.trim().length === 0}
                            onClick={() => void handleConfirmDelete(decision)}
                          >
                            {isBusy ? gt`Purging…` : gt`Confirm Purge`}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            type="button"
                            data-testid={`memory-delete-cancel-button-${decision.decisionId}`}
                            disabled={busy}
                            onClick={handleCancelDelete}
                          >
                            {gt`Cancel`}
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    <p
                      data-testid={`memory-rationale-${decision.decisionId}`}
                      className="text-xs text-foreground"
                    >
                      {decision.rationale}
                    </p>

                    {decision.alternativesConsidered.length > 0 ? (
                      <div className="space-y-0.5">
                        <span className="text-3xs font-medium text-muted-foreground">
                          {gt`Alternatives considered`}:
                        </span>
                        <ul
                          data-testid={`memory-alternatives-${decision.decisionId}`}
                          className="list-disc space-y-0.5 pl-4 text-2xs text-muted-foreground"
                        >
                          {decision.alternativesConsidered.map((alternative) => (
                            <li key={alternative}>{alternative}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-1.5 text-3xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-2">
                        <time dateTime={new Date(decision.decidedAtMs).toISOString()}>
                          {formatFullTimestamp(
                            new Date(decision.decidedAtMs).toISOString(),
                            timestampFormat,
                          )}
                        </time>
                        <span data-testid={`memory-owner-${decision.decisionId}`}>
                          {gt`Owner`}: <span className="font-mono">{decision.ownerId}</span>
                        </span>
                        <span>
                          {gt`Source thread`}:{" "}
                          {onOpenThread ? (
                            <Button
                              size="sm"
                              variant="outline"
                              type="button"
                              data-testid={`memory-thread-link-${decision.decisionId}`}
                              onClick={() => onOpenThread(decision.sourceThreadId)}
                            >
                              {decision.sourceThreadId}
                            </Button>
                          ) : (
                            <span
                              data-testid={`memory-thread-link-${decision.decisionId}`}
                              className="font-mono"
                            >
                              {decision.sourceThreadId}
                            </span>
                          )}
                        </span>
                      </div>

                      <div className="flex flex-wrap gap-1">
                        {decision.scopeKeys.map((scope) => (
                          <span
                            key={scope}
                            className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs"
                          >
                            {scope}
                          </span>
                        ))}
                      </div>
                    </div>

                    {decision.supersededBy !== null ? (
                      <div
                        data-testid={`memory-superseded-by-${decision.decisionId}`}
                        className="rounded border border-warning/40 bg-warning/10 px-2 py-1 font-mono text-3xs text-warning"
                      >
                        {gt`Superseded by`}: {decision.supersededBy}
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}

          {!term && supersededTrail.length > 0 ? (
            <div
              data-testid="memory-supersession-trail"
              className="space-y-1.5 rounded border border-border bg-muted/15 p-2.5"
            >
              <h4 className="text-2xs font-semibold text-muted-foreground">
                {gt`Supersession Trail`} ({supersededTrail.length})
              </h4>
              <ul className="space-y-1 text-3xs text-muted-foreground">
                {supersededTrail.map((entry) => (
                  <li
                    key={entry.decisionId}
                    data-testid={`memory-trail-item-${entry.decisionId}`}
                    className="flex flex-wrap items-center justify-between gap-2 font-mono"
                  >
                    <span>
                      {entry.decisionId} → {entry.supersededBy ?? gt`superseded`}
                    </span>
                    <span className="truncate font-sans">{entry.rationale}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function formatMemoryRpcFailure(cause: Cause.Cause<unknown>, resolve: MessageResolver): string {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error && squashed.message.trim().length > 0) {
    return squashed.message;
  }
  if (
    typeof squashed === "object" &&
    squashed !== null &&
    "message" in squashed &&
    typeof squashed.message === "string" &&
    squashed.message.trim().length > 0
  ) {
    return squashed.message;
  }
  return formatEnvironmentQueryError(cause, resolve);
}

/**
 * Connected Milestone F Wave 2 drop-in wrapper for `FactoryFSlot` wired to `factoryMemoryEnvironment`.
 */
export function DecisionMemoryPanelConnected(props: DecisionMemoryPanelConnectedProps) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, actorRoles, query, onOpenThread } = props;

  const missingAccess = actorRoles?.length === 0;
  const decisionsQuery = useEnvironmentQuery(
    missingAccess
      ? null
      : factoryMemoryEnvironment.retrieveDecisions({
          environmentId,
          input: {
            projectId,
            ...(query !== undefined ? { query } : {}),
          },
        }),
  );

  const result: DecisionRetrievalResult = decisionsQuery.data ?? {
    projectId,
    currentDecisions: [],
    conflicts: [],
    retrievalEnabled: true,
  };

  const handleToggleRetrieval = async (enabled: boolean) => {
    const result = await setProjectMemoryRetrievalEnabled(registry, environmentId, {
      projectId,
      enabled,
    });
    if (AsyncResult.isFailure(result)) {
      decisionsQuery.refresh();
      throw new Error(formatMemoryRpcFailure(result.cause, m));
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error(gt`Retrieval status is unknown. Refresh before retrying.`);
    }
    decisionsQuery.refresh();
  };

  const handleSetProtection = async (
    decisionId: SteeringDecisionId,
    protectionLevel: MemoryProtectionLevel,
  ) => {
    const result = await setMemoryDecisionProtection(registry, environmentId, {
      projectId,
      decisionId,
      protectionLevel,
    });
    if (AsyncResult.isFailure(result)) {
      decisionsQuery.refresh();
      throw new Error(formatMemoryRpcFailure(result.cause, m));
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error(gt`Protection status is unknown. Refresh before retrying.`);
    }
    decisionsQuery.refresh();
  };

  const handleDeleteDecision = async (decisionId: SteeringDecisionId, reason: string) => {
    const result = await deleteMemoryDecision(registry, environmentId, {
      projectId,
      decisionId,
      reason: TrimmedNonEmptyString.make(reason),
    });
    if (AsyncResult.isFailure(result)) {
      decisionsQuery.refresh();
      throw new Error(formatMemoryRpcFailure(result.cause, m));
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error(gt`Purge status is unknown. Refresh before retrying.`);
    }
    decisionsQuery.refresh();
    if (!result.value.purged) {
      throw new Error(
        gt`This decision was already absent from memory. The list has been refreshed.`,
      );
    }
  };

  return (
    <DecisionMemoryPanel
      projectId={projectId}
      result={result}
      key={JSON.stringify([environmentId, projectId, query, actorRoles])}
      loading={
        decisionsQuery.isPending || (decisionsQuery.data === null && decisionsQuery.error === null)
      }
      {...(missingAccess ? {} : { onRefresh: decisionsQuery.refresh })}
      queryError={
        missingAccess
          ? gt`Project access is unavailable. Check your membership and reopen this panel.`
          : decisionsQuery.error
      }
      canManageMemory={canManageProjectMemory(actorRoles)}
      onToggleRetrievalEnabled={handleToggleRetrieval}
      onSetProtection={handleSetProtection}
      onDeleteDecision={handleDeleteDecision}
      {...(onOpenThread !== undefined ? { onOpenThread } : {})}
    />
  );
}
