import "../../index.css";
import { FactoryVerifyHeadRun } from "@t3tools/contracts/factoryExecution";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { Dialog, DialogPopup } from "../../components/ui/dialog";
import { VerifyHeadForm, VerifyHeadRunView } from "./VerifyHeadAction";

const scope = { requestId: "verify-head:1", runId: "verify-head:1", intentRevision: 1 };
const run = Schema.decodeSync(FactoryVerifyHeadRun)({
  verificationId: "cand:verify-head:1",
  origin: "verify_head",
  projectId: "shop",
  ...scope,
  ref: "feature/checkout",
  refKind: "branch",
  headSha: "0123456789abcdef0123456789abcdef01234567",
  baseSha: "fedcba9876543210fedcba9876543210fedcba98",
  pullRequestUrl: null,
  platforms: ["web"],
  requestedBy: "user:owner",
  requestedVia: "rpc",
  createdAtMs: 1,
  status: "failed",
  detail: null,
  criteria: [
    {
      criterionId: "crit-1",
      ...scope,
      platform: "web",
      title: "Order placed",
      expectationText: 'The page shows "Order placed"',
      textSha256: "a".repeat(64),
      scopeStepIds: ["verify-head"],
      createdAtMs: 1,
    },
  ],
  verdicts: [
    {
      verdictId: "verdict-1",
      criterionId: "crit-1",
      ...scope,
      attemptId: "attempt-1",
      pluginName: "factory.verifier.web",
      pluginVersion: "1",
      verdict: "fail",
      executed: true,
      expectedSummary: 'Shows "Order placed"',
      observedSummary: 'Showed "Payment declined"',
      blockedCause: null,
      waiver: null,
      artifactIds: [],
      recordedAtMs: 2,
      invalidatedAtMs: null,
      invalidatedByCommandId: null,
      valid: true,
    },
  ],
  acceptance: {
    ...scope,
    accepted: false,
    accounting: { total: 1, executed: 1, passed: 0, failed: 1, blocked: 0, excepted: 0 },
    blockingReasons: [],
  },
  warnings: [],
});

it("starts a verification with the chosen platform and shows its verdicts", async () => {
  const start = vi.fn(async () => ({
    verificationId: run.verificationId,
    warnings: ['Line 2 is outside the criteria grammar: "Fast"'],
  }));
  const onStarted = vi.fn();
  await using screen = await render(
    <Dialog open>
      <DialogPopup>
        <VerifyHeadForm start={start} onStarted={onStarted} close={() => undefined} />
      </DialogPopup>
    </Dialog>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Verify", exact: true }));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Enter a branch, commit or pull request and at least one criterion.");
  expect(start).not.toHaveBeenCalled();

  await userEvent.type(
    screen.getByLabelText("Branch, commit or pull request"),
    " feature/checkout ",
  );
  await userEvent.type(
    screen.getByLabelText("Acceptance criteria"),
    'The page shows "Order placed"',
  );
  await userEvent.click(screen.getByRole("checkbox", { name: "web" }));
  await userEvent.click(screen.getByRole("button", { name: "Verify", exact: true }));

  expect(start).toHaveBeenCalledExactlyOnceWith({
    ref: "feature/checkout",
    criteria: 'The page shows "Order placed"',
    platforms: ["web"],
    commandId: expect.stringMatching(/^verify-head:/),
  });
  await vi.waitFor(() => expect(onStarted).toHaveBeenCalledOnce());
  const [started] = onStarted.mock.calls[0] ?? [];
  await using result = await render(
    <VerifyHeadRunView run={run} error={null} warnings={started.warnings} />,
  );
  await expect.element(result.getByRole("status")).toHaveTextContent("A check failed");
  await expect.element(result.getByText("Not all checks passed")).toBeVisible();
  await expect.element(result.getByText('Showed "Payment declined"')).toBeVisible();
  await expect
    .element(result.getByText('Line 2 is outside the criteria grammar: "Fast"'))
    .toBeVisible();
});

it("keeps the form, says why the server refused, and retries with the same command", async () => {
  const start = vi.fn(async (_draft: { commandId: string }) => ({
    problem: "No branch or commit named nope.",
  }));
  await using screen = await render(
    <Dialog open>
      <DialogPopup>
        <VerifyHeadForm start={start} onStarted={() => undefined} close={() => undefined} />
      </DialogPopup>
    </Dialog>,
  );
  await userEvent.type(screen.getByLabelText("Branch, commit or pull request"), "nope");
  await userEvent.type(
    screen.getByLabelText("Acceptance criteria"),
    'The page shows "Order placed"',
  );
  await userEvent.click(screen.getByRole("button", { name: "Verify", exact: true }));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("No branch or commit named nope.");
  await expect.element(screen.getByLabelText("Branch, commit or pull request")).toHaveValue("nope");
  // A retry of the same draft replays the same command, so a lost reply never starts two runs.
  await userEvent.click(screen.getByRole("button", { name: "Verify", exact: true }));
  const [first, second] = start.mock.calls.map(([draft]) => draft.commandId);
  expect(second).toBe(first);
});
