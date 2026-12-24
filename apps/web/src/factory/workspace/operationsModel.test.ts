import { getGT } from "gt-react/testing";
import {
  deliveryStop,
  personLookText,
  remoteProofText,
  runProgress,
  statusText,
} from "@t3tools/shared/factoryInbox";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntakeListWorkItemsResult } from "@t3tools/contracts/factoryIntake";
import { restoredBuildReason, requestProgress } from "@t3tools/shared/factoryBoardStatus";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  openDecisionCount,
  sourceLink,
  needsAttention,
  projectTickets,
  totalSpend,
} from "./operationsModel";

const projectId = ProjectId.make("alpha");
const decodeBoard = Schema.decodeSync(FactoryIntakeListWorkItemsResult);
function ticket(fields: Record<string, unknown>) {
  const parsed = decodeBoard({
    workItems: [
      {
        workItemId: "ticket",
        projectId,
        requestId: "root",
        source: "manual",
        incidentKey: "incident",
        occurrenceKey: "first",
        trigger: "manual",
        idempotencyKey: "abc",
        redactedSummary: "Request",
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
        workflowRunId: "starter",
        createdAtMs: 1,
        updatedAtMs: 2,
      },
    ],
    operations: [
      {
        workItemId: "ticket",
        projectId,
        requestId: "root",
        chatId: "root",
        workflow: "build",
        runId: "run",
        currentNode: "step",
        intake: "dispatched",
        attempts: 1,
        run: "waiting_approval",
        execution: "running",
        verification: "verified",
        pendingApprovals: 1,
        approver: "owner",
        requester: "pm",
        head: "abc",
        prNumber: null,
        rollback: null,
        spendUsd: 3,
        capUsd: 10,
        budgetHold: null,
        updatedAtMs: 4,
        ...fields,
      },
    ],
  });
  return projectTickets(parsed, projectId)[0]!;
}
describe("Factory ticket classification", () => {
  it("keeps a restored approval in Review and a completed undo in history", async () => {
    const gt = await getGT();
    const restored = ticket({
      run: "failed",
      execution: "failed",
      verification: "blocked",
      pendingApprovals: 0,
      restartable: "run",
      runError: restoredBuildReason,
    });
    expect(restored.lane).toBe("review");
    expect(statusText(restored, gt)).toBe("Waiting for approval");
    expect(runProgress(restored, gt)).toBe("Waiting for approval");
    expect(ticket({ ...restored.operation, runError: "Other failure" }).lane).toBe("blocked");
    const undone = ticket({
      run: "completed",
      execution: "merged",
      deliveryKind: "local",
      deliveryUndone: true,
      verification: "blocked",
      pendingApprovals: 0,
    });
    expect(statusText(undone, gt)).toMatch(/^Undone/);
  });

  it.each([
    ["merged", true, "added"],
    ["pr_opened", false, "pullRequest"],
    ["merged", false, "merged"],
  ] as const)(
    "uses the delivery receipt before the board refreshes (%s, local %s)",
    (status, localDelivery, expected) => {
      const op = ticket({}).operation;
      const receipt = {
        projectId: "alpha",
        requestId: "root",
        interpretedRunId: "run",
        status,
        localDelivery,
        mergeCommitSha: status === "merged" ? "sha" : null,
        mergeMethod: "squash" as const,
      };
      expect(requestProgress(op, receipt)).toBe(expected);
      expect(requestProgress(op, { ...receipt, interpretedRunId: "old" })).toBe(
        status === "pr_opened" ? "pullRequest" : "syncing",
      );
      expect(
        requestProgress(
          ticket({ execution: status, ...(localDelivery ? { deliveryKind: "local" } : {}) })
            .operation,
        ),
      ).toBe(expected);
    },
  );
  it.each([
    [
      {
        intake: "pending",
        execution: null,
        run: null,
        verification: null,
        pendingApprovals: 0,
        revising: true,
      },
      "Updating the build after the review note",
    ],
    [
      {
        intake: "claimed",
        execution: null,
        run: null,
        verification: null,
        pendingApprovals: 0,
        revising: true,
      },
      "Updating the build after the review note",
    ],
    [
      { verification: "pending", buildNotice: "checks_frozen" },
      "Build finished. Checks wait until Factory reopens.",
    ],
    [
      { verification: "running", buildNotice: "checks_restarting" },
      "Checks were interrupted. They’ll restart automatically.",
    ],
    [
      {
        verification: null,
        checkingResult: true,
        pendingApprovals: 0,
        buildNotice: "result_frozen",
      },
      "Build finished. Factory will collect the result when it reopens.",
    ],
    [
      { run: "failed", execution: "failed", buildNotice: "restart_limit", spendUsd: 0.52 },
      "Factory restarted too often and stopped trying to continue. Estimated cost so far: $0.52. Starting again costs another turn.",
    ],
    [{ verification: "pending", resuming: true }, "Picking up where it left off, up to 5 minutes."],
    [{ execution: "merged", deliveryKind: "local" }, "Added to your project"],
    [
      { execution: "merged", deliveryKind: "local", deliveryUndone: true },
      "Undone in your project",
    ],
  ] as const)("uses the same inbox and board text for %j", async (fields, expected) => {
    const gt = await getGT();
    expect(runProgress(ticket(fields), gt)).toBe(expected);
    expect(statusText(ticket(fields), gt)).toBe(expected);
  });
  it("keeps the settlement step in the shared stop message for a lost builder", async () => {
    const gt = await getGT();
    const lost = ticket({ buildNotice: "remote_unknown", dispatchHold: "outcome_unknown" });
    const stop = deliveryStop(lost, gt);
    expect(stop?.label).toBe("Build result unknown");
    expect(stop?.action).toBe(
      "The computer building this lost contact, so the result is unknown. It may already have been charged. Nothing new was started, and reconnecting won’t continue it. A project owner can open Run detail, accept the estimated cost, then start again. Starting again can cost a second time.",
    );
    expect(runProgress(lost, gt)).toBe(stop?.action);
  });
  it("sends nobody to a paid run they don’t need while a check waits", async () => {
    const gt = await getGT();
    const pause = {
      runId: "run",
      nodeId: "check",
      check: "checkout.check",
      waiting: true,
      presses: 0,
      pressesLeft: 10,
      endsAtMs: 1_800_000_015_000,
      hostName: "build-mac-2",
      approvalWaiting: false,
      canRerun: true,
    };
    const reasons = [
      { reason: "check_changed" },
      { reason: "source_unavailable" },
      { reason: "worker_problem" },
      { reason: "check_not_started" },
      { reason: "check_not_started", program: "python3" },
      { reason: "check_tool_missing" },
      { reason: "check_tool_missing", program: "bwrap" },
      { reason: "a_later_reason" },
      { reason: null },
    ];
    const text = (fields: object) =>
      deliveryStop(ticket({ run: "running", checkPause: { ...pause, ...fields } }), gt)?.action ??
      "";
    for (const why of reasons) {
      const [main, exception, ...more] = text(why).split("\n");
      expect(main).toMatch(
        /^The check “checkout\.check” could not run on build-mac-2, so it has not checked your code yet\. .*[Tt]hen run the check again\. It uses the same build and costs nothing\. The build waits until \S+, \d+:\d\d\s[AP]M and then ends\.$/,
      );
      expect(main).not.toMatch(/new (run|build|one)/);
      // Only a program that this request removed needs a new build.
      expect(exception).toBe(
        why.reason === "check_tool_missing"
          ? "If this request removed the program from the project, that won’t help: settle this build and start a new one."
          : undefined,
      );
      expect(more).toEqual([]);
      for (const other of [{ canRerun: false }, { presses: 10, pressesLeft: 0 }])
        expect(text({ ...why, ...other })).not.toMatch(
          /then run the check again|new (run|build|one)/i,
        );
    }
    expect(text({ ...reasons[6], presses: 10, pressesLeft: 0 })).toMatch(
      /That was the last try, so the build ends\. Tried again: 10 of 10\.$/,
    );
  });
  it("keeps one-computer reviews quiet and names the builder, verifier and extra checks", async () => {
    const gt = await getGT();
    expect(remoteProofText(undefined, gt)).toBeNull();
    const built = { buildNotice: ["locations", "Studio", ["Lab"]] } as const;
    expect(remoteProofText(built, gt)).toBe(
      "Built on Studio. Verified on this server. Extra checks on Lab.",
    );
    const unprovenChange = {
      candidateId: "c",
      checks: [{ criterionId: "a", alreadyTrue: true }],
    };
    for (const open of [{ personLook: {} }, { unprovenChange }])
      expect(remoteProofText({ ...built, ...open }, gt)).toBe(
        "Built on Studio. Checked on this server. Extra checks on Lab.",
      );
    expect(remoteProofText({ buildNotice: ["locations", null, ["Lab"]] }, gt)).toBe(
      "Built on this server. Verified on this server. Extra checks on Lab.",
    );
    const op = ticket({ buildNotice: ["remote_check", "Lab", 1000, true] });
    expect(statusText(op, gt)).toContain("Waiting for the check result from Lab");
    expect(runProgress(op, gt)).toContain("No recent response.");
    expect(statusText(ticket({ buildNotice: "remote_unknown" }), gt)).toBe(
      "Result unknown. Work may already have run. Ask the server owner to check what happened before starting again.",
    );
  });
  it("never calls a build verified that only a person judges, and names who did", async () => {
    const gt = await getGT();
    const name = (id: string) => (id === "actor-1" ? "Ada" : id);
    expect(
      [{}, { judgedBy: "actor-1" }, { judgedBy: "actor-2" }].map((look) =>
        personLookText(look, gt, name),
      ),
    ).toEqual([
      "The page opens without errors. Nobody has checked the change yet.",
      "Judged by Ada",
      "Judged by a person",
    ]);
    const done = (fields: object) =>
      runProgress(
        ticket({
          run: "completed",
          execution: "completed",
          head: "a".repeat(40),
          releaseAction: "approve",
          deliveryTarget: "local",
          verification: "project_checks_passed",
          ...fields,
        }),
        gt,
      );
    expect(done({ personLook: { judgedBy: "actor-1" } })).toBe(
      "Approved · not yet added to your project",
    );
  });

  it("names only the same-project build and explains automatic starts at capacity", async () => {
    const gt = await getGT();
    const pending = {
      intake: "pending",
      execution: null,
      run: null,
      verification: null,
      pendingApprovals: 0,
    };
    const mismatch = statusText(
      ticket({
        ...pending,
        waitingForBuilder: {
          name: "Workshop",
          reason: "model",
          requiredModel: "project-model",
          builderModel: "worker-model",
        },
      }),
      gt,
    );
    expect(mismatch).toContain("project-model");
    expect(mismatch).toContain("worker-model");
    expect(mismatch).toContain("Board → Project setup → Default model");
    for (const [reason, hint] of [
      ["away", "reconnect"],
      ["setup", "confirm"],
      ["model", "different model"],
      ["removed", "was removed"],
    ] as const) {
      const text = statusText(
        ticket({ ...pending, waitingForBuilder: { name: "Workshop", reason } }),
        gt,
      );
      expect(text).toContain("Workshop");
      expect(text).toContain(hint);
      expect(text).toContain("Connections → Workers");
    }
    expect(statusText(ticket({ ...pending, queueWait: { building: "Blue sky" } }), gt)).toBe(
      "“Blue sky” is building in this project. This waits its turn and starts automatically.",
    );
    const question = { threadId: "builder", askedAtMs: 1 };
    expect(
      statusText(ticket({ ...pending, queueWait: { building: "Blue sky", question } }), gt),
    ).toBe(
      "“Blue sky” is waiting for an answer to its builder’s question. This waits its turn and starts automatically.",
    );
    expect(statusText(ticket({ ...pending, queueWait: { running: 3 } }), gt)).toBe(
      "This computer is already running 3 builds. This waits its turn and starts automatically.",
    );
    expect(
      statusText(ticket({ ...pending, queueWait: { running: 8, workerSlotsFull: true } }), gt),
    ).toBe(
      "All worker slots on this computer are in use (8). This request starts automatically when one is free.",
    );
  });
  it("uses a completed undo from either the fresh receipt or the board, only on the matching run", () => {
    const added = { execution: "merged", deliveryKind: "local" };
    const receipt = {
      projectId: "alpha",
      requestId: "root",
      interpretedRunId: "run",
      status: "merged",
      localDelivery: true,
      mergeCommitSha: "sha",
    };
    const op = ticket(added).operation;
    expect(requestProgress(op, receipt, false)).toBe("added");
    expect(requestProgress(op, receipt, true)).toBe("undone");
    expect(requestProgress(op, { ...receipt, interpretedRunId: "older" }, true)).toBe("syncing");
    const undone = ticket({ ...added, deliveryUndone: true }).operation;
    expect(requestProgress(undone)).toBe("undone");
    expect(requestProgress(undone, receipt)).toBe("undone");
  });
  it("only stops a building ticket for the same request and run", () => {
    const op = ticket({ run: "running", verification: null, pendingApprovals: 0 }).operation;
    const failed = {
      projectId: "alpha",
      requestId: "root",
      interpretedRunId: "run",
      status: "failed" as const,
      mergeCommitSha: null,
    };
    expect(requestProgress(op, failed)).toBe("stopped");
    expect(requestProgress(op, { ...failed, interpretedRunId: "older" })).toBe("syncing");
    expect(requestProgress(op, { ...failed, requestId: "other" })).toBe("building");
    expect(requestProgress(op, { ...failed, projectId: "other" })).toBe("building");
  });
  it.each([
    ["pr_ci_failed", "verified", "blocked"],
    ["pr_changes_requested", "verified", "blocked"],
    ["pr_conflict", "verified", "blocked"],
    ["pr_closed", "verified", "blocked"],
    ["pr_blocked", "verified", "blocked"],
    ["pr_opened", "superseded", "blocked"],
    ["pr_pending_checks", "verified", "pullRequest"],
    ["pr_pending_review", "verified", "pullRequest"],
  ] as const)(
    "keeps %s (%s) ahead of a generic PR receipt",
    (execution, verification, expected) => {
      const op = ticket({ execution, verification, pendingApprovals: 0 }).operation;
      expect(
        requestProgress(op, {
          projectId: "alpha",
          requestId: "root",
          interpretedRunId: "run",
          status: "pr_opened",
          mergeCommitSha: null,
        }),
      ).toBe(expected);
    },
  );
  it("reconciles either direction of a stopped run mismatch without losing GitHub warnings", () => {
    const failed = ticket({ run: "failed", execution: "failed" }).operation;
    const run = {
      projectId: "alpha",
      requestId: "root",
      interpretedRunId: "next",
      status: "waiting_approval",
      mergeCommitSha: null,
    };
    expect(requestProgress(failed, run)).toBe("syncing");
    expect(requestProgress(ticket({}).operation, { ...run, status: "failed" })).toBe("syncing");
    expect(requestProgress(failed, { ...run, pendingDelivery: "create" })).toBe("unconfirmed");
    expect(requestProgress(failed, { ...run, status: "pr_opened" })).toBe("pullRequest");
  });
  it("puts unresolved delivery and open PRs ahead of a stopped workflow", () => {
    const op = ticket({ run: "cancelled", execution: "failed" }).operation;
    const failed = {
      projectId: "alpha",
      requestId: "root",
      interpretedRunId: "run",
      status: "failed",
      mergeCommitSha: null,
    };
    expect(requestProgress(op, { ...failed, pendingDelivery: "merge" })).toBe("unconfirmed");
    expect(requestProgress(op, { ...failed, status: "remote_unknown_parked" })).toBe("unconfirmed");
    expect(
      requestProgress(op, {
        ...failed,
        status: "merged",
        mergeCommitSha: "sha",
        mergeMethod: null,
      }),
    ).toBe("unconfirmed");
    expect(requestProgress(op, { ...failed, status: "merged", mergeMethod: "squash" })).toBe(
      "unconfirmed",
    );
    expect(requestProgress(op, { ...failed, status: "pr_opened" })).toBe("pullRequest");
    expect(
      requestProgress(ticket({ execution: "pr_opened", run: "failed" }).operation, failed),
    ).toBe("pullRequest");
    expect(requestProgress(ticket({ execution: "remote_unknown_parked" }).operation, failed)).toBe(
      "unconfirmed",
    );
    expect(requestProgress(op, { ...failed, prNumber: 8 })).toBe("unconfirmed");
  });
  it("ignores the closed run while the corrected request is queued", () => {
    const op = ticket({
      intake: "pending",
      run: null,
      runId: null,
      execution: null,
      verification: null,
      pendingApprovals: 0,
      revising: true,
    }).operation;
    expect(
      requestProgress(op, {
        projectId: "alpha",
        requestId: "root",
        interpretedRunId: "old",
        status: "merged",
        mergeCommitSha: "old-sha",
      }),
    ).toBe("revising");
  });
  it("offers a rebuild only for an eligible failed ticket", () => {
    const feature = {
      id: "feature",
      generation: 0,
      notice: null,
      tickets: [{ id: "B", title: "Cart", state: "failed", rebuilds: ["B"] }],
    };
    const fields = {
      intake: "claimed",
      run: null,
      runId: null,
      verification: null,
      pendingApprovals: 0,
    };
    expect(
      requestProgress(ticket({ ...fields, feature: { ...feature, canRebuild: true } }).operation),
    ).toBe("rebuild");
    expect(requestProgress(ticket({ ...fields, feature }).operation)).toBe("blocked");
  });
  it("shows recovery and requested changes only during the corresponding work", () => {
    const active = { run: "running", verification: null, pendingApprovals: 0, revising: true };
    expect(requestProgress(ticket(active).operation)).toBe("revising");
    expect(requestProgress(ticket({ ...active, resuming: true }).operation)).toBe("resuming");
    expect(requestProgress(ticket({ ...active, intake: "retry_pending" }).operation)).toBe(
      "startFailed",
    );
    expect(requestProgress(ticket({ ...active, verification: "pending" }).operation)).toBe(
      "checking",
    );
    expect(requestProgress(ticket({ revising: true }).operation)).toBe("approval");
  });
  it("clears answered reviews on the current build without hiding a new hold or approval", () => {
    const reviewed = { pendingApprovals: 0, approver: null, reviewedAtMs: 5 };
    expect(needsAttention(ticket(reviewed))).toBe(false);
    expect(needsAttention(ticket({ ...reviewed, run: "running" }))).toBe(false);
    expect(ticket({ ...reviewed, run: "completed" }).lane).toBe("done");
    expect(ticket({ ...reviewed, budgetHold: "max_turns" }).lane).toBe("blocked");
    expect(ticket({ ...reviewed, pendingApprovals: 1 }).reason).toBe("approval");
    expect(ticket({ ...reviewed, execution: "pr_opened" }).reason).toBe("pr");
    expect(ticket({ ...reviewed, execution: "pr_blocked", run: "completed" }).lane).toBe("blocked");
    expect(ticket({ ...reviewed, execution: "pr_conflict", run: "completed" })).toMatchObject({
      lane: "blocked",
      reason: "prConflict",
    });
    expect(ticket({ ...reviewed, execution: "pr_closed", run: "completed" })).toMatchObject({
      lane: "blocked",
      reason: "prClosed",
    });
  });

  it("requires attention on review or hold and gives unfinished proof priority over an open gate", () => {
    expect(ticket({}).lane).toBe("review");
    expect(needsAttention(ticket({}))).toBe(true);
    for (const verification of ["pending", "running"]) {
      const checking = ticket({ verification });
      expect(checking.lane).toBe("verifying");
      expect(openDecisionCount([checking])).toBe(0);
      expect(checking.operation?.approver).toBeNull();
    }
    expect(ticket({ verification: "blocked" }).lane).toBe("blocked");
    const failed = ticket({ verification: "failed" });
    expect(failed.reason).toBe("verificationFailed");
    expect(failed.lane).toBe("blocked");
    expect(openDecisionCount([failed, ticket({ verification: "blocked" })])).toBe(0);
    expect(ticket({ budgetHold: "max_cost_usd" }).reason).toBe("budget");
    expect(ticket({ intake: "retry_pending" }).reason).toBe("retry");
    expect(
      ticket({
        intake: "retry_pending",
        run: "running",
        verification: "blocked",
        webVerifierHold: "disabled",
      }).reason,
    ).toBe("verification");
  });
  it("does not mistake a completed workflow for a merged change or a parked revert for success", () => {
    expect(ticket({ run: "completed", pendingApprovals: 0 }).reason).toBe("verified");
    expect(ticket({ execution: "merged" }).reason).toBe("merged");
    expect(ticket({ execution: "merged", rollback: "conflict_parked" }).lane).toBe("blocked");
    expect(ticket({ execution: "merged", rollback: "verified_restored" }).reason).toBe("restored");
  });
  it("retires stale approvals when the execution or workflow stops at a budget or timeout", () => {
    for (const state of ["budget_exceeded", "timed_out"]) {
      for (const stopped of [ticket({ execution: state }), ticket({ run: state })]) {
        expect(stopped.reason).toBe(state === "budget_exceeded" ? "budget" : "failed");
        expect(openDecisionCount([stopped])).toBe(0);
        expect(stopped.operation?.approver).toBeNull();
      }
    }
  });
  it("drops cross-project and cross-request operations, and counts a request budget once", () => {
    expect(ticket({ projectId: "other" }).operation).toBeNull();
    expect(ticket({ requestId: "other" }).operation).toBeNull();
    expect(ticket({ requestId: null, chatId: null }).operation).toBeNull();
    expect(ticket({ chatId: "another-chat" }).operation).toBeNull();
    expect(ticket({ execution: "merged" }).operation?.approver).toBeNull();
    expect(ticket({ pendingApprovals: 0 }).operation?.approver).toBeNull();
    expect(openDecisionCount([ticket({}), ticket({})])).toBe(1);
    expect(
      openDecisionCount([ticket({ execution: "superseded" }), ticket({ run: "cancelled" })]),
    ).toBe(0);
    expect(totalSpend([ticket({}), ticket({})])?.amount).toBe(3);
    expect(totalSpend([ticket({ spendUsd: 0 })])?.amount).toBe(0);
    const child = ticket({ spendUsd: 1, spendIncludedIn: "feature" });
    const parent = ticket({ spendUsd: null, spendAtLeastUsd: 2, estimatedCharges: 1 });
    const feature = {
      ...parent,
      operation: { ...parent.operation!, requestId: child.operation!.spendIncludedIn! },
    };
    expect(totalSpend([feature, child, feature])).toEqual({
      amount: 2,
      incomplete: true,
      estimated: true,
    });
    expect(totalSpend([child])?.amount).toBe(1);
    expect(totalSpend([ticket({ spendUsd: null })])).toBeNull();
  });
  it("keeps ambiguous operation data out of the queue and ticket links", () => {
    const { item, operation } = ticket({});
    const result = projectTickets(
      { workItems: [item, item], operations: [operation!, operation!] },
      projectId,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ lane: "unknown", operation: null });
    expect(sourceLink("https://example.org@outside.example/item")).toBeNull();
    expect(sourceLink("https://")).toBeNull();
    expect(sourceLink("javascript:alert(1)")).toBeNull();
    expect(sourceLink("https://example.org/item")?.host).toBe("example.org");
  });
});

it("names the restarted ticket and warns about charges on the board and in the inbox", async () => {
  const gt = await getGT();
  const resumed = ticket({
    intake: "claimed",
    runId: null,
    run: "pending",
    verification: null,
    pendingApprovals: 0,
    resuming: true,
    feature: {
      id: "feature",
      generation: 1,
      notice: null,
      tickets: [
        { id: "A", title: "Checkout", state: "building", restartAttemptId: "attempt" },
        { id: "B", title: "Total", state: "waiting", waitingFor: ["A"] },
      ],
    },
  });
  expect(resumed.lane).toBe("active");
  expect(statusText(resumed, gt)).toBe(
    "Checkout · Building again after the interruption. This may incur charges.",
  );
  expect(runProgress(resumed, gt)).toBe(statusText(resumed, gt));
});

it("shows collected results as checks and a verified decision as ready", async () => {
  const gt = await getGT();
  const collecting = { intake: "claimed", run: "running", verification: null, pendingApprovals: 0 };
  for (const current of [
    ticket({ ...collecting, checkingResult: true }),
    ticket({
      ...collecting,
      runId: null,
      feature: {
        id: "feature",
        generation: 1,
        notice: null,
        tickets: [
          { id: "A", title: "Checkout", state: "building", checkingResult: true },
          { id: "B", title: "Total", state: "waiting", waitingFor: ["A"] },
        ],
      },
    }),
  ]) {
    expect(current.lane).toBe("verifying");
    expect(statusText(current, gt)).toBe("Checking build");
    expect(requestProgress(current.operation)).toBe("checking");
  }
  const ready = ticket({ resuming: true });
  expect(requestProgress(ready.operation)).toBe("approval");
  expect(openDecisionCount([ready])).toBe(1);
});
