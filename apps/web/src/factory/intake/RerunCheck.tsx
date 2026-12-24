import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type FactoryCheckRerunRefusal,
  FactoryExecutionError,
} from "@t3tools/contracts/factoryExecution";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../../components/ui/button";
import { factoryExecutionEnvironment, rerunFactoryWorkerCheck } from "../execution/executionRpc";

const isExecutionError = Schema.is(FactoryExecutionError);

function refusalText(refused: string, gt: ReturnType<typeof useGT>) {
  switch (refused as FactoryCheckRerunRefusal) {
    case "frozen":
      return gt`Factory is frozen, so nothing was started. The build keeps waiting. Run the check again after a global operator resumes Factory.`;
    case "builds_off":
      return gt`Builds are switched off for this project, so nothing was started. Project setup shows who can switch them on.`;
    case "unavailable":
      return gt`Factory could not read a setting or the build’s files, so nothing was started. The build keeps waiting. Try again in a moment.`;
    case "expired":
      return gt`The time to run this check again is over, so nothing was started. The build ends shortly.`;
    case "check_changed":
      return gt`This check was changed or removed after the build started, or it no longer goes to a worker, so nothing was started. Restore it, or start a new build.`;
    case "build_changed":
      return gt`The branch or its files changed after this build, so nothing was started. Restore them, or start a new build.`;
    case "ended":
      return gt`This build no longer waits for the check.`;
    default:
      return gt`Check the build's latest state before trying again.`;
  }
}

/** The waiting check an owner can still start again, if there is one. */
export function rerunOffer(operation: FactoryWorkItemOperation | null | undefined) {
  const pause = operation?.checkPause;
  return pause?.waiting && pause.canRerun && pause.pressesLeft !== 0 ? pause : null;
}

/** Runs a check that no computer could run again, on the same build and at no cost. Owners only. */
export function RerunCheck({
  environmentId,
  operation,
  refresh,
  size = "compact",
}: {
  environmentId: EnvironmentId;
  operation: FactoryWorkItemOperation | null | undefined;
  refresh: () => void;
  size?: "compact" | "sm";
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(
    factoryExecutionEnvironment.rerunWorkerCheck.permissionAtom(environmentId),
  );
  // The offer that was taken stays off until the server sends the next one.
  const [taken, setTaken] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ offer: string; text: string } | null>(null);
  const pause = rerunOffer(operation);
  if (!pause || !allowed) return null;
  const { runId, nodeId, presses } = pause;
  const offer = JSON.stringify([runId, nodeId, presses]);
  async function run() {
    setTaken(offer);
    setProblem(null);
    const result = await rerunFactoryWorkerCheck(registry, environmentId, {
      runId,
      nodeId,
      presses,
    }).catch(() => undefined);
    const done = result && AsyncResult.isSuccess(result) ? result.value : null;
    if (!done || done.refused) {
      const error =
        result && AsyncResult.isFailure(result)
          ? Option.getOrNull(Cause.findErrorOption(result.cause))
          : null;
      setTaken(null);
      setProblem({
        offer,
        text:
          isExecutionError(error) && error.reason === "not_permitted"
            ? gt`Only a project owner can run this check again.`
            : refusalText(done?.refused ?? "", gt),
      });
    }
    refresh();
  }
  return (
    <>
      <Button type="button" size={size} disabled={taken === offer} onClick={() => void run()}>
        {gt`Run the check again`}
      </Button>
      {problem?.offer === offer && (
        <p className="w-full text-xs" role="alert">
          {problem.text}
        </p>
      )}
    </>
  );
}
