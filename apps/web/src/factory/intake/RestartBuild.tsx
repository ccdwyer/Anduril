import { restoredApproval } from "@t3tools/shared/factoryBoardStatus";
import { remoteOutcome } from "@t3tools/shared/factoryInbox";
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntakeError,
  type FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../../components/ui/button";
import { restartIntakeWorkItem } from "./intakeRpc";

const isFactoryIntakeError = Schema.is(FactoryIntakeError);
const PULL_REQUEST_REFUSAL = "This request already has a pull request";
const SIGN_IN_REFUSAL = "Sign in with the configured identity provider";

/** The server offers this to owners only, for a build that failed to start or whose run failed. */
export function RestartBuild({
  environmentId,
  operation,
  refresh,
  size = "compact",
  primary = true,
}: {
  environmentId: EnvironmentId;
  operation: FactoryWorkItemOperation | null | undefined;
  refresh: () => void;
  size?: "compact" | "sm";
  /** False when another button is the next step. */
  primary?: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [pending, setPending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [confirmedRun, setConfirmedRun] = useState<string | null>(null);
  const restartable = operation?.restartable;
  if (!operation || !restartable || remoteOutcome(operation, gt)?.settle) return null;
  if (restartable === "pull_request")
    return (
      <p className="w-full text-xs">
        {gt`This request already has a pull request; continue from the build review.`}
      </p>
    );
  function refusal(result: AsyncResult.AsyncResult<unknown, unknown> | undefined) {
    const error =
      result && AsyncResult.isFailure(result)
        ? Option.getOrNull(Cause.findErrorOption(result.cause))
        : null;
    if (!isFactoryIntakeError(error))
      return gt`Check the build's latest state before trying again.`;
    switch (error.reason) {
      case "not_permitted":
        return error.message.startsWith(SIGN_IN_REFUSAL)
          ? gt`Sign in with SSO to check your project access.`
          : gt`Only a project owner can start this build again.`;
      case "store":
        return gt`Intake storage or the audit log is unavailable. Nothing was restarted.`;
      case "not_found":
        return gt`This build no longer exists.`;
      case "invalid_input":
        if (error.message === "Confirm the repository and turn on builds in Project setup first.")
          return gt`Confirm the repository and turn on builds in Project setup first.`;
        return error.message.startsWith(PULL_REQUEST_REFUSAL)
          ? gt`This request already has a pull request; continue from the build review.`
          : gt`This build is no longer failed, so it was not started again. Someone may already have started it.`;
      default:
        return gt`Check the build's latest state before trying again.`;
    }
  }
  const restored = restoredApproval(operation);
  const unknown = operation.buildNotice === "remote_unknown";
  if (unknown && (!operation.runId || restartable !== "run")) return null;
  const confirming = unknown && confirmedRun === operation.runId;
  const unchanged = restartable === "run" && operation.runError?.includes("(no_commit_advance)");
  async function restart() {
    if (!operation) return;
    setConfirmedRun(null);
    setPending(true);
    setRefused(null);
    const result = await restartIntakeWorkItem(registry, environmentId, {
      projectId: operation.projectId,
      workItemId: operation.workItemId,
    }).catch(() => undefined);
    setPending(false);
    if (!result || !AsyncResult.isSuccess(result)) setRefused(refusal(result));
    refresh();
  }
  return (
    <>
      {confirming && (
        <Button
          type="button"
          size={size}
          variant="outline"
          disabled={pending}
          onClick={() => setConfirmedRun(null)}
        >{gt`Cancel`}</Button>
      )}
      {restartable === "run" && (!unknown || confirming) && (
        <p className="w-full text-xs">
          {restored
            ? gt`A new paid build is required.`
            : unknown
              ? gt`The earlier run may already have been charged. A new run can cost a second time.`
              : gt`Starts a new run of the same approved request. This may incur charges.`}
        </p>
      )}
      {operation.restartsOn !== undefined && (!unknown || confirming) && (
        <p className="w-full text-xs">
          {operation.restartsOn === null
            ? gt`It will build on this server.`
            : gt`It will build on ${{ computer: operation.restartsOn }}.`}
        </p>
      )}
      <Button
        type="button"
        size={size}
        variant={unchanged || !primary ? "outline" : "default"}
        disabled={pending}
        onClick={() => (unknown && !confirming ? setConfirmedRun(operation.runId) : void restart())}
      >
        {restored
          ? gt`Build again`
          : unknown
            ? confirming
              ? gt`I checked. Start a new run`
              : gt`Review restart`
            : unchanged
              ? gt`Retry unchanged (paid build)`
              : gt`Try starting again`}
      </Button>
      {refused && (
        <p className="w-full text-xs" role="alert">
          {refused}
        </p>
      )}
    </>
  );
}
