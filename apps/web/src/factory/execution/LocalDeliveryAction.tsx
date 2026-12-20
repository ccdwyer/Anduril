import type { FactoryExecutionGetCorrelationResult } from "@t3tools/contracts";
import { useState, type Ref } from "react";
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
