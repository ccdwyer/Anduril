import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CommandId,
  type EnvironmentId,
  type FactoryRequestId,
  type FactoryRunId,
  type PreviewCardId,
  type ProjectId,
  type ThreadId,
  TrimmedNonEmptyString,
  type VerificationArtifact,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useContext } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { DecisionRecordDrawer, type DecisionActionDraft } from "../decisions/DecisionRecordDrawer";
import { decideFactoryDecision, factoryDecisionEnvironment } from "../decisions/decisionRpc";
import { AmbientSnapshotsStrip } from "../evidence/AmbientSnapshotsStrip";
import {
  factoryEvidenceEnvironment,
  factorySnapshotEnvironment,
  grantEvidenceException,
  setSnapshotProjectConfig,
} from "../evidence/evidenceRpc";
import { VerdictSummaryTable, type GrantExceptionDraft } from "../evidence/VerdictSummaryTable";
import { VerificationArtifactViewer } from "../evidence/VerificationArtifactViewer";
import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";
import { PreviewCardList, type PreviewRevisionContext } from "./PreviewCardList";
import { factoryPreviewEnvironment, reconcileFactoryPreview } from "./previewRpc";

export interface FactoryB2PanelsProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly activeThreadId: ThreadId;
  readonly composerConnection: FactoryComposerConnection | "checking" | null;
  readonly runId?: FactoryRunId | null;
  readonly projectId?: ProjectId | null;
  readonly onRequestRevision?: (context: PreviewRevisionContext) => void;
  readonly onAnnotateScreenshot?: (artifact: VerificationArtifact) => void;
}

/**
 * Composite Milestone B2 PM UI container dropped directly into Wave 2's `FactoryB2Slot.tsx`.
 * Connects `PreviewCardList`, `VerdictSummaryTable`, `VerificationArtifactViewer`,
 * `AmbientSnapshotsStrip`, and `DecisionRecordDrawer` to the Wave 0 WS RPCs and pre-populates
 * the existing `FactoryComposerSlot` draft when the PM clicks "Request revision".
 */
export function FactoryB2Panels(props: FactoryB2PanelsProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const {
    environmentId,
    requestId,
    activeThreadId,
    composerConnection,
    runId = null,
    projectId = null,
    onRequestRevision,
    onAnnotateScreenshot,
  } = props;

  const setPrompt = useComposerDraftStore((state) => state.setPrompt);

  const previewsQuery = useEnvironmentQuery(
    factoryPreviewEnvironment.listByRequest({
      environmentId,
      input: { requestId },
    }),
  );

  const artifactsQuery = useEnvironmentQuery(
    factoryEvidenceEnvironment.listArtifacts({
      environmentId,
      input: runId === null ? { requestId } : { requestId, runId },
    }),
  );

  const effectiveRunId: FactoryRunId | null =
    runId ??
    previewsQuery.data?.cards[previewsQuery.data.cards.length - 1]?.runId ??
    artifactsQuery.data?.artifacts[artifactsQuery.data.artifacts.length - 1]?.runId ??
    null;

  const reportQuery = useEnvironmentQuery(
    effectiveRunId === null
      ? null
      : factoryEvidenceEnvironment.getRunReport({
          environmentId,
          input: { requestId, runId: effectiveRunId },
        }),
  );

  const snapshotsQuery = useEnvironmentQuery(
    effectiveRunId === null
      ? null
      : factorySnapshotEnvironment.listByRun({
          environmentId,
          input: { runId: effectiveRunId },
        }),
  );

  const decisionsQuery = useEnvironmentQuery(
    factoryDecisionEnvironment.listForRequest({
      environmentId,
      input: { requestId },
    }),
  );

  const cards = previewsQuery.data?.cards ?? [];
  const artifacts = artifactsQuery.data?.artifacts ?? [];
  const report = reportQuery.data ?? null;
  const snapshots = snapshotsQuery.data ?? null;
  const decisions = decisionsQuery.data?.decisions ?? [];

  // Hide completely when no B2 data is present yet (keeps stock/B1 threads uncluttered).
  if (
    cards.length === 0 &&
    artifacts.length === 0 &&
    report === null &&
    snapshots === null &&
    decisions.length === 0
  ) {
    return null;
  }

  const handleRequestRevision = (context: PreviewRevisionContext) => {
    if (onRequestRevision) {
      onRequestRevision(context);
      return;
    }
    const target = scopeThreadRef(environmentId, activeThreadId);
    const prefix = `Revision for ${context.artifactKind} (${context.artifactIdentity}, head ${context.testedHead}, intent rev ${context.intentRevision}): `;
    setPrompt(target, prefix);
  };

  const handleReconcile = async (cardId: PreviewCardId) => {
    await reconcileFactoryPreview(registry, environmentId, { cardId }).finally(
      previewsQuery.refresh,
    );
  };

  const handleGrantException = async (draft: GrantExceptionDraft) => {
    if (effectiveRunId === null) return;
    await grantEvidenceException(registry, environmentId, {
      commandId: CommandId.make(`waiver:${randomUUID()}`),
      requestId,
      runId: effectiveRunId,
      criterionId: draft.criterionId,
      rationale: TrimmedNonEmptyString.make(draft.rationale),
      alternativesConsidered: [...draft.alternativesConsidered],
    }).finally(() => {
      reportQuery.refresh();
      decisionsQuery.refresh();
    });
  };

  const handleToggleSnapshots = async (enabled: boolean) => {
    const resolvedProjectId = projectId ?? snapshots?.config.projectId ?? null;
    if (resolvedProjectId === null) return;
    await setSnapshotProjectConfig(registry, environmentId, {
      projectId: resolvedProjectId,
      enabled,
    }).finally(snapshotsQuery.refresh);
  };

  const handleDecide = async (draft: DecisionActionDraft) => {
    await decideFactoryDecision(registry, environmentId, {
      commandId: CommandId.make(`decide:${randomUUID()}`),
      decisionId: draft.decisionId,
      action: draft.action,
      seenBinding: draft.seenBinding,
      rationale: draft.rationale,
      alternativesConsidered: [...draft.alternativesConsidered],
    }).finally(() => {
      decisionsQuery.refresh();
      reportQuery.refresh();
    });
  };

  const canOperate =
    composerConnection !== null &&
    composerConnection !== "checking" &&
    composerConnection.author !== null;

  return (
    <div
      data-testid="factory-b2-panels"
      aria-label={gt`Verification and preview panels`}
      className="mb-2 space-y-2"
    >
      {cards.length > 0 ? (
        <PreviewCardList
          cards={cards}
          onRequestRevision={handleRequestRevision}
          {...(canOperate ? { onReconcile: handleReconcile } : {})}
        />
      ) : null}

      {report !== null ? (
        <VerdictSummaryTable
          criteria={report.criteria}
          verdicts={report.verdicts}
          accounting={report.accounting}
          acceptance={report.acceptance}
          canGrantException={canOperate}
          {...(canOperate ? { onGrantException: handleGrantException } : {})}
        />
      ) : null}

      {artifacts.length > 0 ? (
        <VerificationArtifactViewer
          artifacts={artifacts}
          {...(onAnnotateScreenshot !== undefined ? { onAnnotateScreenshot } : {})}
        />
      ) : null}

      {snapshots !== null ? (
        <AmbientSnapshotsStrip
          snapshots={snapshots.snapshots}
          usage={snapshots.usage}
          config={snapshots.config}
          {...(canOperate ? { onToggleCapture: handleToggleSnapshots } : {})}
        />
      ) : null}

      {decisions.length > 0 ? (
        <DecisionRecordDrawer
          decisions={decisions}
          {...(canOperate ? { onDecide: handleDecide } : {})}
        />
      ) : null}
    </div>
  );
}
