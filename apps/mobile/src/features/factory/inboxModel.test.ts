import {
  CommandId,
  SteeringDecisionId,
  type FactoryDecisionsDecideInput,
  type FactoryIntakeListWorkItemsResult,
} from "@t3tools/contracts";
import { comparisonFor, inboxRows } from "@t3tools/shared/factoryInbox";
import { describe, it, expect, vi } from "vite-plus/test";
import {
  decisionAttempt,
  reviewHeader,
  reviewChanged,
  proofStatus,
  listStatus,
  submissionKey,
  rememberSubmission,
  resumeReview,
  matchesReceipt,
  knownServers,
  receiptStatus,
  inboxAccess,
  personalWait,
  reviewActions,
  serverState,
  type Review,
} from "./inboxModel";

function review() {
  const projectId = "project",
    requestId = "request",
    runId = "run",
    actorId = "reviewer",
    intentRevision = 4;
  const needsYou = {
    kind: "approval",
    sinceMs: 10,
    owner: null,
    deciders: [actorId],
    also: [],
    sla: { state: "unknown", ageMs: null, dueAtMs: null, changesAtMs: null },
  };
  const item = { projectId, requestId, workItemId: "ticket", source: "manual" };
  const operation = { ...item, runId, pendingApprovals: 1, needsYou };
  const scope = { requestId, runId, intentRevision };
  const binding = {
    ...scope,
    criterionId: "step",
    attemptId: "attempt",
    headRevision: "head",
    buildId: "build",
  };
  const accounting = { total: 1, passed: 1, failed: 0, blocked: 0, executed: 1, excepted: 0 };
  return {
    row: { item, operation, needsYou },
    principal: { actorId, rolesByProject: { project: ["owner"] }, globalOperator: false },
    access: {
      members: [{ actorId, projectId, roles: ["owner"] }],
      readiness: { actorId, projectId, actions: { deliverPr: "allowed" } },
    },
    correlation: {
      projectId,
      requestId,
      interpretedRunId: runId,
      correlationId: "correlation",
      intentRevision,
    },
    candidate: {
      manifest: {
        ...scope,
        attemptId: "attempt",
        correlationId: "correlation",
        projectId,
        status: "committed",
        headSha: "head",
        buildId: "build",
      },
      verification: { status: "verified" },
    },
    decisions: [
      {
        state: "open",
        decisionId: "gate",
        requestId,
        project: projectId,
        intentRevision,
        build: "build",
        headRevision: "head",
        permittedActions: ["approve", "reject"],
        action: null,
        supersededBy: null,
      },
    ],
    report: {
      accounting,
      criteria: [{ ...scope, criterionId: "step" }],
      acceptance: { ...scope, accepted: true, blockingReasons: [] },
      verdicts: [
        {
          ...binding,
          verdict: "pass",
          executed: true,
          valid: true,
          invalidatedAtMs: null,
          blockedCause: null,
          artifactIds: ["image"],
        },
      ],
    },
    artifacts: {
      artifacts: [
        {
          ...scope,
          artifactId: "image",
          mimeType: "image/png",
          binding,
          valid: true,
          invalidatedAtMs: null,
        },
      ],
    },
    previews: { cards: [] },
  } as unknown as Review;
}

describe("phone inbox", () => {
  it("uses the entire refreshed row for the summary, warnings, builder note and spend", () => {
    const r = review();
    const row = {
      ...r.row,
      item: { ...r.row.item, redactedSummary: "New build" },
      operation: { ...r.row.operation!, builderNote: "New evidence", spendUsd: 4 },
    };
    expect(reviewHeader(r.row, { ...r, row })).toBe(row);
    expect(reviewHeader(r.row, undefined)).toBe(r.row);
  });
  it("flags replaced proof on reconnect and removes an image that failed after loading", () => {
    const r = review();
    const replacement = {
      ...r,
      artifacts: {
        artifacts: r.artifacts.artifacts.map((a) => ({
          ...a,
          binding: { ...a.binding, contentSha256: "changed" },
        })),
      },
    };
    expect(reviewChanged(r, review())).toBe(false);
    expect(reviewChanged(r, replacement)).toBe(true);
    const loaded = proofStatus(new Set(), "image", true);
    expect(loaded.has("image")).toBe(true);
    expect(proofStatus(loaded, "image", false).has("image")).toBe(false);
  });
  it("never hides a failed list after successful identity, even on permission failures", () => {
    for (const reason of ["not_permitted", "unimplemented"]) {
      const failure = { _tag: "Failure" as const, cause: { reason } };
      expect(serverState(true, failure.cause)).toBe("hidden");
      expect(listStatus(failure)).toBe("unknown");
    }
  });
  it("recovers the original receipt after losing the session between send and reply", async () => {
    const r = review();
    const actor = r.principal.actorId;
    const key = submissionKey("phone", actor, r.row);
    const reply = Promise.withResolvers<boolean>();
    const sent = Promise.withResolvers<FactoryDecisionsDecideInput>();
    const submit = decisionAttempt()(
      r,
      "approve",
      "Checked",
      async () => r,
      () => CommandId.make("decide:reconnect"),
      async (input) => {
        rememberSubmission(key, { input, local: false });
        sent.resolve(input);
        return reply.promise;
      },
    );
    const input = await sent.promise;
    reply.resolve(false);
    expect(await submit).toBe("unknown");
    const read = vi.fn(async () => r);
    const gate = r.decisions[0]!;
    if (input.action === "send_back") throw new Error("The phone cannot send builds back yet.");
    const confirmed = {
      ...gate,
      state: "closed" as const,
      commandId: input.commandId,
      action: input.action,
      decidedBy: actor,
    };
    const restored = await resumeReview(key, actor, async () => confirmed, read);
    expect(restored).toMatchObject({ status: "sent", saved: { input } });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockRejectedValueOnce(new Error("Queue unavailable"));
    expect(await resumeReview(key, actor, async () => confirmed, read)).toEqual(restored);
    const open = await resumeReview(key, actor, async () => gate, read);
    expect(open.status).toBe("ready");
    const send = vi.fn(async (_: FactoryDecisionsDecideInput) => true);
    await decisionAttempt(open.saved?.input)(
      r,
      "approve",
      "Checked",
      read,
      () => {
        throw new Error("minted a second ID");
      },
      send,
    );
    expect(send.mock.calls[0]?.[0]).toBe(input);
    expect(submissionKey("other", actor, r.row)).not.toBe(key);
    expect(submissionKey("phone", "other", r.row)).not.toBe(key);
    expect(
      (await resumeReview(key, actor, async () => ({ ...confirmed, build: null }), read)).status,
    ).toBe("changed");
  });
  it.each(["second approval step", "superseded approval"])(
    "retires the saved command and note for a %s in the same run",
    async (scenario) => {
      const r = review();
      const actor = r.principal.actorId;
      const key = submissionKey(scenario, actor, r.row);
      const gate = r.decisions[0]!;
      const nextId = SteeringDecisionId.make("gate:run:second:approve");
      const commandId = CommandId.make("decide:first");
      await decisionAttempt()(
        r,
        "approve",
        "First step only",
        async () => r,
        () => commandId,
        async (input) => {
          rememberSubmission(key, { input, local: false });
          return true;
        },
      );
      const replaced = scenario === "superseded approval";
      const receipt = {
        ...gate,
        state: "closed" as const,
        action: "approve" as const,
        commandId,
        decidedBy: actor,
        supersededBy: replaced ? nextId : null,
      };
      const lookup = vi.fn(async () => receipt);
      // A replacement can close the old approval before the new gate is visible.
      const current = {
        ...r,
        decisions: replaced ? [receipt] : [receipt, { ...gate, decisionId: nextId }],
      };
      const read = async () => current;
      expect(await resumeReview(key, actor, lookup, read)).toEqual({
        status: "changed",
        review: current,
        clearNote: true,
      });
      expect(await resumeReview(key, actor, lookup, read)).toEqual({
        status: "ready",
        review: current,
      });
      expect(lookup).toHaveBeenCalledTimes(1);
    },
  );
  it("rereads a changed receipt and never reports a failed read as no item", async () => {
    const r = review(),
      actor = r.principal.actorId,
      key = submissionKey("manual", actor, r.row);
    await decisionAttempt()(
      r,
      "approve",
      "Checked",
      async () => r,
      () => CommandId.make("decide:manual"),
      async (input) => {
        rememberSubmission(key, { input, local: false });
        return false;
      },
    );
    const gate = { ...r.decisions[0]!, headRevision: "replacement" };
    const updated = { ...r, decisions: [gate] };
    await expect(
      resumeReview(
        key,
        actor,
        async () => gate,
        async () => {
          throw new Error("could not check");
        },
      ),
    ).rejects.toThrow("could not check");
    expect(
      await resumeReview(
        key,
        actor,
        async () => gate,
        async () => updated,
      ),
    ).toEqual({ status: "changed", review: updated, clearNote: false });
  });
  it("shows an offline server on Home only after Factory access and forgets revoked access", () => {
    const states = new Map<string, string | Review["principal"]>([
      ["server", "offline"],
      ["other", "unknown"],
    ]);
    expect(knownServers(states, [])).toEqual([]);
    states.set("server", review().principal);
    const saved = knownServers(states, []);
    expect(saved).toEqual(["server"]);
    states.set("server", "offline");
    expect(knownServers(states, saved)).toEqual(saved);
    states.set("server", "hidden");
    expect(knownServers(states, saved)).toEqual([]);
  });
  it("requires phone-readable proof for each passing check", () => {
    const r = review();
    const artifacts = r.artifacts.artifacts.map((a) => ({ ...a, mimeType: "video/mp4" }));
    expect(reviewActions({ ...r, artifacts: { artifacts } })).toMatchObject({
      approve: false,
      reject: true,
    });
  });
  it("checks a lost reply without sending the decision twice", async () => {
    const r = review();
    const send = vi.fn(async (_: FactoryDecisionsDecideInput) => false);
    expect(
      await decisionAttempt()(
        r,
        "approve",
        "good",
        async () => r,
        () => CommandId.make("decide:once"),
        send,
      ),
    ).toBe("unknown");
    const input = send.mock.calls[0]![0],
      actor = r.principal.actorId,
      decision = r.decisions[0]!;
    expect(receiptStatus(input, actor, null)).toBe("unknown");
    expect(receiptStatus(input, actor, decision)).toBe("ready");
    expect(
      receiptStatus(input, actor, {
        ...decision,
        state: "closed",
        action: "approve",
        commandId: input.commandId,
        decidedBy: actor,
      }),
    ).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("keeps the Board's oldest-first order, omitting ambiguous or cross-project operations", () => {
    const { row } = review();
    const ids = ["later", "unknown", "first", "duplicate", "wrong"];
    const workItems = ids.map((workItemId) => ({ ...row.item, workItemId }));
    const operations = workItems.map(({ workItemId }, i) => ({
      ...row.operation,
      workItemId,
      needsYou: { ...row.needsYou, sinceMs: [20, null, 1, 0, 2][i] },
    }));
    operations.push(operations[3]!);
    operations[4]!.projectId = "other" as typeof row.item.projectId;
    expect(
      inboxRows({ workItems, operations } as unknown as FactoryIntakeListWorkItemsResult).map(
        (r) => r.item.workItemId,
      ),
    ).toEqual(["first", "later", "unknown"]);
  });
  it("distinguishes an offline or failed read from missing Factory access", () => {
    expect(serverState(false, null)).toBe("offline");
    expect(serverState(true, { reason: "store" })).toBe("unknown");
    expect(serverState(true, { reason: "not_permitted" })).toBe("hidden");
    expect(serverState(true, { reason: "unimplemented" })).toBe("hidden");
    expect(serverState(true, { _tag: "FactoryRolesError", reason: "not_found" })).toBe("hidden");
    expect(serverState(true, new Error("Unknown request tag: factory.roles.whoami"))).toBe(
      "hidden",
    );
    expect(serverState(true, { reason: "not_found" })).toBe("unknown");
    const { principal, row } = review();
    expect(inboxAccess({ ...principal, rolesByProject: {} })).toBe(false);
    expect(
      personalWait({ ...row.needsYou, deciders: ["someone-else"] }, principal, row.item.projectId),
    ).toBe(false);
    expect(
      personalWait(
        { ...row.needsYou, deciders: undefined, owner: "someone-else" } as typeof row.needsYou,
        principal,
        row.item.projectId,
      ),
    ).toBe(false);
  });
  it("shows an already-passing check and refuses comparisons from a different build", () => {
    const r = review();
    const operation = {
      ...r.row.operation!,
      verification: "verified",
      comparisonCandidateId: "older",
      comparisons: [{ criterionId: "step", state: "already_true" as const }],
    };
    expect(comparisonFor(operation, "step")?.result.state).toBe("already_true");
    expect(reviewActions({ ...r, row: { ...r.row, operation } })?.approve).toBe(false);
  });
  it("requires matching visible proof, project authority and all web prerequisites", () => {
    const r = review();
    expect(reviewActions(r)).toMatchObject({ approve: true, reject: true });
    expect(reviewActions({ ...r, artifacts: { artifacts: [] } })?.approve).toBe(false);
    expect(
      reviewActions({ ...r, access: { ...r.access, readiness: undefined } as Review["access"] }),
    ).toBeNull();
    expect(
      reviewActions({
        ...r,
        candidate: { ...r.candidate, projectJudgment: { criteria: [], commands: [] } },
      })?.approve,
    ).toBe(false);
    expect(reviewActions({ ...r, decisions: [] })).toBeNull();
    expect(
      reviewActions({ ...r, correlation: { ...r.correlation, intentRevision: 5 } }),
    ).toBeNull();
  });
  it("refuses changed proof and a replaced or missing decision before sending", async () => {
    const r = review();
    const send = vi.fn(async () => true);
    for (const next of [
      null,
      { ...r, decisions: [] },
      { ...r, artifacts: { artifacts: [] } },
      { ...r, candidate: { ...r.candidate, secondReviews: [] } },
    ]) {
      expect(
        await decisionAttempt()(
          r,
          "approve",
          "reviewed",
          async () => next,
          () => CommandId.make("unused"),
          send,
        ),
      ).toBe("changed");
    }
    expect(send).not.toHaveBeenCalled();
  });
  it("locks before rereading and retries a lost reply with the identical bound command", async () => {
    const attempt = decisionAttempt();
    const make = vi.fn(() => CommandId.make("decide:test"));
    const send = vi
      .fn<(input: FactoryDecisionsDecideInput) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const run = () => attempt(review(), "reject", " explain ", async () => review(), make, send);
    expect(await Promise.all([run(), run()])).toEqual(["unknown", "ignored"]);
    expect(await run()).toBe("sent");
    expect(await run()).toBe("ignored");
    expect(make).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[1]?.[0]).toBe(send.mock.calls[0]?.[0]);
    const input = send.mock.calls[0]![0];
    const { principal, decisions } = review();
    if (input.action === "send_back") throw new Error("The phone cannot send builds back yet.");
    const receipt = {
      ...decisions[0]!,
      action: input.action,
      state: "closed" as const,
      decidedBy: principal.actorId,
      commandId: input.commandId,
    };
    expect(matchesReceipt(input, principal.actorId, receipt)).toBe(true);
    expect(
      matchesReceipt(input, principal.actorId, {
        ...receipt,
        commandId: CommandId.make("different"),
      }),
    ).toBe(false);
    expect(matchesReceipt(input, principal.actorId, { ...receipt, build: null })).toBe(false);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      decisionId: "gate",
      rationale: "explain",
      action: "reject",
      seenBinding: { intentRevision: 4, headRevision: "head", build: "build" },
    });
  });
});
