import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type FactoryRequestId,
  type FactoryWorkItemOperation,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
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
}: {
  environmentId: EnvironmentId;
  question: Question;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canAnswer = useCanAnswer(environmentId);
  return (
    <>
      {answerDeadlineText(question, canAnswer, gt, (atMs) =>
        formatShortTimestamp(new Date(atMs).toISOString(), timestampFormat),
      )}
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
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(scopeThreadRef(environmentId, question.threadId))}
                className="text-info underline"
              >
                {answerText(gt)}
              </Link>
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
