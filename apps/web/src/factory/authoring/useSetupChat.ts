import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import { CommandId, ThreadId, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useGT, useMessages } from "gt-react";
import { RegistryContext } from "@effect/atom-react";
import { useContext, useRef, useState } from "react";
import { useMemberSettings } from "../org/memberSettings";
import { newMessageId, newThreadId, randomUUID } from "../../lib/utils";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import {
  useProject,
  useQuietThreadShell,
  useServerConfigs,
  useThreadError,
  useThreadStatus,
  useThreadVisibleTurnItems,
} from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironmentProviders } from "../../state/environments";
import { environmentThreadStateAtom, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

const PREFIX = "factory-setup-";

export function useSetupChat(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId | null,
) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const project = useProject(scopeProjectRef(environmentId, projectId));
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const settings = useServerConfigs().get(environmentId);
  const { data: member, refresh: refreshMember } = useMemberSettings(
    environmentId,
    projectId,
    threadId === null && connected,
  );
  const preferred = member?.personal ?? member?.shared ?? member?.organization;
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const [openedAt] = useState(Date.now);
  const entries = settings
    ? providerInstanceEntriesFor(providers, settings.settings, projectId)
    : [];
  const configured =
    settings && project
      ? resolveProjectSettings(settings.settings, projectId, project).settings.defaultModelSelection
      : null;
  // Device-wide sticky selections may belong to a different signed-in person.
  const initial =
    preferred ??
    (settings
      ? resolveNewThreadModelSelection({
          defaultSelection:
            configured ??
            resolveProjectDefaultProviderModelSelection(providers, settings.settings, projectId),
          fallbackSelection: settings.settings.fallbackModelSelection ?? null,
          providers,
          settings: settings.settings,
          projectId,
          now: openedAt,
        }).selection
      : null);

  // Only fetch transcript data after the project's shell confirms this is our setup thread.
  const ref = threadId?.startsWith(PREFIX) ? scopeThreadRef(environmentId, threadId) : null;
  const shell = useQuietThreadShell(ref);
  const matches =
    ref !== null &&
    shell?.id === threadId &&
    shell.environmentId === environmentId &&
    shell.projectId === projectId;
  const safeMode =
    matches &&
    !shell.archivedAt &&
    shell.interactionMode === "plan" &&
    shell.runtimeMode === "approval-required" &&
    shell.worktreePath === null;
  const detail = safeMode ? ref : null;
  const status = useThreadStatus(detail);
  const syncError = useThreadError(detail);
  const items = useThreadVisibleTurnItems(detail);
  const messages: Array<{
    id: string;
    messageId?: string;
    role: "user" | "assistant" | "external";
    text: string;
  }> = [];
  let currentReplyId: string | null = null;
  let awaitingRunStatus = false;
  if (safeMode && status !== "deleted") {
    const run = shell.latestRun;
    let answeredByUser = false;
    let sawShellRun = false;
    for (const { sourceThreadId, item } of items) {
      if (sourceThreadId !== threadId) continue;
      if (run && item.runId === run.runId) sawShellRun = true;
      if (item.type === "user_message") {
        const human =
          item.createdBy === "user" &&
          !item.senderThreadId &&
          !item.linkedSender &&
          !item.scheduledTaskId &&
          !item.idleCompaction;
        messages.push({
          id: item.id,
          messageId: item.messageId,
          role: human ? "user" : "external",
          text: item.text,
        });
        // The transcript and shell arrive independently. Only infer ordering
        // when the prior shell run is actually present in this transcript.
        awaitingRunStatus =
          human && !!item.runId && (!run || (sawShellRun && item.runId !== run.runId));
        answeredByUser = human && item.runId === run?.runId;
        currentReplyId = null;
      } else if (item.type === "assistant_message" || item.type === "proposed_plan") {
        const text = item.type === "assistant_message" ? item.text : item.markdown;
        messages.push({ id: item.id, role: "assistant", text });
        // A later correction, partial answer or interrupted run must retire older recommendations.
        currentReplyId =
          answeredByUser &&
          run?.status === "completed" &&
          item.runId === run.runId &&
          item.status === "completed" &&
          !item.streaming &&
          (item.type === "proposed_plan" ||
            (!item.delivery && (!item.phase || item.phase === "final_answer")))
            ? item.id
            : null;
      }
    }
  }

  const model = matches ? shell.modelSelection : initial;
  const provider = entries.find((e) => e.instanceId === model?.instanceId);
  const agentLabel =
    model && provider ? provider.displayName + " · " + model.model : gt`Default agent`;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  // Keep same-tick duplicate protection even when another conversation is also sending.
  const scope = JSON.stringify([environmentId, projectId, threadId]);
  const pending = useRef(new Set<string>());
  const unconfirmed = useRef(new Map<string, Parameters<typeof startTurn>[0]>());
  const [sending, setSending] = useState<ReadonlySet<string>>(() => new Set());
  const issue =
    !project ||
    project.environmentId !== environmentId ||
    project.id !== projectId ||
    !project.workspaceRoot
      ? gt`Open a repository project to start setup.`
      : !connected
        ? gt`Reconnect to the project environment to continue.`
        : !threadId && member === undefined
          ? gt`Checking your setup agent…`
          : !threadId && !member
            ? gt`Could not verify your setup agent.`
            : !threadId && preferred && !provider?.models.some((m) => m.slug === preferred.model)
              ? {
                  message: gt`Your selected model is unavailable. Update My setup agent and usage.`,
                  settings: "member" as const,
                }
              : threadId && (!matches || shell.archivedAt || status === "deleted")
                ? gt`This setup conversation is unavailable for this project.`
                : matches && !safeMode
                  ? gt`The setup conversation changed mode or workspace. Start a new setup conversation.`
                  : !model || !provider?.enabled || !provider.isAvailable
                    ? {
                        message: gt`The project agent is unavailable. Check provider settings.`,
                        settings: "providers" as const,
                      }
                    : matches && (shell.hasPendingApprovals || shell.hasPendingUserInput)
                      ? gt`Open the conversation in chat to answer the pending request.`
                      : syncError && threadErrorText(syncError, m);
  const unavailable = typeof issue === "string" ? issue : issue?.message;
  const busy =
    sending.has(scope) ||
    (matches &&
      !unavailable &&
      (awaitingRunStatus ||
        status !== "live" ||
        threadRuntimeIsActive(shell.runtime) ||
        ["preparing", "queued", "starting", "running", "waiting"].includes(
          shell.latestRun?.status ?? "",
        )));
  const incomplete =
    matches && ["failed", "interrupted", "cancelled"].includes(shell.latestRun?.status ?? "");
  const error =
    unavailable ??
    (matches ? shell.runtime?.lastError : null) ??
    (incomplete ? gt`The last turn did not finish. Send a reply to try again.` : null);

  const submit = async (prompt: string, create: boolean) => {
    if (create !== (threadId === null) || unavailable || !model || (!create && !matches))
      throw new Error(unavailable ?? gt`Start a new setup conversation.`);
    if (pending.current.has(scope) || busy) throw new Error(gt`Wait for the agent to finish.`);
    if (!prompt.trim()) throw new Error(gt`Enter a message.`);
    // A connection can stop retrying after the server accepted a paid turn.
    let command = unconfirmed.current.get(scope);
    if (
      command?.input.message.text !== prompt ||
      !command.input.modelSelection ||
      !modelSelectionsEqual(command.input.modelSelection, model)
    ) {
      const id = threadId ?? ThreadId.make(PREFIX + newThreadId());
      const messageId = newMessageId();
      const createdAt = new Date().toISOString();
      const options = {
        runtimeMode: "approval-required",
        interactionMode: "plan",
        modelSelection: model,
        createdAt,
      } as const;
      command = {
        environmentId,
        input: {
          ...options,
          commandId: CommandId.make(randomUUID()),
          threadId: id,
          message: { messageId, role: "user", text: prompt, attachments: [] },
          dispatchMode: "start",
          resendUntilAnswered: true,
          ...(create
            ? {
                bootstrap: {
                  createThread: {
                    ...options,
                    projectId,
                    title: gt`Design repository workflows`,
                    branch: null,
                    worktreePath: null,
                  },
                },
              }
            : {}),
        },
      };
      unconfirmed.current.set(scope, command);
    }
    pending.current.add(scope);
    setSending(new Set(pending.current));
    try {
      const result = await startTurn(command);
      if (result._tag === "Failure")
        throw new Error(
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not send the setup message.`,
        );
      unconfirmed.current.delete(scope);
      return { threadId: command.input.threadId, messageId: command.input.message.messageId };
    } finally {
      pending.current.delete(scope);
      setSending(new Set(pending.current));
    }
  };
  return {
    agentLabel,
    canSend: !unavailable,
    canOpen: matches,
    settings: typeof issue === "string" ? undefined : issue?.settings,
    retryLookup: !threadId && connected && member === null ? refreshMember : undefined,
    messages,
    currentReplyId,
    busy,
    error,
    start: (prompt: string) => submit(prompt, true),
    send: (prompt: string) => submit(prompt, false),
    refresh: () => {
      if (connected && detail && status !== "deleted")
        registry.refresh(environmentThreadStateAtom(detail.environmentId, detail.threadId));
    },
  };
}
