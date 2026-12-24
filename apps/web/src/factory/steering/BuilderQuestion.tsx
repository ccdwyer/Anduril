import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { answerDeadlineText, answerText, questionLapsedText } from "@t3tools/shared/factoryInbox";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatShortTimestamp } from "../../timestampFormat";
import { factoryLocation } from "../workspace/factoryLocation";

type Question = NonNullable<FactoryWorkItemOperation["question"]>;

const useCanAnswer = (environmentId: EnvironmentId) =>
  useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

/** Opens the builder's chat, where the question and its choices are. Only for people who may answer. */
export function AnswerButton({
  environmentId,
  question,
  size,
  onOpen,
}: {
  environmentId: EnvironmentId;
  question: Question;
  size: "sm" | "compact";
  onOpen?: () => void;
}) {
  const gt = useGT();
  if (!useCanAnswer(environmentId)) return null;
  return (
    <Button
      size={size}
      onClick={onOpen}
      render={
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(environmentId, question.threadId))}
        />
      }
    >
      {answerText(gt)}
    </Button>
  );
}

/** Working time stops while the question is open, but the wait for an answer has its own limit. */
export function AnswerDeadline({
  environmentId,
  question,
  ahead,
}: {
  environmentId: EnvironmentId;
  question: Question;
  /** The asking build's title, on a request that waits for it. */
  ahead?: string;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canAnswer = useCanAnswer(environmentId);
  return (
    <>
      {answerDeadlineText(
        question,
        canAnswer,
        gt,
        (atMs) => formatShortTimestamp(new Date(atMs).toISOString(), timestampFormat),
        ahead,
      )}
    </>
  );
}

function AnswerLink({
  environmentId,
  question,
}: {
  environmentId: EnvironmentId;
  question: Question;
}) {
  const gt = useGT();
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(environmentId, question.threadId))}
      className="text-info underline"
    >
      {answerText(gt)}
    </Link>
  );
}

/** After the sentence of a request that waits behind a build whose builder asked a question. */
export function AnswerAhead({
  environmentId,
  wait,
}: {
  environmentId: EnvironmentId;
  wait: FactoryWorkItemOperation["queueWait"];
}) {
  const canAnswer = useCanAnswer(environmentId);
  if (!canAnswer || !wait || !("building" in wait) || !wait.question) return null;
  return (
    <>
      {" "}
      <AnswerDeadline
        environmentId={environmentId}
        question={wait.question}
        ahead={wait.building}
      />{" "}
      <AnswerLink environmentId={environmentId} question={wait.question} />
    </>
  );
}

/** The chat strip while the builder waits; its own chat shows the question right below. */
export function BuilderQuestionStatus({
  environmentId,
  question,
  viewedThreadId,
}: {
  environmentId: EnvironmentId;
  question: Question;
  viewedThreadId: ThreadId;
}) {
  const gt = useGT();
  const canAnswer = useCanAnswer(environmentId);
  return (
    <span role="status" className="wrap-anywhere">
      <span className="font-medium">{gt`The builder has a question`}</span>
      {canAnswer && (
        <>
          {" · "}
          {viewedThreadId !== question.threadId && (
            <>
              <AnswerLink environmentId={environmentId} question={question} />
              {" · "}
            </>
          )}
          <AnswerDeadline environmentId={environmentId} question={question} />
        </>
      )}
    </span>
  );
}

/** Stays in the builder's chat after its turn ended, so a late answer never looks delivered. */
export function LapsedQuestionNotice({
  environmentId,
  projectId,
  requestId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
}) {
  const gt = useGT();
  return (
    <p
      role="status"
      data-testid="factory-question-lapsed"
      className="mb-2 rounded-md border border-warning/32 bg-warning-surface px-3 py-2 text-xs text-warning-foreground wrap-anywhere"
    >
      {questionLapsedText(gt)}{" "}
      <Link
        {...factoryLocation(environmentId, projectId, "board", requestId)}
        className="underline"
      >{gt`Factory board`}</Link>
    </p>
  );
}
