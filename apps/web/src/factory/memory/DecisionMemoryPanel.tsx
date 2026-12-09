import { RegistryContext } from "@effect/atom-react";
import {
  type DecisionConflictPair,
  type DecisionRetrievalResult,
  type EnvironmentId,
  type FactoryProjectRole,
  type MemoryProtectionLevel,
  type ProjectId,
  type ScopedDecisionItem,
  type SteeringDecisionId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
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
    ? "border-warning/50 bg-warning/15 text-warning"
    : "border-info/40 bg-info/10 text-info";
}

function ConflictWarningSection(props: {
  readonly conflicts: ReadonlyArray<DecisionConflictPair>;
  readonly gt: Translate;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const { conflicts, gt, onOpenThread } = props;
  if (conflicts.length === 0) return null;

  return (
    <div
      data-testid="memory-conflict-warning"
      role="alert"
      className="space-y-2.5 rounded-md border border-warning/60 bg-warning/10 p-3"
    >
      <div className="space-y-0.5">
        <h4 className="font-semibold text-warning">
          {gt`Conflicting Project Decisions Detected`} ({conflicts.length})
        </h4>
        <p className="text-2xs text-muted-foreground">
          {gt`Competing current decisions with overlapping scope are shown side-by-side and are never silently merged.`}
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
                    {decision.protectionLevel}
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
  const {
    projectId,
    result,
    supersededTrail = [],
    canManageMemory = false,
    onToggleRetrievalEnabled,
    onSetProtection,
    onDeleteDecision,
    onOpenThread,
  } = props;

  const [toggling, setToggling] = useState(false);
  const [busyDecisionId, setBusyDecisionId] = useState<SteeringDecisionId | null>(null);

  const handleToggleRetrieval = async () => {
    if (!canManageMemory || !onToggleRetrievalEnabled) return;
    setToggling(true);
    try {
      await onToggleRetrievalEnabled(!result.retrievalEnabled);
    } finally {
      setToggling(false);
    }
  };

  const handleToggleProtection = async (decision: ScopedDecisionItem) => {
    if (!canManageMemory || !onSetProtection) return;
    const nextLevel: MemoryProtectionLevel =
      decision.protectionLevel === "project_restricted" ? "project_standard" : "project_restricted";
    setBusyDecisionId(decision.decisionId);
    try {
      await onSetProtection(decision.decisionId, nextLevel);
    } finally {
      setBusyDecisionId(null);
    }
  };

  const handleDelete = async (decision: ScopedDecisionItem) => {
    if (!canManageMemory || !onDeleteDecision) return;
    setBusyDecisionId(decision.decisionId);
    try {
      await onDeleteDecision(decision.decisionId, "Purged from decision memory UI");
    } finally {
      setBusyDecisionId(null);
    }
  };

  return (
    <section
      data-testid="decision-memory-panel"
      aria-label={gt`Project decision memory`}
      className="space-y-3 rounded-md border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold text-foreground">{gt`Scoped Decision Memory`}</h3>
            <span
              data-testid="memory-project-badge"
              className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
            >
              {projectId}
            </span>
          </div>
          <p className="text-2xs text-muted-foreground">
            {gt`Strictly filtered to this project; superseded decisions are excluded from active retrieval.`}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span
            data-testid="memory-retrieval-status-badge"
            className={`rounded border px-2 py-0.5 font-mono text-3xs ${
              result.retrievalEnabled
                ? "border-success/40 bg-success/10 text-success"
                : "border-border bg-muted text-muted-foreground"
            }`}
          >
            {result.retrievalEnabled ? gt`Retrieval enabled` : gt`Retrieval disabled`}
          </span>

          {canManageMemory && onToggleRetrievalEnabled ? (
            <button
              type="button"
              role="switch"
              aria-checked={result.retrievalEnabled}
              data-testid="memory-retrieval-toggle"
              disabled={toggling}
              onClick={() => void handleToggleRetrieval()}
              className="rounded border border-border bg-muted/30 px-2.5 py-1 text-2xs font-medium text-foreground hover:bg-muted/60 disabled:opacity-50"
            >
              {toggling
                ? gt`Updating…`
                : result.retrievalEnabled
                  ? gt`Disable retrieval`
                  : gt`Enable retrieval`}
            </button>
          ) : null}
        </div>
      </div>

      {!result.retrievalEnabled ? (
        <div
          data-testid="memory-retrieval-disabled-state"
          className="rounded border border-border bg-muted/20 p-3 text-2xs text-muted-foreground"
        >
          {gt`Decision memory retrieval is disabled for this project. Stored decisions remain preserved and will resume when re-enabled.`}
        </div>
      ) : (
        <>
          <ConflictWarningSection
            conflicts={result.conflicts}
            gt={gt}
            onOpenThread={onOpenThread}
          />

          {result.currentDecisions.length === 0 ? (
            <div
              data-testid="memory-empty-state"
              className="rounded border border-dashed border-border p-3 text-center text-2xs text-muted-foreground"
            >
              {gt`No active scoped decisions retrieved for this project.`}
            </div>
          ) : (
            <div className="space-y-2" data-testid="memory-decision-list">
              {result.currentDecisions.map((decision) => {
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
                          {protectionBadgeLabel(decision.protectionLevel, gt)} (
                          {decision.protectionLevel})
                        </span>
                        <span
                          data-testid={`memory-intent-rev-${decision.decisionId}`}
                          className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
                        >
                          {gt`Intent rev`} {decision.intentRevision}
                        </span>
                      </div>

                      {canManageMemory ? (
                        <div className="flex items-center gap-1.5">
                          {onSetProtection ? (
                            <button
                              type="button"
                              data-testid={`memory-protection-toggle-${decision.decisionId}`}
                              disabled={isBusy}
                              onClick={() => void handleToggleProtection(decision)}
                              className="rounded border border-border bg-background px-2 py-0.5 text-3xs text-foreground hover:bg-muted/50 disabled:opacity-50"
                            >
                              {decision.protectionLevel === "project_restricted"
                                ? gt`Make standard`
                                : gt`Mark restricted`}
                            </button>
                          ) : null}
                          {onDeleteDecision ? (
                            <button
                              type="button"
                              data-testid={`memory-delete-button-${decision.decisionId}`}
                              disabled={isBusy}
                              onClick={() => void handleDelete(decision)}
                              className="rounded border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-3xs text-destructive hover:bg-destructive/20 disabled:opacity-50"
                            >
                              {gt`Purge`}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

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
                        <span data-testid={`memory-owner-${decision.decisionId}`}>
                          {gt`Owner`}: <span className="font-mono">{decision.ownerId}</span>
                        </span>
                        <span>
                          {gt`Source thread`}:{" "}
                          {onOpenThread ? (
                            <button
                              type="button"
                              data-testid={`memory-thread-link-${decision.decisionId}`}
                              onClick={() => onOpenThread(decision.sourceThreadId)}
                              className="font-mono text-info underline hover:opacity-80"
                            >
                              {decision.sourceThreadId}
                            </button>
                          ) : (
                            <a
                              href={`#thread-${decision.sourceThreadId}`}
                              data-testid={`memory-thread-link-${decision.decisionId}`}
                              className="font-mono text-info underline"
                            >
                              {decision.sourceThreadId}
                            </a>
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

          {supersededTrail.length > 0 ? (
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

/**
 * Connected Milestone F Wave 2 drop-in wrapper for `FactoryFSlot` wired to `factoryMemoryEnvironment`.
 */
export function DecisionMemoryPanelConnected(props: DecisionMemoryPanelConnectedProps) {
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, actorRoles, query, onOpenThread } = props;

  const decisionsQuery = useEnvironmentQuery(
    factoryMemoryEnvironment.retrieveDecisions({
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
    await setProjectMemoryRetrievalEnabled(registry, environmentId, {
      projectId,
      enabled,
    });
    decisionsQuery.refresh();
  };

  const handleSetProtection = async (
    decisionId: SteeringDecisionId,
    protectionLevel: MemoryProtectionLevel,
  ) => {
    await setMemoryDecisionProtection(registry, environmentId, {
      projectId,
      decisionId,
      protectionLevel,
    });
    decisionsQuery.refresh();
  };

  const handleDeleteDecision = async (decisionId: SteeringDecisionId, reason: string) => {
    await deleteMemoryDecision(registry, environmentId, {
      projectId,
      decisionId,
      reason: TrimmedNonEmptyString.make(reason),
    });
    decisionsQuery.refresh();
  };

  return (
    <DecisionMemoryPanel
      projectId={projectId}
      result={result}
      canManageMemory={canManageProjectMemory(actorRoles)}
      onToggleRetrievalEnabled={handleToggleRetrieval}
      onSetProtection={handleSetProtection}
      onDeleteDecision={handleDeleteDecision}
      {...(onOpenThread !== undefined ? { onOpenThread } : {})}
    />
  );
}
