import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  type FactoryIdeationAcceptVersionInput,
  type FactoryIdeationQuestionView,
  type FactoryIdeationSessionView,
  type FactoryIdeationSubmitAnswersInput,
  encodeVisibleAnswer,
  parsePersonLook,
  visibleCriterion,
} from "@t3tools/contracts/factoryIdeation";
import {
  FactoryIntakeError,
  type FactoryIntakeSubmitManualPushInput,
} from "@t3tools/contracts/factoryIntake";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { approvedSubmitInput } from "@t3tools/shared/factoryApprovedSubmission";
import { describe, expect, it } from "@effect/vitest";

import {
  type FactoryIdeationDeps,
  answerAndAccept,
  answerOnly,
  frozenSubmission,
  mayQueueWork,
  oneStepCriterion,
  queueFrozen,
  queuedWorkItem,
} from "./factoryIdeation.ts";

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
  recommended: null,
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

const answered = session({ currentVersion: 1, questions: [question({ status: "answered" })] });
const frozen = session({
  stage: "ready_for_build",
  currentVersion: 1,
  frozenCriteriaSha256: "a".repeat(64),
  frozenCriteria: [
    {
      platform: "web",
      criterionId: "c-1",
      title: "Show a welcome line",
      setup: "",
      steps: ["Inspect the start screen."],
      expectedObservations: ['Displays "Welcome back"'],
    },
  ],
});

function fakeServer(
  options: {
    answer?: "fail";
    accept?: "fail" | FactoryIdeationSessionView;
    queue?: Array<"fail" | "ok">;
  } = {},
) {
  const calls = {
    answers: [] as FactoryIdeationSubmitAnswersInput[],
    accepts: [] as FactoryIdeationAcceptVersionInput[],
    queues: [] as FactoryIntakeSubmitManualPushInput[],
  };
  const queueReplies = [...(options.queue ?? ["ok"])];
  const deps: FactoryIdeationDeps = {
    submitAnswers: async (input) => {
      calls.answers.push(input);
      return options.answer === "fail"
        ? { ok: false, error: new Error("offline") }
        : { ok: true, value: { session: answered } };
    },
    acceptVersion: async (input) => {
      calls.accepts.push(input);
      return options.accept === "fail"
        ? { ok: false, error: new Error("refused") }
        : { ok: true, value: { session: options.accept ?? frozen } };
    },
    submitManualPush: async (input) => {
      calls.queues.push(input);
      return queueReplies.shift() === "fail"
        ? {
            ok: false,
            error: new FactoryIntakeError({
              reason: "repository_required",
              message: "No repository.",
            }),
          }
        : { ok: true, value: { workItem: { workItemId: "work-1" } } };
    },
  };
  return { deps, calls };
}

const answer = { questionId: "visible-web-1", answerText: "Welcome back" };

describe("answer, accept and queue", () => {
  it("never advances or queues an unfamiliar answer", async () => {
    const { deps, calls } = fakeServer();
    const future = { ...frozen, factoryUpdateRequired: "" };
    await answerAndAccept(
      { ...deps, submitAnswers: async () => ({ ok: true, value: { session: future } }) },
      { projectId, requestId, session: session(), answer, mayQueue: true },
    );
    expect(calls.accepts).toEqual([]);
    expect(calls.queues).toEqual([]);
    expect(frozenSubmission(projectId, requestId, future)).toBeNull();
  });
  it("lets the owner with submit access answer, freeze and queue in one step", async () => {
    const { deps, calls } = fakeServer();
    const outcome = await answerAndAccept(deps, {
      projectId,
      requestId,
      session: session(),
      answer,
      mayQueue: true,
    });
    expect(outcome._tag).toBe("Queued");
    expect(calls.accepts).toEqual([
      {
        sessionId: "session-1",
        stage: "discuss",
        versionNumber: 1,
        shownCriterion: {
          title: "Show a welcome line",
          platform: "web",
          ...visibleCriterion({ text: "Welcome back" }),
        },
      },
    ]);
    expect(calls.queues).toEqual([
      {
        ...approvedSubmitInput(projectId, "session-1", {
          revision: 1,
          hash: "a".repeat(64),
          criteria: frozen.frozenCriteria!,
        }),
        requestId,
      },
    ]);
  });

  it.each(['"Welcome back"', "\u201cWelcome back\u201d", "\u201eWelcome back\u201c"])(
    "sends and checks the words inside the quotes of %s",
    async (answerText) => {
      const { deps, calls } = fakeServer();
      await answerAndAccept(deps, {
        projectId,
        requestId,
        session: session(),
        answer: { ...answer, answerText },
        mayQueue: true,
      });
      expect(calls.answers).toMatchObject([{ answers: [{ answerText: "Welcome back" }] }]);
      expect(calls.accepts).toMatchObject([
        { shownCriterion: visibleCriterion({ text: "Welcome back" }) },
      ]);
    },
  );

  it("freezes the sentence a person judges, quotes and all, and never as words to find", async () => {
    const sentence = 'The "Order" button is green';
    const send = async (text: string) => {
      const { deps, calls } = fakeServer();
      await answerAndAccept(deps, {
        projectId,
        requestId,
        session: session(),
        answer: { ...answer, answerText: encodeVisibleAnswer({ text, look: true }) },
        mayQueue: true,
      });
      return calls.accepts;
    };
    const shown = `The page opens without errors. A person looks for: ${sentence}`;
    expect(await send(sentence)).toMatchObject([
      { shownCriterion: { steps: ["Open the start screen."], expectedObservations: [shown] } },
    ]);
    expect(parsePersonLook(shown)).toBe(sentence);
    for (const text of ["", "two\nlines", "x".repeat(257)]) expect(await send(text)).toEqual([]);
  });

  it("freezes but never queues for someone without submit access", async () => {
    const { deps, calls } = fakeServer();
    const outcome = await answerAndAccept(deps, {
      projectId,
      requestId,
      session: session(),
      answer,
      mayQueue: false,
    });
    expect(outcome._tag).toBe("Accepted");
    expect(calls.queues).toEqual([]);
  });

  it("queues nothing when the accept is refused or did not freeze", async () => {
    for (const accept of ["fail", answered] as const) {
      const { deps, calls } = fakeServer({ accept });
      const outcome = await answerAndAccept(deps, {
        projectId,
        requestId,
        session: session(),
        answer,
        mayQueue: true,
      });
      expect(outcome._tag).toBe(accept === "fail" ? "NotAccepted" : "Accepted");
      expect(calls.queues).toEqual([]);
    }
  });

  it("stops after the answer when the answer is not sent", async () => {
    const { deps, calls } = fakeServer({ answer: "fail" });
    const outcome = await answerAndAccept(deps, {
      projectId,
      requestId,
      session: session(),
      answer,
      mayQueue: true,
    });
    expect(outcome._tag).toBe("NotSent");
    expect(calls.accepts).toEqual([]);
    expect(calls.queues).toEqual([]);
  });

  it("takes the two-step path when the question is not a guided visible change", async () => {
    const plain = session({ questions: [question({ questionId: "scope-1" })] });
    expect(oneStepCriterion(plain)).toBeUndefined();
    const { deps, calls } = fakeServer();
    const outcome = await answerAndAccept(deps, {
      projectId,
      requestId,
      session: plain,
      answer: { questionId: "scope-1", answerText: "Welcome back" },
      mayQueue: true,
    });
    expect(outcome._tag).toBe("Answered");
    expect(calls.accepts).toEqual([]);
  });

  it("retries a refused queue with the same submission, so it cannot queue twice", async () => {
    const { deps, calls } = fakeServer({ queue: ["fail", "ok"] });
    const first = await answerAndAccept(deps, {
      projectId,
      requestId,
      session: session(),
      answer,
      mayQueue: true,
    });
    expect(first._tag).toBe("NotQueued");
    const retry = await queueFrozen(deps, { projectId, requestId, session: frozen });
    expect(retry._tag).toBe("Queued");
    expect(calls.queues).toHaveLength(2);
    expect(calls.queues[1]).toEqual(calls.queues[0]);
  });

  it("refuses to queue a brief that is not frozen, even with older frozen criteria", async () => {
    const { deps, calls } = fakeServer();
    for (const notFrozen of [answered, { ...frozen, stage: "revise" as const }]) {
      const outcome = await queueFrozen(deps, { projectId, requestId, session: notFrozen });
      expect(outcome._tag).toBe("NotFrozen");
    }
    expect(calls.queues).toEqual([]);
  });

  it("allows queueing only for the request owner whose submit access is allowed", () => {
    const allowed = {
      actorId: SteeringAuthorId.make("actor-owner"),
      projectId,
      access: "allowed" as const,
    };
    expect(mayQueueWork(session(), "actor-owner", projectId, allowed)).toBe(true);
    expect(
      mayQueueWork(session(), "actor-pm", projectId, {
        ...allowed,
        actorId: SteeringAuthorId.make("actor-pm"),
      }),
    ).toBe(false);
    expect(
      mayQueueWork(session(), "actor-owner", projectId, { ...allowed, access: "role_required" }),
    ).toBe(false);
    expect(mayQueueWork(session(), "actor-owner", projectId, undefined)).toBe(false);
  });

  it("sends only the answer on the two-step path, even for a guided question", async () => {
    const { deps, calls } = fakeServer();
    const outcome = await answerOnly(deps, { session: session(), answer });
    expect(outcome._tag).toBe("Answered");
    expect(calls.answers).toHaveLength(1);
    expect(calls.accepts).toEqual([]);
    expect(calls.queues).toEqual([]);
  });

  it.each([
    ["visible-web-1", "\u201cSaved\u201d\nSave\nreload", "Saved\nSave\nreload"],
    ["visible-web-1", '"Buy" or "Pay"', '"Buy" or "Pay"'],
    ["visible-web-1", '"', '"'],
    ["another-question", '"Welcome back"', '"Welcome back"'],
  ])("takes off only quotes around all the words (%s: %s)", async (questionId, typed, sent) => {
    const { deps, calls } = fakeServer();
    await answerOnly(deps, { session: session(), answer: { questionId, answerText: typed } });
    expect(calls.answers).toMatchObject([{ answers: [{ answerText: sent }] }]);
  });

  it("finds the work item the owner's frozen brief queued, and nothing else", () => {
    const submission = frozenSubmission(projectId, requestId, frozen)!;
    const item = {
      projectId,
      requestId,
      source: "manual",
      trigger: "manual",
      occurrenceKey: "v1",
      incidentKey: submission.clientSubmissionId,
      pmActorId: "actor-owner",
    };
    expect(queuedWorkItem([item], frozen, projectId, requestId)).toBe(item);
    for (const other of [
      { ...item, incidentKey: "other" },
      { ...item, requestId: FactoryRequestId.make("request-2") },
      { ...item, pmActorId: "actor-pm" },
      { ...item, source: "sentry" },
    ])
      expect(queuedWorkItem([other], frozen, projectId, requestId)).toBeUndefined();
    expect(queuedWorkItem([item], answered, projectId, requestId)).toBeUndefined();
  });
});
