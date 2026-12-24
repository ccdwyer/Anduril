import { type EnvironmentId, PositiveInt, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowDefinitionSummary,
  WorkflowDefinitionV1,
  WorkflowDraftRecord,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { diffLines } from "diff";
import { useGT } from "gt-react";
import { memo, useState } from "react";
import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import type { factoryAuthoringEnvironment } from "./authoringRpc";
import { canonicalizeForSemanticDiff, workflowDefinitionDigest } from "./GraphSerializer";

function indexedChanges(before: string, after: string) {
  const changes = diffLines(before, after, { maxEditLength: 1200 });
  let offset = 0;
  return changes?.map((chunk) => {
    const start = offset;
    offset += chunk.count;
    return { chunk, start };
  });
}

function changeSummary(
  before: WorkflowDefinitionV1,
  after: WorkflowDefinitionV1,
  gt: ReturnType<typeof useGT>,
) {
  const changes: string[] = [];
  if (before.entryNodeId !== after.entryNodeId)
    changes.push(gt`Entry step: ${{ from: before.entryNodeId }} → ${{ to: after.entryNodeId }}`);
  const oldNodes = new Map(before.nodes.map((node) => [node.nodeId, node]));
  const newNodes = new Map(after.nodes.map((node) => [node.nodeId, node]));
  for (const id of new Set([...oldNodes.keys(), ...newNodes.keys()])) {
    const left = oldNodes.get(id);
    const right = newNodes.get(id);
    const from = left?.kind === "approval_gate" ? left.approvalGate.requiredRole : gt`None`;
    const to = right?.kind === "approval_gate" ? right.approvalGate.requiredRole : gt`None`;
    if (from !== to) changes.push(gt`Approval · ${{ id }}: ${{ from }} → ${{ to }}`);
    else if (!left) changes.push(gt`Added step · ${{ id }}`);
    else if (!right) changes.push(gt`Removed step · ${{ id }}`);
    else if (JSON.stringify(left) !== JSON.stringify(right))
      changes.push(gt`Changed step · ${{ id }}`);
  }
  for (const key of new Set([
    ...Object.keys(before.pinnedTemplates),
    ...Object.keys(after.pinnedTemplates),
  ])) {
    const from = Object.hasOwn(before.pinnedTemplates, key)
      ? before.pinnedTemplates[key]
      : gt`None`;
    const to = Object.hasOwn(after.pinnedTemplates, key) ? after.pinnedTemplates[key] : gt`None`;
    if (from !== to) changes.push(gt`Template · ${{ key }}: ${{ from }} → ${{ to }}`);
  }
  if (JSON.stringify(before.edges) !== JSON.stringify(after.edges))
    changes.push(
      gt`Routing changed · ${{ from: before.edges.length }} → ${{ to: after.edges.length }} connections`,
    );
  if (before.name !== after.name || before.description !== after.description)
    changes.push(gt`Workflow name or description changed`);
  if (JSON.stringify(before.extensions) !== JSON.stringify(after.extensions))
    changes.push(gt`Workflow settings changed`);
  return changes;
}

const VersionDiff = memo(function VersionDiff({
  before,
  after,
}: {
  before: WorkflowDefinitionV1;
  after: WorkflowDefinitionV1;
}) {
  const gt = useGT();
  const left = canonicalizeForSemanticDiff(before);
  const right = canonicalizeForSemanticDiff(after);
  const changes = indexedChanges(left, right);
  if (left === right)
    return <p className="text-muted-foreground">{gt`No changes between these versions.`}</p>;
  // Compare the same key-sorted values as the line diff, regardless of insertion order.
  const summary = changeSummary(JSON.parse(left), JSON.parse(right), gt);
  return (
    <>
      {summary.length ? (
        <ul className="max-h-36 space-y-1 overflow-auto rounded-md bg-muted/40 p-2 text-xs wrap-anywhere">
          {summary.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : null}
      {!changes ? (
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <pre className="max-h-64 overflow-auto bg-destructive/5 p-2">{left}</pre>
          <pre className="max-h-64 overflow-auto bg-success/5 p-2">{right}</pre>
        </div>
      ) : (
        <pre
          data-testid="workflow-version-diff"
          className="max-h-72 overflow-auto rounded-md border border-border bg-muted/20 font-mono text-2xs leading-5"
        >
          {changes.map(({ chunk, start }) => {
            const lines = chunk.value.replace(/\n$/, "").split("\n");
            const sign = chunk.added ? "+ " : chunk.removed ? "− " : "  ";
            const visible =
              !chunk.added && !chunk.removed && lines.length > 7
                ? [...lines.slice(0, 3), "…", ...lines.slice(-3)]
                : lines;
            return (
              <span
                key={start}
                className={
                  chunk.added
                    ? "block min-w-fit bg-success/10 text-success"
                    : chunk.removed
                      ? "block min-w-fit bg-destructive/10 text-destructive"
                      : "block min-w-fit text-muted-foreground"
                }
              >
                {visible.map((line) => sign + line).join("\n")}
              </span>
            );
          })}
        </pre>
      )}
    </>
  );
});

interface Props {
  getDefinition: typeof factoryAuthoringEnvironment.getDefinition;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  summary: WorkflowDefinitionSummary;
  draft: WorkflowDraftRecord | null;
  versions: ReadonlyArray<number>;
  onRollback?: (
    targetVersion: number,
    reason: string,
    expectedActiveVersion: number,
    targetDigest: Sha256Hex,
  ) => Promise<string | null>;
  onReasonChange?: (dirty: boolean) => void;
  onRefresh: () => void;
  onClose: () => void;
}

export function WorkflowHistory({
  getDefinition,
  environmentId,
  projectId,
  summary,
  draft,
  versions,
  onRollback,
  onReasonChange,
  onRefresh,
  onClose,
}: Props) {
  const gt = useGT();
  const { workflowId, activeVersion } = summary;
  const [target, setTarget] = useState(draft ? 0 : (activeVersion ?? summary.latestVersion));
  const [source, setSource] = useState(
    (draft ? activeVersion : null) ??
      [...versions].reverse().find((v) => v !== target) ??
      summary.latestVersion,
  );
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const versionQuery = (version: number) =>
    version > 0
      ? getDefinition({
          environmentId,
          input: { workflowId, projectId, version: PositiveInt.make(version) },
        })
      : null;
  const left = useEnvironmentQuery(versionQuery(source));
  const right = useEnvironmentQuery(versionQuery(target));
  const record = left.data?.record;
  const comparison = target === 0 ? null : right.data?.record;
  const before = record?.definition;
  const after = target === 0 ? draft?.definition : comparison?.definition;
  const loaded =
    before &&
    after &&
    before.projectId === projectId &&
    after.projectId === projectId &&
    before.workflowId === workflowId &&
    after.workflowId === workflowId &&
    before.version === source &&
    (target === 0 || after.version === target);
  const inconsistent =
    loaded &&
    (record.isActive !== (source === activeVersion) ||
      (comparison && comparison.isActive !== (target === activeVersion)) ||
      record.canonicalSha256 !== workflowDefinitionDigest(before) ||
      (comparison && comparison.canonicalSha256 !== workflowDefinitionDigest(after)) ||
      (summary.canonicalSha256 !== null &&
        ((source === activeVersion && record.canonicalSha256 !== summary.canonicalSha256) ||
          (target === activeVersion && comparison?.canonicalSha256 !== summary.canonicalSha256))));
  const loadError =
    left.error ??
    right.error ??
    (inconsistent || (before && (after || target === 0) && !loaded)
      ? gt`These versions do not match the saved workflow. Reload before rolling back.`
      : null);
  const versionOptions = [...versions].reverse().map((version) => (
    <option key={version} value={version}>
      {version === activeVersion ? gt`v${{ version }} · Active` : `v${version}`}
    </option>
  ));
  const canRollback =
    activeVersion !== null &&
    target === activeVersion &&
    source !== activeVersion &&
    versions.includes(source);
  const compare = (from: number, to: number) => {
    setSource(from);
    setTarget(to);
    setReason("");
    onReasonChange?.(false);
    setError(null);
  };
  const rollback = async () => {
    if (!onRollback || !loaded || loadError || !reason.trim() || busy || !canRollback) return;
    setBusy(true);
    try {
      const failure = await onRollback(source, reason.trim(), target, record.canonicalSha256);
      if (failure) setError(failure);
      else {
        // The canvas shares the previously inactive version cached by this comparison.
        left.refresh();
        onClose();
      }
    } catch {
      setError(gt`Could not change the active workflow version.`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset
      data-testid="workflow-history"
      disabled={busy}
      className="min-w-0 space-y-3 rounded-lg border border-border bg-background p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{gt`Compare versions`}</h3>
        <select
          className="rounded border border-border bg-background p-1"
          aria-label={gt`Earlier version`}
          value={source}
          onChange={(event) => compare(Number(event.target.value), target)}
        >
          {versionOptions}
        </select>
        <span aria-hidden>→</span>
        <select
          className="rounded border border-border bg-background p-1"
          aria-label={gt`Compare with`}
          value={target}
          onChange={(event) => compare(source, Number(event.target.value))}
        >
          {draft ? (
            <option value={0}>{gt`Saved draft · r${{ revision: draft.draftRevision }}`}</option>
          ) : null}
          {versionOptions}
        </select>
        <Button
          className="ms-auto"
          size="compact"
          variant="ghost"
          onClick={onClose}
        >{gt`Close`}</Button>
      </div>
      {loadError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          {loadError}
          <Button
            size="compact"
            variant="outline"
            disabled={left.isPending || right.isPending}
            onClick={() => {
              onRefresh();
              left.refresh();
              if (target !== 0 && target !== source) right.refresh();
            }}
          >{gt`Retry`}</Button>
        </div>
      ) : loaded && record ? (
        <>
          <div className="space-y-1 text-muted-foreground wrap-anywhere">
            {(
              [
                ["−", record],
                ["+", comparison],
              ] as const
            ).map(([sign, item]) =>
              item ? (
                <p key={sign}>
                  <code>{sign}</code>{" "}
                  {gt`v${{ version: item.definition.version }} published by ${{ publisher: item.publishedBy }} on ${{ date: new Date(item.publishedAtMs).toLocaleString() }}`}{" "}
                  · <code>{item.canonicalSha256.slice(0, 12)}</code>
                </p>
              ) : draft ? (
                <p key="draft">
                  <code>+</code> {gt`Saved draft · r${{ revision: draft.draftRevision }}`}
                </p>
              ) : null,
            )}
          </div>
          <VersionDiff before={before} after={after} />
          {source !== activeVersion && !canRollback && activeVersion !== null ? (
            <Button
              size="compact"
              variant="outline"
              disabled={!versions.includes(activeVersion)}
              onClick={() => compare(source, activeVersion)}
            >{gt`Compare with active v${{ version: activeVersion }}`}</Button>
          ) : null}
          {canRollback && onRollback ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="w-full text-muted-foreground">{gt`Change the default from v${{ from: activeVersion }} to v${{ to: source }} for new runs. Pinned runs keep their original versions.`}</p>
              <input
                aria-label={gt`Reason for rollback`}
                placeholder={gt`Reason for rollback`}
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5"
                value={reason}
                onChange={(e) => {
                  setReason(e.currentTarget.value);
                  onReasonChange?.(!!e.currentTarget.value);
                }}
              />
              <Button
                data-testid="workflow-history-rollback"
                variant="outline"
                size="compact"
                disabled={!reason.trim()}
                onClick={() => void rollback()}
              >{gt`Make v${{ version: source }} active`}</Button>
            </div>
          ) : null}
        </>
      ) : (
        <p role="status">{gt`Loading versions…`}</p>
      )}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
