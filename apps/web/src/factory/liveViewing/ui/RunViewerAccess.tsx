import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useRef, useState } from "react";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { grantLiveViewingRunViewer, revokeLiveViewingViewer } from "./liveViewingRpc";

interface RunViewerAccessProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly runId: FactoryRunId;
  readonly onRevoked: (viewerId: SteeringAuthorId) => void;
}

export function RunViewerAccess(props: RunViewerAccessProps) {
  const scope = JSON.stringify([props.environmentId, props.projectId, props.runId]);
  return <RunViewerAccessForm key={scope} {...props} />;
}

function RunViewerAccessForm({ environmentId, projectId, runId, onRevoked }: RunViewerAccessProps) {
  const details = useRef<HTMLDetailsElement>(null);
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [viewer, setViewer] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const changeAccess = async (grant: boolean) => {
    if (!viewer.trim() || busy) return;
    const viewerId = SteeringAuthorId.make(viewer.trim());
    const input = { projectId, runId, viewerId };
    setBusy(true);
    setNotice(null);
    setFailed(false);
    try {
      if (grant) {
        const result = await grantLiveViewingRunViewer(registry, environmentId, input);
        if (!AsyncResult.isSuccess(result)) throw new Error();
        setNotice(gt`Viewing allowed for ${{ viewerId }} on this run.`);
      } else {
        const result = await revokeLiveViewingViewer(registry, environmentId, input);
        if (!AsyncResult.isSuccess(result)) throw new Error();
        if (details.current === null) return;
        onRevoked(viewerId);
        setNotice(
          gt`Access revoked for ${{ viewerId }}. Sessions ended: ${{ count: result.value.terminatedSessionCount }}.`,
        );
      }
    } catch {
      setFailed(true);
      setNotice(gt`Access change unconfirmed. Check your role and the viewer ID, then retry.`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details ref={details} className="rounded-md border border-border p-3 text-xs">
      <summary className="cursor-pointer font-medium">{gt`Manage viewers for this run`}</summary>
      <div className="mt-2 space-y-2 wrap-anywhere">
        <p>
          {gt`Run`} <code>{runId}</code>
        </p>
        <p className="text-muted-foreground">{gt`Viewers need project membership and permission for this run. Permission survives session expiry. Revoking access ends current sessions on this run.`}</p>
        <label className="grid gap-1">
          {gt`Viewer ID`}
          <Input
            autoComplete="off"
            value={viewer}
            disabled={busy}
            onChange={(event) => {
              setViewer(event.target.value);
              setNotice(null);
            }}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="xs"
            disabled={busy || !viewer.trim()}
            onClick={() => void changeAccess(true)}
          >{gt`Allow viewing`}</Button>
          <Button
            type="button"
            size="xs"
            variant="destructive-outline"
            disabled={busy || !viewer.trim()}
            onClick={() => void changeAccess(false)}
          >{gt`Revoke access`}</Button>
        </div>
        {notice && <p role={failed ? "alert" : "status"}>{notice}</p>}
      </div>
    </details>
  );
}
