import { comparisonMessage } from "@t3tools/shared/factoryInbox";
import type { FactoryCheckComparison } from "@t3tools/contracts/factoryIntake";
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

/** One of several sentences in the space of the longest, so nothing moves when it changes. */
export function SteadyText({ options, shown }: { options: readonly string[]; shown: string }) {
  return (
    <span className="grid">
      {[...new Set([...options, shown])].map((text) => (
        <span
          key={text}
          aria-hidden={text !== shown}
          className={`col-start-1 row-start-1 ${text === shown ? "" : "invisible"}`}
        >
          {text}
        </span>
      ))}
    </span>
  );
}

export { comparisonFor } from "@t3tools/shared/factoryInbox";
