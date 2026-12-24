import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryIntentRevision, FactoryStepId } from "@t3tools/contracts/factory";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import type { FactoryComposerSnapshot } from "./factoryComposerModel";
import { FactoryLiftNotice } from "./FactoryLiftNotice";

const root: FactoryComposerSnapshot["targets"][number] = {
  stepId: FactoryStepId.make("step:root"),
  attemptId: FactoryAttemptId.make("attempt:root-1"),
  parentStepId: null,
  label: "Main agent",
  threadId: ThreadId.make("thread-root"),
  role: "root",
  harness: "codex",
  capabilities: { sameTurn: true, nextTurn: false },
  unavailable: null,
};

const snapshot = (
  liftIncomplete: FactoryComposerSnapshot["liftIncomplete"],
  targets: FactoryComposerSnapshot["targets"] = [root],
  unconfirmedContinuations: FactoryComposerSnapshot["unconfirmedContinuations"] = null,
): FactoryComposerSnapshot => ({
  active: false,
  intentRevision: FactoryIntentRevision.make(0),
  controlMode: "open",
  controlReason: "Audit done",
  controlSetAtMs: 5,
  liftIncomplete,
  unconfirmedContinuations,
  targets,
  rootNotRunning: false,
  records: [],
  unheldSends: [],
  unrecordedAgentMessages: [],
  detectionGaps: [],
  stopHolds: [],
  failedStops: [],
});

// Fable 06:08 UTC: an unfinished lift reads neither as open nor as frozen; the server retries it.
it("says a lift has not finished, with what this request still has held", async () => {
  await using screen = await render(
    <FactoryLiftNotice snapshot={snapshot({ sends: 2, continuations: 1 })} />,
  );
  await expect
    .element(screen.getByTestId("factory-lift-incomplete"))
    .toHaveTextContent(
      "Lift not finished; the factory keeps retrying2 corrections are still held by the freeze1 continuation has not started yet",
    );
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();

  await screen.rerender(<FactoryLiftNotice snapshot={snapshot({ sends: 1, continuations: 3 })} />);
  await expect
    .element(screen.getByTestId("factory-lift-incomplete"))
    .toHaveTextContent(
      "Lift not finished; the factory keeps retrying1 correction is still held by the freeze3 continuations have not started yet",
    );

  // Both counts may be 0: another request's held work, or a later lift step, still owes it.
  await screen.rerender(<FactoryLiftNotice snapshot={snapshot({ sends: 0, continuations: 0 })} />);
  await expect
    .element(screen.getByTestId("factory-lift-incomplete"))
    .toHaveTextContent("Lift not finished; the factory keeps retrying");
  await expect.element(screen.getByText(/still held|not started/)).not.toBeInTheDocument();

  await screen.rerender(<FactoryLiftNotice snapshot={snapshot(null)} />);
  await expect.element(screen.getByTestId("factory-lift-incomplete")).not.toBeInTheDocument();

  // Sol S4: a request with no factory steps is a stock thread, which owes no lift of its own.
  await screen.rerender(
    <FactoryLiftNotice snapshot={snapshot({ sends: 0, continuations: 0 }, [])} />,
  );
  await expect.element(screen.getByTestId("factory-lift-incomplete")).not.toBeInTheDocument();
});

// Fable 23:13 UTC (condition 5): upstream could not say whether a continuation was sent.
it("says a continuation waits while upstream cannot confirm it was sent", async () => {
  await using screen = await render(
    <FactoryLiftNotice snapshot={snapshot(null, [root], { continuations: 1, failedChecks: 3 })} />,
  );
  await expect
    .element(screen.getByTestId("factory-continuation-unconfirmed"))
    .toHaveTextContent(
      "1 continuation waits: the factory could not confirm whether it was sentChecked 3 times without an answer; the factory keeps asking",
    );
  await expect.element(screen.getByTestId("factory-lift-incomplete")).not.toBeInTheDocument();

  await screen.rerender(<FactoryLiftNotice snapshot={snapshot(null)} />);
  await expect
    .element(screen.getByTestId("factory-continuation-unconfirmed"))
    .not.toBeInTheDocument();
});
