import type {
  FactoryIntakeListWorkItemsResult,
  FactoryWorkItem,
  FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";
import { describe, expect, it } from "vite-plus/test";

import { inboxRows, requestStatus, requestWork } from "./inbox.ts";

const item = (id: string, overrides: Partial<FactoryWorkItem> = {}) =>
  ({
    workItemId: id,
    projectId: "proj-1",
    redactedSummary: `Work ${id}`,
    requestId: `req-${id}`,
    createdAtMs: 100,
    updatedAtMs: 100,
    ...overrides,
  }) as FactoryWorkItem;

const operation = (id: string, overrides: Partial<FactoryWorkItemOperation> = {}) =>
  ({
    workItemId: id,
    projectId: "proj-1",
    requestId: `req-${id}`,
    intake: "dispatched",
    run: "running",
    execution: null,
    verification: null,
    pendingApprovals: 0,
    updatedAtMs: 100,
    ...overrides,
  }) as FactoryWorkItemOperation;

const result = (
  items: ReadonlyArray<FactoryWorkItem>,
  operations: ReadonlyArray<FactoryWorkItemOperation>,
): FactoryIntakeListWorkItemsResult => ({ workItems: items, operations });

describe("factory inbox", () => {
  it("shows the same request when a server ignores the detail filter", () => {
    const target = operation("b");
    const unrelated = { ...item("a"), factoryUpdateRequired: "" };
    const full = result([unrelated, item("b")], [operation("a"), target]);
    const scoped = result([item("b")], [target]);
    const source = { ...item("b", { requestId: null }), factoryUpdateRequired: "" };
    expect(requestWork(result([source], [target]), target.requestId!).update).toBe(true);
    expect(requestWork(full, target.requestId!)).toEqual({ operation: target, update: false });
    expect(requestWork(scoped, target.requestId!)).toEqual(requestWork(full, target.requestId!));
  });
  it("keeps a future operation out of Finished and leaves the other request alone", () => {
    const future = {
      ...operation("a", { run: "completed", pendingApprovals: 1 }),
      factoryUpdateRequired: "",
    };
    expect(
      inboxRows(result([item("a"), item("b")], [future, operation("b")])).map((row) => [
        row.group,
        row.status.kind,
      ]),
    ).toEqual([
      ["blocked", "update"],
      ["active", "running"],
    ]);
  });
  it("shows a check that could not run before the approval it blocks, and never as failed", () => {
    const checkPause = { waiting: true } as NonNullable<FactoryWorkItemOperation["checkPause"]>;
    expect(requestStatus(operation("a", { checkPause, pendingApprovals: 1 }))).toEqual({
      kind: "checkNotRun",
      waiting: true,
    });
    expect(requestStatus(operation("a", { run: "failed", checkNotRun: true }))).toEqual({
      kind: "checkNotRun",
      waiting: false,
    });
  });
  it("puts work waiting on a decision first, oldest request first", () => {
    const rows = inboxRows(
      result(
        [item("a"), item("b", { name: "Add a gift card" }), item("c")],
        [
          operation("a"),
          operation("b", { pendingApprovals: 1, approvalOpenedAtMs: 500 }),
          operation("c", { pendingApprovals: 2, approvalOpenedAtMs: 200 }),
        ],
      ),
    );
    expect(rows.map((row) => [row.title, row.group])).toEqual([
      ["Work c", "decision"],
      ["Add a gift card", "decision"],
      ["Work a", "active"],
    ]);
  });

  it("shows a settled request as settled, never as waiting for a decision", () => {
    const op = operation("a", { intake: "settled", pendingApprovals: 1 });
    expect(requestStatus(op)).toEqual({ kind: "settled" });
    expect(inboxRows(result([item("a")], [op]))[0]?.group).toBe("finished");
  });

  it.each(["result_frozen", "checks_frozen", "checks_restarting", "restart_limit"] as const)(
    "retains %s on the phone",
    (buildNotice) => {
      const op = operation("a", { buildNotice });
      const [row] = inboxRows(result([item("a")], [op]));
      expect(row?.status).toEqual({ kind: "notice", operation: op });
      expect(row?.group).toBe(buildNotice === "restart_limit" ? "blocked" : "active");
    },
  );

  it("keeps remote reviews in decisions and unknown worker results in blocked", () => {
    const review = operation("a", {
      pendingApprovals: 1,
      buildNotice: ["locations", "Studio", []],
    });
    expect(requestStatus(review)).toEqual({ kind: "decision", count: 1 });
    const lost = operation("a", { buildNotice: "remote_unknown", run: "failed" });
    expect(inboxRows(result([item("a")], [lost]))[0]?.group).toBe("blocked");
  });

  it("keeps the queue reason on the phone until a hold takes precedence", () => {
    const wait = { building: "Shop" };
    const pending = operation("a", { intake: "pending", run: null, queueWait: wait });
    expect(requestStatus(pending)).toEqual({ kind: "queued", wait });
    for (const reason of ["away", "removed", "model", "setup"] as const) {
      const op = operation("b", {
        intake: "pending",
        run: null,
        waitingForBuilder: { name: "Workshop", reason },
      });
      expect(requestStatus(op)).toEqual({ kind: "notice", operation: op });
    }
    expect(requestStatus({ ...pending, workerPaused: true })).toEqual({
      kind: "paused",
      hold: "worker",
    });
  });

  it("names the steering hold a request is under", () => {
    expect(requestStatus(operation("a", { controlHold: "freeze" }))).toEqual({
      kind: "paused",
      hold: "freeze",
    });
    expect(requestStatus(operation("a", { workerPaused: true }))).toEqual({
      kind: "paused",
      hold: "worker",
    });
    expect(requestStatus(operation("a", { holdSinceMs: 50 }))).toEqual({
      kind: "held",
      sinceMs: 50,
    });
  });

  it("leaves out work with no request and operations for another item", () => {
    const rows = inboxRows(
      result(
        [item("a", { requestId: null }), item("b")],
        [operation("b", { workItemId: "other" as FactoryWorkItemOperation["workItemId"] })],
      ),
    );
    expect(rows.map((row) => [row.requestId, row.status.kind])).toEqual([["req-b", "unknown"]]);
  });
});

describe("factory request status", () => {
  it("never calls work finished while its pull request still waits", () => {
    expect(
      requestStatus(operation("a", { run: "completed", execution: "pr_pending_review" })),
    ).toEqual({ kind: "pullRequestReview" });
    expect(requestStatus(operation("a", { run: "completed", execution: "pr_ci_failed" }))).toEqual({
      kind: "stuck",
    });
    expect(requestStatus(operation("a", { run: "completed", execution: "merged" }))).toEqual({
      kind: "done",
    });
  });
});
