import { comparisonMessage } from "@t3tools/shared/factoryInbox";
import type { FactoryCheckComparison } from "@t3tools/contracts";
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
        {comparisonMessage({ result, scope }, gt)}
      </span>
    );
  return (
    <span className="block text-xs text-muted-foreground">
      {comparisonMessage({ result, scope }, gt)}
    </span>
  );
}

export { comparisonFor } from "@t3tools/shared/factoryInbox";
