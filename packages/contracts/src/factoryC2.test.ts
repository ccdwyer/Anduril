import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRunId, FactoryStepId } from "./factory.ts";
import { SlotId } from "./factoryFleet.ts";
import {
  FACTORY_INTAKE_WS_METHODS,
  FactoryIntakeListWorkItemsResult,
  FactoryWorkItem,
  IntakeIdempotencyKeyParts,
  WorkItemId,
  formatIntakeIdempotencyKey,
} from "./factoryIntake.ts";
import {
  FACTORY_WORKFLOW_COMP_WS_METHODS,
  WorkflowCallSpec,
  WorkflowCompositionNode,
  WorkflowEdgeId,
  WorkflowSendTaskSpec,
} from "./factoryWorkflows.ts";
import { WsRpcGroup } from "./rpc.ts";

const decodeIdempotencyParts = Schema.decodeSync(IntakeIdempotencyKeyParts);
const decodeWorkItem = Schema.decodeUnknownExit(FactoryWorkItem);
const decodeList = Schema.decodeUnknownSync(FactoryIntakeListWorkItemsResult);
// A released phone's items have no `name`. It must read a newer server's list, and the reverse.
const { name: _, ...olderItem } = FactoryWorkItem.fields;
const decodeOlderList = Schema.decodeUnknownSync(
  Schema.Struct({ workItems: Schema.Array(Schema.Struct(olderItem)) }),
);
const decodeWorkflowCallSpec = Schema.decodeSync(WorkflowCallSpec);
const decodeWorkflowSendTaskSpec = Schema.decodeSync(WorkflowSendTaskSpec);
const decodeWorkflowCompositionNode = Schema.decodeSync(WorkflowCompositionNode);

describe("Milestone C2 contracts", () => {
  it("formats N11 intake idempotency keys with exact 6-part URI-encoded shape", () => {
    const parts = decodeIdempotencyParts({
      installationId: "inst/prod-1",
      projectId: "proj-alpha",
      source: "bugsnag",
      incidentKey: "err/123 456",
      occurrenceKey: "reopen:2026-12-08T00:00:00Z",
      trigger: "reopened",
    });

    const formatted = formatIntakeIdempotencyKey(parts);
    expect(formatted).toBe(
      "inst%2Fprod-1/proj-alpha/bugsnag/err%2F123%20456/reopen%3A2026-12-08T00%3A00%3A00Z/reopened",
    );
    expect(formatted.split("/")).toHaveLength(6);
  });

  it("validates redacted FactoryWorkItem schema and rejects invalid payload digests", () => {
    const validSha = "a".repeat(64);
    const valid = decodeWorkItem({
      workItemId: WorkItemId.make("wi-1"),
      projectId: ProjectId.make("proj-1"),
      source: "sentry",
      incidentKey: "ISSUE-42",
      occurrenceKey: "initial:2026-12-08T00:00:00Z",
      trigger: "first_seen",
      idempotencyKey: "inst-1/proj-1/sentry/ISSUE-42/initial%3A2026-12-08T00%3A00%3A00Z/first_seen",
      redactedSummary: "Null pointer in checkout handler [REDACTED]",
      sourceRecordUrl: "https://sentry.io/issues/42",
      externalPayloadRef: {
        digestSha256: validSha,
        redactedFieldCount: 3,
        vendorEventId: "evt-99",
      },
      severity: "high",
      firstSeenAtMs: 1_700_000_000_000,
      lastSeenAtMs: 1_700_000_001_000,
      occurrenceCount: 1,
      workflowRunId: null,
      requestId: null,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_001_000,
    });
    expect(Exit.isSuccess(valid)).toBe(true);
    const item = Exit.isSuccess(valid) ? valid.value : null;
    const named = { ...item, name: "Checkout crashes" };
    expect(decodeOlderList({ workItems: [named] }).workItems).toEqual([item]);
    expect(decodeList({ workItems: [item, named] }).workItems).toEqual([item, named]);

    const badDigest = decodeWorkItem({
      workItemId: "wi-2",
      projectId: "proj-1",
      source: "sentry",
      incidentKey: "ISSUE-42",
      occurrenceKey: "initial:2026-12-08T00:00:00Z",
      trigger: "first_seen",
      idempotencyKey: "k",
      redactedSummary: "Summary",
      sourceRecordUrl: null,
      externalPayloadRef: {
        digestSha256: "not-a-sha256",
        redactedFieldCount: 0,
        vendorEventId: null,
      },
      severity: "low",
      firstSeenAtMs: 1,
      lastSeenAtMs: 1,
      occurrenceCount: 1,
      workflowRunId: null,
      requestId: null,
      createdAtMs: 1,
      updatedAtMs: 1,
    });
    expect(Exit.isFailure(badDigest)).toBe(true);
  });

  it("validates version-pinned WorkflowCallSpec, WorkflowSendTaskSpec, and WorkflowCompositionNode", () => {
    const call = decodeWorkflowCallSpec({
      parentRunId: FactoryRunId.make("run-parent"),
      parentStepId: FactoryStepId.make("step-verify"),
      projectId: ProjectId.make("proj-1"),
      child: { workflowName: TrimmedNonEmptyString.make("verify-ios"), version: 2 },
      input: { target: "ios" },
      timeoutMs: 60_000,
      slotHandoff: "transfer_to_child",
      slotId: SlotId.make("mac-1:interactive:1"),
    });
    expect(call.child.version).toBe(2);
    expect(call.slotHandoff).toBe("transfer_to_child");

    const task = decodeWorkflowSendTaskSpec({
      parentRunId: FactoryRunId.make("run-parent"),
      parentStepId: FactoryStepId.make("step-notes"),
      projectId: ProjectId.make("proj-1"),
      correlationId: "corr-1",
      dedupKey: "inst-1/proj-1/workflow/run-parent/notes/manual",
      target: { workflowName: "release-notes", version: 1 },
      input: { prNumber: 101 },
      budget: { maxTurns: 10, maxDurationMs: 120_000, maxCostUsd: 1.5 },
      cancellationPolicy: "independent",
    });
    expect(task.cancellationPolicy).toBe("independent");

    const node = decodeWorkflowCompositionNode({
      edgeId: WorkflowEdgeId.make("edge-1"),
      runId: FactoryRunId.make("run-child"),
      parentRunId: FactoryRunId.make("run-parent"),
      edgeKind: "call",
      workflowName: "verify-ios",
      version: 2,
      status: "running",
      correlationId: null,
      dedupKey: null,
      cancellationPolicy: null,
      budget: null,
      slotHandoff: "transfer_to_child",
      slotTransferred: true,
      startedAtMs: 1_700_000_000_000,
      endedAtMs: null,
    });
    expect(node.slotTransferred).toBe(true);
  });

  it("registers all C2 intake and workflow composition RPCs in WsRpcGroup", () => {
    for (const method of [
      ...Object.values(FACTORY_INTAKE_WS_METHODS),
      ...Object.values(FACTORY_WORKFLOW_COMP_WS_METHODS),
    ]) {
      expect(WsRpcGroup.requests.has(method)).toBe(true);
    }
  });
});
