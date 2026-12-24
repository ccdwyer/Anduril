import { oneStepCriterion, visibleQuestion } from "@t3tools/client-runtime/state/factory-ideation";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryIdeationSessionView } from "@t3tools/contracts/factoryIdeation";
import { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

const isIntakeError = Schema.is(FactoryIntakeError);

export type IdeationCardState =
  | { readonly kind: "none" }
  | {
      readonly kind: "answer";
      readonly question: {
        readonly questionId: string;
        readonly text: string;
        readonly recommended: string | null;
      };
      /** Answering also accepts, freezes and queues: the owner with submit access, guided change only. */
      readonly oneStep: boolean;
    }
  | { readonly kind: "accept"; readonly versionNumber: number }
  | { readonly kind: "queue" }
  | { readonly kind: "queued" }
  | { readonly kind: "waiting"; readonly for: "answer" | "accept" | "queue" | "brief" };

/** Why the last step did not finish, shown above the card's choices. */
export interface IdeationNotice {
  readonly _tag: "NotSent" | "NotAccepted" | "NotQueued";
  readonly error: unknown;
}

export function presentIdeationCard(input: {
  readonly session: FactoryIdeationSessionView | null;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  /** Who is looking and their roles in this project; null until whoami answers. */
  readonly viewer: { readonly actorId: string; readonly roles: ReadonlyArray<string> } | null;
  /** The brief's owner, allowed by the server to submit work in this project. */
  readonly mayQueue: boolean;
  /** The frozen brief's work item already exists. */
  readonly queued: boolean;
}): IdeationCardState {
  const { session, viewer } = input;
  if (session === null) return { kind: "none" };
  if (input.queued) return { kind: "queued" };
  if (session.stage === "ready_for_build")
    return input.mayQueue ? { kind: "queue" } : { kind: "waiting", for: "queue" };
  const roles = viewer?.roles ?? [];
  const guided = visibleQuestion(session);
  const open =
    guided?.status === "open"
      ? guided
      : session.questions.find((question) => question.status === "open");
  if (open) {
    if (!roles.some((role) => role === "owner" || role === "pm" || role === "developer"))
      return { kind: "waiting", for: "answer" };
    return {
      kind: "answer",
      question: { questionId: open.questionId, text: open.text, recommended: open.recommended },
      oneStep: input.mayQueue && open === guided && oneStepCriterion(session) !== undefined,
    };
  }
  if (session.currentVersion === 0) return { kind: "waiting", for: "brief" };
  const mayAccept =
    viewer?.actorId === session.ownerActorId &&
    roles.some((role) => role === "owner" || role === "pm");
  return mayAccept
    ? { kind: "accept", versionNumber: session.currentVersion }
    : { kind: "waiting", for: "accept" };
}

export function ideationNoticeText(notice: IdeationNotice, m: MessageResolver): string {
  switch (notice._tag) {
    case "NotSent":
      return m(msg("Your answer was not sent. Check the connection and try again."));
    case "NotAccepted":
      return m(msg("Your answer was saved but not frozen. Check it, then accept it."));
    case "NotQueued":
      break;
  }
  const error = notice.error;
  if (isIntakeError(error))
    switch (error.reason) {
      case "repository_required":
        return m(
          msg(
            "This project needs a repository and base branch before work can be queued. Set them up on the computer, then try again.",
          ),
        );
      case "not_permitted":
        return m(msg("This computer no longer lets you queue work for this project."));
      case "plugin_disabled":
        return m(msg("Queuing work by hand is turned off for this project on the computer."));
      case "invalid_input":
        return m(
          msg`This computer could not queue the brief as it stands: ${{ reason: error.message }}`,
        );
    }
  return m(msg("Not queued yet. Try again: the same brief cannot be queued twice."));
}

export function ideationCardText(state: IdeationCardState, m: MessageResolver): string | null {
  switch (state.kind) {
    case "none":
    case "answer":
      return null;
    case "accept":
      return m(
        msg`Version ${{ version: state.versionNumber }} of the brief is ready for you to accept.`,
      );
    case "queue":
      return m(msg("The brief is frozen. Queue it to start the build."));
    case "queued":
      return m(msg("Queued for a build."));
    case "waiting":
      switch (state.for) {
        case "answer":
          return m(msg("Waiting for the request owner to answer."));
        case "accept":
          return m(msg("Waiting for the request owner to accept the brief."));
        case "queue":
          return m(msg("The brief is frozen. Waiting for the request owner to queue it."));
        case "brief":
          return m(msg("The brief is still being written."));
      }
  }
}
