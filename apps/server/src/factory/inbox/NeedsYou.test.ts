import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import type { FactoryBoardReason } from "@t3tools/contracts/factoryInbox";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import { boardAttention, classifyOperation } from "@t3tools/shared/factoryBoardStatus";

import { needsYouRow, oldestFirst } from "./NeedsYou.ts";

const policy = { dueSoonMs: 10 * 60_000, overdueMs: 30 * 60_000 };
const t0 = 1_765_500_000_000;
const base = {
  holdSinceMs: null,
  blockedEscalationAtMs: null,
  stopEscalationAtMs: null,
  approvalOpenedAtMs: null,
  approvalResumeFailedAtMs: null,
  pendingApprovals: 0,
  budgetHold: null,
  dispatchHold: null,
};

describe("needsYouRow", () => {
  it("is null for a request nobody has to act on", () => {
    assert.strictEqual(needsYouRow(opOf(base), t0, policy), null);
  });

  it("takes the earliest wait as the start and keeps the others", () => {
    const row = needsYouRow(
      opOf({
        ...base,
        ...running,
        holdSinceMs: t0 + 60_000,
        blockedEscalationAtMs: t0,
        pendingApprovals: 1,
        approvalOpenedAtMs: t0 + 5,
      }),
      t0 + policy.dueSoonMs,
      policy,
    );
    assert.deepStrictEqual(row, {
      kind: "blocked",
      sinceMs: t0,
      also: ["approval", "hold"],
      owner: null,
      sla: {
        state: "due_soon",
        ageMs: policy.dueSoonMs,
        dueAtMs: t0 + policy.overdueMs,
        changesAtMs: t0 + policy.overdueMs,
      },
    });
  });

  it("ignores an approval timestamp once no approval is pending", () => {
    assert.strictEqual(needsYouRow(opOf({ ...base, approvalOpenedAtMs: t0 }), t0, policy), null);
  });

  it("lists a wait with no recorded start as unknown, never on track", () => {
    const row = needsYouRow(opOf({ ...base, budgetHold: "max_cost_usd" }), t0, policy);
    assert.strictEqual(row?.kind, "budget");
    assert.strictEqual(row?.sinceMs, null);
    assert.strictEqual(row?.sla.state, "unknown");
  });

  it("lists a builder's open question from when it was asked", () => {
    const op = opOf({
      ...base,
      ...running,
      question: { threadId: ThreadId.make("builder"), askedAtMs: t0 },
    });
    const row = needsYouRow(op, t0 + policy.dueSoonMs, policy);
    assert.deepInclude(row, { kind: "status", reason: "running", sinceMs: t0 });
    assert.strictEqual(row?.sla.state, "due_soon");
    assert.isTrue(boardAttention(op));
  });

  it("counts a reconcile hold from when the resume failed", () => {
    const row = needsYouRow(
      opOf({ ...base, dispatchHold: "outcome_unknown", approvalResumeFailedAtMs: t0 }),
      t0 + policy.overdueMs,
      policy,
    );
    assert.strictEqual(row?.kind, "reconcile");
    assert.strictEqual(row?.sla.state, "overdue");
  });
});

describe("oldestFirst", () => {
  it("puts the longest wait first and rows without a start after every known one", () => {
    const rows = [
      { id: "new", sinceMs: t0 + 2 },
      { id: "unknown", sinceMs: null },
      { id: "old", sinceMs: t0 },
      { id: "mid", sinceMs: t0 + 1 },
    ];
    assert.deepStrictEqual(
      rows.toSorted(oldestFirst).map((row) => row.id),
      ["old", "mid", "new", "unknown"],
    );
  });
});

type Op = FactoryWorkItemOperation;
const running: Partial<Op> = {
  run: "running",
  requestId: FactoryRequestId.make("req-1"),
  runId: FactoryRunId.make("run-1"),
};
const opOf = (fields: Partial<Op>): Op =>
  ({
    workItemId: "wi-1",
    projectId: "alpha",
    requestId: null,
    chatId: null,
    workflow: null,
    runId: null,
    currentNode: null,
    intake: null,
    attempts: 0,
    run: null,
    execution: null,
    verification: null,
    pendingApprovals: 0,
    approver: null,
    requester: null,
    head: null,
    prNumber: null,
    rollback: null,
    spendUsd: null,
    capUsd: null,
    budgetHold: null,
    updatedAtMs: t0,
    ...fields,
  }) as Op;

type Feature = NonNullable<Op["feature"]>;
const waiting = (state: Feature["tickets"][number]["state"], notice: Feature["notice"] = null) =>
  opOf({
    intake: "claimed",
    run: "pending",
    execution: "running",
    requester: "pat",
    feature: {
      id: "feature",
      generation: 0,
      tickets: [{ id: "A", title: "Title", state }],
      notice,
    },
  });

it("distinguishes working tickets, actionable stops and real parent errors in both projections", () => {
  const check = (op: Op, blocked: boolean) => {
    const reason = blocked ? "ticketBlocked" : "tickets";
    assert.deepStrictEqual(classifyOperation(op), { lane: blocked ? "blocked" : "active", reason });
    assert.strictEqual(boardAttention(op), blocked);
    const row = needsYouRow(op, t0, policy);
    if (blocked) assert.strictEqual(row?.reason, reason);
    else assert.isNull(row);
  };
  for (const state of ["building", "waiting", "shared", "queued", "verified"] as const)
    check(waiting(state), false);
  for (const code of ["checking", "overlap"] as const) check(waiting("verified", { code }), false);
  for (const state of ["failed", "budget", "proof", "unknown"] as const)
    check(waiting(state, { code: "overlap" }), true);
  for (const code of [
    "builds_off",
    "paused",
    "settings",
    "check",
    "base",
    "conflict",
    "prerequisites",
    "proof",
    "verification",
    "branch",
    "repository",
    "plan",
  ] as const)
    check(waiting("verified", { code }), true);
  check(
    {
      ...waiting("verified", { code: "verification" }),
      ...running,
      intake: "dispatched",
      verification: "failed",
    },
    true,
  );
  const blockedCheck = {
    ...waiting("verified", { code: "verification" }),
    ...running,
    intake: "dispatched",
    verification: "blocked",
  };
  assert.deepStrictEqual(classifyOperation(blockedCheck), {
    lane: "blocked",
    reason: "verification",
  });
  assert.strictEqual(needsYouRow(blockedCheck, t0, policy)?.reason, "verification");
  for (const state of ["failed", "budget", "proof", "unknown"] as const)
    check({ ...blockedCheck, feature: waiting(state, { code: "verification" }).feature! }, true);
  check({ ...waiting("proof"), ...running, intake: "dispatched", verification: "verified" }, true);
  for (const [intake, reason] of [
    ["retry_pending", "retry"],
    ["failed", "intake"],
  ] as const) {
    const op = { ...waiting("building"), intake };
    assert.strictEqual(classifyOperation(op).reason, reason);
    assert.strictEqual(needsYouRow(op, t0, policy)?.reason, reason);
  }
});

// One fixture per board reason: the Record fails to compile when the board gains a reason.
const byReason: Record<FactoryBoardReason, Op | null> = {
  unknown: null,
  settled: opOf({ intake: "settled" }),
  briefChanged: opOf({ intake: "brief_changed" }),
  quarantined: opOf({ intake: "quarantined" }),
  superseded: opOf({ execution: "superseded" }),
  remote: opOf({ execution: "remote_unknown_parked" }),
  restored: opOf({ rollback: "verified_restored" }),
  rollback: opOf({ rollback: "failed" }),
  reverting: opOf({ rollback: "reverting" }),
  merged: opOf({ execution: "merged" }),
  stale: opOf({ verification: "superseded" }),
  prChanges: opOf({ execution: "pr_changes_requested" }),
  prCiFailed: opOf({ execution: "pr_ci_failed" }),
  prPendingReview: opOf({ execution: "pr_pending_review" }),
  prPendingChecks: opOf({ execution: "pr_pending_checks" }),
  prConflict: opOf({ execution: "pr_conflict" }),
  prClosed: opOf({ execution: "pr_closed" }),
  prBlocked: opOf({ execution: "pr_blocked" }),
  cancelled: opOf({ run: "cancelled" }),
  budget: opOf({ ...running, budgetHold: "max_cost_usd" }),
  reconcile: opOf({ ...running, approvalResumeFailedAtMs: t0 }),
  paused: opOf({ ...running, workerPaused: true }),
  repository: opOf({ repositoryHold: true }),
  verification: opOf({ verification: "blocked" }),
  failed: opOf({ run: "failed" }),
  tickets: waiting("building"),
  ticketBlocked: waiting("failed"),
  retry: opOf({ intake: "retry_pending" }),
  intake: opOf({ intake: "failed" }),
  verificationFailed: opOf({ verification: "failed" }),
  checking: opOf({ verification: "running" }),
  pr: opOf({ execution: "pr_opened" }),
  approval: opOf({ ...running, pendingApprovals: 1, approvalOpenedAtMs: t0, approver: "pat" }),
  answered: opOf({ run: "waiting_approval", reviewedAtMs: t0 }),
  waiting: opOf({ run: "waiting_approval" }),
  verified: opOf({ verification: "verified" }),
  completed: opOf({ run: "completed" }),
  running: opOf(running),
  dispatching: opOf({ intake: "claimed" }),
  deferred: opOf({ intake: "pending", deferral: { untilMs: null } }),
  queued: opOf({ intake: "pending" }),
};

describe("board and inbox parity", () => {
  it("lists every board state that needs a person, and no other", () => {
    for (const [reason, op] of Object.entries(byReason)) {
      assert.strictEqual(classifyOperation(op).reason, reason, `fixture for ${reason}`);
      const row = op ? needsYouRow(op, t0, policy) : null;
      const board = op !== null && boardAttention(op);
      assert.strictEqual(row !== null, board, `${reason}: inbox ${row?.kind}, board ${board}`);
      if (row?.kind === "status") assert.strictEqual(row.reason, reason);
    }
  });

  it("counts a build whose check runs again as running, also when its own proof has passed", () => {
    const checkPause = { waiting: false } as NonNullable<Op["checkPause"]>;
    const again = opOf({ ...running, verification: "verified", checkPause });
    assert.deepStrictEqual(classifyOperation(again), { lane: "active", reason: "running" });
    assert.isNull(needsYouRow(again, t0, policy));
    const stopped = opOf({ ...again, checkPause: { ...checkPause, waiting: true } });
    assert.strictEqual(needsYouRow(stopped, t0, policy)?.reason, "paused");
  });

  it("lists steering waits and pending charges the board counts", () => {
    const steering: Partial<Op>[] = [
      { holdSinceMs: t0 },
      { blockedEscalationAtMs: t0 },
      { stopEscalationAtMs: t0 },
      { pendingCharges: 1 },
    ];
    for (const fields of steering) {
      const op = opOf({ ...running, ...fields });
      assert.isTrue(boardAttention(op), JSON.stringify(fields));
      assert.isNotNull(needsYouRow(op, t0, policy), JSON.stringify(fields));
    }
  });

  it("names who acts in the board's words", () => {
    const acting = (reason: FactoryBoardReason) => {
      const op = byReason[reason];
      const row = op ? needsYouRow(op, t0, policy) : null;
      return row && { role: row.role, owner: row.owner };
    };
    assert.deepStrictEqual(acting("paused"), { role: "project_owner", owner: null });
    assert.deepStrictEqual(acting("rollback"), { role: "operator", owner: null });
    assert.deepStrictEqual(acting("approval"), { role: "approver", owner: "pat" });
    assert.deepStrictEqual(acting("prConflict"), { role: "project_manager", owner: null });
  });
});

describe("mobile verification in the inbox", () => {
  it("lists every mobile verifier hold on iOS and Android, with who fixes it", () => {
    const holds = ["server", "missing", "disabled", "review", "invalid", "unavailable"] as const;
    for (const platform of ["ios", "android"] as const)
      for (const hold of holds) {
        const op = opOf({ mobileVerifierPlatform: platform, mobileVerifierHold: hold });
        const row = needsYouRow(op, t0, policy);
        assert.isTrue(boardAttention(op), `${platform} ${hold}`);
        assert.strictEqual(row?.kind, "status", `${platform} ${hold}`);
        assert.strictEqual(row?.reason, "verification");
        assert.strictEqual(
          row?.role,
          hold === "server" || hold === "unavailable" ? "server_administrator" : "project_owner",
          `${platform} ${hold}`,
        );
      }
  });

  it("lists a build not checked (no simulator or emulator) and one not tied to its revision", () => {
    // The verifier records a skipped or deviceless run as blocked, never as verified.
    const notChecked = needsYouRow(opOf({ ...running, verification: "blocked" }), t0, policy);
    assert.strictEqual(notChecked?.reason, "verification");
    const untied = needsYouRow(opOf({ ...running, verification: "superseded" }), t0, policy);
    assert.strictEqual(untied?.reason, "stale");
    assert.isNull(needsYouRow(opOf({ ...running, verification: "running" }), t0, policy));
  });
});
