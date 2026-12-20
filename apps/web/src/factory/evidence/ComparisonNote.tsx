import type { FactoryCheckComparison, FactoryWorkItemOperation } from "@t3tools/contracts";
import { useGT } from "gt-react";

type Scope = "ticket" | "feature" | "change";
export function ComparisonNote({
  result,
  scope,
}: {
  result: FactoryCheckComparison;
  scope: Scope;
}) {
  const gt = useGT();
  if (result.state === "not_already_true") return null;
  if (result.state === "already_true")
    return (
      <span className="block font-medium text-foreground">
        {scope === "ticket"
          ? gt`This check already passed before the build, so it can't show what this ticket changed.`
          : scope === "feature"
            ? gt`This check already passed before the build, so it can't show what this feature changed.`
            : gt`This check already passed before the build, so it can't show what this change did.`}
      </span>
    );
  return (
    <span className="block text-xs text-muted-foreground">
      {result.state === "comparing"
        ? gt`Comparing with the starting version…`
        : result.reason === "build"
          ? gt`Not compared. The starting version couldn’t be built.`
          : result.reason === "page"
            ? gt`Not compared. The page couldn’t be opened in the starting version.`
            : result.reason === "timeout"
              ? gt`Not compared. The comparison took too long.`
              : result.reason === "phone"
                ? gt`Not compared. Phone builds aren’t compared yet.`
                : gt`Not compared. The check couldn’t run on the starting version.`}
    </span>
  );
}

export function comparisonFor(operation: FactoryWorkItemOperation | undefined, id: string) {
  const feature = operation?.feature;
  const ticket = feature?.tickets.flatMap((t) => t.checks ?? []).find((c) => c.criterionId === id);
  const result = ticket
    ? ticket.comparison
    : operation?.comparisons?.find((c) => c.criterionId === id);
  const scope: Scope = ticket ? "ticket" : feature ? "feature" : "change";
  return result && { result, scope };
}
