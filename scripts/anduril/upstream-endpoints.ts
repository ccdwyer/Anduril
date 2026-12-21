#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a standalone CI check with no Effect runtime: it lists files with git and prints file:line hits
// Fails when runtime code names one of upstream T3 Code's hosted services or keys. Anduril reads
// every hosted endpoint from the environment (docs/self-hosting.md), so none may be built in.
// Fails too when code writes out Anduril's own repository instead of reading appIdentity.ts.
//
//   node scripts/anduril/upstream-endpoints.ts
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { APP_RELEASE_REPOSITORY } from "../../packages/contracts/src/appIdentity.ts";

export interface Hit {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

export const UPSTREAM_PATTERNS: ReadonlyArray<RegExp> = [
  // t3.codes and its subdomains, also written as a regular expression (t3\.codes).
  /\bt3\\?\.codes\b/i,
  /pingdotgg\/t3code/i,
  // A PostHog project key or a production Clerk publishable key.
  /\bphc_[A-Za-z0-9]{20,}/,
  /\bpk_live_[A-Za-z0-9+/=]{8,}/,
];

const namesOwnRepository = (line: string): boolean =>
  line.toLowerCase().includes(APP_RELEASE_REPOSITORY.toLowerCase());

const SCANNED_ROOTS = ["apps/", "packages/"];
const SCANNED_EXTENSIONS =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|kt|java|swift|m|mm|xml|entitlements|plist|html)$/;

/** Shipped with the desktop app, outside the roots and extensions above. */
const SCANNED_FILES: ReadonlySet<string> = new Set([
  "scripts/build-desktop-artifact.ts",
  "apps/desktop/gnome-extension/metadata.json",
]);

/** Not runtime code: site content, tests and their fixtures. */
const EXCLUDED_PATHS: ReadonlyArray<RegExp> = [
  /^apps\/(?:marketing|docs)\//,
  /\.(?:test|spec|browser\.test)\.[cm]?[jt]sx?$/,
  /\.(?:stories|story)\.[cm]?[jt]sx?$/,
  /(?:^|\/)(?:stories|fixtures|__fixtures__|testkit|__tests__)\//,
  /\.fixture\.[cm]?[jt]sx?$/,
  // The scripted ACP agent tests drive; its canned tool calls name a web page.
  /^apps\/server\/scripts\/acp-mock-agent\.ts$/,
  // Vercel routing for upstream's own hosted app deployment; no Anduril build uses it.
  /^apps\/web\/vercel\.ts$/,
];

/**
 * Lines that may name upstream or our own repository, each with its reason. A line matches when its file is `file` and
 * its text contains `text`. Keep this short: a new entry needs a reason a reviewer accepts.
 */
export const ALLOWED: ReadonlyArray<{
  readonly file: string;
  readonly text: string;
  readonly reason: string;
}> = [
  {
    file: "packages/shared/src/threadLinks.ts",
    text: 'const LEGACY_HOSTED_ORIGIN = "https://app.t3.codes";',
    reason: "a thread-link format stored in messages: parsed, never fetched or offered",
  },
  {
    file: "apps/mobile/modules/t3-composer-editor/ios/T3ComposerEditorModule.swift",
    text: 'text.contains("https://app.t3.codes/threads/")',
    reason: "recognises the same stored thread-link format in pasted text",
  },
  {
    file: "apps/mobile/modules/t3-composer-editor/android/src/main/java/expo/modules/t3composereditor/T3ComposerEditorModule.kt",
    text: 'text.contains("https://app.t3.codes/threads/")',
    reason: "recognises the same stored thread-link format in pasted text",
  },
  {
    file: "apps/web/src/components/thanks/ThanksT3CodePage.tsx",
    text: 'const T3_CODE_REPO_URL = "https://github.com/pingdotgg/t3code";',
    reason: "the credits page links to the project Anduril is based on",
  },
  {
    file: "packages/contracts/src/t3ProjectFile.ts",
    text: 'export const T3_PROJECT_FILE_SCHEMA_URL = "https://t3.codes/schema/t3.json";',
    reason:
      "the t3.json schema's $id, shared with upstream project files; never fetched by Anduril",
  },
  {
    file: "packages/contracts/src/appIdentity.ts",
    text: "export const APP_RELEASE_REPOSITORY =",
    reason: "the one place our own repository is written down",
  },
  {
    file: "apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml",
    text: `https://github.com/${APP_RELEASE_REPOSITORY}`,
    reason: "a static package file that cannot read a constant",
  },
  {
    file: "apps/desktop/gnome-extension/metadata.json",
    text: `https://github.com/${APP_RELEASE_REPOSITORY}`,
    reason: "a static package file that cannot read a constant",
  },
];

export const isScannedPath = (file: string): boolean =>
  SCANNED_FILES.has(file) ||
  (SCANNED_ROOTS.some((root) => file.startsWith(root)) &&
    SCANNED_EXTENSIONS.test(file) &&
    !EXCLUDED_PATHS.some((pattern) => pattern.test(file)));

export function scanText(file: string, text: string): Hit[] {
  const allowed = ALLOWED.filter((entry) => entry.file === file);
  const hits: Hit[] = [];
  text.split("\n").forEach((line, index) => {
    if (!namesOwnRepository(line) && !UPSTREAM_PATTERNS.some((pattern) => pattern.test(line)))
      return;
    if (allowed.some((entry) => line.includes(entry.text))) return;
    hits.push({ file, line: index + 1, text: line.trim() });
  });
  return hits;
}

function trackedFiles(): ReadonlyArray<string> {
  return NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
    encoding: "utf8",
    maxBuffer: 1 << 30,
  })
    .split("\0")
    .filter((file) => file !== "" && isScannedPath(file));
}

function main(): number {
  const hits: Hit[] = [];
  for (const file of trackedFiles()) {
    let text: string;
    try {
      text = NodeFS.readFileSync(file, "utf8");
    } catch {
      continue; // Deleted in the working tree but still in the index.
    }
    hits.push(...scanText(file, text));
  }
  for (const hit of hits) console.log(`${hit.file}:${hit.line}: ${hit.text}`);
  if (hits.length > 0) {
    console.error(
      `upstream-endpoints: ${hits.length} built-in address or key(s) in runtime code. Read an upstream one from the environment (docs/self-hosting.md) and our own repository from packages/contracts/src/appIdentity.ts, or add a reasoned entry to ALLOWED.`,
    );
    return 1;
  }
  console.log(
    "upstream-endpoints: no upstream hosted addresses or keys, or copies of our own, in runtime code.",
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = main();
}
