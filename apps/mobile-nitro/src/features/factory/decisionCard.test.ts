import type { QueuedFactoryDecision } from "@t3tools/client-runtime/state/factory-decision-outbox";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { SteeringCommandId } from "@t3tools/contracts/factorySteeringRpc";
import { describe, expect, it } from "vite-plus/test";

import { isReleaseGate, presentDecisionCard } from "./decisionCard.ts";

const project = ProjectId.make("proj-1");

function card(overrides: Partial<DecisionRecordView> = {}): DecisionRecordView {
  return {
    decisionId: "gate:run-1:review:spec",
    requestId: "req-1",
    project: "proj-1",
    stepId: "step:review",
    title: "Approve the specification",
    owner: "role:pm",
    requiredRole: "pm",
    permittedActions: ["approve", "reject"],
    rationale: null,
    alternativesConsidered: [],
    scopeStepIds: ["step:review"],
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

const releaseCard = (overrides: Partial<DecisionRecordView> = {}) =>
  card({
    decisionId: SteeringDecisionId.make("gate:run-1:release:ship"),
    stepId: "step:release" as DecisionRecordView["stepId"],
    title: "Release this build" as DecisionRecordView["title"],
    owner: SteeringAuthorId.make("role:gate_approver"),
    requiredRole: "gate_approver",
    ...overrides,
  });

const member = (roles: ProjectPrincipal["rolesByProject"][ProjectId]): ProjectPrincipal => ({
  actorId: SteeringAuthorId.make("actor-me"),
  displayName: "Me" as ProjectPrincipal["displayName"],
  rolesByProject: { [project]: roles },
  globalOperator: false,
});

const queued = (decision: DecisionRecordView, extra: Partial<QueuedFactoryDecision> = {}) =>
  ({
    environmentId: EnvironmentId.make("env"),
    decisionId: decision.decisionId,
    commandId: SteeringCommandId.make("decide:1"),
    action: "approve",
    seenBinding: {
      intentRevision: decision.intentRevision,
      headRevision: decision.headRevision,
      build: decision.build,
    },
    rationale: "Looks right.",
    alternativesConsidered: [],
    queuedAtMs: 1,
    sessionId: "session-1",
    actorId: "actor-pm",
    ...extra,
  }) as QueuedFactoryDecision;

describe("decision card", () => {
  it("shows a PM the release gate as waiting for an approver, with nothing to press", () => {
    const view = presentDecisionCard({
      decision: releaseCard(),
      viewer: member(["pm"]),
      settled: false,
      queued: undefined,
    });
    expect(view.state).toEqual({ kind: "waiting", waitingFor: { role: "gate_approver" } });
    expect(view.releases).toBe(true);
  });

  it("lets an owner decide the release gate", () => {
    const view = presentDecisionCard({
      decision: releaseCard(),
      viewer: member(["owner"]),
      settled: false,
      queued: undefined,
    });
    expect(view.state).toEqual({ kind: "decide", actions: ["approve", "reject"] });
    expect(view.releases).toBe(true);
  });

  it.each([
    ["the release", releaseCard(), ["reject"]],
    ["an earlier step", card({ requiredRole: "owner" }), ["reject"]],
    ["a card without a build", card({ requiredRole: "owner", build: null }), ["approve", "reject"]],
  ] as const)(
    "offers no approval of %s before a person has looked on the web",
    (_name, decision, actions) => {
      const view = presentDecisionCard({
        decision,
        viewer: member(["owner"]),
        settled: false,
        queued: undefined,
        needsLook: true,
      });
      expect(view.state).toEqual({
        kind: "decide",
        actions,
        ...(decision.build === null ? {} : { looksOnWeb: true }),
      });
    },
  );

  it("never presents a PM's specification approval as releasing the build", () => {
    const view = presentDecisionCard({
      decision: card(),
      viewer: member(["pm"]),
      settled: false,
      queued: undefined,
    });
    expect(view.state).toEqual({ kind: "decide", actions: ["approve", "reject"] });
    expect(view.releases).toBe(false);
  });

  it("does not count a waiver or another run's card as a release gate", () => {
    expect(
      isReleaseGate(releaseCard({ decisionId: SteeringDecisionId.make("waiver-v2:run-1:check") })),
    ).toBe(false);
    expect(
      isReleaseGate(releaseCard({ decisionId: SteeringDecisionId.make("gate:run-1:review:ship") })),
    ).toBe(false);
    expect(
      isReleaseGate(releaseCard({ requiredRole: "pm", owner: SteeringAuthorId.make("role:pm") })),
    ).toBe(false);
  });

  it("keeps the legacy review:release card for an owner, as the server does", () => {
    const view = presentDecisionCard({
      decision: card({ decisionId: SteeringDecisionId.make("gate:run-1:review:release") }),
      viewer: member(["pm"]),
      settled: false,
      queued: undefined,
    });
    expect(view.state).toEqual({ kind: "waiting", waitingFor: { role: "owner" } });
  });

  it("shows a settled request as settled and offers no approval", () => {
    const view = presentDecisionCard({
      decision: card(),
      viewer: member(["owner"]),
      settled: true,
      queued: undefined,
    });
    expect(view.state).toEqual({ kind: "settled" });
  });

  it("shows a tapped decision as sending until the server answers", () => {
    const decision = card();
    const view = presentDecisionCard({
      decision,
      viewer: member(["pm"]),
      settled: false,
      queued: queued(decision),
    });
    expect(view.state).toEqual({ kind: "sending", action: "approve" });
  });

  it("asks for a fresh look when the server refused the version that was tapped", () => {
    const decision = card({ build: "build-2" as DecisionRecordView["build"] });
    const view = presentDecisionCard({
      decision,
      viewer: member(["pm"]),
      settled: false,
      queued: queued(card(), {
        outcome: { _tag: "NeedsReview", message: "The decision changed since it was shown." },
      }),
    });
    expect(view.state).toEqual({
      kind: "decide",
      actions: ["approve", "reject"],
      notice: { _tag: "NeedsReview", message: "The decision changed since it was shown." },
    });
  });

  it("keeps the server's reason and offers nothing once access is gone", () => {
    const decision = card();
    const view = presentDecisionCard({
      decision,
      viewer: member(["pm"]),
      settled: false,
      queued: queued(decision, {
        outcome: { _tag: "NotPermitted", message: "Principal is not permitted." },
      }),
    });
    expect(view.state).toEqual({ kind: "refused", message: "Principal is not permitted." });
  });

  it("shows a decided card's result, and a later card as replacing it", () => {
    expect(
      presentDecisionCard({
        decision: card({ state: "closed", action: "approve", approvalValid: true }),
        viewer: member(["pm"]),
        settled: false,
        queued: undefined,
      }).state,
    ).toEqual({ kind: "decided", action: "approve", approvalValid: true });
    expect(
      presentDecisionCard({
        decision: card({
          state: "closed",
          action: "superseded",
          supersededBy: SteeringDecisionId.make("gate:run-1:review:spec-2"),
        }),
        viewer: member(["pm"]),
        settled: false,
        queued: undefined,
      }).state,
    ).toEqual({ kind: "superseded" });
  });

  it("tells the person their decision was not the one recorded on a card closed before it", () => {
    const decision = card({
      state: "closed",
      action: "approve",
      approvalValid: true,
      decidedBy: SteeringAuthorId.make("actor-owner"),
    });
    expect(
      presentDecisionCard({
        decision,
        viewer: member(["pm"]),
        settled: false,
        queued: queued(decision, {
          outcome: { _tag: "DecidedElsewhere", message: "Decision is closed.", action: "approve" },
        }),
      }).state,
    ).toEqual({
      kind: "decided",
      action: "approve",
      approvalValid: true,
      notThisDevice: true,
      decidedBy: "actor-owner",
    });
  });

  it("says this phone's decision was recorded only when the settling command is its own", () => {
    const mine = SteeringCommandId.make("decide:1");
    const closed = card({
      state: "closed",
      action: "approve",
      approvalValid: true,
      decidedBy: SteeringAuthorId.make("actor-me"),
      commandId: mine,
    });
    const present = (decision: DecisionRecordView, entry?: QueuedFactoryDecision) =>
      presentDecisionCard({ decision, viewer: member(["pm"]), settled: false, queued: entry })
        .state;

    // Still in the outbox, and the server names this phone's command: recorded from here.
    expect(present(closed, queued(closed, { commandId: mine }))).toMatchObject({
      kind: "decided",
      recordedHere: true,
    });
    // The same person decided on another device: theirs, not this phone's.
    const elsewhere = card({ ...closed, commandId: SteeringCommandId.make("decide:desktop") });
    expect(present(elsewhere, queued(elsewhere, { commandId: mine }))).not.toHaveProperty(
      "recordedHere",
    );
    expect(present(elsewhere)).toMatchObject({ kind: "decided", decidedBy: "actor-me" });
    // A server that names no command never reads as recorded here.
    const unnamed = card({ ...closed, commandId: undefined });
    expect(present(unnamed, queued(unnamed, { commandId: mine }))).not.toHaveProperty(
      "recordedHere",
    );
  });

  it("offers nothing until it knows who is looking", () => {
    const view = presentDecisionCard({
      decision: card(),
      viewer: null,
      settled: false,
      queued: undefined,
    });
    expect(view.state).toEqual({ kind: "waiting", waitingFor: { role: "pm" } });
  });

  it("names the person a card was routed to", () => {
    const view = presentDecisionCard({
      decision: card({ owner: SteeringAuthorId.make("actor-alex"), requiredRole: undefined }),
      viewer: member(["pm"]),
      settled: false,
      queued: undefined,
    });
    expect(view.state).toEqual({ kind: "waiting", waitingFor: { actorId: "actor-alex" } });
  });
});
