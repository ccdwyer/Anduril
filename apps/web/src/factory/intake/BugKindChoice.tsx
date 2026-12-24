import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntakeError,
  type FactoryBugTicketReason,
  type FactoryWorkItem,
  type FactoryWorkItemKind,
  type FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { setIntakeWorkItemKind } from "./intakeRpc";

const isFactoryIntakeError = Schema.is(FactoryIntakeError);
const AUTOMATIC = "automatic";

/** Whether the build needs the bug-fix proof, and why. */
export function bugTicketLabel(
  reason: FactoryBugTicketReason | null,
  gt: ReturnType<typeof useGT>,
) {
  switch (reason) {
    case "marked":
      return gt`Bug (marked by an owner)`;
    case "github_label":
      return gt`Bug (GitHub label)`;
    case "error_tracker":
      return gt`Bug (error tracker)`;
    case "not_bug":
      return gt`Not a bug (owner's choice)`;
    case null:
      return gt`Not a bug`;
  }
}

/** Owners choose whether a ticket is a bug, or leave it to the GitHub label and error-tracker rules. */
export function BugKindChoice({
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
  function refusal(result: AsyncResult.AsyncResult<unknown, unknown> | undefined) {
    const error =
      result && AsyncResult.isFailure(result)
        ? Option.getOrNull(Cause.findErrorOption(result.cause))
        : null;
    if (!isFactoryIntakeError(error))
      return gt`Could not change the ticket. Refresh and try again.`;
    switch (error.reason) {
      case "not_permitted":
        return gt`Only a project owner can choose whether a ticket is a bug.`;
      case "not_found":
        return gt`This build no longer exists.`;
      default:
        return gt`Could not change the ticket. Refresh and try again.`;
    }
  }
  async function choose(kind: FactoryWorkItemKind | null) {
    if (kind === (item.kind ?? null)) return;
    setPending(true);
    setRefused(null);
    const result = await setIntakeWorkItemKind(registry, environmentId, {
      projectId: item.projectId,
      workItemId: item.workItemId,
      kind,
    }).catch(() => undefined);
    setPending(false);
    if (!result || !AsyncResult.isSuccess(result)) setRefused(refusal(result));
    refresh();
  }
  return (
    <div className="flex w-full flex-wrap items-center gap-2 py-2.5 text-xs">
      <div className="w-full space-y-1">
        <p className="font-medium">{gt`Bug-fix proof`}</p>
        <p className="text-muted-foreground">
          {gt`For a bug, the build only passes if its new or changed tests fail without the fix and pass with it. Automatic decides from the GitHub bug label or the error tracker.`}
        </p>
      </div>
      <ToggleGroup
        aria-label={gt`Bug-fix proof`}
        disabled={pending}
        value={[item.kind ?? AUTOMATIC]}
        onValueChange={(next) => {
          const value = next[0];
          if (value === AUTOMATIC) void choose(null);
          else if (value === "bug" || value === "not_bug") void choose(value);
        }}
      >
        <Toggle value={AUTOMATIC}>{gt`Automatic`}</Toggle>
        <Toggle value="bug">{gt`Bug`}</Toggle>
        <Toggle value="not_bug">{gt`Not a bug`}</Toggle>
      </ToggleGroup>
      {operation.bugTicket !== undefined && (
        <span role="status">{bugTicketLabel(operation.bugTicket, gt)}</span>
      )}
      {refused && (
        <p className="w-full" role="alert">
          {refused}
        </p>
      )}
    </div>
  );
}
