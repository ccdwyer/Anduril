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
  const unconfirmed = props.snapshot.unconfirmedContinuations;
  // Sol S4: the server reports an owed lift for any request; one with no factory steps is stock.
  if (props.snapshot.targets.length === 0) return null;
  return (
    <>
      {lift === null ? null : (
        <LiftIncomplete sends={lift.sends} continuations={lift.continuations} />
      )}
      {unconfirmed === null ? null : (
        <section
          aria-label={gt`Continuation not confirmed`}
          className="mb-2 space-y-1 rounded-md border border-warning/32 bg-warning-surface px-3 py-2 text-xs text-warning-foreground wrap-anywhere"
          data-testid="factory-continuation-unconfirmed"
        >
          {/* Fable 23:13 UTC (condition 5): it may have been sent; nothing is guessed. */}
          <p className="font-medium">
            {gt`${plural(
              { continuations: unconfirmed.continuations },
              {
                one: part`${{ continuations: unconfirmed.continuations }} continuation waits: the factory could not confirm whether it was sent`,
                other: part`${{ continuations: unconfirmed.continuations }} continuations wait: the factory could not confirm whether they were sent`,
              },
            )}`}
          </p>
          <p>
            {gt`${plural(
              { failedChecks: unconfirmed.failedChecks },
              {
                one: part`Checked ${{ failedChecks: unconfirmed.failedChecks }} time without an answer; the factory keeps asking`,
                other: part`Checked ${{ failedChecks: unconfirmed.failedChecks }} times without an answer; the factory keeps asking`,
              },
            )}`}
          </p>
        </section>
      )}
    </>
  );
}

function LiftIncomplete(props: { readonly sends: number; readonly continuations: number }) {
  const gt = useGT();
  const { sends, continuations } = props;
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
