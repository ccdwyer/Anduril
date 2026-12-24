import { needsUpdate } from "@t3tools/shared/factoryInboxCount";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  acceptCurrentVersion,
  answerAndAccept,
  answerOnly,
  type FactoryAnswerOutcome,
  type FactoryQueueOutcome,
  mayQueueWork,
  queuedWorkItem,
  queueFrozen,
} from "@t3tools/client-runtime/state/factory-ideation";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryIdeationSessionView } from "@t3tools/contracts/factoryIdeation";
import type { FactoryWorkItem } from "@t3tools/contracts/factoryIntake";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { factoryIdeation, factoryIdeationDeps } from "../../state/factoryIdeation.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Card } from "../workflows/WorkflowStepCard.tsx";
import { ideationCardText, ideationNoticeText, presentIdeationCard } from "./ideationCard.ts";

interface Scope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
}

/** The request's brief on the phone: answer, accept and queue, as the web chat offers them. */
export function IdeationCard(
  props: Scope & {
    readonly viewer: ProjectPrincipal | null;
    readonly workItems: ReadonlyArray<FactoryWorkItem>;
  },
) {
  const m = useMessages();
  const sessionAtom = factoryIdeation.getSession({
    environmentId: props.environmentId,
    input: { requestId: props.requestId },
  });
  const result = useAtomValue(sessionAtom);
  const refresh = useAtomRefresh(sessionAtom);
  if (result._tag !== "Success") return null;
  const session = result.value.session;
  if (needsUpdate(session)) return <Text>{m(msg("Update required"))}</Text>;
  const body = { ...props, session, refresh };
  return props.viewer?.actorId === session.ownerActorId ? (
    <OwnerIdeationCard {...body} viewer={props.viewer} />
  ) : (
    <IdeationCardBody {...body} mayQueue={false} />
  );
}

interface BodyProps extends Scope {
  readonly session: FactoryIdeationSessionView;
  readonly viewer: ProjectPrincipal | null;
  readonly workItems: ReadonlyArray<FactoryWorkItem>;
  readonly refresh: () => void;
}

/** Only the brief's owner asks whether this computer lets them submit work. */
function OwnerIdeationCard(props: BodyProps & { readonly viewer: ProjectPrincipal }) {
  const m = useMessages();
  const roster = useAtomValue(
    factoryIdeation.listProjectMembers({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        submissionFor: SteeringAuthorId.make(props.viewer.actorId),
      },
    }),
  );
  if (roster._tag === "Success" && needsUpdate(roster.value))
    return <Text>{m(msg("Update required"))}</Text>;
  const submission = roster._tag === "Success" ? roster.value.submission : undefined;
  return (
    <IdeationCardBody
      {...props}
      mayQueue={mayQueueWork(props.session, props.viewer.actorId, props.projectId, submission)}
    />
  );
}

function IdeationCardBody(props: BodyProps & { readonly mayQueue: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  const { session } = props;
  const [typed, setTyped] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [queuedHere, setQueuedHere] = useState(false);
  const state = presentIdeationCard({
    session,
    projectId: props.projectId,
    requestId: props.requestId,
    viewer: props.viewer && {
      actorId: props.viewer.actorId,
      roles: props.viewer.rolesByProject[props.projectId] ?? [],
    },
    mayQueue: props.mayQueue,
    queued:
      queuedHere ||
      queuedWorkItem(props.workItems, session, props.projectId, props.requestId) !== undefined,
  });
  if (state.kind === "none") return null;
  const deps = factoryIdeationDeps(props.environmentId);
  const scope = { projectId: props.projectId, requestId: props.requestId, session };

  const settle = (outcome: FactoryAnswerOutcome | FactoryQueueOutcome) => {
    switch (outcome._tag) {
      case "NotSent":
      case "NotAccepted":
      case "NotQueued":
        setNotice(ideationNoticeText(outcome, m));
        break;
      case "NotFrozen":
        setNotice(m(msg("The brief is not frozen yet, so nothing was queued.")));
        break;
      case "Queued":
        setQueuedHere(true);
        setNotice(undefined);
        setTyped(undefined);
        break;
      case "Answered":
      case "Accepted":
        setNotice(undefined);
        setTyped(undefined);
        break;
    }
  };
  const run = async (step: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await step();
    } finally {
      setBusy(false);
      props.refresh();
    }
  };

  const line = ideationCardText(state, m);
  const answerText =
    state.kind === "answer" ? (typed ?? state.question.recommended ?? "").trim() : "";
  return (
    <Card
      tone={
        notice !== undefined
          ? "failed"
          : state.kind === "answer" || state.kind === "accept" || state.kind === "queue"
            ? "input"
            : undefined
      }
    >
      <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
        {m(msg("Brief"))}
      </Text>
      {line === null ? null : (
        <Text fontSize={14} color={theme.secondary}>
          {line}
        </Text>
      )}
      {notice === undefined ? null : (
        <Text fontSize={13} color={theme.warningForeground}>
          {notice}
        </Text>
      )}
      {state.kind === "answer" ? (
        <View layout={{ gap: 8, paddingTop: 4 }}>
          <Text fontSize={14} color={theme.foreground}>
            {state.question.text}
          </Text>
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
            style={{
              background: theme.inputBackground,
              borderColor: theme.inputBorder,
              cornerRadius: 12,
            }}
          >
            <TextInput
              defaultValue={typed ?? state.question.recommended ?? ""}
              placeholder={m(msg("Your answer"))}
              onTextChanged={(change) => setTyped(change.text)}
              layout={{ height: 44 }}
            />
          </View>
          {state.oneStep ? (
            <Text fontSize={12} color={theme.muted}>
              {m(msg("Sending this answer also freezes the brief and queues the build."))}
            </Text>
          ) : null}
          <Button
            label={state.oneStep ? m(msg("Accept and queue")) : m(msg("Send answer"))}
            tone="primary"
            fullWidth
            disabled={busy || answerText === ""}
            onPress={() =>
              void run(async () => {
                const answer = { questionId: state.question.questionId, answerText };
                settle(
                  state.oneStep
                    ? await answerAndAccept(deps, { ...scope, answer, mayQueue: true })
                    : await answerOnly(deps, { session, answer }),
                );
              })
            }
          />
        </View>
      ) : null}
      {state.kind === "accept" ? (
        <Button
          label={m(msg("Accept this version"))}
          tone="primary"
          fullWidth
          disabled={busy}
          onPress={() =>
            void run(async () => {
              const accepted = await deps.acceptVersion(acceptCurrentVersion(session));
              setNotice(accepted.ok ? undefined : m(msg("Not accepted yet. Try again.")));
            })
          }
        />
      ) : null}
      {state.kind === "queue" ? (
        <Button
          label={m(msg("Queue this work"))}
          tone="primary"
          fullWidth
          disabled={busy}
          onPress={() => void run(async () => settle(await queueFrozen(deps, scope)))}
        />
      ) : null}
    </Card>
  );
}
