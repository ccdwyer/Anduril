import { StackActions, useNavigation } from "@react-navigation/native";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import { answerDeadlineText, answerText, questionLapsedText } from "@t3tools/shared/factoryInbox";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { useEnvironmentScope } from "../../state/session";
import { useOpenFactory } from "./useOpenFactory";

const formatTime = (atMs: number) =>
  new Date(atMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The deadline and the way to the question in the builder's chat. Only for people who may answer. */
export function AnswerQuestion({
  environmentId,
  question,
}: {
  environmentId: EnvironmentId;
  question: NonNullable<FactoryWorkItemOperation["question"]>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const canAnswer = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const deadline = answerDeadlineText(question, canAnswer, gt, formatTime);
  if (deadline === null) return null;
  return (
    <>
      <Text className="text-warning-foreground">{deadline}</Text>
      <Button
        label={answerText(gt)}
        tone="primary"
        onPress={() =>
          navigation.dispatch(
            StackActions.push("Thread", { environmentId, threadId: question.threadId }),
          )
        }
      />
    </>
  );
}

/** Stands where the message box was, so a late answer never looks delivered. */
export function LapsedQuestionNotice({
  environmentId,
  projectId,
  requestId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  /** The builder's root thread carries the request's ID. */
  requestId: ThreadId;
}) {
  const gt = useGT();
  const openFactory = useOpenFactory(environmentId);
  return (
    <View className="gap-3">
      <Notice message={questionLapsedText(gt)} />
      <Button
        label={gt`Factory board`}
        disabled={openFactory === null}
        onPress={() => void openFactory?.(projectId, "board", FactoryRequestId.make(requestId))}
      />
    </View>
  );
}
