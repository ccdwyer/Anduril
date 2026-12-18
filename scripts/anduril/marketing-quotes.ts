#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a standalone CI check with no Effect runtime: it lists files with git and prints hits
// Fails when the marketing site shows people's posts again. Upstream's homepage quotes people
// about T3 Code; on this fork they would read as endorsements of Anduril, so the section is
// removed on purpose. A daily upstream sync can bring it back: resolve it by deleting it again.
//
//   node scripts/anduril/marketing-quotes.ts
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const SITE_ROOT = "apps/marketing/";

/** Upstream's quote data and avatars. */
const QUOTE_PATHS = /\/(?:tweets\.[jt]s|pfps\/.+)$/;

const QUOTE_PATTERNS: ReadonlyArray<RegExp> = [
  // A link to one post on X, which every quote carries wherever its data lives.
  /\b(?:x|twitter)\.com\/\w+\/status\/\d/i,
  // The section's strings, class names and anchor.
  /\bendorsements?(?:-|[A-Z])/,
];

/** The `file` or `file:line` places that bring the quotes back. */
export function findQuotes(file: string, text: string): string[] {
  if (!file.startsWith(SITE_ROOT)) return [];
  if (QUOTE_PATHS.test(file)) return [file];
  return text
    .split("\n")
    .flatMap((line, index) =>
      QUOTE_PATTERNS.some((pattern) => pattern.test(line)) ? [`${file}:${index + 1}`] : [],
    );
}

function main(): number {
  const hits = NodeChildProcess.execFileSync("git", ["ls-files", "-z", SITE_ROOT], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file !== "" && NodeFS.existsSync(file))
    .flatMap((file) => findQuotes(file, NodeFS.readFileSync(file, "utf8")));
  for (const hit of hits) console.log(hit);
  if (hits.length > 0) {
    console.error(
      `marketing-quotes: ${hits.length} trace(s) of upstream's quotes section on the marketing site. Anduril removed it on purpose: the quotes are about T3 Code. Delete it again.`,
    );
    return 1;
  }
  console.log("marketing-quotes: no quoted posts on the marketing site.");
  return 0;
}

if (import.meta.main) {
  process.exitCode = main();
}
