// oxlint-disable-next-line effecttsgo/node-builtin-import -- Matches repository paths against preset globs.
import * as NodePath from "node:path";

import type { IntegrationContentCheck } from "@t3tools/contracts/factoryPlugins";

/** One thing a content check found wrong in one file. `key` stays the same when only lines move. */
export interface ContentProblem {
  readonly check: string;
  readonly path: string;
  readonly key: string;
  readonly detail: string;
}

/** The paths any of the checks reads, so only those files are loaded from a tree. */
export const checkedPaths = (
  checks: ReadonlyArray<IntegrationContentCheck>,
  paths: ReadonlyArray<string>,
) =>
  paths.filter((path) =>
    checks.some((check) => check.paths.some((glob) => NodePath.posix.matchesGlob(path, glob))),
  );

const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length;

/** Every key repeated inside one object, found by walking the text once after it parsed. */
const duplicateJsonKeys = (text: string) => {
  const found: Array<{ readonly key: string; readonly at: string; readonly line: number }> = [];
  const frames: Array<{ readonly keys: Set<string> | null; readonly at: string }> = [];
  let expectKey = false;
  let lastKey = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const frame = frames.at(-1);
    if (char === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (frame?.keys && expectKey) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (frame.keys.has(key)) found.push({ key, at: frame.at, line: lineAt(text, i) });
        frame.keys.add(key);
        lastKey = key;
        expectKey = false;
      }
      i = end;
    } else if (char === "{" || char === "[") {
      const at =
        frame === undefined ? "$" : frame.keys ? `${frame.at}.${lastKey}` : `${frame.at}[]`;
      frames.push({ keys: char === "{" ? new Set() : null, at });
      expectKey = char === "{";
    } else if (char === "}" || char === "]") {
      frames.pop();
      expectKey = false;
    } else if (char === "," && frame?.keys) {
      expectKey = true;
    }
  }
  return found;
};

const problemsInFile = (
  check: IntegrationContentCheck,
  path: string,
  text: string,
): ReadonlyArray<ContentProblem> => {
  const problem = (key: string, detail: string) => ({ check: check.name, path, key, detail });
  if (check.kind === "json_unique_keys") {
    try {
      JSON.parse(text);
    } catch (cause) {
      return [problem("invalid", `${path} is not valid JSON: ${String(cause)}`)];
    }
    return duplicateJsonKeys(text).map(({ key, at, line }) =>
      problem(
        `duplicate:${at}:${key}`,
        `${path} repeats the key "${key}" in ${at} (line ${line}).`,
      ),
    );
  }
  let pattern: RegExp;
  try {
    pattern = new RegExp(check.pattern, "gm");
  } catch (cause) {
    return [
      problem("pattern", `The check's pattern is not a valid regular expression: ${String(cause)}`),
    ];
  }
  const firstLine = new Map<string, number>();
  const found: Array<ContentProblem> = [];
  for (const match of text.matchAll(pattern)) {
    const key = match[1];
    if (key === undefined) continue;
    const line = lineAt(text, match.index);
    const first = firstLine.get(key);
    if (first === undefined) firstLine.set(key, line);
    else
      found.push(
        problem(`duplicate:${key}`, `${path} has "${key}" twice (lines ${first} and ${line}).`),
      );
  }
  return found;
};

/** Runs every check on the files it names, given as path to text from the tree under test. */
export const runContentChecks = (
  checks: ReadonlyArray<IntegrationContentCheck>,
  files: ReadonlyMap<string, string>,
): ReadonlyArray<ContentProblem> =>
  checks.flatMap((check) =>
    [...files]
      .filter(([path]) => check.paths.some((glob) => NodePath.posix.matchesGlob(path, glob)))
      .flatMap(([path, text]) => problemsInFile(check, path, text)),
  );

export const problemId = (problem: ContentProblem) =>
  JSON.stringify([problem.check, problem.path, problem.key]);
