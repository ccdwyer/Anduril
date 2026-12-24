import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { RemoteChecks } from "./RemoteChecks";

const http = vi.hoisted(() => vi.fn<typeof import("../factoryHttp").fetchFactoryHttp>());
vi.mock(import("../factoryHttp"), () => ({ fetchFactoryHttp: http }));
const projectId = ProjectId.make("example");
const actorId = SteeringAuthorId.make("alice");
const environmentId = EnvironmentId.make("local");
const scope = { projectId, actorId, environmentId };
const revision = "a".repeat(40);
const outputSha256 = "b".repeat(64);
const view = (state: string) => ({
  job: {
    jobId: "job-" + state,
    projectId,
    requestId: "req",
    stepId: "lint",
    actionId: "check-" + state,
    revision,
  },
  state,
  workerId: state === "queued" ? null : "worker-1",
  receipt: state === "passed" ? { outputSha256 } : null,
  logs: "private output",
});
const snapshot = { actorId, projectId, canCancel: true, jobs: [view("running")] };
const refused = (actionId: string, indeterminateReason: string) => ({
  ...view("indeterminate"),
  job: { ...view("indeterminate").job, jobId: `job-${actionId}`, actionId },
  indeterminateReason,
});

it("loads on demand and shows read-only states, revision and receipt without logs", async () => {
  http.mockReset();
  http.mockResolvedValueOnce(
    Response.json({
      ...snapshot,
      canCancel: false,
      jobs: [
        ...["queued", "running", "indeterminate", "failed", "passed", "cancelled"].map(view),
        refused("check-missing", "snapshot_missing"),
        refused("check-future", "a_reason_this_client_predates"),
        refused("review.codex", "snapshot_missing"),
      ],
    }),
  );
  await using screen = await render(<RemoteChecks {...scope} />);
  expect(http).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText("Remote workflow checks"));
  for (const label of [
    "Queued",
    "Running",
    "Indeterminate",
    "Failed",
    "Passed",
    "Cancelled",
    outputSha256,
  ]) {
    await expect.element(screen.getByText(label, { exact: true }).first()).toBeVisible();
  }
  expect(http).toHaveBeenCalledWith(
    environmentId,
    "/api/factory/remote-checks",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ projectId, action: "list" }),
    }),
  );
  await expect.element(screen.getByText(revision).first()).toBeVisible();
  await expect.element(screen.getByText("Worker worker-1").first()).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Nothing ran: the coordinator staged no snapshot for this job because its route does not send one, while the worker’s action expects one. The server owner can turn on Send this server’s snapshot of each revision for this check in Connections → Workers, or remove syncFrom from the worker’s manifest. Retrying this step will not help. Start a new run after that.",
        { exact: true },
      ),
    )
    .toBeVisible();
  // Unknown reasons and agent dispatches, which still hold a budget reservation, keep the reconcile advice.
  expect(screen.getByText(/^Nothing ran/).elements()).toHaveLength(1);
  expect(
    screen
      .getByText(
        "Result unknown. Work may already have run. Ask the server owner to check what happened before starting again.",
        { exact: true },
      )
      .elements(),
  ).toHaveLength(3);
  await expect.element(screen.getByText("private output")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Cancel check")).not.toBeInTheDocument();
});

it("says a check couldn’t run, why, and never calls it failed or unknown", async () => {
  http.mockReset();
  const notRun = (id: string, checkNotRun: object) => ({
    ...view("indeterminate"),
    job: { ...view("indeterminate").job, jobId: id, actionId: id },
    checkNotRun,
  });
  http.mockResolvedValueOnce(
    Response.json({
      ...snapshot,
      jobs: [
        notRun("lint", { reason: "check_tool_missing", program: "bwrap" }),
        notRun("later", { reason: "a_reason_this_client_predates" }),
      ],
    }),
  );
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await expect.element(screen.getByText("Couldn’t run", { exact: true }).first()).toBeVisible();
  await expect
    .element(screen.getByText(/^The check stopped because “bwrap” was not found/))
    .toBeVisible();
  await expect.element(screen.getByText(/^This worker could not run the check\./)).toBeVisible();
  expect(screen.getByText(/Otherwise start a new run\.$/).elements()).toHaveLength(2);
  expect(screen.getByText(/Failed|Indeterminate|Result unknown/).elements()).toHaveLength(0);
});

it("shows missed renewals by computer without declaring failure", async () => {
  http.mockReset();
  http.mockResolvedValueOnce(
    Response.json({ ...snapshot, jobs: [{ ...view("running"), updatedAtMs: Date.now() - 16000 }] }),
  );
  await using screen = await render(
    <RemoteChecks {...scope} workers={[{ workerId: "worker-1", hostName: "Studio" }]} />,
  );
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await expect
    .element(screen.getByText(/Waiting for the check result from Studio.*No recent response/))
    .toBeVisible();
  expect(screen.getByText("Failed").query()).toBeNull();
});
it("confirms before cancelling as the current actor and renders the authoritative result", async () => {
  http.mockReset();
  http
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(
      Response.json({ ...snapshot, jobs: [{ ...view("running"), state: "cancelled" }] }),
    );
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await userEvent.click(screen.getByText("Cancel check"));
  await userEvent.click(screen.getByText("Keep check"));
  await userEvent.click(screen.getByText("Cancel check"));
  expect(http).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByText("Confirm cancellation"));
  await expect.element(screen.getByText("Cancelled", { exact: true })).toBeVisible();
  expect(http).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(http.mock.calls[1]?.[2]?.body))).toEqual({
    projectId,
    action: "cancel",
    jobId: "job-running",
    expectedActorId: actorId,
  });
  await expect.element(screen.getByText("Cancel check")).not.toBeInTheDocument();
});

it("clears stale controls on uncertain cancellation or mismatched project and actor", async () => {
  http.mockReset();
  http
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ ...snapshot, actorId: "bob" }))
    .mockResolvedValueOnce(
      Response.json({
        ...snapshot,
        jobs: [{ ...view("running"), job: { ...view("running").job, projectId: "foreign" } }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ ...snapshot, jobs: [] }));
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await userEvent.click(screen.getByText("Cancel check"));
  await userEvent.click(screen.getByText("Confirm cancellation"));
  await expect.element(screen.getByText(/Cancellation unconfirmed/)).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await userEvent.click(screen.getByText("Refresh checks"));
    await expect.element(screen.getByText(/Could not verify/)).toBeVisible();
    await expect.element(screen.getByText("Cancel check")).not.toBeInTheDocument();
    await expect.element(screen.getByText(revision)).not.toBeInTheDocument();
  }
  await userEvent.click(screen.getByText("Refresh checks"));
  await expect.element(screen.getByText(/No remote checks/)).toBeVisible();
});
it("drops an open confirmation and aborts pending reads when the signed-in actor changes", async () => {
  const late = Promise.withResolvers<Response>();
  http.mockReset().mockResolvedValueOnce(Response.json(snapshot)).mockReturnValueOnce(late.promise);
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await userEvent.click(screen.getByText("Cancel check"));
  await userEvent.click(screen.getByText("Refresh checks"));
  const signal = http.mock.calls[1]?.[2]?.signal;
  await screen.rerender(<RemoteChecks {...scope} actorId={SteeringAuthorId.make("bob")} />);
  expect(signal?.aborted).toBe(true);
  late.resolve(Response.json(snapshot));
  await expect.element(screen.getByText("Confirm cancellation")).not.toBeInTheDocument();
  await expect.element(screen.getByText(revision)).not.toBeInTheDocument();
  expect(http).toHaveBeenCalledTimes(2);
});

it("distinguishes a returned review from an approval and warns about unsettled charges", async () => {
  http.mockReset();
  const review = (state: string) => ({
    ...view(state),
    job: { ...view(state).job, actionId: "review.codex" },
  });
  http.mockResolvedValueOnce(
    Response.json({ ...snapshot, jobs: ["running", "passed", "cancelled"].map(review) }),
  );
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await expect.element(screen.getByText("Review returned")).toBeVisible();
  await expect.element(screen.getByText(/Usage is unconfirmed/)).toBeVisible();
  await userEvent.click(screen.getByText("Cancel review"));
  await expect.element(screen.getByText(/provider may still charge/)).toBeVisible();
  await userEvent.click(screen.getByText("Keep review"));
  expect(http).toHaveBeenCalledTimes(1);
});

it("reports a builder patch without claiming integration and warns before cancellation", async () => {
  const jobs = ["running", "passed", "cancelled"].map((state) => ({
    ...view(state),
    job: { ...view(state).job, actionId: "build.codex" },
  }));
  http.mockReset().mockResolvedValueOnce(Response.json({ ...snapshot, jobs }));
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await expect.element(screen.getByText("Patch returned", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/integration status/)).toBeVisible();
  await expect.element(screen.getByText(/Usage is unconfirmed/)).toBeVisible();
  await userEvent.click(screen.getByText("Cancel build"));
  await expect.element(screen.getByText(/provider may still charge/)).toBeVisible();
  await userEvent.click(screen.getByText("Keep build"));
  expect(http).toHaveBeenCalledTimes(1);
});

const transition = (cursor: number) => ({
  projectId,
  cursor,
  jobId: "event-" + cursor,
  state: "passed",
  atMs: 1700000000000 + cursor,
});
it("loads project history only on demand, then continues from the final cursor", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(
      Response.json({
        actorId,
        projectId,
        events: Array.from({ length: 100 }, (_, i) => transition(i + 1)),
      }),
    )
    .mockResolvedValueOnce(Response.json({ actorId, projectId, events: [transition(101)] }));
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await expect.element(screen.getByText("Job history")).toBeVisible();
  expect(http).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByText("Job history"));
  await expect.element(screen.getByText("event-1", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByText("Load next 100"));
  await expect.element(screen.getByText("Check for updates")).toBeVisible();
  await expect.element(screen.getByText("event-101", { exact: true })).toBeInTheDocument();
  await expect.element(screen.getByText("event-1", { exact: true })).not.toBeInTheDocument();
  for (const [i, after] of [0, 100].entries())
    expect(http).toHaveBeenNthCalledWith(
      i + 2,
      environmentId,
      "/api/factory/remote-checks",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ projectId, action: "events", after }),
      }),
    );
});

it("clears history on stale actor, project, cursor or permission responses", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ actorId, projectId, events: [transition(1)] }))
    .mockResolvedValueOnce(Response.json({ actorId, projectId, events: [transition(1)] }))
    .mockResolvedValueOnce(Response.json({ actorId: "bob", projectId, events: [transition(1)] }))
    .mockResolvedValueOnce(
      Response.json({ actorId, projectId, events: [{ ...transition(1), projectId: "other" }] }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ actorId, projectId, events: [] }));
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await userEvent.click(screen.getByText("Job history"));
  await expect.element(screen.getByText("event-1")).toBeVisible();
  await userEvent.click(screen.getByText("Check for updates"));
  for (let i = 0; i < 4; i++) {
    await expect.element(screen.getByText(/Could not verify this project/)).toBeVisible();
    await expect.element(screen.getByText("event-1")).not.toBeInTheDocument();
    await userEvent.click(screen.getByText("Retry history"));
  }
  await expect.element(screen.getByText("No job transitions yet.")).toBeVisible();
});
it("aborts history reads on identity changes and hides late results", async () => {
  const late = Promise.withResolvers<Response>();
  http.mockReset().mockResolvedValueOnce(Response.json(snapshot)).mockReturnValueOnce(late.promise);
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await userEvent.click(screen.getByText("Job history"));
  await expect.element(screen.getByText("Loading history…")).toBeVisible();
  const signal = http.mock.calls[1]?.[2]?.signal;
  await screen.rerender(<RemoteChecks {...scope} actorId={SteeringAuthorId.make("bob")} />);
  expect(signal?.aborted).toBe(true);
  late.resolve(Response.json({ actorId, projectId, events: [transition(1)] }));
  await expect.element(screen.getByText("event-1")).not.toBeInTheDocument();
});

it("refreshes and cancels an older check on its own page, then returns to the latest checks", async () => {
  http.mockReset();
  const first = { ...snapshot, jobs: [view("passed")], next: "job-passed" };
  http
    .mockResolvedValueOnce(Response.json(first))
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(
      Response.json({ ...snapshot, jobs: [{ ...view("running"), state: "cancelled" }] }),
    )
    .mockResolvedValueOnce(Response.json(first));
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  await expect.element(screen.getByText("Passed", { exact: true })).toBeVisible();
  expect(screen.getByText("Older checks").query()).not.toBeNull();
  await userEvent.click(screen.getByText("Older checks"));
  await expect.element(screen.getByText("Running", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByText("Refresh checks"));
  await userEvent.click(screen.getByText("Cancel check"));
  await userEvent.click(screen.getByText("Confirm cancellation"));
  await expect.element(screen.getByText("Cancelled", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByText("Newer checks"));
  await expect.element(screen.getByText("Passed", { exact: true })).toBeVisible();
  expect(http.mock.calls.map((call) => JSON.parse(String(call[2]?.body)))).toEqual([
    { action: "list", projectId },
    { action: "list", projectId, beforeJobId: "job-passed" },
    { action: "list", projectId, beforeJobId: "job-passed" },
    {
      action: "cancel",
      projectId,
      expectedActorId: actorId,
      jobId: "job-running",
      beforeJobId: "job-passed",
    },
    { action: "list", projectId },
  ]);
});

it("shows the exact cancellation outcome if new jobs push the target off the page", async () => {
  http.mockReset();
  const outcome = { ...view("running"), state: "cancelled" };
  http
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ ...snapshot, jobs: [view("passed")], outcome }))
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(
      Response.json({ ...snapshot, jobs: [view("passed")], outcome: view("cancelled") }),
    );
  await using screen = await render(<RemoteChecks {...scope} />);
  await userEvent.click(screen.getByText("Remote workflow checks"));
  const cancel = async () => {
    await userEvent.click(screen.getByText("Cancel check"));
    await userEvent.click(screen.getByText("Confirm cancellation"));
  };
  await cancel();
  await expect.element(screen.getByText("Passed", { exact: true })).toBeVisible();
  expect(screen.getByText("Cancelled", { exact: true }).query()).not.toBeNull();
  await userEvent.click(screen.getByText("Refresh checks"));
  await cancel();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByText("Cancelled", { exact: true }).query()).toBeNull();
});
