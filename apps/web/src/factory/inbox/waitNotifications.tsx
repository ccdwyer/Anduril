import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { isBuilderThread } from "@t3tools/client-runtime/state/thread-requests";
import type { AnyRouter } from "@tanstack/react-router";
import {
  AuthOrchestrationOperateScope,
  FACTORY_ROLES_WS_METHODS,
  QUESTION_REMINDER_MIN_LEFT_MS,
  type EnvironmentId,
  type ProjectPrincipal,
  type ThreadId,
} from "@t3tools/contracts";
import { inboxRows, type Row } from "@t3tools/shared/factoryInbox";
import { personalWait } from "@t3tools/shared/factoryInboxCount";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { getMessages, msg } from "gt-react";
import { CircleAlertIcon, MessageCircleQuestionIcon, ShieldQuestionIcon } from "lucide-react";

import { toastManager } from "../../components/ui/toast";
import { connectionAtomRuntime } from "../../connection/runtime";
import { getClientSettings, subscribeClientSettings } from "../../hooks/useSettings";
import { environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScopeDenied } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatShortTimestamp } from "../../timestampFormat";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  threadNotificationTag,
} from "../../threadNotifications";
import { factoryLocation, isFactoryRoot, REVIEW_BUILD_HASH } from "../workspace/factoryLocation";
import { inboxQuery } from "./InboxBadge";
import { factoryInboxEnvironment } from "./inboxRpc";

/**
 * Who this person is here. The app stays open for days, also where nobody uses Factory, so this
 * asks once for each connection and again when a build starts or goes, never on a timer.
 */
const identityQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:factory:wait-notifications-identity",
  tag: FACTORY_ROLES_WS_METHODS.whoami,
  refreshTrigger: ({ environmentId }) =>
    Atom.make(
      (get) =>
        get(environmentThreadShells.environmentThreadRefsAtom(environmentId)).filter((ref) =>
          isBuilderThread(ref.threadId),
        ).length,
    ),
});

const requestOf = ({ item, operation }: Row) => operation?.requestId ?? item.requestId ?? undefined;

/** The approval or the check this row waits for. Its key lasts as long as that one wait. */
function waitOf(environmentId: EnvironmentId, { item, operation, needsYou }: Row) {
  if (needsYou.kind === "approval")
    return {
      kind: "approval" as const,
      key: `${environmentId}:${item.workItemId}:approval:${operation?.approvalOpenedAtMs ?? needsYou.sinceMs}`,
      sinceMs: operation?.approvalOpenedAtMs ?? needsYou.sinceMs,
    };
  const pause = operation?.checkPause;
  return pause?.waiting
    ? {
        kind: "check" as const,
        key: `${environmentId}:${pause.runId}:${pause.nodeId}`,
        // Another kind of row is dated by a wait that began before this one.
        sinceMs: needsYou.kind === "status" ? needsYou.sinceMs : null,
      }
    : null;
}

/** The builder's question on this row. Its key lasts until the question closes. */
function questionOf(environmentId: EnvironmentId, { operation }: Row) {
  const question = operation?.question;
  return question
    ? { ...question, key: `${environmentId}:${question.threadId}:question:${question.askedAtMs}` }
    : null;
}

/**
 * Tells the person once when a build waits for their approval, when a check couldn't run, or when
 * little time is left to answer a builder's question.
 */
export function startWaitNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const watched = new Map<EnvironmentId, () => void>();
  /** Every wait each person has seen here, so one that comes back into the list stays quiet. */
  const seenBy = new Map<
    string,
    { keys: Set<string>; held: Set<string>; armed: Set<string>; fromMs?: number | undefined }
  >();
  /** Reads the list again when the next reminder is due, so an answered question stays quiet. */
  const reminders = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();
  /** Closes what is on screen for a wait. */
  const shown = new Map<string, () => void>();

  const close = (ended: (key: string) => boolean) => {
    for (const [key, closeShown] of shown) {
      if (!ended(key)) continue;
      closeShown();
      shown.delete(key);
    }
  };

  const present = async (
    environmentId: EnvironmentId,
    row: Row,
    { kind, key }: { kind: "approval" | "check" | "question"; key: string },
  ) => {
    const { item } = row;
    const question = kind === "question" ? row.operation?.question : undefined;
    const m = await getMessages();
    // The wait can end while the messages load.
    if (!shown.has(key)) return;
    const {
      notificationMode: mode,
      inAppNotificationsEnabled,
      timestampFormat,
    } = getClientSettings();
    if (hasNotificationSound(mode))
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    const time =
      question?.answerByMs === undefined
        ? ""
        : formatShortTimestamp(new Date(question.answerByMs).toISOString(), timestampFormat);
    const title =
      kind === "approval"
        ? m(msg("Ready to approve"))
        : kind === "check"
          ? m(msg("A check couldn’t run"))
          : m(msg`The builder’s question closes at ${{ time }}`);
    const consequence =
      kind === "question"
        ? m(
            msg(
              "After that, the build stops if it still waits for the answer. Starting it again costs another turn.",
            ),
          )
        : null;
    const requestId = requestOf(row);
    const open = () => {
      if (question) {
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, question.threadId)),
        });
        return;
      }
      const chat = requestId && scopeThreadRef(environmentId, requestId);
      const thread = chat ? registry.get(environmentThreadShells.threadShellAtom(chat)) : null;
      // An approval is given in the request's chat. The board has the button to run a check again.
      void router.navigate(
        kind === "approval" &&
          chat &&
          isFactoryRoot(thread, environmentId, item.projectId, requestId)
          ? {
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(chat),
              hash: REVIEW_BUILD_HASH,
            }
          : factoryLocation(environmentId, item.projectId, "board", requestId),
      );
    };
    if (document.visibilityState === "visible" && document.hasFocus()) {
      const { threadId } = (router.state.matches.at(-1)?.params ?? {}) as { threadId?: string };
      const reading =
        (question !== undefined && threadId === question.threadId) ||
        (requestId !== undefined &&
          (threadId === requestId || router.state.location.search.request === requestId));
      if (!inAppNotificationsEnabled || reading) return;
      const Icon =
        kind === "approval"
          ? ShieldQuestionIcon
          : kind === "check"
            ? CircleAlertIcon
            : MessageCircleQuestionIcon;
      const toastId = toastManager.add({
        type: "warning",
        title,
        description: consequence ? (
          <>
            {item.redactedSummary}
            <br />
            {consequence}
          </>
        ) : (
          item.redactedSummary
        ),
        // The last chance to answer stays until the person closes it or the question ends.
        ...(question && { timeout: 0 }),
        data: {
          hideCopyButton: true,
          leadingIcon: <Icon aria-hidden className="size-4 text-warning-foreground" />,
        },
        actionProps: {
          children:
            kind === "approval"
              ? m(msg("Review build"))
              : kind === "check"
                ? m(msg("Open board"))
                : m(msg({ context: "verb, opens the builder's question to answer it" })`Answer`),
          onClick: () => {
            toastManager.close(toastId);
            open();
          },
        },
      });
      shown.set(key, () => toastManager.close(toastId));
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(title, {
        body: consequence ? `${item.redactedSummary}\n${consequence}` : item.redactedSummary,
        tag: threadNotificationTag(environmentId, key as ThreadId),
        silent: true,
      });
      shown.set(key, () => notification.close());
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        open();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observe = (
    environmentId: EnvironmentId,
    rows: readonly Row[],
    me: ProjectPrincipal,
    isHidden: (row: Row) => boolean,
    startedAtMs: number | undefined,
    { timestamp: readAtMs, waiting: reading }: { timestamp: number; waiting: boolean },
  ) => {
    const isMine = (row: Row) =>
      // The rule behind "Waiting on you": an operator could act for anyone, but isn't asked to.
      personalWait(row.needsYou, { ...me, globalOperator: false }, row.item.projectId);
    const waits = rows.flatMap((row) => {
      const wait = waitOf(environmentId, row);
      return wait && isMine(row) ? [{ row, wait, hidden: isHidden(row) }] : [];
    });
    const questions = rows.flatMap((row) => {
      const question = questionOf(environmentId, row);
      return question && isMine(row) ? [{ row, question, hidden: isHidden(row) }] : [];
    });
    const open = new Set([
      ...waits.flatMap(({ wait, hidden }) => (hidden ? [] : [wait.key])),
      ...questions.flatMap(({ question, hidden }) => (hidden ? [] : [question.key])),
    ]);
    close((key) => key.startsWith(`${environmentId}:`) && !open.has(key));
    const person = `${environmentId}:${me.actorId}`;
    const first = !seenBy.has(person);
    const seen = seenBy.get(person) ?? { keys: new Set(), held: new Set(), armed: new Set() };
    seenBy.set(person, seen);
    seen.fromMs ??= startedAtMs;
    for (const { row, wait, hidden } of waits) {
      if (seen.keys.has(wait.key)) continue;
      // Quiet hours only delay it, so it still counts as new when they end.
      if (row.needsYou.heldUntilMs !== undefined) {
        seen.held.add(wait.key);
        continue;
      }
      seen.keys.add(wait.key);
      // What waited before the app opened is in the list and its count. The list holds one page, so
      // an old wait can also reach it later.
      const old =
        first || (seen.fromMs !== undefined && wait.sinceMs !== null && wait.sinceMs < seen.fromMs);
      if (hidden || (old && !seen.held.has(wait.key))) continue;
      shown.set(wait.key, () => {});
      void present(environmentId, row, wait);
    }

    clearTimeout(reminders.get(environmentId));
    reminders.delete(environmentId);
    let nextMs = Infinity;
    const now = Date.now();
    for (const { row, question, hidden } of questions) {
      const { key, answerByMs, remindAtMs } = question;
      if (seen.keys.has(key) || answerByMs === undefined || remindAtMs === undefined) continue;
      if (now < remindAtMs) {
        seen.armed.add(key);
        nextMs = Math.min(nextMs, remindAtMs);
        continue;
      }
      // Opened after the reminder was due: the question is in the list and its count.
      if (!seen.armed.has(key)) continue;
      if (readAtMs < remindAtMs) {
        nextMs = now;
        continue;
      }
      seen.keys.add(key);
      if (
        hidden ||
        row.needsYou.heldUntilMs !== undefined ||
        answerByMs - now < QUESTION_REMINDER_MIN_LEFT_MS ||
        readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope)
      )
        continue;
      shown.set(key, () => {});
      void present(environmentId, row, { kind: "question", key });
    }
    // A read under way ends in another look.
    if (nextMs === Infinity || reading) return;
    reminders.set(
      environmentId,
      setTimeout(() => registry.refresh(inboxQuery(environmentId, me.actorId)), nextMs - now),
    );
  };

  const watch = (environmentId: EnvironmentId) => {
    const waits = Atom.make((get) => {
      // Absent on servers without Factory's calls.
      const config = get(serverEnvironment.configValueAtom(environmentId));
      if (config?.environment.minimumFactoryClientVersion === undefined) return null;
      const identity = get(identityQuery({ environmentId, input: {} }));
      const principal = AsyncResult.getOrElse(identity, () => null)?.principal;
      if (
        !principal ||
        !(
          principal.globalOperator ||
          Object.values(principal.rolesByProject).some((roles) => roles.length > 0)
        )
      )
        return null;
      const hiddenKeys = get(environmentThreadShells.hiddenThreadKeysAtom);
      // While chats are hidden by tag, a request whose chat isn't known here can't be judged.
      const known = get(environmentThreadShells.anyEnvironmentHidingAtom)
        ? new Set(get(environmentThreadShells.threadRefsAtom).map(threadKey))
        : null;
      const isHidden = (row: Row) => {
        const threadId = requestOf(row);
        const key = threadId && threadKey({ environmentId, threadId });
        return key ? hiddenKeys.has(key) || known?.has(key) === false : known !== null;
      };
      const tick = AsyncResult.getOrElse(
        get(factoryInboxEnvironment.changes({ environmentId, input: {} })),
        () => null,
      );
      return {
        principal,
        isHidden,
        // Only the message that starts the stream comes without changes.
        startedAtMs: tick?.changes ? undefined : tick?.serverNow,
        list: get(inboxQuery(environmentId, principal.actorId)),
      };
    });
    return registry.subscribe(
      waits,
      (value) => {
        if (value && AsyncResult.isSuccess(value.list))
          observe(
            environmentId,
            inboxRows(value.list.value),
            value.principal,
            value.isHidden,
            value.startedAtMs,
            value.list,
          );
      },
      { immediate: true },
    );
  };
  const unwatch = (environmentId: EnvironmentId) => {
    watched.get(environmentId)?.();
    watched.delete(environmentId);
    clearTimeout(reminders.get(environmentId));
    reminders.delete(environmentId);
  };

  const sync = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    const connected = new Set(
      enabled ? registry.get(environmentSummaries.connectedEnvironmentIdsAtom) : [],
    );
    for (const environmentId of watched.keys())
      if (!connected.has(environmentId)) unwatch(environmentId);
    for (const environmentId of connected)
      if (!watched.has(environmentId)) watched.set(environmentId, watch(environmentId));
    if (!enabled) {
      close(() => true);
      seenBy.clear();
    }
  };
  const stops = [
    subscribeClientSettings(sync),
    registry.subscribe(environmentSummaries.connectedEnvironmentIdsAtom, sync),
  ];
  sync();

  return () => {
    for (const stop of stops) stop();
    for (const environmentId of watched.keys()) unwatch(environmentId);
    close(() => true);
  };
}
