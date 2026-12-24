import { needsUpdate } from "@t3tools/shared/factoryInboxCount";
import type { FactoryMobileDeliveryStatus } from "@t3tools/contracts/factoryMobileDelivery";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export interface DeliveryStatusView {
  readonly tone: "waiting" | "problem" | "done";
  readonly headline: string;
  /** What to do about it, in this app's words, when the computer named a known reason. */
  readonly action?: string;
  /** The computer's own explanation, in its language, shown beneath the headline. */
  readonly detail: string;
}

function wrongRevisionWords(
  status: Extract<FactoryMobileDeliveryStatus, { state: "wrong_revision" }>,
  m: MessageResolver,
): Pick<DeliveryStatusView, "headline" | "action" | "detail"> {
  const reopen = m(
    msg(
      "Close the app completely and open it again. The delivered update downloads, then applies the next time the app opens.",
    ),
  );
  const detail = status.reason;
  switch (status.reasonCode) {
    case "other_native_build":
      return {
        headline: m(msg("This phone has a different app build installed")),
        action: m(msg("Install the delivered build on this phone, then open it.")),
        detail,
      };
    case "embedded_bundle":
      return {
        headline: m(msg("This phone is running the app's built-in version")),
        action: reopen,
        detail,
      };
    case "other_revision":
      return {
        headline: m(msg("This phone is running a different update")),
        action: reopen,
        detail,
      };
    default:
      // A newer computer may name a reason this app does not know yet.
      return { headline: m(msg("This phone is running a different build")), detail };
  }
}

/** A delivery's state on this phone, headlined in plain words with the computer's reason below. */
export function presentDeliveryStatus(
  status: FactoryMobileDeliveryStatus,
  m: MessageResolver,
): DeliveryStatusView {
  if (needsUpdate(status))
    return { tone: "problem", headline: m(msg("Update required")), detail: status.reason };
  switch (status.state) {
    case "not_installed_yet":
      return {
        tone: "waiting",
        headline: m(msg("Not installed on this phone yet")),
        detail: status.reason,
      };
    case "wrong_revision":
      return { tone: "problem", ...wrongRevisionWords(status, m) };
    case "installed":
      return { tone: "done", headline: m(msg("Installed on this phone")), detail: status.reason };
  }
}

/** CFBundleVersion or versionCode from the platform's `version (build)` string. */
export function nativeBuildNumber(appVersion: string): string {
  return /\(([^()]+)\)\s*$/.exec(appVersion)?.[1]?.trim() || "unknown";
}
