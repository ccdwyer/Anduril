import type {
  FactoryTestQuarantineEntry,
  FactoryTestQuarantineStatus,
} from "@t3tools/contracts/factoryFleet";
import { useGT } from "gt-react";

function QuarantineRow(props: {
  readonly entry: FactoryTestQuarantineEntry;
  readonly note: string;
}) {
  const { entry } = props;
  return (
    <li className="space-y-0.5">
      <div className="font-mono text-foreground">{entry.test}</div>
      <div className="text-muted-foreground">
        {entry.owner} · {props.note} · {entry.reason}
      </div>
    </li>
  );
}

/** The project's committed quarantine list: what is held back, who owns it and until when. */
export function TestQuarantinePanel(props: { readonly status: FactoryTestQuarantineStatus }) {
  const gt = useGT();
  const { quarantined, expired, proposed, problems } = props.status;
  if (
    quarantined.length === 0 &&
    expired.length === 0 &&
    proposed.length === 0 &&
    problems.length === 0
  )
    return null;
  const blocking = expired.length > 0 || problems.length > 0;
  return (
    <section
      aria-label={gt`Quarantined tests`}
      data-testid="fleet-test-quarantine"
      className="min-w-0 space-y-2 [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="font-semibold text-foreground">{gt`Quarantined tests`}</div>
      {blocking ? (
        <p role="alert" className="text-destructive">
          {gt`Checks fail until the lapsed or invalid entries below are fixed in the quarantine list.`}
        </p>
      ) : null}
      {problems.length > 0 ? (
        <ul className="list-disc space-y-1 pl-4 text-destructive">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}
      {expired.length > 0 ? (
        <ul className="space-y-1.5">
          {expired.map((entry) => (
            <QuarantineRow
              key={entry.test}
              entry={entry}
              note={gt`expired ${{ date: entry.expiresOn }}, runs again once removed`}
            />
          ))}
        </ul>
      ) : null}
      {quarantined.length > 0 ? (
        <ul className="space-y-1.5">
          {quarantined.map((entry) => (
            <QuarantineRow
              key={entry.test}
              entry={entry}
              note={gt`until ${{ date: entry.expiresOn }}`}
            />
          ))}
        </ul>
      ) : null}
      {proposed.length > 0 ? (
        <ul className="space-y-1.5">
          {proposed.map((entry) => (
            <QuarantineRow key={entry.test} entry={entry} note={gt`proposed, not in effect`} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
