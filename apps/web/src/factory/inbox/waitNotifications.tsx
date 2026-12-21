import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { isBuilderThread } from "@t3tools/client-runtime/state/thread-requests";
import type { AnyRouter } from "@tanstack/react-router";
import {
  FACTORY_ROLES_WS_METHODS,
  type EnvironmentId,
  type ProjectPrincipal,
  type ThreadId,
} from "@t3tools/contracts";
import { inboxRows, type Row } from "@t3tools/shared/factoryInbox";
import { personalWait } from "@t3tools/shared/factoryInboxCount";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { getMessages, msg } from "gt-react";
import { CircleAlertIcon, ShieldQuestionIcon } from "lucide-react";

import { toastManager } from "../../components/ui/toast";
import { connectionAtomRuntime } from "../../connection/runtime";
import { getClientSettings, subscribeClientSettings } from "../../hooks/useSettings";
import { environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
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

/** Tells the person once when a build waits for their approval, or when a check couldn't run. */
export function startWaitNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const watched = new Map<EnvironmentId, () => void>();
  /** Every wait each person has seen here, so one that comes back into the list stays quiet. */
  const seenBy = new Map<
    string,
    { keys: Set<string>; held: Set<string>; fromMs?: number | undefined }
  >();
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
    { kind, key }: NonNullable<ReturnType<typeof waitOf>>,
  ) => {
    const { item } = row;
    const m = await getMessages();
    // The wait can end while the messages load.
    if (!shown.has(key)) return;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    if (hasNotificationSound(mode))
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    const title = kind === "approval" ? m(msg("Ready to approve")) : m(msg("A check couldn’t run"));
    const requestId = requestOf(row);
    const open = () => {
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
        requestId !== undefined &&
        (threadId === requestId || router.state.location.search.request === requestId);
      if (!inAppNotificationsEnabled || reading) return;
      const Icon = kind === "approval" ? ShieldQuestionIcon : CircleAlertIcon;
      const toastId = toastManager.add({
        type: "warning",
        title,
        description: item.redactedSummary,
        data: {
          hideCopyButton: true,
          leadingIcon: <Icon aria-hidden className="size-4 text-warning-foreground" />,
        },
        actionProps: {
          children: kind === "approval" ? m(msg("Review build")) : m(msg("Open board")),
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
        body: item.redactedSummary,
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
  ) => {
    const waits = rows.flatMap((row) => {
      const wait = waitOf(environmentId, row);
      // The rule behind "Waiting on you": an operator could act for anyone, but isn't asked to.
      const mine = personalWait(row.needsYou, { ...me, globalOperator: false }, row.item.projectId);
      return wait && mine ? [{ row, wait, hidden: isHidden(row) }] : [];
    });
    const open = new Set(waits.flatMap(({ wait, hidden }) => (hidden ? [] : [wait.key])));
    close((key) => key.startsWith(`${environmentId}:`) && !open.has(key));
    const person = `${environmentId}:${me.actorId}`;
    const first = !seenBy.has(person);
    const seen = seenBy.get(person) ?? { keys: new Set(), held: new Set() };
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
          );
      },
      { immediate: true },
    );
  };

  const sync = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    const connected = new Set(
      enabled ? registry.get(environmentSummaries.connectedEnvironmentIdsAtom) : [],
    );
    for (const [environmentId, stop] of watched) {
      if (connected.has(environmentId)) continue;
      stop();
      watched.delete(environmentId);
    }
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
    for (const stop of [...stops, ...watched.values()]) stop();
    close(() => true);
  };
}
