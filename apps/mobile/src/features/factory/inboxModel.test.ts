import { personalWait, requestsWaitingFor } from "@t3tools/shared/factoryInboxCount";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { FactoryDecisionsDecideInput } from "@t3tools/contracts/factoryDecisionsRpc";
import type { FactoryIntakeListWorkItemsResult } from "@t3tools/contracts/factoryIntake";
import { SteeringDecisionId, SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { getGT } from "gt-react-native/testing";
import { comparisonFor, inboxQueue, inboxRows, lookOnWebText } from "@t3tools/shared/factoryInbox";
import { describe, it, expect, vi } from "vite-plus/test";
import {
  answered,
  checkResultText,
  decisionAttempt,
  reviewHeader,
  reviewChanged,
  draftDecisionChanged,
  reviewForActor,
  proofStatus,
  listStatus,
  submissionKey,
  rememberSubmission,
  resumeReview,
  matchesReceipt,
  knownServers,
  homeInboxCount,
  receiptStatus,
  inboxAccess,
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

function correctionReview(
  candidateId: string,
  tickets: NonNullable<Review["decisions"][number]["sendBack"]>["tickets"],
): Review {
  const r = review();
  return {
    ...r,
    candidate: {
      ...r.candidate,
      manifest: {
        ...r.candidate.manifest,
        candidateId: candidateId as typeof r.candidate.manifest.candidateId,
      },
    },
    decisions: [
      {
        ...r.decisions[0]!,
        sendBack: { candidateId, tickets, blocked: null, version: 1, previousNote: null },
      },
    ],
  };
}

describe("phone inbox", () => {
  it("never words an earlier attempt's result as this build's", async () => {
    const gt = await getGT();
    const { candidate, report } = review();
    const [own] = report!.verdicts;
    for (const [verdict, words] of [
      ["pass", "Passed"],
      ["fail", "Failed"],
    ] as const) {
      const record = { ...own!, verdict };
      expect(checkResultText(record, candidate.manifest, gt)).toBe(words);
      for (const other of [
        { attemptId: "previous" as typeof record.attemptId },
        { headRevision: "older" as typeof record.headRevision },
        { buildId: "older" as typeof record.buildId },
      ])
        expect(checkResultText({ ...record, ...other }, candidate.manifest, gt)).toBe(
          "Earlier result",
        );
    }
  });
  it("names the waiting computer and how to resume in the phone inbox", async () => {
    const { row } = review();
    const gt = await getGT();
    for (const [reason, hint] of [
      ["away", "reconnect"],
      ["model", "different model"],
      ["removed", "was removed"],
      ["setup", "confirm"],
    ] as const) {
      const text = inboxQueue(
        {
          ...row,
          reason: "queued",
          operation: {
            ...row.operation!,
            intake: "pending",
            waitingForBuilder: { name: "Workshop", reason },
          },
        },
        gt,
      );
      expect(text).toContain("Workshop");
      expect(text).toContain(hint);
    }
  });
  it("directs a lost builder to owner settlement on the phone", async () => {
    const { row } = review();
    expect(
      inboxQueue(
        {
          ...row,
          reason: "reconcile",
          operation: {
            ...row.operation!,
            buildNotice: "remote_unknown",
            dispatchHold: "outcome_unknown",
          },
        },
        await getGT(),
      ),
    ).toBe(
      "The computer building this lost contact, so the result is unknown. It may already have been charged. Nothing new was started, and reconnecting won’t continue it. A project owner can open Run detail, accept the estimated cost, then start again. Starting again can cost a second time.",
    );
  });
  it("shows the same precaution on the phone after losing a worker", async () => {
    const { row } = review();
    expect(
      inboxQueue(
        {
          ...row,
          reason: "failed",
          operation: { ...row.operation!, buildNotice: "remote_unknown" },
        },
        await getGT(),
      ),
    ).toBe(
      "Result unknown. Work may already have run. Ask the server owner to check what happened before starting again.",
    );
  });
  it("explains a stopped build and the cost of another turn on the phone", async () => {
    const { row } = review();
    const gt = await getGT();
    expect(inboxQueue({ ...row, reason: "settled" }, gt)).toContain("Reopen build on the Board");
    expect(
      inboxQueue(
        {
          ...row,
          reason: "failed",
          operation: { ...row.operation!, buildNotice: "restart_limit", spendUsd: 0.52 },
        },
        gt,
      ),
    ).toContain("Estimated cost so far: $0.52. Starting again costs another turn.");
  });
  it("counts unfamiliar waits without claiming the person definitely needs to act", () => {
    const { row } = review();
    const unknown = { ...row, needsYou: { ...row.needsYou, factoryUpdateRequired: "" } };
    expect(homeInboxCount([{ rows: [row, unknown], more: false }])).toEqual({
      count: 2,
      partial: false,
      uncertain: true,
    });
  });
  it("withholds every action on incomplete evidence, authority or decision lists", async () => {
    const valid = review();
    expect(reviewActions(valid)?.approve).toBe(true);
    for (const field of [
      "principal",
      "access",
      "correlation",
      "candidate",
      "report",
      "artifacts",
      "previews",
    ] as const) {
      const changed = { ...valid, [field]: { ...valid[field], factoryUpdateRequired: "" } };
      expect(reviewActions(changed), field).toBeNull();
    }
    expect(
      reviewActions({
        ...valid,
        candidate: {
          ...valid.candidate,
          verification: { status: "stale", detail: "Check the current revision." },
        },
      }),
    ).toBeNull();
    const changed = { ...valid, incompleteDecisions: true };
    expect(reviewActions(changed)).toBeNull();
    const send = vi.fn();
    expect(
      await decisionAttempt()(
        valid,
        "reject",
        "stop",
        async () => changed,
        () => CommandId.make("command"),
        send,
      ),
    ).toBe("changed");
    expect(send).not.toHaveBeenCalled();
  });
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
    const named = { ...r, row: { ...r.row, item: { ...r.row.item, name: "New build" } } };
    expect(reviewChanged(r, named)).toBe(false);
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
    const confirmed = {
      ...gate,
      state: "closed" as const,
      commandId: input.commandId,
      action: "approve" as const,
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
  it("preserves a draft across new evidence but clears it for a new decision even without a receipt", () => {
    const r = review();
    const next = {
      ...r,
      decisions: [{ ...r.decisions[0]!, decisionId: SteeringDecisionId.make("replacement") }],
    };
    expect(draftDecisionChanged(r, { ...r, artifacts: { artifacts: [] } })).toBe(false);
    expect(draftDecisionChanged(r, next)).toBe(true);
    expect(reviewForActor(r, r.principal.actorId)).toBe(r);
    expect(
      reviewForActor(
        { ...r, principal: { ...r.principal, actorId: SteeringAuthorId.make("other") } },
        r.principal.actorId,
      ),
    ).toBeNull();
  });

  it("keeps an unresolved command through unusable reads and unlocks only withdrawn choices", async () => {
    const ticket = { id: "banner", title: "Banner", rebuilds: 1 };
    const r = correctionReview("one", [ticket]);
    const gate = r.decisions[0]!;
    const actor = r.principal.actorId;
    const cases = [
      [
        "blocked",
        "send_back",
        { ...r, decisions: [{ ...gate, sendBack: { ...gate.sendBack!, blocked: "Paused" } }] },
      ],
      ["ticket gone", "send_back", correctionReview("one", [{ ...ticket, id: "footer" }])],
      ["offer missing", "send_back", { ...r, decisions: review().decisions }],
      ["candidate changed", "send_back", correctionReview("two", [ticket])],
      ["approval withdrawn", "approve", { ...r, artifacts: { artifacts: [] } }],
      [
        "stop withdrawn",
        "reject",
        { ...r, decisions: [{ ...gate, permittedActions: ["approve"] }] },
      ],
    ] as const;
    for (const [reason, action, changed] of cases) {
      const key = submissionKey(reason, actor, r.row);
      await decisionAttempt()(
        r,
        action,
        "My note",
        async () => r,
        () => CommandId.make("retry"),
        async (input) => {
          rememberSubmission(key, { input, local: true });
          return false;
        },
      );
      const lookup = vi.fn(async () => gate);
      const resume = (current: Review | null) =>
        resumeReview(key, actor, lookup, async () => current);
      for (const unavailable of [null, { ...r, decisions: [] }]) {
        expect(await resume(unavailable), reason).toMatchObject({
          status: "unknown",
          saved: { input: { action, commandId: "retry" } },
        });
      }
      expect(await resume(r), reason).toMatchObject({
        status: "ready",
        saved: { input: { action, commandId: "retry" } },
      });
      expect(await resume(changed), reason).toEqual({
        status: "changed",
        review: changed,
        clearNote: false,
        draft: "My note",
      });
      expect(await resume(changed), reason).toEqual({ status: "ready", review: changed });
      expect(lookup).toHaveBeenCalledTimes(4);
    }
  });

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
  it("reports only a lower bound when a server is unavailable or a page is cut off", () => {
    const { row } = review();
    const online = { rows: [row], more: false };
    expect(homeInboxCount([online, online])).toEqual({ count: 2, partial: false });
    for (const answer of ["offline", "loading", "unknown"]) {
      expect(homeInboxCount([online, answer])).toEqual({ count: 1, partial: true });
      expect(homeInboxCount([answer, answer])).toBeNull();
      expect(homeInboxCount([{ rows: [], more: false }, answer])).toBeNull();
    }
    expect(homeInboxCount([{ ...online, more: true }])).toEqual({ count: 1, partial: true });
    expect(homeInboxCount([{ rows: [], more: false }])).toBeNull();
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
    expect(serverState(false, null, true)).toBe("update");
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
  it("calls only the person a request waits for", () => {
    const { principal, row } = review();
    const waiting = (needsYou: object, person: object = principal) =>
      requestsWaitingFor(
        [{ ...row, needsYou: { ...row.needsYou, ...needsYou } }],
        person as typeof principal,
      );
    expect(waiting({})).toEqual(["request"]);
    expect(waiting({ deciders: ["someone-else"] })).toEqual([]);
    // An operator could act for the other person, but the wait is not theirs.
    expect(waiting({ deciders: ["someone-else"] }, { ...principal, globalOperator: true })).toEqual(
      [],
    );
    // An app that is too old to read the wait, or the person, says nothing.
    expect(waiting({ factoryUpdateRequired: "" })).toEqual([]);
    expect(waiting({}, { ...principal, factoryUpdateRequired: "" })).toEqual([]);
  });
  it("shows an already-passing check and refuses comparisons from a different build", () => {
    const r = review();
    const operation = {
      ...r.row.operation!,
      verification: "verified",
      comparisonCandidateId: "older",
      comparisons: [{ criterionId: "step", state: "already_true" as const }],
    };
    expect(comparisonFor(operation, "step")?.state).toBe("already_true");
    expect(reviewActions({ ...r, row: { ...r.row, operation } })?.approve).toBe(false);
  });
  it("offers no approval on the phone while a passed check doesn't show the change", async () => {
    const r = review();
    const gt = await getGT();
    expect(reviewActions(r)).toMatchObject({ approve: true, reject: true });
    for (const [alreadyTrue, text] of [
      [false, "Wait a few minutes, or open the web app"],
      [true, "Open the web app to look at this build."],
    ] as const) {
      const unprovenChange = {
        candidateId: "candidate",
        checks: [{ criterionId: "step", alreadyTrue }],
      };
      const operation = { ...r.row.operation!, unprovenChange };
      expect(reviewActions({ ...r, row: { ...r.row, operation } })).toMatchObject({
        approve: false,
        reject: true,
      });
      expect(lookOnWebText(unprovenChange, gt)).toContain(text);
    }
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
  it("only offers a correction for the current build and an explicit valid ticket", async () => {
    const r = review();
    const send = vi.fn(async (_: FactoryDecisionsDecideInput) => true);
    const submit = (opened: Review, note: string, ticket?: string, fresh = opened) =>
      decisionAttempt()(
        opened,
        "send_back",
        note,
        async () => fresh,
        () => CommandId.make("fix"),
        send,
        ticket,
      );
    const first = { id: "first", title: "Banner", rebuilds: 2 };
    const second = { id: "second", title: "Footer", rebuilds: 1 };
    const multi = correctionReview("candidate", [first, second]);
    const gate = multi.decisions[0]!;
    const blocked = {
      ...multi,
      decisions: [{ ...gate, sendBack: { ...gate.sendBack!, blocked: "Paused" } }],
    };
    expect(reviewActions(r)?.sendBack).toBeUndefined();
    expect(reviewActions(blocked)?.sendBack?.blocked).toBe("Paused");
    await submit(r, "Fix");
    await submit(blocked, "Fix", "first");
    await submit(multi, "Fix");
    await submit(multi, "Fix", "other");
    await submit(multi, "Fix", "second", blocked);
    await submit(multi, "  ", "second");
    await submit(multi, "x".repeat(1001), "second");
    await submit({ ...r, decisions: multi.decisions }, "Fix", "second");
    expect(send).not.toHaveBeenCalled();
    expect(await submit(multi, "x".repeat(1000), "second")).toBe("sent");
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      action: "send_back",
      rationale: "x".repeat(1000),
      correction: { candidateId: "candidate", ticketId: "second" },
    });
    expect(await submit(correctionReview("one", [first]), "x")).toBe("sent");
    expect(send.mock.calls[1]?.[0].correction).toEqual({ candidateId: "one", ticketId: "first" });
  });

  it("replays the same correction, recognizes its superseded receipt and allows the next build", async () => {
    const r = correctionReview("one", []);
    const actor = r.principal.actorId;
    const key = submissionKey("correction", actor, r.row);
    const make = vi.fn(() => CommandId.make("fix:" + make.mock.calls.length));
    const send = vi.fn(async (input: FactoryDecisionsDecideInput) => {
      rememberSubmission(key, { input, local: true });
      return false;
    });
    const read = async () => r;
    expect(await decisionAttempt()(r, "send_back", " Fix ", read, make, send)).toBe("unknown");
    const input = send.mock.calls[0]![0];
    expect(input.correction).toEqual({ candidateId: "one" });
    const gate = r.decisions[0]!;
    const retry = await resumeReview(key, actor, async () => gate, read);
    await decisionAttempt(retry.saved?.input)(r, "send_back", "Fix", read, make, send);
    expect(send.mock.calls[1]?.[0]).toBe(input);
    const receipt = {
      ...gate,
      state: "closed" as const,
      action: "superseded" as const,
      sentBackNote: "Fix",
      commandId: input.commandId,
      decidedBy: actor,
    };
    expect(answered(gate)).toBe(false);
    expect(answered(receipt)).toBe(true);
    expect(answered({ ...receipt, sentBackNote: "" })).toBe(false);
    expect(answered({ ...receipt, action: "reject" })).toBe(true);
    expect(matchesReceipt(input, actor, { ...receipt, sentBackNote: "different" })).toBe(false);
    expect(
      (
        await resumeReview(
          key,
          actor,
          async () => receipt,
          async () => null,
        )
      ).status,
    ).toBe("sent");
    const next = correctionReview("two", []);
    const later = {
      ...next,
      decisions: [receipt, { ...next.decisions[0]!, decisionId: SteeringDecisionId.make("later") }],
    };
    expect(
      await resumeReview(
        key,
        actor,
        async () => receipt,
        async () => later,
      ),
    ).toMatchObject({ status: "changed", clearNote: true });
    await decisionAttempt()(later, "send_back", "Again", async () => later, make, send);
    expect(send.mock.calls[2]?.[0]).toMatchObject({
      decisionId: "later",
      correction: { candidateId: "two" },
    });
    expect(make).toHaveBeenCalledTimes(2);
    expect(
      (
        await resumeReview(
          key,
          actor,
          async () => ({ ...receipt, decisionId: later.decisions[1]!.decisionId }),
          async () => null,
        )
      ).status,
    ).toBe("elsewhere");
  });
  it("sends an approval without a note only when the build passed every check", async () => {
    const attempt = async (action: "approve" | "reject", approvalNoteOptional: boolean) => {
      const opened = review();
      const decisions = opened.decisions.map((d) => ({ ...d, approvalNoteOptional }));
      const send = vi.fn(async (_: FactoryDecisionsDecideInput) => true);
      const current = { ...opened, decisions };
      const result = await decisionAttempt()(
        current,
        action,
        " ",
        async () => current,
        () => CommandId.make("decide:test"),
        send,
      );
      return [result, send.mock.calls[0]?.[0].rationale];
    };
    expect(await attempt("approve", true)).toEqual(["sent", ""]);
    expect(await attempt("approve", false)).toEqual(["ignored", undefined]);
    expect(await attempt("reject", true)).toEqual(["ignored", undefined]);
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
    const receipt = {
      ...decisions[0]!,
      action: "reject" as const,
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
