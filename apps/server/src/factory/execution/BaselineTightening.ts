import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

/**
 * Baselines only tighten without a person. A candidate that loosens a lint or test baseline, or
 * edits a file that decides what gets checked, is flagged; Factory never merges it by itself.
 */

export type BaselineFindingKind =
  | "policy_file"
  | "baseline_file"
  | "skip_added"
  | "threshold_loosened"
  | "unchecked";

export interface BaselineFinding {
  readonly kind: BaselineFindingKind;
  readonly path: string;
  readonly detail: string;
}

export interface TighteningPolicy {
  /** Files that decide what is checked: CI workflows, check configs, review rules. */
  readonly policyPaths: ReadonlyArray<string>;
  /** Allow-lists of known failures or ignored files: any added entry allows more. */
  readonly baselinePaths: ReadonlyArray<string>;
}

const pathList = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Config.map((raw) =>
      raw
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  );

/** Configured policy paths add to these; they never replace them. */
export const DEFAULT_TIGHTENING_POLICY: TighteningPolicy = {
  policyPaths: [".anduril/test-quarantine.json"],
  baselinePaths: [],
};

/** Read on each use, so a changed setting applies to the next candidate. */
export const readTighteningPolicy = Effect.gen(function* () {
  return {
    policyPaths: [
      ...DEFAULT_TIGHTENING_POLICY.policyPaths,
      ...(yield* pathList("T3CODE_FACTORY_POLICY_PATHS")),
    ],
    baselinePaths: yield* pathList("T3CODE_FACTORY_BASELINE_PATHS"),
  } satisfies TighteningPolicy;
});

const globSource = (glob: string) => {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return source;
};

/** `**` crosses folders, `*` and `?` stay within one; a pattern without `/` matches a basename. */
export const matchesPathGlob = (path: string, glob: string): boolean => {
  const target = glob.includes("/") ? path : (path.split("/").pop() ?? path);
  return new RegExp(`^${globSource(glob.replace(/^\.\//, ""))}$`).test(target);
};

// Markers that switch a test or a lint/type rule off for a line, file or case.
const SKIP_MARKERS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b(?:it|test|describe|suite|context|bench)(?:\.concurrent)?\.(?:skip\w*|todo|fails)\b/,
    "a skipped test",
  ],
  [/\b(?:xit|xtest|xdescribe)\s*\(/, "a skipped test"],
  [
    /\b(?:it|test|describe|suite|context)(?:\.concurrent)?\.only\b|\b(?:fit|fdescribe)\s*\(/,
    "a focused test, which skips the rest",
  ],
  [
    /@(?:pytest\.mark\.)?skip(?:if|_if)?\b|\bunittest\.skip|\bt\.Skip(?:Now|f)?\(/,
    "a skipped test",
  ],
  [/#\[ignore\]|@Ignore\b|@Disabled\b/, "a skipped test"],
  [/\b(?:eslint|oxlint|biome-ignore|tslint)[-:]?disable|\bbiome-ignore\b/, "a disabled lint rule"],
  [/@ts-(?:ignore|nocheck|expect-error)\b/, "a suppressed type error"],
  [
    /#\s*(?:noqa|type:\s*ignore|pylint:\s*disable)|\/\/\s*nolint\b|#\s*rubocop:disable/,
    "a suppressed check",
  ],
];

// A key's number loosens when it rises (allowances) or when it falls (required minimums).
const RAISE_LOOSENS = /(?:max|allow|warn|limit|budget|toleran|retr|flak)/i;
const LOWER_LOOSENS = /(?:min|threshold|coverage|lines|branches|functions|statements|required)/i;
const NUMBER_SETTING = /["']?([A-Za-z_][\w.-]*)["']?\s*[:=]\s*(-?\d+(?:\.\d+)?)/;

interface FileChange {
  readonly path: string;
  readonly added: Array<string>;
  readonly removed: Array<string>;
}

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** Git C-quotes a path with control or special bytes; anything malformed is unreadable. */
const unquoteGitPath = (quoted: string): string | undefined => {
  if (quoted.length < 2 || !quoted.endsWith('"')) return undefined;
  const bytes: Array<number> = [];
  const body = quoted.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (char === '"') return undefined;
    if (char !== "\\") {
      bytes.push(...new TextEncoder().encode(char));
      continue;
    }
    const next = body[++i];
    if (next === undefined) return undefined;
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 2;
    } else if (C_ESCAPES[next] !== undefined) {
      bytes.push(C_ESCAPES[next]);
    } else {
      return undefined;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
};

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * Lines inside a hunk are content however they begin, so a hunk is read by its line counts: an
 * added line that starts with "++ " can never pose as a file header. Returns undefined when the
 * diff is not one this parser understands, such as a malformed quoted path or a short hunk.
 */
const parseUnifiedDiff = (diff: string): ReadonlyArray<FileChange> | undefined => {
  const files = new Map<string, FileChange>();
  let current: FileChange | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  const fileFor = (padded: string, prefix: string) => {
    // Git pads the header with a tab when the name has a space; a real trailing tab is quoted.
    const header = padded.endsWith("\t") ? padded.slice(0, -1) : padded;
    const raw = header.startsWith('"') ? unquoteGitPath(header) : header;
    if (raw === undefined || !raw.startsWith(prefix)) return undefined;
    const path = raw.slice(prefix.length);
    const existing = files.get(path);
    if (existing) return existing;
    const created: FileChange = { path, added: [], removed: [] };
    files.set(path, created);
    return created;
  };
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (current === undefined) return undefined;
      if (line.startsWith("+") && newLeft > 0) {
        current.added.push(line.slice(1));
        newLeft--;
      } else if (line.startsWith("-") && oldLeft > 0) {
        current.removed.push(line.slice(1));
        oldLeft--;
      } else if (line.startsWith(" ") && oldLeft > 0 && newLeft > 0) {
        oldLeft--;
        newLeft--;
      } else if (!line.startsWith("\\")) {
        return undefined;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      current = undefined;
    } else if (line.startsWith("--- ")) {
      const source = line.slice(4);
      if (source !== "/dev/null") {
        current = fileFor(source, "a/");
        if (current === undefined) return undefined;
      }
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4);
      if (target !== "/dev/null") {
        current = fileFor(target, "b/");
        if (current === undefined) return undefined;
      }
    } else if (line.startsWith("@@")) {
      const hunk = HUNK.exec(line);
      if (hunk === null || current === undefined) return undefined;
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
    } else if (line.startsWith("Binary files ")) {
      return undefined;
    }
  }
  if (oldLeft > 0 || newLeft > 0) return undefined;
  return [...files.values()];
};

// Every value each key takes in these lines, not only the last.
const numberSettings = (lines: ReadonlyArray<string>) => {
  const settings = new Map<string, Array<number>>();
  for (const line of lines) {
    for (const match of line.matchAll(new RegExp(NUMBER_SETTING.source, "g"))) {
      if (match[1] === undefined || match[2] === undefined) continue;
      const values = settings.get(match[1]) ?? [];
      values.push(Number(match[2]));
      settings.set(match[1], values);
    }
  }
  return settings;
};

/** Added marker lines that are not a removed line moved elsewhere unchanged. */
const newMarkers = (file: FileChange, pattern: RegExp) => {
  const removed = new Map<string, number>();
  for (const line of file.removed) {
    if (pattern.test(line)) removed.set(line.trim(), (removed.get(line.trim()) ?? 0) + 1);
  }
  let added = 0;
  for (const line of file.added) {
    if (!pattern.test(line)) continue;
    const left = removed.get(line.trim()) ?? 0;
    if (left > 0) removed.set(line.trim(), left - 1);
    else added++;
  }
  return added;
};

/**
 * Flags policy-file edits by path, and loosened baselines from the added and removed lines of a
 * `git diff --unified=0`: new skip or suppression markers, added allow-list entries, and number
 * settings moved in the loosening direction.
 */
export const findBaselineLoosening = (input: {
  readonly changedPaths: ReadonlyArray<string>;
  readonly diff: string;
  readonly policy: TighteningPolicy;
}): ReadonlyArray<BaselineFinding> => {
  const findings: Array<BaselineFinding> = [];
  const matchesAny = (path: string, globs: ReadonlyArray<string>) =>
    globs.some((glob) => matchesPathGlob(path, glob));

  for (const path of input.changedPaths) {
    if (matchesAny(path, input.policy.policyPaths)) {
      findings.push({
        kind: "policy_file",
        path,
        detail: "edits a file that decides what is checked",
      });
    }
  }

  const files = parseUnifiedDiff(input.diff);
  const unexpected = files?.find((file) => !input.changedPaths.includes(file.path));
  if (files === undefined || unexpected !== undefined) {
    return [...findings, { ...UNREADABLE_DIFF, path: unexpected?.path ?? "" }];
  }
  for (const file of files) {
    if (matchesAny(file.path, input.policy.policyPaths)) continue;
    if (matchesAny(file.path, input.policy.baselinePaths)) {
      const added = file.added.filter((line) => line.trim().length > 0).length;
      const removed = file.removed.filter((line) => line.trim().length > 0).length;
      if (added > removed) {
        findings.push({
          kind: "baseline_file",
          path: file.path,
          detail: `adds ${added - removed} allowed entr${added - removed === 1 ? "y" : "ies"}`,
        });
      }
      continue;
    }
    const skipped = new Set<string>();
    for (const [pattern, what] of SKIP_MARKERS) {
      if (newMarkers(file, pattern) > 0) {
        skipped.add(what);
      }
    }
    for (const what of skipped) {
      findings.push({ kind: "skip_added", path: file.path, detail: `adds ${what}` });
    }
    const before = numberSettings(file.removed);
    for (const [key, afterValues] of numberSettings(file.added)) {
      const beforeValues = before.get(key);
      if (beforeValues === undefined) continue;
      const raise = RAISE_LOOSENS.test(key);
      if (!raise && !LOWER_LOOSENS.test(key)) continue;
      // The loosest new value against the strictest old one.
      const previous = raise ? Math.min(...beforeValues) : Math.max(...beforeValues);
      const after = raise ? Math.max(...afterValues) : Math.min(...afterValues);
      const loosened = raise ? after > previous : after < previous;
      if (loosened) {
        findings.push({
          kind: "threshold_loosened",
          path: file.path,
          detail: `moves ${key} from ${previous} to ${after}`,
        });
      }
    }
  }
  return findings;
};

export const UNREADABLE_DIFF: BaselineFinding = {
  kind: "unchecked",
  path: "",
  detail: "Factory could not read this change's diff to check it tightens baselines.",
};

const UNCHECKED_LEGACY: BaselineFinding = {
  kind: "unchecked",
  path: "",
  detail: "Factory recorded this candidate before it checked baselines.",
};

/** A candidate recorded before baselines were checked (NULL) needs a person, like an unreadable diff. */
export const candidateBaselineFindings = (candidate: {
  readonly baselineFindings: ReadonlyArray<BaselineFinding> | null;
}): ReadonlyArray<BaselineFinding> => candidate.baselineFindings ?? [UNCHECKED_LEGACY];

/** `git diff` arguments that ignore in-tree attributes, text conversion and external drivers. */
export const baselineDiffArgs = (baseSha: string, headSha: string) => [
  "-c",
  "core.quotePath=false",
  "-c",
  "core.attributesFile=/dev/null",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--text",
  "--no-renames",
  "--no-color",
  "--unified=0",
  `${baseSha}..${headSha}`,
  "--",
];

/** Plain words for a finding, as a person reading the PR or the refusal sees it. */
export const describeBaselineFinding = (finding: BaselineFinding): string =>
  finding.kind === "unchecked" ? finding.detail : `${codePath(finding.path)} ${finding.detail}`;

// Paths come from the change itself: escape them so a file name cannot add lines or markup.
const codePath = (path: string) =>
  `\`${JSON.stringify(path).slice(1, -1).replaceAll("`", "\\u0060")}\``;
