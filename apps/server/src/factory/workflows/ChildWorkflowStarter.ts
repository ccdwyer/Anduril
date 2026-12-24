import type { FactoryRunId } from "@t3tools/contracts/factory";
import { FactoryWorkflowCompError } from "@t3tools/contracts/factoryWorkflows";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { WorkflowStarterPort, WorkflowStarterError } from "./WorkflowStarterPort.ts";

export const mapStarterError = (error: WorkflowStarterError) =>
  new FactoryWorkflowCompError({
    reason: error.reason === "engine" ? "store" : error.reason,
    message: error.message,
  });

export const stopWorkflowChild = Effect.fn("WorkflowComposition.stopWorkflowChild")(function* (
  starter: WorkflowStarterPort["Service"],
  runId: FactoryRunId,
  reason: string,
) {
  yield* starter
    .cancelRun(runId, reason)
    .pipe(
      Effect.catch((err) =>
        err.reason === "not_found" ? Effect.void : Effect.fail(mapStarterError(err)),
      ),
    );
  // A completed starter accepts cancellation as a no-op. Preserve the outcome that won.
  const stopped = Option.getOrUndefined(
    yield* starter.getRunStatus(runId).pipe(Effect.mapError(mapStarterError)),
  );
  const status = stopped?.status ?? "cancelled";
  if (status === "pending" || status === "running")
    return yield* new FactoryWorkflowCompError({
      reason: "store",
      message:
        "Cancellation unconfirmed. Check the latest run status and your permissions before retrying.",
    });
  return stopped;
});
