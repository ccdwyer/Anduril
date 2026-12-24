import { needsUpdate, updateDetail } from "@t3tools/shared/factoryInboxCount";
import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import {
  FactoryDecisionUnboundError,
  type QueuedFactoryDecision,
} from "@t3tools/client-runtime/state/factory-decision-outbox";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import type { FactoryUnprovenChange } from "@t3tools/contracts/factoryIntake";
import type { SteeringDecisionAction } from "@t3tools/contracts/factorySteering";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import {
  approvalWaitsForCheck,
  itemText,
  needsDecisionNote,
  lookOnWebText,
  remoteProofText,
} from "@t3tools/shared/factoryInbox";
import { msg, t } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  factoryDecisionEnvironment,
  factoryDecisionOutbox,
  factoryDecisionOutboxAtom,
  factoryWork,
} from "../../state/factoryDecisions.ts";
import { Button } from "../../ui/Button.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useRequestMemberNames } from "../../state/factoryRequestMembers.ts";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { Card, Facts, workflowQueryError } from "../workflows/WorkflowStepCard.tsx";
import { type DecisionCardState, presentDecisionCard } from "./decisionCard.ts";
import { decisionCardText, type MemberNames } from "./decisionCardText.ts";
import { readFactoryAccess, workStatusNotice } from "./factoryAccess.ts";
import { IdeationCard } from "./IdeationCard.tsx";
import { requestStatusText } from "./FactoryInboxScreen.tsx";
import { requestStatus, requestWork } from "./inbox.ts";

const isUnbound = Schema.is(FactoryDecisionUnboundError);

function DecisionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly decision: DecisionRecordView;
  /** The Factory principal deciding here; null until whoami answers. */
  readonly actorId: string | null;
  readonly state: DecisionCardState;
  readonly releases: boolean;
  readonly names: MemberNames;
  readonly unproven: FactoryUnprovenChange | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { decision, state } = props;
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);
  const missingNote = (action: SteeringDecisionAction) =>
    rationale.trim() === "" && needsDecisionNote(decision, action);
  const decide = async (action: SteeringDecisionAction) => {
    if (busy || missingNote(action) || props.actorId === null) return;
    setBusy(true);
    try {
      await factoryDecisionOutbox.submit({
        environmentId: props.environmentId,
        actorId: props.actorId,
        decision,
        action,
        rationale: rationale.trim(),
        alternativesConsidered: [],
      });
    } catch (error) {
      void showAlert(
        m(msg("Could not save your decision")),
        isUnbound(error)
          ? m(msg("This device is still connecting to this computer. Try again in a moment."))
          : String(error),
      );
    } finally {
      setBusy(false);
    }
  };
  const line = decisionCardText(state, props.names, m);
  const facts = [
    ...(decision.build === null ? [] : [{ label: m(msg("Build")), value: decision.build }]),
    ...(decision.headRevision === null
      ? []
      : [{ label: m(msg("Commit")), value: decision.headRevision.slice(0, 7) }]),
  ];
  const offersApproval =
    state.kind === "decide" ? state.actions.includes("approve") : state.kind === "waiting";
  return (
    <Card
      tone={state.kind === "decide" ? "input" : state.kind === "refused" ? "failed" : undefined}
    >
      <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
        {decision.title}
      </Text>
      <Facts facts={facts} />
      {line === null ? null : (
        <Text fontSize={14} color={theme.secondary}>
          {line}
        </Text>
      )}
      {offersApproval ? (
        <Text fontSize={12} color={theme.muted}>
          {props.releases
            ? m(msg("Approving this card lets the build ship."))
            : m(msg("Approving this card does not ship the build."))}
        </Text>
      ) : null}
      {state.kind === "refused" || (state.kind === "decided" && state.notThisDevice) ? (
        <Button
          tone="text"
          label={m(msg("Dismiss"))}
          onPress={() =>
            void factoryDecisionOutbox.dismiss(props.environmentId, decision.decisionId)
          }
        />
      ) : null}
      {state.kind === "decide" ? (
        <View layout={{ gap: 8, paddingTop: 4 }}>
          {state.looksOnWeb ? (
            <Text fontSize={14} color={theme.foreground}>
              {lookOnWebText(props.unproven, t)}
            </Text>
          ) : null}
          {state.notice === undefined ? null : (
            <Text fontSize={13} color={theme.warningForeground}>
              {state.notice._tag === "NeedsReview"
                ? m(
                    msg`Your last decision did not count: ${{ reason: state.notice.message }} Look again before deciding.`,
                  )
                : state.notice.message}
            </Text>
          )}
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
            style={{
              background: theme.inputBackground,
              borderColor: theme.inputBorder,
              cornerRadius: 12,
            }}
          >
            <TextInput
              defaultValue={rationale}
              placeholder={
                state.actions.includes("approve") && !needsDecisionNote(decision, "approve")
                  ? m(msg("Your note (optional if you approve)"))
                  : m(msg("Why, in a sentence. It is recorded with your decision."))
              }
              onTextChanged={(change) => setRationale(change.text)}
              layout={{ height: 44 }}
            />
          </View>
          {state.actions.map((action, index) => (
            <Button
              key={action}
              label={action === "approve" ? m(msg("Approve")) : m(msg("Request changes"))}
              tone={index === 0 ? "primary" : "secondary"}
              fullWidth
              disabled={busy || missingNote(action)}
              onPress={() => void decide(action)}
            />
          ))}
        </View>
      ) : null}
    </Card>
  );
}

function CenteredMessage(props: {
  readonly title: string;
  readonly detail: string;
  readonly retry?: { label: string; onPress: () => void };
}) {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingTop: 24,
        paddingBottom: 24,
        paddingLeft: insets.left + 24,
        paddingRight: insets.right + 24,
      }}
    >
      <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
        {props.title}
      </Text>
      <Text fontSize={14} color={theme.muted} textAlign="center">
        {props.detail}
      </Text>
      {props.retry && <Button {...props.retry} />}
    </View>
  );
}

const queuedFor = (
  outbox: ReadonlyArray<QueuedFactoryDecision>,
  environmentId: EnvironmentId,
  decision: DecisionRecordView,
) =>
  outbox.find(
    (entry) => entry.environmentId === environmentId && entry.decisionId === decision.decisionId,
  );

/** One Factory request on the phone: its decision cards, who owns each, and the PM's choices. */
export function FactoryRequestScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, projectId, requestId, title } = useRoute()
    .params as DetailRoutes["FactoryRequest"];
  const whoami = useAtomValue(factoryWork.whoami({ environmentId, input: {} }));
  const decisionsResult = useAtomValue(
    factoryDecisionEnvironment.listForRequest({ environmentId, input: { requestId } }),
  );
  const work = factoryWork.listWorkItems({
    environmentId,
    input: { projectId, requestId, includeOperations: true },
  });
  const workResult = useAtomValue(work);
  const refreshWork = useAtomRefresh(work);
  const outbox = useAtomValue(factoryDecisionOutboxAtom);
  const names = useRequestMemberNames(
    environmentId,
    projectId,
    requestId,
    AsyncResult.getOrElse(whoami, () => null)?.principal.actorId ?? null,
  );
  const access = readFactoryAccess([whoami, decisionsResult, workResult]);
  const background = { background: theme.screen };

  if (access.kind === "denied") {
    return (
      <View layout={{ flex: 1 }} style={background}>
        <CenteredMessage
          title={m(msg("You no longer have access to this work"))}
          detail={access.message || m(msg("This computer refused this device's Factory access."))}
        />
      </View>
    );
  }
  const notice = workStatusNotice(workResult, m, refreshWork);
  if (notice)
    return (
      <View layout={{ flex: 1 }} style={background}>
        <CenteredMessage
          {...notice}
          detail={
            workResult._tag === "Failure"
              ? workflowQueryError(workResult.cause, m)
              : m(msg("One moment."))
          }
        />
      </View>
    );
  if (decisionsResult._tag !== "Success") {
    return (
      <View layout={{ flex: 1 }} style={background}>
        <CenteredMessage
          title={
            decisionsResult._tag === "Failure"
              ? m(msg("Could not load this request"))
              : m(msg("Loading the request…"))
          }
          detail={
            decisionsResult._tag === "Failure"
              ? workflowQueryError(decisionsResult.cause, m)
              : m(msg("One moment."))
          }
        />
      </View>
    );
  }
  const listed = AsyncResult.getOrElse(workResult, () => null);
  const { operation, update: workUpdate } = requestWork(listed, requestId);
  const item = listed?.workItems.find((candidate) => candidate.requestId === requestId);
  const details = item && itemText(item);
  const update =
    workUpdate ||
    needsUpdate(decisionsResult.value) ||
    (access.kind === "member" && needsUpdate(access.principal));
  const location = !update && remoteProofText(operation, t);
  const settled = !update && operation?.intake === "settled";
  const viewer =
    !update && workResult._tag === "Success" && access.kind === "member" ? access.principal : null;
  const decisions = decisionsResult.value.decisions
    .filter((decision) => !approvalWaitsForCheck(operation?.checkPause !== undefined, decision))
    .toSorted((left, right) => right.openedAtMs - left.openedAtMs);
  return (
    <ScrollPage
      gap={12}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={16}
      background={theme.screen}
    >
      <View key="header" layout={{ gap: 4, paddingLeft: 4, paddingRight: 4 }}>
        <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
          {title}
        </Text>
        {details ? <Text color={theme.muted}>{details}</Text> : null}
        {update ? (
          <Text color={theme.muted}>
            {[m(msg("Update required")), updateDetail(operation)].filter(Boolean).join(" · ")}
          </Text>
        ) : operation === undefined ? null : (
          <Text fontSize={14} color={theme.muted}>
            {requestStatusText(requestStatus(operation), m)}
            {location ? "\n" + location : ""}
          </Text>
        )}
      </View>
      {!update && (
        <IdeationCard
          key="brief"
          environmentId={environmentId}
          projectId={projectId}
          requestId={requestId}
          viewer={viewer}
          workItems={AsyncResult.getOrElse(workResult, () => null)?.workItems ?? []}
        />
      )}
      {decisions.length === 0 ? (
        update ? null : (
          <Text key="empty" fontSize={14} color={theme.muted}>
            {m(msg("Nothing on this request waits for a decision."))}
          </Text>
        )
      ) : (
        decisions.map((decision) => {
          const view = presentDecisionCard({
            decision,
            viewer,
            settled,
            queued: queuedFor(outbox, environmentId, decision),
            needsLook:
              !!operation?.unprovenChange ||
              (!!operation?.personLook && !operation.personLook.judgedBy),
          });
          return (
            <DecisionCard
              key={decision.decisionId}
              environmentId={environmentId}
              decision={decision}
              actorId={viewer?.actorId ?? null}
              state={view.state}
              releases={view.releases}
              names={names}
              unproven={operation?.unprovenChange}
            />
          );
        })
      )}
      <Button
        key="chat"
        tone="text"
        label={m(msg("Open the request chat"))}
        onPress={() =>
          navigation.push("Thread", {
            environmentId,
            threadId: ThreadId.make(requestId),
            title,
            subtitle: "",
          })
        }
      />
    </ScrollPage>
  );
}
