import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  APP_DISPLAY_NAME,
  APP_RELEASE_REPOSITORY,
  APP_REPOSITORY_URL,
} from "../../packages/contracts/src/appIdentity.ts";
import { defineConfig } from "blume";

const DOCS_ROOT = NodePath.resolve(import.meta.dirname, "../../docs/user");

// The sidebar follows the "Documentation index" section of README.md.
function sidebarFromReadme() {
  const readme = NodeFS.readFileSync(NodePath.join(DOCS_ROOT, "README.md"), "utf8");
  const groups: { label: string; items: string[] }[] = [];
  let inIndex = false;
  for (const rawLine of readme.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^##\s+Documentation index$/i.test(line)) {
      inIndex = true;
      continue;
    }
    if (!inIndex) continue;
    if (/^##\s/.test(line)) break;
    const heading = /^###\s+(.+)$/.exec(line);
    if (heading?.[1]) {
      groups.push({ label: heading[1], items: [] });
      continue;
    }
    const slug = /^-\s+\[[^\]]+\]\(\.\/([^)#]+)\.md/.exec(line)?.[1];
    if (slug) groups.at(-1)?.items.push(`/${slug}`);
  }
  return ["/", ...groups];
}

const [owner, repo] = APP_RELEASE_REPOSITORY?.split("/") ?? [];

export default defineConfig({
  title: `${APP_DISPLAY_NAME} Docs`,
  description: `How to install, use, and run ${APP_DISPLAY_NAME}, the open-source control plane for coding agents.`,
  logo: { text: APP_DISPLAY_NAME, href: "/docs/" },
  ...(owner && repo ? { github: { owner, repo, dir: "apps/docs" } } : {}),
  theme: { mode: "dark", toggle: false },
  content: { root: DOCS_ROOT },
  navigation: { sidebar: sidebarFromReadme(), repo: false },
  footer: {
    copyright: "T3 Code · Copyright (c) 2026 T3 Tools Inc.",
    links: APP_REPOSITORY_URL
      ? [
          { label: "GitHub", href: APP_REPOSITORY_URL },
          { label: "MIT License", href: `${APP_REPOSITORY_URL}/blob/main/LICENSE` },
        ]
      : [],
  },
  ai: { openInChat: false },
  feedback: false,
  seo: { robots: false },
  deployment: { base: "/docs" },
});
