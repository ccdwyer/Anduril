import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  readNotificationAccess,
  subscribeNotificationAccess,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const updateSettings = useUpdateScopedSettings();
  const access = useSyncExternalStore(subscribeNotificationAccess, readNotificationAccess);
  // The answer arrives through `access`. A person can also leave the browser's question open.
  const ask = () => void settlePromise(() => Notification.requestPermission());

  return (
    <SettingsRow
      {...searchableSetting("thread-notifications")}
      description={gt`System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while Anduril is open.`}
      status={
        hasDesktopNotifications(mode) && access !== "allowed" ? (
          <>
            <p role="status" className={access === "desktop" ? "" : "text-warning-foreground"}>
              {access === "desktop"
                ? gt`If no notifications appear, check that your computer’s settings allow them for Anduril.`
                : access === "blocked"
                  ? gt`Your browser blocks notifications from Anduril, so none are shown. In the browser’s settings for this site, set Notifications to Allow. In most browsers, the icon next to the web address opens them.`
                  : access === "insecure"
                    ? gt`Notifications need a secure address that starts with https://. This page’s address doesn’t, so none are shown. Open Anduril at a secure address or in the desktop app.`
                    : access === "unsupported"
                      ? gt`This browser can’t show notifications here. Use another browser or the desktop app.`
                      : gt`Your browser hasn’t allowed notifications from Anduril yet, so none are shown.`}
            </p>
            {access === "ask" ? (
              <Button size="sm" variant="outline" className="mt-2" onClick={ask}>
                {gt`Allow notifications`}
              </Button>
            ) : null}
          </>
        ) : null
      }
      control={
        <Select
          value={mode}
          onValueChange={(value) => {
            if (
              value !== "off" &&
              value !== "notifications" &&
              value !== "sound" &&
              value !== "notifications-and-sound"
            )
              return;
            if (hasNotificationSound(value)) unlockNotificationAudio();
            updateSettings({ notificationMode: value });
            if (hasDesktopNotifications(value) && access === "ask") ask();
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Thread notifications`}>
            <SelectValue>{m(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
