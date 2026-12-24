import {
  type EnvironmentId,
  type ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { FactoryExecutionGetCorrelationResult } from "@t3tools/contracts/factoryExecution";
import { WorkItemId } from "@t3tools/contracts/factoryIntake";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useContext, useRef, useState, type Ref } from "react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { factoryIntakeEnvironment, restartIntakeWorkItem } from "../intake/intakeRpc";
import { useGT } from "gt-react";
import { Button } from "../../components/ui/button";

export function LocalDeliveryAction({
  branch,
  folder,
  count,
  busy,
  onAdd,
  buttonRef,
}: {
  branch: string;
  folder: string | null | undefined;
  count: number;
  busy: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onAdd: () => void;
}) {
  const gt = useGT();
  return (
    <div className="w-full space-y-2 wrap-anywhere">
      <p>
        {count === 1
          ? gt`This will update one file on ${{ branch }}.`
          : gt`This will update ${{ count }} files on ${{ branch }}.`}{" "}
        {folder === null ? (
          gt`No folder has this branch open. Only the branch will change.`
        ) : folder ? (
          <>
            {gt`Folder`} · <bdi className="font-medium">{folder}</bdi>
          </>
        ) : (
          gt`Files will change wherever this branch is open.`
        )}
      </p>
      <Button
        ref={buttonRef}
        size="compact"
        disabled={busy}
        onClick={onAdd}
      >{gt`Add to my project`}</Button>
    </div>
  );
}

export function RebuildLocalChange({
  environmentId,
  projectId,
  workItemId,
  canRestart,
  candidateId,
  title,
  refresh,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  workItemId: string | null | undefined;
  canRestart: boolean;
  candidateId: string;
  title: string | null;
  refresh: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(
    factoryIntakeEnvironment.restartWorkItem.permissionAtom(environmentId),
  );
  const [phase, setPhase] = useState<"idle" | "confirm" | "pending" | "queued" | "unknown">("idle");
  const sent = useRef(false);
  async function restart() {
    if (!allowed || !canRestart || !workItemId || sent.current || phase !== "confirm") return;
    sent.current = true;
    setPhase("pending");
    const result = await restartIntakeWorkItem(registry, environmentId, {
      projectId,
      workItemId: WorkItemId.make(workItemId),
      movedCandidateId: TrimmedNonEmptyString.make(candidateId),
    }).catch(() => undefined);
    setPhase(result && AsyncResult.isSuccess(result) ? "queued" : "unknown");
    refresh();
  }
  if (phase === "queued")
    return <p role="status">{gt`New build queued. Follow it on the Board.`}</p>;
  if (phase === "unknown")
    return (
      <p role="alert">{gt`Could not confirm the new build. Check the Board before trying again.`}</p>
    );
  if (workItemId === undefined)
    return (
      <p role="status">{gt`The project branch changed. Your work is safe. Refresh this review to check for a new build.`}</p>
    );
  return (
    <div className="w-full space-y-2 wrap-anywhere">
      <p>
        {title
          ? gt`“${{ title }}” was added to your project first. Your work is safe.`
          : gt`Another change was added to your project first. Your work is safe.`}
      </p>
      <p>{gt`Build this request again on the current version. The new build needs its own checks and approval.`}</p>
      {!workItemId && allowed && canRestart ? (
        <p>{gt`To start over, choose New request on the Board and include the changes you approved.`}</p>
      ) : !allowed || !canRestart ? (
        <p>{gt`Ask a project owner to start a fresh build from the approved request.`}</p>
      ) : phase === "idle" ? (
        <Button size="compact" onClick={() => setPhase("confirm")}>{gt`Build again`}</Button>
      ) : (
        <>
          <p>{gt`Starts a new run of the same approved request. This may incur charges.`}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              variant="outline"
              disabled={phase === "pending"}
              onClick={() => setPhase("idle")}
            >{gt`Cancel`}</Button>
            <Button
              size="compact"
              disabled={phase === "pending"}
              onClick={() => void restart()}
            >{gt`Confirm new build`}</Button>
          </div>
        </>
      )}
    </div>
  );
}

export function LocalUndoAction({
  undo,
  busy,
  onUndo,
}: {
  undo: NonNullable<FactoryExecutionGetCorrelationResult["localUndo"]>;
  busy: boolean;
  onUndo: () => void;
}) {
  const gt = useGT();
  const [confirming, setConfirming] = useState(false);
  if (undo.issue) return <p role="alert">{undo.issue}</p>;
  if (undo.completed || !undo.paths.length) return null;
  return confirming ? (
    <div className="space-y-2 wrap-anywhere">
      <p className="font-medium">
        {gt`Undo this change?`} <bdi>{undo.title}</bdi>
      </p>
      <p>{gt`This adds a new commit that undoes the whole change, including every ticket in the feature. Later work in other files stays in place.`}</p>
      <ul className="max-h-48 overflow-auto">
        {undo.paths.map((path) => (
          <li key={path}>
            <bdi className="whitespace-pre-wrap font-mono">{path}</bdi>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          size="compact"
          variant="outline"
          disabled={busy}
          onClick={() => setConfirming(false)}
        >{gt`Cancel`}</Button>
        <Button
          size="compact"
          disabled={busy}
          onClick={() => {
            setConfirming(false);
            onUndo();
          }}
        >{gt`Confirm undo`}</Button>
      </div>
    </div>
  ) : (
    <Button
      size="compact"
      variant="outline"
      disabled={busy}
      onClick={() => setConfirming(true)}
    >{gt`Undo this change`}</Button>
  );
}
