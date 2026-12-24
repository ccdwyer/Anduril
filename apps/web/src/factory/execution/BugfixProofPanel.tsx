import { TechnicalDetails } from "../TechnicalDetails";
import type {
  FactoryBugfixProofUnprovenReason,
  FactoryBugfixProofView,
} from "@t3tools/contracts/factoryExecution";
import { useGT } from "gt-react";

type Translate = ReturnType<typeof useGT>;

function reasonText(reason: FactoryBugfixProofUnprovenReason, gt: Translate) {
  switch (reason) {
    case "no_test_changes":
      return gt`The fix adds or changes no tests, so nothing shows the bug is gone.`;
    case "dependencies_changed":
      return gt`The fix changes dependencies, so its tests cannot run on the base commit as they are.`;
    case "no_test_command":
      return gt`No verifier preset for this project sets a tests command.`;
    case "conflicting_test_commands":
      return gt`This project's verifier presets set different tests commands.`;
    case "base_did_not_run":
      return gt`The tests did not run on the base commit.`;
    case "nothing_failed_on_base":
      return gt`None of the fix's tests failed on the base commit, so they do not show the bug.`;
    case "head_did_not_run":
      return gt`The tests did not run on the head commit.`;
  }
}

/** A bug ticket's fix: its own new or changed tests, run on the base and on the head commit. */
export function BugfixProofPanel({ proof }: { proof: FactoryBugfixProofView }) {
  const gt = useGT();
  const stillFailing = new Set(proof.notPassingOnHead);
  const fixed = proof.failedOnBase.filter((name) => !stillFailing.has(name));
  return (
    <section
      aria-label={gt`Bug-fix proof`}
      data-testid="bugfix-proof"
      className="space-y-1 rounded-md bg-muted/50 p-2 [overflow-wrap:anywhere]"
    >
      <p className="flex flex-wrap items-center gap-2">
        <strong>{gt`Bug-fix proof`}</strong>
        <span role="status">
          {proof.outcome === "proven"
            ? gt`Proven`
            : proof.outcome === "disproven"
              ? gt`Disproven`
              : gt`Unproven`}
        </span>
      </p>
      <p>
        {proof.outcome === "proven"
          ? gt`Tests that failed on the base commit pass on the head commit.`
          : proof.outcome === "disproven"
            ? gt`Some tests that failed on the base commit still fail on the head commit.`
            : proof.reason
              ? reasonText(proof.reason, gt)
              : gt`The fix could not be proven either way.`}
      </p>
      {proof.outcome === "unproven" && <p>{gt`A person must confirm the fix.`}</p>}
      <TechnicalDetails>
        <p>
          {gt`Base`} <code>{proof.baseSha}</code> · {gt`Head`} <code>{proof.headSha}</code>
        </p>
      </TechnicalDetails>
      {fixed.length > 0 && (
        <div>
          <p className="font-medium">{gt`Failed on base, passed on head`}</p>
          <ul className="list-disc pl-4" data-testid="bugfix-proof-fixed">
            {fixed.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {proof.notPassingOnHead.length > 0 && (
        <div>
          <p className="font-medium">{gt`Failed on base, still not passing on head`}</p>
          <ul className="list-disc pl-4" data-testid="bugfix-proof-still-failing">
            {proof.notPassingOnHead.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
