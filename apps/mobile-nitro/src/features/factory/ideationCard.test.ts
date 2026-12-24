import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  FactoryIdeationQuestionView,
  FactoryIdeationSessionView,
} from "@t3tools/contracts/factoryIdeation";
import { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { ideationNoticeText, presentIdeationCard } from "./ideationCard.ts";

const projectId = ProjectId.make("project-1");
const requestId = FactoryRequestId.make("request-1");

const question = (
  over: Partial<FactoryIdeationQuestionView> = {},
): FactoryIdeationQuestionView => ({
  questionId: "visible-web-1",
  sessionId: "session-1",
  stage: "discuss",
  text: "What should the start screen show?",
  audience: "product",
  ownerDecides: true,
  isSetup: false,
  recommended: "Welcome back",
  options: [],
  whyItMatters: "Show a welcome line",
  status: "open",
  answerText: null,
  answeredBy: null,
  answeredRole: null,
  answeredByMode: null,
  answerSeq: 0,
  createdAtMs: 1,
  updatedAtMs: 1,
  ...over,
});

const session = (over: Partial<FactoryIdeationSessionView> = {}): FactoryIdeationSessionView => ({
  sessionId: "session-1",
  projectId,
  requestId,
  ownerActorId: "actor-owner",
  stage: "discuss",
  currentVersion: 0,
  intentRevision: 1,
  shortPathOfferedVersion: null,
  shortPathReason: null,
  shortPathSelected: false,
  yoloEnabled: false,
  yeetEnabled: false,
  yoloBuilt: false,
  yeetBuilt: false,
  yoloSensitive: [],
  ownerWaitStartedAtMs: null,
  updateWaitStartedAtMs: null,
  approvedDraftIds: [],
  frozenCriteria: null,
  frozenCriteriaSha256: null,
  createdAtMs: 1,
  updatedAtMs: 1,
  questions: [question()],
  versions: [],
  engineerNotes: [],
  annotations: [],
  ...over,
});

const frozen = session({
  stage: "ready_for_build",
  currentVersion: 1,
  questions: [question({ status: "answered" })],
  frozenCriteriaSha256: "a".repeat(64),
  frozenCriteria: [
    {
      platform: "web",
      criterionId: "c-1",
      title: "Show a welcome line",
      setup: "",
      steps: [],
      expectedObservations: ['Displays "Welcome back"'],
    },
  ],
});

const owner = { actorId: "actor-owner", roles: ["owner"] };
const pm = { actorId: "actor-pm", roles: ["pm"] };
const base = { projectId, requestId, mayQueue: false, queued: false };

describe("phone ideation card", () => {
  it("offers the owner with submit access answer, accept and queue as one step", () => {
    expect(
      presentIdeationCard({ ...base, session: session(), viewer: owner, mayQueue: true }),
    ).toEqual({
      kind: "answer",
      question: {
        questionId: "visible-web-1",
        text: "What should the start screen show?",
        recommended: "Welcome back",
      },
      oneStep: true,
    });
  });

  it("gives everyone else the two-step path", () => {
    for (const viewer of [owner, pm]) {
      const card = presentIdeationCard({ ...base, session: session(), viewer });
      expect(card).toMatchObject({ kind: "answer", oneStep: false });
    }
    expect(
      presentIdeationCard({
        ...base,
        session: session({ currentVersion: 2, questions: [] }),
        viewer: owner,
      }),
    ).toEqual({ kind: "accept", versionNumber: 2 });
    expect(
      presentIdeationCard({
        ...base,
        session: session({ currentVersion: 2, questions: [] }),
        viewer: pm,
      }),
    ).toEqual({ kind: "waiting", for: "accept" });
  });

  it("offers Queue only for a frozen brief and only to the owner with submit access", () => {
    expect(
      presentIdeationCard({ ...base, session: frozen, viewer: owner, mayQueue: true }),
    ).toEqual({ kind: "queue" });
    expect(presentIdeationCard({ ...base, session: frozen, viewer: owner })).toEqual({
      kind: "waiting",
      for: "queue",
    });
    expect(
      presentIdeationCard({ ...base, session: session(), viewer: owner, mayQueue: true }).kind,
    ).not.toBe("queue");
  });

  it("says it is queued once the work item exists, for everyone", () => {
    for (const viewer of [owner, pm])
      expect(presentIdeationCard({ ...base, session: frozen, viewer, queued: true })).toEqual({
        kind: "queued",
      });
  });

  it("shows nothing when the request has no brief", () => {
    expect(presentIdeationCard({ ...base, session: null, viewer: owner })).toEqual({
      kind: "none",
    });
  });

  it("explains each refusal in plain words, with a safe retry", () => {
    const refused = (reason: FactoryIntakeError["reason"]) =>
      ideationNoticeText(
        { _tag: "NotQueued", error: new FactoryIntakeError({ reason, message: "Server words." }) },
        mSource,
      );
    expect(refused("repository_required")).toBe(
      "This project needs a repository and base branch before work can be queued. Set them up on the computer, then try again.",
    );
    expect(refused("not_permitted")).toBe(
      "This computer no longer lets you queue work for this project.",
    );
    expect(refused("plugin_disabled")).toBe(
      "Queuing work by hand is turned off for this project on the computer.",
    );
    expect(refused("invalid_input")).toBe(
      "This computer could not queue the brief as it stands: Server words.",
    );
    expect(ideationNoticeText({ _tag: "NotQueued", error: new Error("lost") }, mSource)).toBe(
      "Not queued yet. Try again: the same brief cannot be queued twice.",
    );
    expect(ideationNoticeText({ _tag: "NotSent", error: new Error("lost") }, mSource)).toBe(
      "Your answer was not sent. Check the connection and try again.",
    );
    expect(ideationNoticeText({ _tag: "NotAccepted", error: new Error("no") }, mSource)).toBe(
      "Your answer was saved but not frozen. Check it, then accept it.",
    );
  });
});
