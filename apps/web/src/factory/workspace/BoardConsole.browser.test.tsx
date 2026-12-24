import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import { FactoryIntakeListWorkItemsResult } from "@t3tools/contracts/factoryIntake";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { factoryEvidenceEnvironment } from "../evidence/evidenceRpc";
import { factoryIntakeEnvironment } from "../intake/intakeRpc";
import { TryBuild, TrySteps } from "../preview/TryBuild";
import { FeatureTickets } from "./FeatureTickets";
import { BoardConsole } from "./BoardConsole";
import { projectTickets } from "./operationsModel";

const decodeCriterion = Schema.decodeSync(CriterionSpec);
const decodeBoard = Schema.decodeSync(FactoryIntakeListWorkItemsResult);

function sampleBoard(projectId: ProjectId) {
  const ids = ["Outdated", "Capped", "After approval", "Mobile", "Waiting", "Healthy"];
  return decodeBoard({
    workItems: ["Missing", ...ids].map((workItemId) => ({
      workItemId,
      projectId,
      source: "manual",
      incidentKey: workItemId,
      occurrenceKey: workItemId,
      trigger: "manual",
      idempotencyKey: workItemId,
      redactedSummary: workItemId,
      sourceRecordUrl: null,
      externalPayloadRef: {
        digestSha256: "a".repeat(64),
        redactedFieldCount: 0,
        vendorEventId: null,
      },
      severity: "high",
      firstSeenAtMs: 1,
      lastSeenAtMs: 1,
      occurrenceCount: 1,
      workflowRunId: null,
      requestId: null,
      createdAtMs: 1,
      updatedAtMs: 2,
    })),
    operations: ids.map((workItemId) => ({
      workItemId,
      projectId,
      requestId: null,
      chatId: null,
      workflow: "build",
      runId: workItemId,
      currentNode: null,
      intake: workItemId === "Capped" ? "retry_pending" : "dispatched",
      attempts: 1,
      run:
        workItemId === "Capped"
          ? "running"
          : ["After approval", "Mobile", "Waiting"].includes(workItemId)
            ? "waiting_approval"
            : "completed",
      execution: null,
      verification: workItemId === "Outdated" ? "superseded" : "verified",
      pendingApprovals: 0,
      approver: null,
      requester: null,
      head: null,
      prNumber: null,
      rollback: null,
      spendUsd: null,
      capUsd: null,
      budgetHold: workItemId === "Capped" ? "max_duration_ms" : null,
      budgetHoldScope: workItemId === "Capped" ? "project" : null,
      ...(workItemId === "After approval"
        ? { budgetHold: "max_turns", budgetHoldScope: "request" }
        : {}),
      ...(workItemId === "Mobile"
        ? { verification: "blocked", mobileVerifierPlatform: "ios", mobileVerifierHold: "server" }
        : {}),
      ...(workItemId === "Healthy"
        ? {
            feature: {
              id: "feature",
              generation: 0,
              canRebuild: true,
              tickets: [
                {
                  id: "B",
                  title: "Billing",
                  requestId: "billing-request",
                  candidateId: "billing-build",
                  checks: [
                    {
                      criterionId: "payment",
                      expectation: 'Displays "Payment"',
                      result: "pass",
                      artifactId: "proof:billing",
                      comparison: { criterionId: "billing-request:payment", state: "already_true" },
                    },
                  ],
                  state: "verified",
                  rebuilds: ["B", "A", "C"],
                  waitingFor: [],
                },
                { id: "C", title: "Tax", state: "building", waitingFor: [] },
                {
                  id: "D",
                  title: "Delivery",
                  requestId: "delivery-request",
                  candidateId: "delivery-build",
                  state: "failed",
                  reviewSkipped: true,
                  workflowChangedFrom: 1,
                  rebuilds: ["D"],
                },
                { id: "A", title: "Address", state: "waiting", waitingFor: ["Checkout", "Tax"] },
              ],
              notice: { code: "checking" },
            },
          }
        : {}),
      updatedAtMs: 3,
    })),
  });
}

it("shows recovery guidance for the selected unavailable, stale, waiting or budget-held ticket", async () => {
  const projectId = ProjectId.make("alpha");
  const data = sampleBoard(projectId);
  const restart = vi.fn();
  const view = (board: typeof data) => (
    <BoardConsole
      restart={restart}
      environmentId={EnvironmentId.make("local")}
      tickets={projectTickets(board, projectId)}
      describe={(ticket) => ticket.reason}
      open={vi.fn()}
    />
  );
  await using screen = await render(view(data));
  const guidance = screen.getByRole("status");
  await expect.element(screen.getByText(/Refresh the board/)).toBeVisible();
  await userEvent.click(screen.getByRole("option", { name: /Outdated/ }));
  await expect.element(screen.getByText(/Find the latest request revision/)).toBeVisible();
  await userEvent.click(screen.getByRole("option", { name: /Capped/ }));
  expect(guidance.element().textContent).toContain("Project budget · Time limit reached");
  expect(guidance.element().textContent).toContain("project owner or operator");
  await userEvent.click(screen.getByRole("option", { name: /After approval/ }));
  expect.soft(guidance.query()?.textContent ?? "").toContain("Request cap · Turn limit reached");
  expect.soft(guidance.query()?.textContent ?? "").toContain("The build then goes ahead by itself");
  await userEvent.click(screen.getByRole("option", { name: /Mobile/ }));
  expect.soft(guidance.query()?.textContent ?? "").toContain("enable the iOS verifier");
  await userEvent.click(screen.getByRole("option", { name: /Waiting/ }));
  expect(guidance.query()?.textContent ?? "").toContain(
    "Ask a project owner to check who can review",
  );
  await userEvent.click(screen.getByRole("option", { name: /Healthy/ }));
  await expect.element(screen.getByText("Waiting for Checkout, Tax")).toBeVisible();
  await expect.element(screen.getByText(/Displays "Payment" · Passed/)).toBeVisible();
  await expect.element(screen.getByText(/already true before the build/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Open proof" }).element().getAttribute("href")).toBe(
    "/api/factory/evidence/proof%3Abilling/content",
  );
  await expect
    .element(screen.getByText(/The workflow changed after this feature started/))
    .toBeVisible();
  await expect
    .element(
      screen.getByText(/No second review was started because the ticket check had not passed yet/),
    )
    .toBeVisible();
  await expect.element(screen.getByText("Checking the combined build.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Rebuild ticket" }));
  await userEvent.fill(
    screen.getByLabelText("Note for the builder (optional)"),
    "Keep both fields",
  );
  await expect.element(screen.getByText(/Charges may apply/)).toBeVisible();
  const affected = screen.getByRole("list").nth(1);
  expect(Array.from(affected.element().children, (li) => li.textContent)).toEqual([
    "Billing",
    "Address",
    "TaxThis build will stop. You’ll be charged for the new build too.",
  ]);
  await expect.element(screen.getByRole("button", { name: "Confirm rebuild" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await expect
    .element(screen.getByRole("button", { name: "Confirm rebuild" }))
    .not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Rebuild ticket" }));
  const paused = decodeBoard({
    ...data,
    operations: data.operations?.map((op) => {
      if (!op.feature) return op;
      const { canRebuild: _, ...feature } = op.feature;
      return { ...op, feature };
    }),
  });
  await screen.rerender(view(paused));
  await expect
    .element(screen.getByRole("button", { name: "Confirm rebuild" }))
    .not.toBeInTheDocument();
  await screen.rerender(
    view(
      decodeBoard({
        ...paused,
        operations: paused.operations?.map((op) =>
          op.feature
            ? {
                ...op,
                stoppedStartAction: "resubmit",
                run: "failed",
                execution: "failed",
                intake: "retry_pending",
                verification: null,
              }
            : op,
        ),
      }),
    ),
  );
  expect(guidance.element().textContent).toContain(
    "Review the workflow and any charges, then submit a new request.",
  );
  expect(screen.container.textContent).not.toMatch(
    /Checking the combined build|Waiting for Checkout|Rebuild this ticket/,
  );
  for (const [restoreWorkflow, copy] of [
    ["owner", "Restore the earlier workflow version"],
    ["ask", "Ask a project owner to restore"],
  ] as const) {
    await screen.rerender(
      view(
        decodeBoard({
          ...paused,
          operations: paused.operations?.map((op) =>
            op.feature
              ? {
                  ...op,
                  restoreWorkflow,
                  stoppedStartAction: "resubmit",
                  run: "failed",
                  execution: "failed",
                  verification: null,
                }
              : op,
          ),
        }),
      ),
    );
    expect(guidance.element().textContent).toContain(copy);
  }
  await screen.rerender(
    view(
      decodeBoard({
        ...data,
        operations: data.operations?.map((op) =>
          op.feature
            ? {
                ...op,
                feature: {
                  ...op.feature,
                  notice: { code: "conflict", ticket: "B", tickets: ["C"] },
                },
              }
            : op,
        ),
      }),
    ),
  );
  await expect.element(screen.getByText(/The changes conflict. Rebuild Billing./)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Rebuild ticket" })).toBeVisible();
  await screen.rerender(view(data));
  await expect
    .element(screen.getByRole("button", { name: "Confirm rebuild" }))
    .not.toBeInTheDocument();
  restart.mockResolvedValue(AsyncResult.success({ workItemId: "Healthy", restarted: "run" }));
  await userEvent.click(screen.getByRole("button", { name: "Rebuild ticket" }));
  await userEvent.fill(
    screen.getByLabelText("Note for the builder (optional)"),
    "Keep both fields",
  );
  await userEvent.click(screen.getByRole("button", { name: "Confirm rebuild" }));
  expect(restart).toHaveBeenCalledExactlyOnceWith(expect.anything(), "local", {
    projectId: "alpha",
    workItemId: "Healthy",
    feature: { id: "feature", generation: 0, ticketId: "B", note: "Keep both fields" },
  });
  await expect.element(guidance).not.toBeInTheDocument();
  restart.mockClear();
  const operation = data.operations?.find((op) => op.feature);
  if (!operation?.feature) throw new Error("Missing feature");
  const renderBuild = (requestId: string, candidateId: string) => (
    <span>
      {requestId} / {candidateId}
    </span>
  );
  await screen.rerender(<FeatureTickets operation={operation} renderBuild={renderBuild} />);
  await expect.element(screen.getByText("billing-request / billing-build")).toBeVisible();
  expect(screen.getByText(/delivery-build/).query()).toBeNull();
  await screen.rerender(
    <FeatureTickets
      operation={{
        ...operation,
        feature: {
          ...operation.feature,
          tickets: operation.feature.tickets.map(({ candidateId: _, ...ticket }) => ticket),
        },
      }}
      renderBuild={renderBuild}
    />,
  );
  expect(screen.getByText(/billing-request/).query()).toBeNull();
  await screen.rerender(
    <TrySteps
      environmentId={EnvironmentId.make("local")}
      operation={data.operations?.find((op) => op.feature)}
      refresh={vi.fn()}
      criteria={[
        { criterionId: "payment", scopeStepIds: ["B"], expectationText: "Displays the payment" },
      ]}
    >
      <span>Checkout</span>
    </TrySteps>,
  );
  await expect.element(screen.getByText(/already true before the build/)).toBeVisible();
  await expect.element(screen.getByText("Billing", { exact: true })).toBeVisible();
  expect(screen.getByText("Whole feature", { exact: true }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Works" }).all()).toHaveLength(1);
  const refresh = vi.fn();
  const review = (unavailable = false, generation = operation.feature!.generation) => (
    <TrySteps
      environmentId={EnvironmentId.make("local")}
      operation={
        unavailable ? undefined : { ...operation, feature: { ...operation.feature!, generation } }
      }
      unavailable={unavailable}
      restart={restart}
      refresh={refresh}
      criteria={[
        { criterionId: "total", scopeStepIds: ["B"], expectationText: "Displays the total" },
        {
          criterionId: "together",
          scopeStepIds: ["whole-feature"],
          expectationText: "Place the order",
        },
      ]}
    >
      <span>Checkout</span>
    </TrySteps>
  );
  await screen.rerender(review());
  await expect.element(screen.getByText("Whole feature", { exact: true })).toBeVisible();
  expect(screen.getByRole("button", { name: "Works" }).all()).toHaveLength(2);
  await userEvent.click(screen.getByRole("button", { name: "Works" }).first());
  await userEvent.click(screen.getByRole("button", { name: "Something’s wrong" }).nth(1));
  await userEvent.click(screen.getByRole("button", { name: "Billing" }));
  await userEvent.fill(screen.getByLabelText("What happened?"), "The total excludes tax");
  await userEvent.click(screen.getByRole("button", { name: "Review rebuild" }));
  await expect
    .element(screen.getByLabelText("Note for the builder (optional)"))
    .toHaveValue("The total excludes tax");
  await expect
    .element(screen.getByRole("button", { name: "Works" }).first())
    .toHaveAttribute("aria-pressed", "true");
  expect(restart).not.toHaveBeenCalled();
  restart.mockRejectedValueOnce(new Error("Rebuild failed"));
  const confirm = screen.getByRole("button", { name: "Confirm rebuild" });
  const note = screen.getByLabelText("Note for the builder (optional)");
  await userEvent.fill(note, "Tax missing at checkout");
  await userEvent.click(confirm);
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(refresh).toHaveBeenCalledOnce();
  await screen.rerender(review(true));
  await expect.element(confirm).toBeDisabled();
  await expect.element(note).toHaveValue("Tax missing at checkout");
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Works" }).first())
    .toHaveAttribute("aria-pressed", "true");
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(refresh).toHaveBeenCalledTimes(2);
  await screen.rerender(review());
  await expect.element(confirm).toBeEnabled();
  await expect.element(note).toHaveValue("Tax missing at checkout");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await expect
    .element(screen.getByRole("button", { name: "Confirm rebuild" }))
    .not.toBeInTheDocument();
  expect(restart).toHaveBeenCalledOnce();
  await screen.rerender(review(false, 1));
  await expect
    .element(screen.getByRole("button", { name: "Works" }).first())
    .toHaveAttribute("aria-pressed", "false");
});

it("keeps rebuild available during a successful board poll and blocks it after a failed refresh", async () => {
  const projectId = ProjectId.make("alpha");
  const data = sampleBoard(projectId);
  const operation = data.operations?.find((op) => op.feature);
  if (!operation) throw new Error("Missing feature");
  const environmentId = EnvironmentId.make("local");
  const requestId = FactoryRequestId.make("checkout");
  const runId = FactoryRunId.make("combined");
  const board = factoryIntakeEnvironment.listWorkItems({
    environmentId,
    input: { projectId, requestId, includeOperations: true },
  });
  const success = AsyncResult.success({
    ...data,
    operations: [{ ...operation, requestId, runId }],
  });
  const registry = AtomRegistry.make({
    initialValues: [[board, success, { skipInitialRun: true }]],
  });
  const criterion = decodeCriterion({
    requestId,
    criterionId: "total",
    intentRevision: 1,
    platform: "web",
    title: "Billing",
    expectationText: "Displays the total",
    scopeStepIds: ["B"],
    textSha256: "a".repeat(64),
    createdAtMs: 1,
  });
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <TryBuild
        environmentId={environmentId}
        requestId={requestId}
        projectId={projectId}
        candidate={{ runId, candidateId: "combined" }}
        criteria={[criterion]}
        preview={null}
      />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Something’s wrong" }));
  await userEvent.fill(screen.getByLabelText("What happened?"), "Total excludes tax");
  await userEvent.click(screen.getByRole("button", { name: "Review rebuild" }));
  const confirm = screen.getByRole("button", { name: "Confirm rebuild" });
  await expect.element(confirm).toBeEnabled();
  const node = registry.ensureNode(board);
  const notice = screen.getByText(/Refresh the board. If status stays unavailable/);
  await act(() => node.setInitialValue(AsyncResult.waiting(success)));
  expect(notice.query()).toBeNull();
  await expect.element(confirm).toBeEnabled();
  await act(() =>
    node.setInitialValue(
      AsyncResult.failure(Cause.die("offline"), { previousSuccess: Option.some(success) }),
    ),
  );
  await expect.element(notice).toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await expect
    .element(screen.getByLabelText("Note for the builder (optional)"))
    .toHaveValue("Total excludes tax");
  await screen.unmount();
  registry.dispose();
});

it("shows the whole check and its participating tickets without assigning blame", async () => {
  const operation = sampleBoard(ProjectId.make("alpha")).operations?.find((op) => op.feature);
  if (!operation?.feature) throw new Error("Missing feature");
  const environmentId = EnvironmentId.make("local");
  const requestId = FactoryRequestId.make("checkout");
  const runId = FactoryRunId.make("combined");
  const query = factoryEvidenceEnvironment.getRunReport({
    environmentId,
    input: { requestId, runId },
  });
  const scope = { requestId, runId, intentRevision: 1, criterionId: "checkout" };
  const expectationText = 'Press button "Pay". Press button "Continue". Then "Done" is shown.';
  const report = {
    acceptance: scope,
    criteria: [{ ...scope, scopeStepIds: ["whole-feature"], expectationText }],
    verdicts: [
      {
        ...scope,
        valid: true,
        invalidatedAtMs: null,
        executed: true,
        verdict: "fail",
        artifactIds: ["proof:combined"],
        observedSummary: "Still on payment.",
      },
    ],
  };
  const registry = AtomRegistry.make({
    initialValues: [[query, AsyncResult.success(report), { skipInitialRun: true }]],
  });
  const tickets = (
    [
      ["Billing", 'After clicking "Pay", the page shows "Paid".'],
      ["Tax", 'Displays "Tax"'],
      ["Delivery", 'Press button "Continue". Then "Address" is shown.'],
    ] as const
  ).map(([title, expectation]) => ({
    title,
    id: title,
    state: "verified" as const,
    rebuilds: [title],
    checks: [{ criterionId: title, expectation }],
  }));
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <FeatureTickets
        environmentId={environmentId}
        operation={{
          ...operation,
          requestId,
          runId,
          verification: "failed",
          feature: { ...operation.feature, tickets, notice: { code: "verification" } },
        }}
      />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(/Every ticket passed on its own/)).toBeVisible();
  await expect.element(screen.getByText("Expected: " + expectationText)).toBeVisible();
  await expect.element(screen.getByText("Observed: Still on payment.")).toBeVisible();
  await expect
    .element(screen.getByText("This check uses steps from: Billing, Delivery."))
    .toBeVisible();
  expect(screen.getByRole("link", { name: "Open proof" }).element().getAttribute("href")).toBe(
    "/api/factory/evidence/proof%3Acombined/content",
  );
  expect(screen.getByRole("button", { name: "Rebuild ticket" }).all()).toHaveLength(3);
  await act(() => registry.ensureNode(query).setInitialValue(AsyncResult.initial()));
  expect(screen.getByText(/Still on payment/).query()).toBeNull();
  await expect.element(screen.getByText(/The combined build failed verification/)).toBeVisible();
});
