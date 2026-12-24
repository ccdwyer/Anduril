import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type DecisionRecordView,
  FactoryDecisionError,
  type FactoryDecisionsDecideInput,
  type FactoryDecisionsDecideResult,
} from "@t3tools/contracts/factoryDecisionsRpc";
import { FactoryRolesError } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { SteeringCommandId } from "@t3tools/contracts/factorySteeringRpc";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import {
  createFactoryDecisionOutbox,
  type FactoryDecisionOutboxDeps,
  type RpcAttempt,
  type SessionBinding,
} from "./factoryDecisionOutbox.ts";

const NOT_SENT = "Not sent: this device can no longer approve work on this computer.";

const environmentId = EnvironmentId.make("env-phone");

function card(overrides: Partial<DecisionRecordView> = {}): DecisionRecordView {
  return {
    decisionId: "gate:run-1:review:spec",
    requestId: "req-1",
    project: "proj-1",
    stepId: "review",
    title: "Approve the specification",
    owner: "actor-pm",
    permittedActions: ["approve", "reject"],
    rationale: null,
    alternativesConsidered: [],
    scopeStepIds: ["review"],
    sourceThreadId: "req-1",
    intentRevision: 1,
    headRevision: "sha-1",
    build: "build-1",
    supersedes: null,
    supersededBy: null,
    state: "open",
    action: null,
    openedAtMs: 1,
    decidedAt: null,
    approvalValid: false,
    ...overrides,
  } as DecisionRecordView;
}

/**
 * Follows the server's decide rules in order: DecisionRpc checks access and (for approve) a
 * verified build, then SteeringDecisions replays an identical command id as a duplicate and
 * otherwise checks found, open, action, rationale and binding before it settles.
 */
function fakeServer(initial: DecisionRecordView) {
  let current = initial;
  const commands = new Map<string, string>();
  const state = {
    online: true,
    /** The next decide commits, then the reply is lost. */
    dropNextReply: false,
    /** Decide refused; reads still allowed (approve access removed). */
    approveRevoked: false,
    /** Every Factory call refused. */
    revoked: false,
    verified: true,
    decideCalls: [] as Array<FactoryDecisionsDecideInput>,
    approvals: 0,
    /** Who the server says holds this session now. */
    actorId: "actor-pm",
    /** An older server: the view names neither the decider nor the settling command. */
    omitDecider: false,
  };
  const offline = (): RpcAttempt<never> => ({
    _tag: "Failure",
    error: new EnvironmentRpcUnavailableError({ environmentId, message: "offline" }),
    interrupted: false,
  });
  const refuse = (reason: FactoryDecisionError["reason"], message: string): RpcAttempt<never> => ({
    _tag: "Failure",
    error: new FactoryDecisionError({ decisionId: current.decisionId, reason, message }),
    interrupted: false,
  });
  const settle = (input: FactoryDecisionsDecideInput, decidedBy: string) => {
    current = {
      ...current,
      state: "closed",
      ...(state.omitDecider
        ? {}
        : { decidedBy: SteeringAuthorId.make(decidedBy), commandId: input.commandId }),
      action: input.action === "send_back" ? "superseded" : input.action,
      rationale: input.rationale,
      alternativesConsidered: [...input.alternativesConsidered],
      decidedAt: 2,
      approvalValid: input.action === "approve",
    };
  };
  const decide = async (
    _env: EnvironmentId,
    input: FactoryDecisionsDecideInput,
  ): Promise<RpcAttempt<FactoryDecisionsDecideResult>> => {
    if (!state.online) return offline();
    state.decideCalls.push(input);
    if (state.revoked || state.approveRevoked)
      return refuse("not_permitted", "Principal is not permitted.");
    if (input.action === "approve" && !state.verified)
      return refuse(
        "stale_binding",
        "This build has not been verified, so it cannot be approved. Verify it first.",
      );
    const encoded = JSON.stringify({ ...input, commandId: undefined, actor: "actor-pm" });
    const prior = commands.get(input.commandId);
    let duplicate = false;
    if (prior !== undefined) {
      if (prior !== encoded) return refuse("command_id_reused", "Command id reused.");
      duplicate = true;
    } else {
      if (current.state !== "open") return refuse("not_open", "Decision is closed.");
      if (input.action === "send_back" || !current.permittedActions.includes(input.action))
        return refuse("action_not_permitted", "Action not permitted.");
      if (!input.rationale.trim())
        return refuse("rationale_required", "Explain your decision before submitting it.");
      const seen = input.seenBinding;
      if (
        seen.intentRevision !== current.intentRevision ||
        seen.headRevision !== current.headRevision ||
        seen.build !== current.build
      )
        return refuse("stale_binding", "The decision changed since it was shown.");
      commands.set(input.commandId, encoded);
      settle(input, "actor-pm");
      if (input.action === "approve") state.approvals += 1;
    }
    if (state.dropNextReply) {
      state.dropNextReply = false;
      return offline();
    }
    return { _tag: "Success", value: { duplicate, decision: current } };
  };
  const whoami = async (_env: EnvironmentId): Promise<RpcAttempt<{ actorId: string }>> => {
    if (!state.online) return offline();
    if (state.revoked)
      return {
        _tag: "Failure",
        error: new FactoryRolesError({
          reason: "not_permitted",
          message: "Principal is not permitted.",
        }),
        interrupted: false,
      };
    return { _tag: "Success", value: { actorId: state.actorId } };
  };
  const getDecision = async (
    _env: EnvironmentId,
    _decisionId: string,
  ): Promise<RpcAttempt<DecisionRecordView | null>> => {
    if (!state.online) return offline();
    if (state.revoked) return refuse("not_permitted", "Principal is not permitted.");
    return { _tag: "Success", value: current };
  };
  return {
    state,
    decide,
    getDecision,
    whoami,
    card: () => current,
    moveBuild: (build: string) => {
      current = { ...current, build, headRevision: `sha-${build}` };
    },
    /** Someone else decides the card on another client. */
    decideElsewhere: (rationale: string) =>
      settle(
        {
          commandId: SteeringCommandId.make("decide:owner-desktop"),
          decisionId: current.decisionId,
          action: "approve",
          seenBinding: {
            intentRevision: current.intentRevision,
            headRevision: current.headRevision,
            build: current.build,
          },
          rationale,
          alternativesConsidered: [],
        },
        "actor-owner",
      ),
  };
}

function memoryStorage() {
  let saved: string | undefined;
  let failSaves = false;
  return {
    load: async () => saved,
    save: async (raw: string) => {
      if (failSaves) throw new Error("disk full");
      saved = raw;
    },
    failSaves: (value: boolean) => {
      failSaves = value;
    },
    peek: () => saved,
    set: (raw: string) => {
      saved = raw;
    },
  };
}

function harness(
  server: ReturnType<typeof fakeServer>,
  storage = memoryStorage(),
  options: { ready?: boolean } = {},
) {
  let ready = options.ready ?? true;
  let session: SessionBinding = { _tag: "Current", sessionId: "session-1" };
  let ids = 0;
  const timers: Array<() => void> = [];
  const deps: FactoryDecisionOutboxDeps = {
    load: storage.load,
    save: storage.save,
    decide: server.decide,
    getDecision: server.getDecision,
    whoami: server.whoami,
    isReady: () => ready,
    session: () => session,
    notSentMessage: () => NOT_SENT,
    mintCommandId: () => `decide:test-${++ids}`,
    now: () => 1_000,
    schedule: (run) => {
      timers.push(run);
    },
  };
  const outbox = createFactoryDecisionOutbox(deps);
  return {
    outbox,
    storage,
    setReady: (value: boolean) => {
      ready = value;
    },
    setSession: (value: SessionBinding) => {
      session = value;
    },
    /** Lets every backoff elapse, as reconnecting does. */
    elapse: async () => {
      for (const run of timers.splice(0)) run();
      await outbox.settled();
    },
  };
}

const approve = (decision: DecisionRecordView) => ({
  environmentId,
  actorId: "actor-pm",
  decision,
  action: "approve" as const,
  rationale: "Matches the spec.",
  alternativesConsidered: [],
});

describe("factory decision outbox", () => {
  it("does not flush a queued approval after identity returns unfamiliar roles", async () => {
    const server = fakeServer(card());
    const { outbox } = harness({
      ...server,
      whoami: async () => ({
        _tag: "Success",
        value: { actorId: "actor-pm", factoryUpdateRequired: "" },
      }),
    });
    await outbox.start();
    await outbox.submit(approve(server.card()));
    await outbox.settled();
    expect(server.state.decideCalls).toEqual([]);
    expect(outbox.entries()[0]?.outcome?._tag).toBe("NotPermitted");
  });
  it("approves once when the reply is lost and the phone reconnects", async () => {
    const server = fakeServer(card());
    const { outbox, setReady, elapse } = harness(server);
    await outbox.start();

    server.state.dropNextReply = true;
    await outbox.submit(approve(server.card()));
    await outbox.settled();
    expect(outbox.entries()).toHaveLength(1);
    expect(outbox.entries()[0]?.outcome).toBeUndefined();

    setReady(false);
    server.state.online = false;
    await elapse();
    server.state.online = true;
    setReady(true);
    outbox.flush();
    await elapse();

    expect(server.state.approvals).toBe(1);
    const ids = new Set(server.state.decideCalls.map((call) => call.commandId));
    expect(ids.size).toBe(1);
    expect(server.state.decideCalls.length).toBeGreaterThanOrEqual(2);
    expect(outbox.entries()).toEqual([]);
  });

  it("sends one approval for two quick taps", async () => {
    const server = fakeServer(card());
    const { outbox } = harness(server);
    await outbox.start();

    const [first, second] = await Promise.all([
      outbox.submit(approve(server.card())),
      outbox.submit(approve(server.card())),
    ]);
    await outbox.settled();

    expect(first.commandId).toBe(second.commandId);
    expect(server.state.decideCalls).toHaveLength(1);
    expect(server.state.approvals).toBe(1);
  });

  it("resends a tap saved before the app was killed once, with the same command id", async () => {
    const server = fakeServer(card());
    const storage = memoryStorage();
    const before = harness(server, storage, { ready: false });
    await before.outbox.start();
    const queued = await before.outbox.submit(approve(server.card()));
    expect(server.state.decideCalls).toHaveLength(0);

    const after = harness(server, storage, { ready: true });
    await after.outbox.start();
    await after.outbox.settled();

    expect(server.state.decideCalls.map((call) => call.commandId)).toEqual([queued.commandId]);
    expect(server.state.approvals).toBe(1);
    expect(after.outbox.entries()).toEqual([]);
  });

  it("refuses a tap frozen on an older build as needing re-review, never re-pointing it", async () => {
    const server = fakeServer(card());
    const { outbox, setReady } = harness(server, memoryStorage(), { ready: false });
    await outbox.start();
    await outbox.submit(approve(server.card()));

    server.moveBuild("build-2");
    setReady(true);
    outbox.flush();
    await outbox.settled();

    expect(server.state.approvals).toBe(0);
    expect(server.state.decideCalls.map((call) => call.seenBinding.build)).toEqual(["build-1"]);
    expect(outbox.entries()[0]?.outcome).toMatchObject({ _tag: "NeedsReview" });
    expect(outbox.entries()[0]?.seenBinding.build).toBe("build-1");
  });

  it("keeps the server's refusal of an unverified build", async () => {
    const server = fakeServer(card());
    server.state.verified = false;
    const { outbox } = harness(server);
    await outbox.start();
    await outbox.submit(approve(server.card()));
    await outbox.settled();

    expect(server.state.approvals).toBe(0);
    expect(outbox.entries()[0]?.outcome).toEqual({
      _tag: "NeedsReview",
      message: "This build has not been verified, so it cannot be approved. Verify it first.",
    });
  });

  it("counts its own approval from the committed command id when the replay is refused", async () => {
    const server = fakeServer(card());
    const { outbox, elapse } = harness(server);
    await outbox.start();
    server.state.dropNextReply = true;
    await outbox.submit(approve(server.card()));
    await outbox.settled();

    // The server checks verification before it finds the duplicate (DecisionRpc.decide); its
    // record names the command that settled the card, and that is this one.
    server.state.verified = false;
    await elapse();

    expect(server.state.approvals).toBe(1);
    expect(outbox.entries()).toEqual([]);
  });

  it("stops resending and keeps the reason once access is revoked", async () => {
    const server = fakeServer(card());
    const { outbox, setReady } = harness(server, memoryStorage(), { ready: false });
    await outbox.start();
    await outbox.submit(approve(server.card()));

    server.state.revoked = true;
    setReady(true);
    outbox.flush();
    await outbox.settled();
    outbox.flush();
    await outbox.settled();

    expect(server.state.decideCalls).toHaveLength(0);
    expect(server.state.approvals).toBe(0);
    expect(outbox.entries()[0]?.outcome).toEqual({
      _tag: "NotPermitted",
      message: "Principal is not permitted.",
    });
  });

  it("drops an unreadable saved entry without losing the others", async () => {
    const server = fakeServer(card());
    const storage = memoryStorage();
    const before = harness(server, storage, { ready: false });
    await before.outbox.start();
    const queued = await before.outbox.submit(approve(server.card()));
    const saved = JSON.parse(storage.peek() ?? "{}") as { entries: Array<unknown> };
    storage.set(JSON.stringify({ entries: [{ broken: true }, ...saved.entries] }));

    const after = harness(server, storage, { ready: false });
    await after.outbox.start();

    expect(after.outbox.entries().map((entry) => entry.commandId)).toEqual([queued.commandId]);
  });

  it("forgets an environment's queued decisions", async () => {
    const server = fakeServer(card());
    const storage = memoryStorage();
    const { outbox } = harness(server, storage, { ready: false });
    await outbox.start();
    await outbox.submit(approve(server.card()));

    await outbox.forgetEnvironment(environmentId);

    expect(outbox.entries()).toEqual([]);
    expect(JSON.parse(storage.peek() ?? "{}")).toEqual({ entries: [] });
  });

  it("counts an approval committed before approve access was removed, by its command id", async () => {
    const server = fakeServer(card());
    const { outbox, elapse } = harness(server);
    await outbox.start();
    server.state.dropNextReply = true;
    await outbox.submit(approve(server.card()));
    await outbox.settled();

    // DecisionRpc checks access before the store finds the replay.
    server.state.approveRevoked = true;
    await elapse();
    await elapse();

    expect(server.state.approvals).toBe(1);
    expect(server.state.decideCalls).toHaveLength(2);
    expect(outbox.entries()).toEqual([]);
  });

  it("reports a card approved by someone else instead of claiming this approval", async () => {
    const server = fakeServer(card());
    const { outbox, setReady } = harness(server, memoryStorage(), { ready: false });
    await outbox.start();
    await outbox.submit(approve(server.card()));

    server.decideElsewhere("Owner checked it on desktop.");
    setReady(true);
    outbox.flush();
    await outbox.settled();

    expect(server.state.approvals).toBe(0);
    expect(outbox.entries()[0]?.outcome).toMatchObject({ _tag: "DecidedElsewhere" });
  });

  it("settles a queued decision as not sent once the session ends, without sending", async () => {
    const server = fakeServer(card());
    const { outbox, setReady, setSession } = harness(server, memoryStorage(), { ready: false });
    await outbox.start();
    await outbox.submit(approve(server.card()));

    setSession({ _tag: "Ended" });
    setReady(false);
    outbox.flush();
    await outbox.settled();

    expect(server.state.decideCalls).toHaveLength(0);
    expect(outbox.entries()[0]?.outcome).toEqual({ _tag: "NotPermitted", message: NOT_SENT });
  });

  it("keeps a decision dropped by a revoked session unsent until the person taps again", async () => {
    const server = fakeServer(card());
    const { outbox, setReady, setSession } = harness(server, memoryStorage(), { ready: false });
    await outbox.start();
    await outbox.submit(approve(server.card()));

    setSession({ _tag: "Ended" });
    outbox.flush();
    await outbox.settled();
    // Paired again, or the computer took the same session back: nothing goes on its own.
    for (const sessionId of ["session-2", "session-1"]) {
      setSession({ _tag: "Current", sessionId });
      setReady(true);
      outbox.flush();
      await outbox.settled();
    }
    expect(server.state.decideCalls).toHaveLength(0);
    expect(outbox.entries()[0]?.outcome).toEqual({ _tag: "NotPermitted", message: NOT_SENT });

    // Only a new tap, under the new pairing, sends, with a new command id.
    setSession({ _tag: "Current", sessionId: "session-2" });
    const again = await outbox.submit(approve(server.card()));
    await outbox.settled();
    expect(again.sessionId).toBe("session-2");
    expect(server.state.decideCalls.map((call) => call.commandId)).toEqual([again.commandId]);
    expect(server.state.approvals).toBe(1);
  });

  it("never sends a queued approval under a new pairing of the same computer", async () => {
    const server = fakeServer(card());
    const storage = memoryStorage();
    const before = harness(server, storage, { ready: false });
    await before.outbox.start();
    await before.outbox.submit(approve(server.card()));

    // Revoked, then paired again (perhaps by someone else): same computer, new session.
    const after = harness(server, storage, { ready: true });
    after.setSession({ _tag: "Current", sessionId: "session-2" });
    await after.outbox.start();
    await after.outbox.settled();

    expect(server.state.decideCalls).toHaveLength(0);
    expect(after.outbox.entries()[0]?.outcome).toEqual({ _tag: "NotPermitted", message: NOT_SENT });
  });

  it("never sends a queued approval once the session belongs to another person", async () => {
    const server = fakeServer(card());
    const { outbox, setReady } = harness(server, memoryStorage(), { ready: false });
    await outbox.start();
    await outbox.submit(approve(server.card()));

    server.state.actorId = "actor-someone-else";
    setReady(true);
    outbox.flush();
    await outbox.settled();

    expect(server.state.decideCalls).toHaveLength(0);
    expect(outbox.entries()[0]?.outcome).toEqual({ _tag: "NotPermitted", message: NOT_SENT });
  });

  it("waits, sending nothing, while the session is not known", async () => {
    const server = fakeServer(card());
    const { outbox, setSession } = harness(server, memoryStorage(), { ready: true });
    setSession({ _tag: "Unknown" });
    await outbox.start();
    await expect(outbox.submit(approve(server.card()))).rejects.toMatchObject({
      _tag: "FactoryDecisionUnboundError",
    });

    expect(server.state.decideCalls).toHaveLength(0);
    expect(outbox.entries()).toEqual([]);
  });

  it("shows another approver's identical approval as decided elsewhere, not as this one", async () => {
    const server = fakeServer(card());
    const { outbox, setReady } = harness(server, memoryStorage(), { ready: false });
    await outbox.start();
    await outbox.submit(approve(server.card()));

    // Same words, same build: only the command id tells the two apart.
    server.decideElsewhere("Matches the spec.");
    setReady(true);
    outbox.flush();
    await outbox.settled();

    expect(server.state.approvals).toBe(0);
    expect(outbox.entries()).toHaveLength(1);
    expect(outbox.entries()[0]?.outcome).toMatchObject({
      _tag: "DecidedElsewhere",
      action: "approve",
      decidedBy: "actor-owner",
    });
  });

  it("never claims a refused replay without the server naming the settling command", async () => {
    const server = fakeServer(card());
    server.state.omitDecider = true;
    const { outbox, elapse } = harness(server);
    await outbox.start();
    server.state.dropNextReply = true;
    await outbox.submit(approve(server.card()));
    await outbox.settled();

    server.state.verified = false;
    await elapse();

    expect(server.state.approvals).toBe(1);
    expect(outbox.entries()[0]?.outcome).toMatchObject({
      _tag: "DecidedElsewhere",
      action: "approve",
    });
  });

  it("sends nothing when the tap could not be saved", async () => {
    const server = fakeServer(card());
    const storage = memoryStorage();
    const { outbox } = harness(server, storage);
    await outbox.start();

    // As the app's readiness subscription does, a change to the list may flush at once.
    outbox.subscribe(() => outbox.flush());
    storage.failSaves(true);
    await expect(outbox.submit(approve(server.card()))).rejects.toThrow("disk full");
    await outbox.settled();

    expect(server.state.decideCalls).toHaveLength(0);
    expect(outbox.entries()).toEqual([]);
  });

  it("keeps decisions saved before a restart when a tap lands before the saved list loads", async () => {
    const first = fakeServer(card());
    const storage = memoryStorage();
    const before = harness(first, storage, { ready: false });
    await before.outbox.start();
    const earlier = await before.outbox.submit(approve(first.card()));

    const other = fakeServer(
      card({ decisionId: SteeringDecisionId.make("gate:run-2:review:spec") }),
    );
    const after = harness(other, storage, { ready: false });
    // No start() first: a deep link can open a card before the app restored its outbox.
    await after.outbox.submit(approve(other.card()));

    const saved = JSON.parse(storage.peek() ?? "{}") as {
      entries: Array<{ commandId: string }>;
    };
    expect(saved.entries.map((entry) => entry.commandId)).toContain(earlier.commandId);
    expect(after.outbox.entries()).toHaveLength(2);
  });
});
