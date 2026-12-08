import "@fontsource-variable/inter";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { createRoot } from "react-dom/client";

import { R17WalkthroughHarness } from "./factory/activity/R17WalkthroughHarness";
import { refreshTheme } from "./hooks/useTheme";
import { initializeI18n } from "./i18n/initializeI18n";
import { DEFAULT_LOCALE } from "./i18n/locales";
import "./index.css";

const root = document.getElementById("t3-r17-walkthrough");
if (root) {
  refreshTheme();
  initializeI18n();
  void getTranslationsSnapshot(DEFAULT_LOCALE).then(() => {
    createRoot(root).render(
      <GTProvider locale={DEFAULT_LOCALE}>
        <R17WalkthroughHarness commitSha={import.meta.env.VITE_R17_COMMIT_SHA} />
      </GTProvider>,
    );
  });
}
