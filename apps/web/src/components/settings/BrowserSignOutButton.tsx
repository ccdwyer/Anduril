import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { signOutBrowser } from "../../environments/primary/browserSignOut";
import { Button } from "../ui/button";

export function BrowserSignOutButton({
  environmentId,
  sessionId,
}: {
  environmentId: EnvironmentId;
  sessionId: AuthSessionId;
}) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const confirm = async () => {
    const confirmed = await requestConfirmDialog(
      [
        gt`Sign out of this server in every tab of this browser? This clears its saved drafts and cached chats here. Other servers and Anduril Connect stay connected.`,
        gt`To return, ask for a new pairing link. If you own the project, run anduril pair --recover-owner on the server computer. From source, run node apps/server/dist/bin.mjs pair --recover-owner.`,
      ].join("\n\n"),
      { initialFocus: "cancel", variant: "destructive" },
    );
    if (!confirmed) return;
    setPending(true);
    setFailed(false);
    try {
      await signOutBrowser(environmentId, sessionId);
    } catch {
      setPending(false);
      setFailed(true);
    }
  };
  return (
    <div className="min-w-0 space-y-1">
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={pending}
        onClick={() => void confirm()}
      >
        {gt`Sign out of this browser`}
      </Button>
      {failed && (
        <p
          role="alert"
          className="text-xs text-destructive"
        >{gt`Could not confirm sign-out. Reload this page and try again.`}</p>
      )}
    </div>
  );
}
