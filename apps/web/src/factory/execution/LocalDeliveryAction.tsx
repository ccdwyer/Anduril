import type { Ref } from "react";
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
