import {
  createFactoryIdeationEnvironmentAtoms,
  type FactoryIdeationAttempt,
  type FactoryIdeationDeps,
} from "@t3tools/client-runtime/state/factory-ideation";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { appAtomRegistry } from "./registry.ts";

export const factoryIdeation = createFactoryIdeationEnvironmentAtoms(connectionAtomRuntime);

const attempt = <A, E>(result: AsyncResult.AsyncResult<A, E>): FactoryIdeationAttempt<A> =>
  result._tag === "Success"
    ? { ok: true, value: result.value }
    : { ok: false, error: result._tag === "Failure" ? Cause.squash(result.cause) : undefined };

/** The shared answer, accept and queue steps, sent to one environment. */
export function factoryIdeationDeps(environmentId: EnvironmentId): FactoryIdeationDeps {
  const options = { reportFailure: false };
  return {
    submitAnswers: (input) =>
      runAtomCommand(
        appAtomRegistry,
        factoryIdeation.submitAnswers,
        { environmentId, input },
        options,
      ).then(attempt),
    acceptVersion: (input) =>
      runAtomCommand(
        appAtomRegistry,
        factoryIdeation.acceptVersion,
        { environmentId, input },
        options,
      ).then(attempt),
    submitManualPush: (input) =>
      runAtomCommand(
        appAtomRegistry,
        factoryIdeation.submitManualPush,
        { environmentId, input },
        options,
      ).then(attempt),
  };
}
