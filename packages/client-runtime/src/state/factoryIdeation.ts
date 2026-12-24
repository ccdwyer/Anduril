import { needsUpdate } from "@t3tools/shared/factoryInboxCount";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  decodeVisibleAnswer,
  withoutOuterQuotes,
  FACTORY_IDEATION_WS_METHODS,
  type FactoryIdeationAcceptVersionInput,
  type FactoryIdeationSessionView,
  type FactoryIdeationSubmitAnswersInput,
  visibleCriterion,
} from "@t3tools/contracts/factoryIdeation";
import {
  FACTORY_INTAKE_WS_METHODS,
  MANUAL_PM_PUSH_OCCURRENCE_KEY,
  type FactoryIntakeSubmitManualPushInput,
} from "@t3tools/contracts/factoryIntake";
import {
  FACTORY_ROLES_WS_METHODS,
  type FactoryRolesListProjectMembersResult,
} from "@t3tools/contracts/factoryRoles";
import { approvedSubmitInput } from "@t3tools/shared/factoryApprovedSubmission";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** The ideation and intake calls a request's chat needs to answer, accept and queue. */
export function createFactoryIdeationEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    getSession: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:ideation-get-session",
      tag: FACTORY_IDEATION_WS_METHODS.getSession,
    }),
    listProjectMembers: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:roles-list-project-members",
      tag: FACTORY_ROLES_WS_METHODS.listProjectMembers,
    }),
    submitAnswers: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:factory:ideation-submit-answers",
      tag: FACTORY_IDEATION_WS_METHODS.submitAnswers,
    }),
    acceptVersion: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:factory:ideation-accept-version",
      tag: FACTORY_IDEATION_WS_METHODS.acceptVersion,
    }),
    submitManualPush: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:factory:intake-submit-manual-push",
      tag: FACTORY_INTAKE_WS_METHODS.submitManualPush,
    }),
  };
}

const VISIBLE_PLATFORMS = ["web", "ios", "android"] as const;

/** The guided visible-change question for the brief's current intent, if it has one. */
export function visibleQuestion(session: FactoryIdeationSessionView) {
  return session.questions.find((question) =>
    VISIBLE_PLATFORMS.some(
      (platform) => question.questionId === `visible-${platform}-${session.intentRevision}`,
    ),
  );
}

/** What a one-step accept shows and freezes, or undefined when only the two-step path applies. */
export function oneStepCriterion(session: FactoryIdeationSessionView) {
  const question = visibleQuestion(session);
  const platform = VISIBLE_PLATFORMS.find(
    (value) => question?.questionId === `visible-${value}-${session.intentRevision}`,
  );
  const title = question?.whyItMatters;
  if (question?.status !== "open" || !platform || !title) return undefined;
  if (
    session.engineerNotes.some((note) => note.sessionId === session.sessionId && note.text.trim())
  )
    return undefined;
  return { title, platform };
}

/** Exactly what the web's Queue step submits for this frozen brief; null before the freeze. */
export function frozenSubmission(
  projectId: ProjectId,
  requestId: FactoryRequestId,
  session: FactoryIdeationSessionView,
): FactoryIntakeSubmitManualPushInput | null {
  if (
    needsUpdate(session) ||
    session.stage !== "ready_for_build" ||
    !session.frozenCriteriaSha256 ||
    !session.frozenCriteria?.length
  )
    return null;
  const input = approvedSubmitInput(projectId, session.sessionId, {
    revision: session.intentRevision,
    hash: session.frozenCriteriaSha256,
    criteria: session.frozenCriteria,
  });
  return input && { ...input, requestId };
}

/** Only the brief's owner, while the server allows them to submit work in this project. */
export function mayQueueWork(
  session: FactoryIdeationSessionView,
  actorId: string,
  projectId: ProjectId,
  submission: FactoryRolesListProjectMembersResult["submission"],
): boolean {
  return (
    session.ownerActorId === actorId &&
    submission?.actorId === actorId &&
    submission.projectId === projectId &&
    submission.access === "allowed"
  );
}

export type FactoryIdeationAttempt<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: unknown };

export interface FactoryIdeationDeps {
  readonly submitAnswers: (
    input: FactoryIdeationSubmitAnswersInput,
  ) => Promise<FactoryIdeationAttempt<{ readonly session: FactoryIdeationSessionView }>>;
  readonly acceptVersion: (
    input: FactoryIdeationAcceptVersionInput,
  ) => Promise<FactoryIdeationAttempt<{ readonly session: FactoryIdeationSessionView }>>;
  readonly submitManualPush: (
    input: FactoryIntakeSubmitManualPushInput,
  ) => Promise<FactoryIdeationAttempt<{ readonly workItem: { readonly workItemId: string } }>>;
}

export type FactoryQueueOutcome =
  | { readonly _tag: "NotFrozen" }
  /** Frozen but not queued. Retrying sends the same submission, so it cannot queue twice. */
  | {
      readonly _tag: "NotQueued";
      readonly session: FactoryIdeationSessionView;
      readonly error: unknown;
    }
  | {
      readonly _tag: "Queued";
      readonly session: FactoryIdeationSessionView;
      readonly workItemId: string;
    };

export type FactoryAnswerOutcome =
  | { readonly _tag: "NotSent"; readonly error: unknown }
  /** Saved. Accepting is a separate step. */
  | { readonly _tag: "Answered"; readonly session: FactoryIdeationSessionView }
  /** Saved, but the one-step accept was refused or its reply lost: accept it separately. */
  | {
      readonly _tag: "NotAccepted";
      readonly session: FactoryIdeationSessionView;
      readonly error: unknown;
    }
  /** Accepted, and nothing queued: no submit access, or nothing frozen to queue. */
  | { readonly _tag: "Accepted"; readonly session: FactoryIdeationSessionView }
  | Exclude<FactoryQueueOutcome, { readonly _tag: "NotFrozen" }>;

/** Queues the frozen brief exactly as the web's Queue step does. */
export async function queueFrozen(
  deps: FactoryIdeationDeps,
  input: {
    readonly projectId: ProjectId;
    readonly requestId: FactoryRequestId;
    readonly session: FactoryIdeationSessionView;
  },
): Promise<FactoryQueueOutcome> {
  const submission = frozenSubmission(input.projectId, input.requestId, input.session);
  if (submission === null) return { _tag: "NotFrozen" };
  const queued = await deps.submitManualPush(submission);
  return queued.ok
    ? { _tag: "Queued", session: input.session, workItemId: queued.value.workItem.workItemId }
    : { _tag: "NotQueued", session: input.session, error: queued.error };
}

const exactAnswer = <Answer extends { readonly questionId: string; readonly answerText: string }>(
  session: FactoryIdeationSessionView,
  answer: Answer,
): Answer =>
  answer.questionId === visibleQuestion(session)?.questionId
    ? { ...answer, answerText: withoutOuterQuotes(answer.answerText) }
    : answer;

/**
 * Sends one answer. For a guided visible change it also accepts and freezes in the same step,
 * then queues only what was frozen and only when the person may queue work.
 */
export async function answerAndAccept(
  deps: FactoryIdeationDeps,
  input: {
    readonly projectId: ProjectId;
    readonly requestId: FactoryRequestId;
    readonly session: FactoryIdeationSessionView;
    readonly answer: { readonly questionId: string; readonly answerText: string };
    readonly mayQueue: boolean;
  },
): Promise<FactoryAnswerOutcome> {
  const criterion = oneStepCriterion(input.session);
  const answer = exactAnswer(input.session, input.answer);
  const sent = await deps.submitAnswers({
    sessionId: input.session.sessionId,
    answers: [answer],
  });
  if (!sent.ok) return { _tag: "NotSent", error: sent.error };
  const check = decodeVisibleAnswer(answer.answerText);
  if (
    needsUpdate(sent.value.session) ||
    !criterion ||
    !check ||
    answer.questionId !== visibleQuestion(input.session)?.questionId
  )
    return { _tag: "Answered", session: sent.value.session };
  const accepted = await deps.acceptVersion({
    sessionId: input.session.sessionId,
    stage: "discuss",
    versionNumber: sent.value.session.currentVersion,
    shownCriterion: { ...criterion, ...visibleCriterion(check) },
  });
  if (!accepted.ok)
    return { _tag: "NotAccepted", session: sent.value.session, error: accepted.error };
  const frozen = accepted.value.session;
  if (!input.mayQueue) return { _tag: "Accepted", session: frozen };
  const queued = await queueFrozen(deps, { ...input, session: frozen });
  return queued._tag === "NotFrozen" ? { _tag: "Accepted", session: frozen } : queued;
}

/** Sends one answer and nothing else: the two-step path. */
export async function answerOnly(
  deps: Pick<FactoryIdeationDeps, "submitAnswers">,
  input: {
    readonly session: FactoryIdeationSessionView;
    readonly answer: { readonly questionId: string; readonly answerText: string };
  },
): Promise<Extract<FactoryAnswerOutcome, { readonly _tag: "NotSent" | "Answered" }>> {
  const sent = await deps.submitAnswers({
    sessionId: input.session.sessionId,
    answers: [exactAnswer(input.session, input.answer)],
  });
  return sent.ok
    ? { _tag: "Answered", session: sent.value.session }
    : { _tag: "NotSent", error: sent.error };
}

/** The work item the owner's frozen brief queued, matched as the web's queue receipt is. */
export function queuedWorkItem<
  Item extends {
    readonly projectId: string;
    readonly requestId: string | null;
    readonly source: string;
    readonly trigger: string;
    readonly occurrenceKey: string;
    readonly incidentKey: string;
    readonly pmActorId?: string;
  },
>(
  items: ReadonlyArray<Item>,
  session: FactoryIdeationSessionView,
  projectId: ProjectId,
  requestId: FactoryRequestId,
): Item | undefined {
  const submission = frozenSubmission(projectId, requestId, session);
  if (submission === null) return undefined;
  return items.find(
    (item) =>
      item.projectId === projectId &&
      item.requestId === requestId &&
      item.pmActorId === session.ownerActorId &&
      item.source === "manual" &&
      item.trigger === "manual" &&
      item.occurrenceKey === MANUAL_PM_PUSH_OCCURRENCE_KEY &&
      item.incidentKey === submission.clientSubmissionId,
  );
}

/** Accepts the current version on the two-step path. */
export function acceptCurrentVersion(session: FactoryIdeationSessionView) {
  return {
    sessionId: session.sessionId,
    stage: session.stage,
    versionNumber: session.currentVersion,
  } satisfies FactoryIdeationAcceptVersionInput;
}
