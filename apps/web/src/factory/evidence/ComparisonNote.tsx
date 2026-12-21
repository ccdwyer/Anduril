import { comparisonMessage } from "@t3tools/shared/factoryInbox";
import type { FactoryCheckComparison } from "@t3tools/contracts";
import { useGT } from "gt-react";

export function ComparisonNote({
  result,
  canOpen,
}: {
  result: FactoryCheckComparison;
  canOpen?: boolean;
}) {
  const gt = useGT();
  if (result.state === "not_already_true") return null;
  if (result.state === "already_true")
    return (
      <span className="block font-medium text-foreground">
        {comparisonMessage(result, gt, canOpen)}
      </span>
    );
  return (
    <span className="block text-xs text-muted-foreground">
      {comparisonMessage(result, gt, canOpen)}
    </span>
  );
}

export { comparisonFor } from "@t3tools/shared/factoryInbox";
