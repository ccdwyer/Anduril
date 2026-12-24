import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  retryableProjectCheckStatuses,
  type ProjectCheck,
} from "@t3tools/contracts/factoryExecution";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { factoryExecutionEnvironment, retryProjectCheck } from "./executionRpc";

export function ProjectCheckDetail({
  status,
  log,
  expanded = false,
}: {
  status: ProjectCheck["status"];
  log?: string | undefined;
  expanded?: boolean;
}) {
  const gt = useGT();
  const reasons = {
    restarted: gt`The server restarted. A project owner can run this check again.`,
    cancelled: gt`This check was turned off.`,
    snapshot: gt`The saved build is unavailable here. Keep the build checkout on this computer.`,
    restore: gt`Check that the committed package-lock.json matches package.json. If the npm download failed or timed out, check your connection and try again.`,
    isolation: gt`Enable sandbox-exec on macOS or Bubblewrap on Linux.`,
    missing: gt`Restore the missing script in package.json.`,
    limit: gt`The command exceeded its time or output limit. Turn off watch mode and reduce logging.`,
    tool: gt`Install Node.js, npm and the tools the script needs.`,
    error: gt`Check the server logs before the next build.`,
  };
  return (
    <>
      {status !== "passed" &&
        status !== "failed" &&
        status !== "pending" &&
        status !== "running" && <p>{reasons[status]}</p>}
      {log && (
        <details open={expanded}>
          <summary className="cursor-pointer">{gt`Log excerpt`}</summary>
          <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all text-xs">{log}</pre>
        </details>
      )}
    </>
  );
}

export function ProjectCheckResults({
  checks,
  environmentId,
  candidateId,
  isOwner,
  refresh,
}: {
  checks: readonly ProjectCheck[];
  environmentId: EnvironmentId;
  candidateId: string;
  isOwner: boolean;
  refresh: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(
    factoryExecutionEnvironment.retryProjectCheck.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function retry(script: ProjectCheck["script"]) {
    setBusy(true);
    try {
      const response = await retryProjectCheck(registry, environmentId, { candidateId, script });
      setError(!AsyncResult.isSuccess(response) || !response.value);
    } catch {
      setError(true);
    }
    setBusy(false);
    refresh();
  }
  return (
    <section className="min-w-0 space-y-2 rounded-lg border p-3 text-sm">
      <h4 className="font-medium">{gt`Project checks`}</h4>
      <p className="text-xs text-muted-foreground">{gt`These results do not affect approval or delivery.`}</p>
      {checks.map(({ script, status, command, head, log, changed }) => (
        <div className="min-w-0 space-y-1 border-t pt-2" key={script}>
          <div className="flex flex-wrap justify-between gap-1">
            <code>{command}</code>
            <strong>
              {status === "passed"
                ? gt`Passed on this build`
                : status === "failed"
                  ? gt`Failed on this build`
                  : status === "pending"
                    ? gt`Queued`
                    : status === "running"
                      ? gt`Running`
                      : gt`Couldn’t run`}
            </strong>
          </div>
          <code className="block break-all text-xs text-muted-foreground">{head}</code>
          <ProjectCheckDetail status={status} log={log} />
          {changed.length > 0 && (
            <div className="rounded-md bg-muted p-2">
              <p className="font-medium">{gt`This build changed its own checks`}</p>
              <p>{gt`Other files may also affect the result.`}</p>
              {changed.map((name) => (
                <code key={name} className="block break-all text-xs">
                  {name}
                </code>
              ))}
            </div>
          )}
          {retryableProjectCheckStatuses.includes(status) && isOwner && allowed && (
            <Button
              size="compact"
              variant="outline"
              disabled={busy}
              onClick={() => void retry(script)}
            >{gt`Run again`}</Button>
          )}
        </div>
      ))}
      {error && (
        <p role="alert">{gt`Check that this project check is still turned on, then refresh.`}</p>
      )}
    </section>
  );
}
