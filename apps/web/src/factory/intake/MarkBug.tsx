import { RegistryContext } from "@effect/atom-react";
import {
  FactoryIntakeError,
  type EnvironmentId,
  type FactoryWorkItem,
  type FactoryWorkItemOperation,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../../components/ui/button";
import { setIntakeWorkItemKind } from "./intakeRpc";

const isFactoryIntakeError = Schema.is(FactoryIntakeError);

/** Owners mark a work item as a bug, so its fix must prove itself, or clear the marker. */
export function MarkBug({
  environmentId,
  item,
  operation,
  refresh,
}: {
  environmentId: EnvironmentId;
  item: FactoryWorkItem;
  operation: FactoryWorkItemOperation | null | undefined;
  refresh: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [pending, setPending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  if (!operation?.kindEditable) return null;
  const bug = item.kind === "bug";
  function refusal(result: AsyncResult.AsyncResult<unknown, unknown> | undefined) {
    const error =
      result && AsyncResult.isFailure(result)
        ? Option.getOrNull(Cause.findErrorOption(result.cause))
        : null;
    if (!isFactoryIntakeError(error))
      return gt`Could not change the ticket. Refresh and try again.`;
    switch (error.reason) {
      case "not_permitted":
        return gt`Only a project owner can mark a ticket as a bug.`;
      case "not_found":
        return gt`This build no longer exists.`;
      default:
        return gt`Could not change the ticket. Refresh and try again.`;
    }
  }
  async function toggle() {
    setPending(true);
    setRefused(null);
    const result = await setIntakeWorkItemKind(registry, environmentId, {
      projectId: item.projectId,
      workItemId: item.workItemId,
      kind: bug ? null : "bug",
    }).catch(() => undefined);
    setPending(false);
    if (!result || !AsyncResult.isSuccess(result)) setRefused(refusal(result));
    refresh();
  }
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending}
        aria-pressed={bug}
        onClick={() => void toggle()}
      >
        {bug ? gt`Not a bug` : gt`Mark as bug`}
      </Button>
      {refused && (
        <p className="w-full text-xs" role="alert">
          {refused}
        </p>
      )}
    </>
  );
}
