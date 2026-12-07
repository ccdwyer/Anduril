import { part, plural, useGT } from "gt-react";

import type { FactoryComposerSnapshot } from "./factoryComposerModel";

/**
 * Fable 06:08 UTC (B1-18, condition 1): a lift from freeze that has not finished is shown, so it
 * reads neither as open nor as frozen. It shows with either composer, under open or drain (never
 * under freeze, when the server sends none). The server retries the lift by itself, so there is
 * no action; the counts are what this request still has held, and both may be 0.
 */
export function FactoryLiftNotice(props: { readonly snapshot: FactoryComposerSnapshot }) {
  const gt = useGT();
  const lift = props.snapshot.liftIncomplete;
  // Sol S4: the server reports an owed lift for any request; one with no factory steps is stock.
  if (lift === null || props.snapshot.targets.length === 0) return null;
  const { sends, continuations } = lift;
  return (
    <section
      aria-label={gt`Freeze lift`}
      className="mb-2 space-y-1 rounded-md border border-warning/32 bg-warning-surface px-3 py-2 text-xs text-warning-foreground wrap-anywhere"
      data-testid="factory-lift-incomplete"
    >
      <p className="font-medium">{gt`Lift not finished; the factory keeps retrying`}</p>
      {sends > 0 ? (
        <p>
          {gt`${plural(
            { sends },
            {
              one: part`${{ sends }} correction is still held by the freeze`,
              other: part`${{ sends }} corrections are still held by the freeze`,
            },
          )}`}
        </p>
      ) : null}
      {continuations > 0 ? (
        <p>
          {gt`${plural(
            { continuations },
            {
              one: part`${{ continuations }} continuation has not started yet`,
              other: part`${{ continuations }} continuations have not started yet`,
            },
          )}`}
        </p>
      ) : null}
    </section>
  );
}
