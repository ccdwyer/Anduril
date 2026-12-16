// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A small standalone git hook and CLI.
// Fails when the tree or the staged diff contains a private name. The names are never stored in the
// repo: they come from a file named by ANDURIL_PRIVATE_TERMS_FILE, or from ANDURIL_PRIVATE_TERMS
// (one per line). A hit prints only file:line, never the name or the matching text.
//
//   node scripts/privacy-check.ts            check every tracked and untracked file
//   node scripts/privacy-check.ts --staged   check only lines added in the staged diff
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const SKIPPED_PREFIXES = [".repos/"];
const BINARY_SNIFF_BYTES = 8000;

export interface Hit {
  readonly file: string;
  /** 0 when the file's path itself contains a private name. */
  readonly line: number;
}

/** Separators are ignored, so a term written "a-b" also matches "a b", "a_b" and "ab". */
export const normalize = (text: string): string =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export function parseTerms(source: string): ReadonlyArray<string> {
  const terms = new Set<string>();
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const term = normalize(line);
    if (term !== "") terms.add(term);
  }
  return [...terms];
}

export function loadTerms(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const file = env.ANDURIL_PRIVATE_TERMS_FILE;
  const fromFile = file ? NodeFS.readFileSync(file, "utf8") : "";
  return parseTerms(`${fromFile}\n${env.ANDURIL_PRIVATE_TERMS ?? ""}`);
}

const containsTerm = (text: string, terms: ReadonlyArray<string>): boolean => {
  const normalized = normalize(text);
  return terms.some((term) => normalized.includes(term));
};

export const isSkippedPath = (file: string): boolean =>
  SKIPPED_PREFIXES.some((prefix) => file.startsWith(prefix));

export function scanFile(file: string, text: string, terms: ReadonlyArray<string>): Hit[] {
  const hits: Hit[] = [];
  if (containsTerm(file, terms)) hits.push({ file, line: 0 });
  text.split("\n").forEach((line, index) => {
    if (containsTerm(line, terms)) hits.push({ file, line: index + 1 });
  });
  return hits;
}

/** Added lines of a `git diff --cached -U0` patch, with their line numbers in the new file. */
export function addedLines(
  patch: string,
): ReadonlyArray<{ readonly file: string; readonly line: number; readonly text: string }> {
  const out: Array<{ file: string; line: number; text: string }> = [];
  let file: string | undefined;
  let next = 0;
  // Lines still owed by the current hunk; outside a hunk, "--- " and "+++ " lines are headers.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (oldLeft === 0 && newLeft === 0) {
      if (line.startsWith("+++ ")) {
        file = line === "+++ /dev/null" ? undefined : line.slice(4).replace(/^b\//, "");
        continue;
      }
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        oldLeft = Number(hunk[1] ?? 1);
        next = Number(hunk[2]);
        newLeft = Number(hunk[3] ?? 1);
      }
      continue;
    }
    if (line.startsWith("-")) {
      oldLeft -= 1;
    } else if (line.startsWith("+")) {
      newLeft -= 1;
      if (file !== undefined) out.push({ file, line: next, text: line.slice(1) });
      next += 1;
    }
  }
  return out;
}

export function scanStagedPatch(patch: string, terms: ReadonlyArray<string>): Hit[] {
  const hits: Hit[] = [];
  const seenPaths = new Set<string>();
  for (const added of addedLines(patch)) {
    if (isSkippedPath(added.file)) continue;
    if (!seenPaths.has(added.file)) {
      seenPaths.add(added.file);
      if (containsTerm(added.file, terms)) hits.push({ file: added.file, line: 0 });
    }
    if (containsTerm(added.text, terms)) hits.push({ file: added.file, line: added.line });
  }
  return hits;
}

const isBinary = (bytes: Buffer): boolean => bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);

const git = (args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30 });

function scanTree(terms: ReadonlyArray<string>): Hit[] {
  const files = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .split("\0")
    .filter((file) => file !== "" && !isSkippedPath(file));
  const hits: Hit[] = [];
  for (const file of new Set(files)) {
    let bytes: Buffer;
    try {
      if (!NodeFS.lstatSync(file).isFile()) continue;
      bytes = NodeFS.readFileSync(file);
    } catch {
      continue; // Deleted in the working tree but still in the index.
    }
    if (isBinary(bytes)) {
      if (containsTerm(file, terms)) hits.push({ file, line: 0 });
      continue;
    }
    hits.push(...scanFile(file, bytes.toString("utf8"), terms));
  }
  return hits;
}

export const formatHit = (hit: Hit): string =>
  hit.line === 0 ? `${hit.file}: private name in path` : `${hit.file}:${hit.line}: private name`;

function main(): number {
  const terms = loadTerms(process.env);
  if (terms.length === 0) {
    console.log(
      "privacy-check: no private names configured (set ANDURIL_PRIVATE_TERMS_FILE or ANDURIL_PRIVATE_TERMS); skipped.",
    );
    return 0;
  }
  const staged = process.argv.includes("--staged");
  const hits = staged
    ? scanStagedPatch(git(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff"]), terms)
    : scanTree(terms);
  for (const hit of hits) console.log(formatHit(hit));
  const scope = staged ? "staged diff" : "tree";
  if (hits.length > 0) {
    console.error(`privacy-check: ${hits.length} private name hit(s) in the ${scope}.`);
    return 1;
  }
  console.log(`privacy-check: no private names in the ${scope}.`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = main();
}
