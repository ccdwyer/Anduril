import { APP_REPOSITORY_URL, appUserDocUrl } from "@t3tools/contracts/appIdentity";
import { getLocale, msg } from "gt-i18n";

import type { CustomFrontendSource } from "../app/DesktopCustomFrontend.ts";
import { m } from "../i18n/messages.ts";
import { escapeHtml, renderHtml } from "../DesktopHtml.ts";
import styles from "./frontend.css?raw";
import pickerTemplate from "./frontendPicker.html?raw";
import unavailableTemplate from "./frontendUnavailable.html?raw";

export const PICKER_ORIGIN = "https://frontend-picker.invalid";
export const GUIDE = appUserDocUrl("custom-frontends.md");
export const TERMS = APP_REPOSITORY_URL && `${APP_REPOSITORY_URL}/blob/main/LICENSE`;

const GUIDE_ICON =
  '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14"/></svg>';

export function pickerHtml(source: string, error?: string) {
  return renderHtml(pickerTemplate, {
    locale: escapeHtml(getLocale()),
    origin: PICKER_ORIGIN,
    styles,
    source: escapeHtml(source),
    invalid: String(!!error),
    describedby: error ? 'aria-describedby="error"' : "",
    error: error ? `<p class="error" id="error" role="alert">${escapeHtml(error)}</p>` : "",
    terms: TERMS
      ? ` <a href="${escapeHtml(TERMS)}">${escapeHtml(m(msg("Terms of Service")))}</a>`
      : "",
    guide: GUIDE
      ? `<a href="${escapeHtml(GUIDE)}">${GUIDE_ICON}${escapeHtml(m(msg("Custom frontend guide")))}</a>`
      : "",
    title: escapeHtml(m(msg("Custom frontend"))),
    description: escapeHtml(
      m(msg("T3 Code will load this frontend at startup. Switch back anytime from View.")),
    ),
    label: escapeHtml(m(msg("Development server URL or build folder"))),
    browse: escapeHtml(m(msg("Browse…"))),
    warning: escapeHtml(m(msg("Only use code you trust."))),
    permissions: escapeHtml(
      m(
        msg(
          "This frontend and future edits can access your connected environments and run commands with your permissions.",
        ),
      ),
    ),
    liability: escapeHtml(m(msg("Use at your own risk. T3 Tools’ liability is limited."))),
    cancel: escapeHtml(m(msg("Cancel"))),
    confirm: escapeHtml(m(msg("Trust and Use"))),
  });
}

/** Shown instead of a blank window, so a stopped dev server or missing build always has a way out. */
export function unavailableHtml(source: CustomFrontendSource) {
  const location = "targetOrigin" in source ? source.targetOrigin.origin : source.assetDirectory;
  const title = escapeHtml(m(msg("Custom frontend unavailable")));
  const detail =
    "targetOrigin" in source
      ? m(msg("Check the dev server, then try again."))
      : m(msg("Build the web app into this folder. The window reloads when index.html appears."));
  return renderHtml(unavailableTemplate, {
    locale: escapeHtml(getLocale()),
    styles,
    title,
    detail: escapeHtml(detail),
    location: escapeHtml(location),
    retry: escapeHtml(m(msg("Try again"))),
    restore: escapeHtml(m(msg("Use bundled frontend"))),
  });
}
