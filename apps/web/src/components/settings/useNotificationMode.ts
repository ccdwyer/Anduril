import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  readNotificationAccess,
  subscribeNotificationAccess,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/**
 * The thread notification setting for any row that edits it. `setMode` always saves the choice and
 * asks for permission where the browser can still ask; `access` says whether notifications show.
 */
export function useNotificationMode() {
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const updateSettings = useUpdateScopedSettings();
  const access = useSyncExternalStore(subscribeNotificationAccess, readNotificationAccess);
  // The answer arrives through `access`. A person can also leave the browser's question open.
  const ask = () => void settlePromise(() => Notification.requestPermission());

  const setMode = (value: ClientSettings["notificationMode"]) => {
    if (hasNotificationSound(value)) unlockNotificationAudio();
    updateSettings({ notificationMode: value });
    if (hasDesktopNotifications(value) && access === "ask") ask();
  };

  return { mode, setMode, access, ask };
}
