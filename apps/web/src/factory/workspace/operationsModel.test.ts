import { FactoryIntakeListWorkItemsResult, ProjectId } from "@t3tools/contracts";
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
    expect(ticket({ verification: "pending" }).lane).toBe("verifying");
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
    expect(totalSpend([ticket({}), ticket({})])).toBe(3);
    expect(totalSpend([ticket({ spendUsd: 0 })])).toBe(0);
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
