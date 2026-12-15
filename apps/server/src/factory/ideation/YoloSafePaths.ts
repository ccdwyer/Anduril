// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process/crypto/os for real git-reading Partial YOLO checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

/**
 * Partial YOLO safe-path evaluator — exact TypeScript port of `damage-control/factory/yolo_safe.py`
 * (and `glob_match` from `damage-control/factory/sensitive.py`).
 *
 * Fails closed on any ambiguity, operator-path overlap, alias/extends indirection, dynamic
 * require/import, symlink/submodule, or size cap violation.
 */

const CONFIG_KEY = "yolo_safe_paths";

export const OPERATOR_PATHS: ReadonlyArray<string> = [
  // install: packages, lockfiles, npm/yarn/pnpm settings, pnpmfile, patches
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "*.lock",
  "*-lock.json",
  "*-lock.yaml",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "pnpm-workspace.yaml",
  ".pnpmfile.*",
  "patches/**",
  "**/node_modules/**",
  // app config, plugins, EAS settings
  "app.json",
  "app.config.*",
  "eas.json",
  "**/app.plugin.*",
  "**/plugins/**",
  "**/modules/**",
  "config/**",
  // bundler, compiler, fingerprint
  "babel.config.*",
  ".babelrc*",
  "metro.config.*",
  "fingerprint.config.*",
  ".fingerprintignore",
  "react-native.config.*",
  "tsconfig*.json",
  "jsconfig*.json",
  "*.config.*",
  // native projects
  "ios/**",
  "android/**",
];

export const OPERATOR_DIRS: ReadonlyArray<string> = [
  "config",
  "plugins",
  "modules",
  "patches",
  "ios",
  "android",
  "node_modules",
];

const SAFE_PATH_RE = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\/\*\*$/;
export const SOURCE_SUFFIXES: ReadonlyArray<string> = [".js", ".jsx", ".ts", ".tsx"];
const LINK_MODES: ReadonlyArray<string> = ["120000", "160000"];
const REGULAR_MODES: ReadonlyArray<string> = ["100644", "100755"];
const NOTE_PATHS_SHOWN = 10;
export const MAX_BASE_FILE = 8 << 20; // 8 MiB
const MAX_BASE_TOTAL = 64 << 20; // 64 MiB

const ALIAS_FILES: ReadonlyArray<string> = [
  "tsconfig*.json",
  "jsconfig*.json",
  "babel.config.*",
  ".babelrc*",
  "metro.config.*",
];

const ALIAS_TOKENS: ReadonlyArray<string> = [
  '"paths"',
  '"baseurl"',
  "alias",
  "module-resolver",
  "modulenamemapper",
  "extranodemodules",
];

const JS_SUFFIXES: ReadonlyArray<string> = [
  ".js",
  ".cjs",
  ".mjs",
  ".ts",
  ".cts",
  ".mts",
  ".jsx",
  ".tsx",
];

const BABEL_FILES: ReadonlyArray<string> = ["babel.config.*", ".babelrc*"];

const RESOLVE_SUFFIXES: ReadonlyArray<string> = [
  ".js",
  ".cjs",
  ".mjs",
  ".ts",
  ".cts",
  ".mts",
  ".jsx",
  ".tsx",
  ".json",
  ".node",
];

export const NOT_CHECKED =
  "YOLO mode is on, but Factory could not check all of this change, or it touches files that Factory must not change. An engineer must examine it first.";

const PATHS_NOTE_TEMPLATE =
  "YOLO mode is on, but it cannot clear these files ({paths}). It clears only .js, .jsx, .ts and .tsx files in the safe paths that Factory does not run when it publishes the build. An engineer must examine the change first.";

const BASE_NOTE_TEMPLATE =
  "YOLO mode is on, but it cannot clear this change. On the default branch, a file that Factory runs when it publishes the build can load code in a safe path ({paths}). An engineer must examine it first.";

export interface YoloSafeDecision {
  readonly ok: boolean;
  readonly note: string;
  readonly paths: ReadonlyArray<string>;
}

export interface BaseFileEntry {
  readonly path: string;
  /** Git tree mode, e.g. "100644", "100755", "120000" (symlink), "160000" (submodule). */
  readonly mode: string;
  /** UTF-8 text or raw bytes for operator files and symlink targets. */
  readonly content?: string | Uint8Array | null;
  /** Optional explicit byte size for size-cap enforcement (defaults to byte length of content). */
  readonly size?: number;
}

export interface BaseLinkEntry {
  readonly path: string;
  readonly mode: string;
  readonly target?: string | Uint8Array | null;
}

const EXTENDS_RE = /\bextends\b/gi;
const EXPO_EXTENDS_RE = /"(extends)"\s*:\s*"expo\/tsconfig\.base"\s*[,}]/g;
const JS_STATIC_RE =
  /\s+|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\/|"[^"\\\n]*"|'[^'\\\n]*'|[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+(?:\.[0-9]+)?|=>|[{}()[\],;:.=]/y;
const JS_VALUE_END_RE = /^[A-Za-z0-9_$"')\]]$/;
const JS_KEYWORDS = new Set([
  "return",
  "in",
  "of",
  "typeof",
  "case",
  "void",
  "await",
  "yield",
  "else",
  "do",
]);
const BABEL_KEY_RE = /"babel"\s*:/i;
const UNICODE_ESCAPE_RE = /\\u/i;

const JS_WS = String.raw`[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`;
const LINE_COMMENT = String.raw`\/\/[^\n\r\u2028\u2029]*(?![^\n\r\u2028\u2029])`;
const BLOCK_COMMENT = String.raw`\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/`;
const SEP = `(?:${JS_WS}|${LINE_COMMENT}|${BLOCK_COMMENT})*`;

const CALL_RE = new RegExp(`\\b(?:require(?:${SEP}\\.${SEP}resolve)?|import)${SEP}\\(`, "g");
const CALL_ARG_RE = /\s*(["'])([^"'\\\n]*)\1\s*\)/y;
const DQ_STRING = String.raw`"((?:[^"\\\n\r]|\\(?:\r\n|[\s\S]))*)"`;
const SQ_STRING = String.raw`'((?:[^'\\\n\r]|\\(?:\r\n|[\s\S]))*)'`;
const STATIC_NAME_RE = new RegExp(`\\b(?:from|import)${SEP}(?:${DQ_STRING}|${SQ_STRING})`, "g");
const QUOTED_RE = /"([^"\\\n]*)"|'([^'\\\n]*)'/g;
const JSON_STRING_RE = /"((?:[^"\\\n]|\\.)*)"/g;

const globCache = new Map<string, RegExp>();

const escapeRegex = (raw: string): string => raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const compileGlob = (pattern: string): RegExp => {
  const cached = globCache.get(pattern);
  if (cached !== undefined) return cached;
  const out: Array<string> = ["^"];
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      out.push("(?:.*/)?");
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      out.push(".*");
      i += 2;
    } else {
      const c = pattern[i]!;
      if (c === "*") {
        out.push("[^/]*");
      } else if (c === "?") {
        out.push("[^/]");
      } else {
        out.push(escapeRegex(c));
      }
      i += 1;
    }
  }
  out.push("$");
  const rx = new RegExp(out.join(""), "isu");
  globCache.set(pattern, rx);
  return rx;
};

// Case-insensitive glob matching ported from `damage-control/factory/sensitive.py`.
// `**` crosses `/`, `*` does not. A pattern with no `/` (ignoring a leading `**/`)
// matches any single path segment.
export const globMatch = (pattern: string, targetPath: string): boolean => {
  const bare = pattern.startsWith("**/") ? pattern.slice(3) : pattern;
  if (!bare.includes("/")) {
    const rx = compileGlob(bare);
    return targetPath.split("/").some((seg) => rx.test(seg));
  }
  return compileGlob(pattern).test(targetPath);
};

/** Returns the first `OPERATOR_PATHS` pattern matching `targetPath`, or `null`. */
const operatorPattern = (targetPath: string): string | null => {
  for (const pattern of OPERATOR_PATHS) {
    if (globMatch(pattern, targetPath)) return pattern;
  }
  return null;
};

/** Returns human-readable validation problems for `build.yolo_safe_paths`; `[]` when valid or absent. */
export const safePathProblems = (globs: unknown): Array<string> => {
  if (globs === undefined || globs === null) return [];
  if (!Array.isArray(globs)) {
    return [`build.${CONFIG_KEY} must be a list of globs`];
  }
  const out: Array<string> = [];
  for (const entry of globs) {
    if (typeof entry !== "string" || !SAFE_PATH_RE.test(entry)) {
      out.push(
        `build.${CONFIG_KEY}: ${JSON.stringify(entry)} must be a directory and /**, with only a-z, 0-9, _ and - in each name, for example src/**`,
      );
      continue;
    }
    const segs = entry.split("/").slice(0, -1);
    const first = segs[0] ?? "";
    if (segs.some((s) => OPERATOR_DIRS.includes(s)) || OPERATOR_PATHS.includes(first)) {
      out.push(
        `build.${CONFIG_KEY}: ${JSON.stringify(entry)} overlaps the files that Factory runs when it publishes the build`,
      );
    }
  }
  return out;
};

/** Filters `globs` down to entries that individually pass `safePathProblems`. */
export const usableSafePaths = (globs: unknown): ReadonlyArray<string> => {
  if (!Array.isArray(globs)) return [];
  return globs.filter(
    (entry): entry is string => typeof entry === "string" && safePathProblems([entry]).length === 0,
  );
};

const safeDirs = (safePaths: ReadonlyArray<string>): ReadonlyArray<string> =>
  safePaths.map((g) => g.slice(0, -2));

const formatShownPaths = (paths: ReadonlyArray<string>): string => {
  const cleaned = paths.map((p) => String(p).trim().replace(/\s+/g, " ").slice(0, 300));
  const head = cleaned.slice(0, NOTE_PATHS_SHOWN).join(", ");
  if (cleaned.length > NOTE_PATHS_SHOWN) {
    return `${head}, and ${cleaned.length - NOTE_PATHS_SHOWN} more`;
  }
  return head;
};

const startsWithAny = (value: string, prefixes: ReadonlyArray<string>): boolean =>
  prefixes.some((prefix) => value.startsWith(prefix));

const canonicalRepoPath = (path: string) =>
  !/[\\\p{Cc}]/u.test(path) &&
  path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");

const endsWithAny = (value: string, suffixes: ReadonlyArray<string>): boolean =>
  suffixes.some((suffix) => value.endsWith(suffix));

/**
 * Rule 3 without the base check: every changed path must be a `.js`/`.jsx`/`.ts`/`.tsx` file inside
 * an allowed safe path, must not match any `OPERATOR_PATHS` pattern, and must not be a symlink or
 * submodule (`linkPaths`).
 */
export const pathsDecision = (
  changedPaths: ReadonlyArray<string>,
  linkPaths: ReadonlyArray<string>,
  safePaths: ReadonlyArray<string>,
): YoloSafeDecision => {
  const uniqueChanged = Array.from(new Set(changedPaths));
  const linkSet = new Set(linkPaths);
  const dirs = safeDirs(usableSafePaths(safePaths));
  const bad: Array<string> = [];

  for (const p of uniqueChanged) {
    if (linkSet.has(p)) {
      bad.push(`${p} (a symbolic link or a submodule)`);
    } else if (
      !canonicalRepoPath(p) ||
      operatorPattern(p) !== null ||
      !startsWithAny(p, dirs) ||
      !endsWithAny(p, SOURCE_SUFFIXES)
    ) {
      bad.push(p);
    }
  }

  if (uniqueChanged.length === 0) {
    return { ok: false, note: NOT_CHECKED, paths: [] };
  }
  if (bad.length > 0) {
    return {
      ok: false,
      note: PATHS_NOTE_TEMPLATE.replace("{paths}", formatShownPaths(bad)),
      paths: bad,
    };
  }
  return { ok: true, note: "", paths: uniqueChanged };
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

const decodeBody = (body: string | Uint8Array | null | undefined): string => {
  if (body === null || body === undefined) return "";
  if (typeof body === "string") return body;
  return utf8Decoder.decode(body);
};

const bodyByteLength = (body: string | Uint8Array | null | undefined): number => {
  if (body === null || body === undefined) return 0;
  if (typeof body === "string") return utf8Encoder.encode(body).byteLength;
  return body.byteLength;
};

const buildNamers = (
  safePaths: ReadonlyArray<string>,
): ReadonlyArray<{ readonly seg: string; readonly rx: RegExp }> => {
  const segs = Array.from(new Set(safePaths.map((g) => g.split("/", 1)[0] ?? ""))).sort();
  return segs.map((seg) => {
    const esc = escapeRegex(seg);
    return {
      seg,
      rx: new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])|${esc}[/\\\\]`, "i"),
    };
  });
};

/**
 * Checks whether a JS config file stays strictly within the static token grammar (`_JS_STATIC`),
 * rejecting computed object keys (`{[k]: v}`) and bracket member lookups (`c[k]`).
 */
const findJsConfigProblem = (text: string): string | null => {
  let pos = 0;
  let prev = "";
  const stack: Array<string> = [];

  while (pos < text.length) {
    JS_STATIC_RE.lastIndex = pos;
    const match = JS_STATIC_RE.exec(text);
    if (match === null) {
      return text[pos] ?? "";
    }
    const tok = match[0];
    pos = JS_STATIC_RE.lastIndex;
    if (/^\s+$/.test(tok) || tok.startsWith("//") || tok.startsWith("/*")) {
      continue;
    }
    const top = stack[stack.length - 1];
    const prevLast = prev.length > 0 ? prev[prev.length - 1]! : " ";
    if (
      tok === "[" &&
      ((top === "{" && (prev === "{" || prev === ",")) ||
        (!JS_KEYWORDS.has(prev) && JS_VALUE_END_RE.test(prevLast)))
    ) {
      return tok;
    }
    if (tok === "{" || tok === "[" || tok === "(") {
      stack.push(tok);
    } else if ((tok === "}" || tok === "]" || tok === ")") && stack.length > 0) {
      stack.pop();
    }
    prev = tok;
  }
  return null;
};

const hasForbiddenExtends = (text: string): boolean => {
  const allowedStarts = new Set<number>();
  EXPO_EXTENDS_RE.lastIndex = 0;
  let expoMatch: RegExpExecArray | null;
  while ((expoMatch = EXPO_EXTENDS_RE.exec(text)) !== null) {
    // Capture group 1 (`extends`) starts immediately after the opening `"`
    allowedStarts.add(expoMatch.index + 1);
  }
  EXTENDS_RE.lastIndex = 0;
  let extMatch: RegExpExecArray | null;
  while ((extMatch = EXTENDS_RE.exec(text)) !== null) {
    if (!allowedStarts.has(extMatch.index)) {
      return true;
    }
  }
  return false;
};

const findConfigProblem = (filePath: string, text: string): string | null => {
  if (text.includes("\\")) {
    return "has a backslash (an escape or a line continuation) that Factory does not read";
  }
  const low = text.toLowerCase();
  const aliasToken = ALIAS_TOKENS.find((tok) => low.includes(tok));
  if (aliasToken !== undefined) {
    return `has the alias text ${aliasToken}`;
  }
  if (hasForbiddenExtends(text)) {
    return "extends a file other than expo/tsconfig.base";
  }
  const name = basename(filePath);
  if (!name.endsWith(".json") && name !== ".babelrc") {
    const ch = findJsConfigProblem(text);
    if (ch !== null) {
      return `has JavaScript that Factory does not read as plain text (${ch})`;
    }
  }
  return null;
};

const findBabelKeyProblem = (text: string): string | null => {
  if (UNICODE_ESCAPE_RE.test(text)) {
    return "has a \\u escape that Factory does not read";
  }
  if (!BABEL_KEY_RE.test(text)) {
    return null;
  }
  const low = text.toLowerCase();
  const aliasToken = ALIAS_TOKENS.find((tok) => low.includes(tok));
  if (aliasToken !== undefined) {
    return `has the alias text ${aliasToken}`;
  }
  if (hasForbiddenExtends(text)) {
    return "extends a file other than expo/tsconfig.base";
  }
  return null;
};

const basename = (p: string): string => {
  const idx = p.lastIndexOf("/");
  return idx === -1 ? p : p.slice(idx + 1);
};

const dirname = (p: string): string => {
  const idx = p.lastIndexOf("/");
  return idx === -1 ? "" : p.slice(0, idx);
};

/** Exact equivalent of Python's `posixpath.normpath(posixpath.join(baseDir, rel))`. */
const posixJoinAndNorm = (baseDir: string, rel: string): string => {
  const joined = rel.startsWith("/") ? rel : baseDir === "" ? rel : `${baseDir}/${rel}`;
  const isAbs = joined.startsWith("/");
  const parts = joined.split("/");
  const stack: Array<string> = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  const normalized = (isAbs ? "/" : "") + stack.join("/");
  return normalized === "" ? "." : normalized;
};

const baseReasons = (
  files: ReadonlyArray<readonly [string, string | Uint8Array]>,
  safePaths: ReadonlyArray<string>,
): Array<string> => {
  const namers = buildNamers(safePaths);
  const out: Array<string> = [];

  for (const [filePath, body] of files) {
    const text = decodeBody(body);
    const named = namers.filter(({ rx }) => rx.test(text)).map(({ seg }) => seg);
    if (named.length > 0) {
      out.push(`${filePath} names ${named.join(", ")}`);
    }
    const name = basename(filePath);
    let why: string | null = null;
    if (ALIAS_FILES.some((pat) => globMatch(pat, name))) {
      why = findConfigProblem(filePath, text);
    } else if (name.toLowerCase() === "package.json") {
      why = findBabelKeyProblem(text);
    }
    if (why !== null) {
      out.push(`${filePath} ${why}`);
    }
  }
  return out;
};

const filterRelativeNames = (names: ReadonlyArray<string | null>): Array<string | null> => {
  const out: Array<string | null> = [];
  for (let n of names) {
    if (n !== null && n.startsWith("module:")) {
      n = n.slice("module:".length);
    }
    if (
      n === null ||
      n === "." ||
      n === ".." ||
      n.startsWith("./") ||
      n.startsWith("../") ||
      n.startsWith("/")
    ) {
      out.push(n);
    }
  }
  return out;
};

const extractJsLoadedNames = (filePath: string, text: string): Array<string | null> => {
  const out: Array<string | null> = [];

  CALL_RE.lastIndex = 0;
  while (CALL_RE.exec(text) !== null) {
    CALL_ARG_RE.lastIndex = CALL_RE.lastIndex;
    const argMatch = CALL_ARG_RE.exec(text);
    out.push(argMatch !== null ? (argMatch[2] ?? "") : null);
  }

  STATIC_NAME_RE.lastIndex = 0;
  let staticMatch: RegExpExecArray | null;
  while ((staticMatch = STATIC_NAME_RE.exec(text)) !== null) {
    const name = staticMatch[1] !== undefined ? staticMatch[1] : (staticMatch[2] ?? "");
    out.push(name.includes("\\") ? null : name);
  }

  const name = basename(filePath);
  if (BABEL_FILES.some((pat) => globMatch(pat, name))) {
    QUOTED_RE.lastIndex = 0;
    let qMatch: RegExpExecArray | null;
    while ((qMatch = QUOTED_RE.exec(text)) !== null) {
      out.push(qMatch[1] !== undefined ? qMatch[1] : (qMatch[2] ?? ""));
    }
  }

  return filterRelativeNames(out);
};

const extractManifestNames = (text: string): Array<string | null> => {
  const out: Array<string | null> = [];
  JSON_STRING_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_STRING_RE.exec(text)) !== null) {
    try {
      const parsed: unknown = JSON.parse(`"${match[1] ?? ""}"`);
      out.push(typeof parsed === "string" ? parsed : null);
    } catch {
      out.push(null);
    }
  }
  return filterRelativeNames(out);
};

const resolveRelativeInTree = (
  tree: ReadonlyMap<string, string>,
  baseDir: string,
  name: string,
): { readonly how: "outside" | "missing" | "ok"; readonly found: ReadonlyArray<string> } => {
  if (name.startsWith("/")) {
    return { how: "outside", found: [] };
  }
  const target = posixJoinAndNorm(baseDir, name);
  if (target === ".." || target.startsWith("../")) {
    return { how: "outside", found: [] };
  }
  const stem = target === "." ? "" : `${target}/`;
  if (target !== "." && tree.has(`${stem}package.json`)) {
    return { how: "missing", found: [] };
  }
  const candidates: Array<string> = [];
  if (target !== ".") {
    candidates.push(target);
    for (const s of RESOLVE_SUFFIXES) {
      candidates.push(`${target}${s}`);
    }
  }
  for (const s of RESOLVE_SUFFIXES) {
    candidates.push(`${stem}index${s}`);
  }
  const found = candidates.filter((c) => tree.has(c));
  if (found.length === 0 || found.some((c) => !REGULAR_MODES.includes(tree.get(c) ?? ""))) {
    return { how: "missing", found: [] };
  }
  return { how: "ok", found };
};

const delegateReasons = (
  files: ReadonlyArray<readonly [string, string | Uint8Array]>,
  tree: ReadonlyMap<string, string>,
): Array<string> => {
  const out: Array<string> = [];
  const seenReasons = new Set<string>();
  const addReason = (reason: string) => {
    if (!seenReasons.has(reason)) {
      seenReasons.add(reason);
      out.push(reason);
    }
  };

  for (const [filePath, body] of files) {
    const name = basename(filePath);
    const lowName = name.toLowerCase();
    const text = decodeBody(body);

    let refs: Array<string | null>;
    if (
      JS_SUFFIXES.some((s) => lowName.endsWith(s)) ||
      BABEL_FILES.some((pat) => globMatch(pat, name))
    ) {
      refs = extractJsLoadedNames(filePath, text);
    } else if (lowName === "package.json" && BABEL_KEY_RE.test(text)) {
      refs = extractManifestNames(text);
    } else {
      continue;
    }

    const baseDir = dirname(filePath);
    const uniqueRefs = Array.from(new Set(refs));
    for (const ref of uniqueRefs) {
      if (ref === null) {
        addReason(`${filePath} loads a file by a name that is not one plain string`);
        continue;
      }
      const { how, found } = resolveRelativeInTree(tree, baseDir, ref);
      if (how === "outside") {
        addReason(`${filePath} loads ${ref}, which is outside the repository`);
      } else if (how === "missing") {
        addReason(`${filePath} loads ${ref}, which Factory cannot find as one file`);
      } else {
        const off = found.filter((f) => operatorPattern(f) === null);
        if (off.length > 0) {
          addReason(
            `${filePath} loads ${ref} (${off.join(", ")}), which is not on the operator list`,
          );
        }
      }
    }
  }
  return out;
};

const linkReasons = (
  links: ReadonlyArray<BaseLinkEntry>,
  safePaths: ReadonlyArray<string>,
): Array<string> => {
  const dirs = safeDirs(safePaths);
  const namers = buildNamers(safePaths);
  const out: Array<string> = [];

  for (const { path: linkPath, mode, target } of links) {
    const what = mode === "160000" ? "a submodule" : "a symbolic link";
    const segs = linkPath.split("/");
    const underOperatorDir = segs.some((seg) => OPERATOR_DIRS.includes(seg.toLowerCase()));
    const underSafe = startsWithAny(`${linkPath}/`, dirs);
    const parentOfSafe = dirs.some((d) => d.startsWith(`${linkPath}/`));

    if (operatorPattern(linkPath) !== null || underOperatorDir || underSafe || parentOfSafe) {
      out.push(`${linkPath} is ${what}`);
    } else if (mode === "120000" && namers.some(({ rx }) => rx.test(decodeBody(target)))) {
      out.push(`${linkPath} is a symbolic link to a safe path`);
    }
  }
  return out;
};

const baseDecision = (reasons: ReadonlyArray<string>): YoloSafeDecision => {
  if (reasons.length > 0) {
    return {
      ok: false,
      note: BASE_NOTE_TEMPLATE.replace("{paths}", formatShownPaths(reasons)),
      paths: [...reasons],
    };
  }
  return { ok: true, note: "", paths: [] };
};

/**
 * Rule 4 base check on trusted merge-base files.
 * Fails closed (`NOT_CHECKED` or `BASE_NOTE`) on any ambiguity, unreadable operator file, size cap
 * breach, alias token, dynamic require/import, escaping relative import, or unsafe symlink/submodule.
 */
export const evaluateYoloSafeBase = (
  baseFiles: ReadonlyArray<BaseFileEntry>,
  safePaths: ReadonlyArray<string>,
): YoloSafeDecision => {
  const usable = usableSafePaths(safePaths);
  if (usable.length === 0 || baseFiles.length === 0) {
    return { ok: false, note: NOT_CHECKED, paths: [] };
  }

  try {
    const tree = new Map<string, string>();
    const operatorEntries: Array<BaseFileEntry> = [];
    const specialEntries: Array<BaseFileEntry> = [];

    for (const entry of baseFiles) {
      if (
        !canonicalRepoPath(entry.path) ||
        tree.has(entry.path) ||
        (!REGULAR_MODES.includes(entry.mode) && !LINK_MODES.includes(entry.mode))
      ) {
        return { ok: false, note: NOT_CHECKED, paths: [] };
      }
      tree.set(entry.path, entry.mode);
      if (REGULAR_MODES.includes(entry.mode) && operatorPattern(entry.path) !== null) {
        operatorEntries.push(entry);
      } else if (LINK_MODES.includes(entry.mode)) {
        specialEntries.push(entry);
      }
    }

    const toRead = [
      ...operatorEntries,
      ...specialEntries.filter((entry) => entry.mode === "120000"),
    ];
    let totalBytes = 0;
    for (const entry of toRead) {
      if (entry.content === undefined || entry.content === null) {
        // Missing content for a required operator file or symlink target -> fail closed
        return { ok: false, note: NOT_CHECKED, paths: [] };
      }
      const size = bodyByteLength(entry.content);
      if ((entry.size !== undefined && entry.size !== size) || size > MAX_BASE_FILE) {
        return { ok: false, note: NOT_CHECKED, paths: [] };
      }
      totalBytes += size;
      if (totalBytes > MAX_BASE_TOTAL) {
        return { ok: false, note: NOT_CHECKED, paths: [] };
      }
    }

    const files: Array<readonly [string, string | Uint8Array]> = operatorEntries.map((e) => [
      e.path,
      e.content!,
    ]);
    const links: Array<BaseLinkEntry> = specialEntries.map((e) => ({
      path: e.path,
      mode: e.mode,
      target: e.mode === "120000" ? (e.content ?? null) : null,
    }));

    const reasons = [
      ...linkReasons(links, usable),
      ...baseReasons(files, usable),
      ...delegateReasons(files, tree),
    ];
    return baseDecision(reasons);
  } catch {
    return { ok: false, note: NOT_CHECKED, paths: [] };
  }
};

/**
 * Full Partial YOLO evaluation combining Rules 1-4: usable safe paths, changed-path checks,
 * symlink/submodule guards, and merge-base operator inspection.
 */
export const evaluateYoloSafeDiff = (
  changedPaths: ReadonlyArray<string>,
  linkPaths: ReadonlyArray<string>,
  safePaths: ReadonlyArray<string>,
  baseFiles: ReadonlyArray<BaseFileEntry>,
): YoloSafeDecision => {
  const usable = usableSafePaths(safePaths);
  const pathCheck = pathsDecision(changedPaths, linkPaths, usable);
  if (!pathCheck.ok) {
    return pathCheck;
  }
  const baseCheck = evaluateYoloSafeBase(baseFiles, usable);
  return baseCheck.ok ? pathCheck : baseCheck;
};

const GIT_YOLO_TIMEOUT_MS = 30_000;
const GIT_YOLO_MAX_BUFFER_BYTES = MAX_BASE_FILE + 1024 * 1024;
const GIT_SHA_RE = /^[0-9a-fA-F]{7,64}$/;

const execGitBuffer = (
  repoPath: string,
  args: ReadonlyArray<string>,
  maxBuffer = GIT_YOLO_MAX_BUFFER_BYTES,
): Buffer | null => {
  try {
    return NodeChildProcess.execFileSync(
      "git",
      [
        "--no-replace-objects",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "advice.detachedHead=false",
        ...args,
      ],
      {
        cwd: repoPath,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: NodeOS.tmpdir(),
          LANG: "C",
          LC_ALL: "C",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
        },
        timeout: GIT_YOLO_TIMEOUT_MS,
        maxBuffer,
      },
    );
  } catch {
    return null;
  }
};

export interface YoloSafeGitDiffResult {
  readonly decision: YoloSafeDecision;
  readonly changedPaths: ReadonlyArray<string>;
  readonly linkPaths: ReadonlyArray<string>;
  readonly diffHash: string;
}

/**
 * Exact TypeScript port of Python `yolo_safe.py:check()`:
 * reads changed paths, modes, link/submodule entries, base tree, and bounded operator/symlink
 * blobs directly from git (`git diff --raw`, `git ls-tree -r`, `git cat-file blob <object>`),
 * failing closed (`NOT_CHECKED`) on any git error, empty diff, empty tree, or size cap violation.
 */
export const checkYoloSafeGitDiff = (
  repoPath: string,
  baseSha: string,
  headSha: string,
  safePaths: ReadonlyArray<string>,
): YoloSafeGitDiffResult => {
  const failClosed = (
    changedPaths: ReadonlyArray<string> = [],
    linkPaths: ReadonlyArray<string> = [],
    diffHash = "",
  ): YoloSafeGitDiffResult => ({
    decision: { ok: false, note: NOT_CHECKED, paths: [] },
    changedPaths,
    linkPaths,
    diffHash,
  });

  if (
    repoPath.trim().length === 0 ||
    !GIT_SHA_RE.test(baseSha.trim()) ||
    !GIT_SHA_RE.test(headSha.trim())
  ) {
    return failClosed();
  }

  const usable = usableSafePaths(safePaths);
  if (usable.length === 0) {
    return failClosed();
  }

  // N-4: Refuse clearance if ANY `refs/replace/*` object replacement exists in the repo,
  // preventing a builder with write access to the repo from falsifying git diff/tree checks.
  const replaceRefsBuf = execGitBuffer(repoPath, ["for-each-ref", "refs/replace/"], 64 * 1024);
  if (replaceRefsBuf === null || replaceRefsBuf.toString("utf8").trim().length > 0) {
    return failClosed();
  }

  // 1. Read exact raw diff (modes + paths, NUL-delimited, no renames) directly from git
  const rawDiffBuf = execGitBuffer(repoPath, [
    "diff",
    "--raw",
    "--no-renames",
    "--no-abbrev",
    "--ignore-submodules=none",
    "--no-ext-diff",
    "-z",
    baseSha.trim(),
    headSha.trim(),
  ]);
  if (rawDiffBuf === null) {
    return failClosed();
  }

  const diffHash = NodeCrypto.createHash("sha256").update(rawDiffBuf).digest("hex");
  const rawDiffText = rawDiffBuf.toString("utf8");
  const parts = rawDiffText.split("\0");

  const changedPaths: Array<string> = [];
  const linkPaths: Array<string> = [];

  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const filePath = parts[i + 1];
    if (!meta || !filePath) continue;
    // Format: ":<oldMode> <newMode> <oldSha> <newSha> <status>"
    const header = meta.startsWith(":") ? meta.slice(1) : meta;
    const fields = header.trim().split(/\s+/);
    if (fields.length < 5) {
      return failClosed(changedPaths, linkPaths, diffHash);
    }
    const oldMode = fields[0]!;
    const newMode = fields[1]!;
    changedPaths.push(filePath);
    if (
      LINK_MODES.includes(oldMode) ||
      LINK_MODES.includes(newMode) ||
      (oldMode !== "000000" && !REGULAR_MODES.includes(oldMode)) ||
      (newMode !== "000000" && !REGULAR_MODES.includes(newMode))
    ) {
      linkPaths.push(filePath);
    }
  }

  const pathCheck = pathsDecision(changedPaths, linkPaths, usable);
  if (!pathCheck.ok) {
    return {
      decision: pathCheck,
      changedPaths,
      linkPaths,
      diffHash,
    };
  }

  // 2. Read complete merge-base tree directly from git (`git ls-tree -r -z <baseSha>`)
  const lsTreeBuf = execGitBuffer(repoPath, ["ls-tree", "-r", "-z", baseSha.trim()]);
  if (lsTreeBuf === null || lsTreeBuf.length === 0) {
    return failClosed(changedPaths, linkPaths, diffHash);
  }

  const treeEntries = lsTreeBuf
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
  if (treeEntries.length === 0) {
    return failClosed(changedPaths, linkPaths, diffHash);
  }

  const baseFiles: Array<BaseFileEntry> = [];
  let totalReadBytes = 0;

  for (const line of treeEntries) {
    const tabIdx = line.indexOf("\t");
    if (tabIdx === -1) {
      return failClosed(changedPaths, linkPaths, diffHash);
    }
    const left = line.slice(0, tabIdx);
    const filePath = line.slice(tabIdx + 1);
    const metaParts = left.trim().split(/\s+/);
    if (metaParts.length < 3) {
      return failClosed(changedPaths, linkPaths, diffHash);
    }
    const mode = metaParts[0]!;
    const blobSha = metaParts[2]!;

    const needsBlobRead =
      (REGULAR_MODES.includes(mode) && operatorPattern(filePath) !== null) || mode === "120000";

    if (!needsBlobRead) {
      baseFiles.push({ path: filePath, mode });
      continue;
    }

    // Enforce MAX_BASE_FILE and MAX_BASE_TOTAL BEFORE reading blob bytes
    const sizeBuf = execGitBuffer(repoPath, ["cat-file", "-s", blobSha], 1024);
    if (sizeBuf === null) {
      return failClosed(changedPaths, linkPaths, diffHash);
    }
    const blobSize = Number.parseInt(sizeBuf.toString("utf8").trim(), 10);
    if (!Number.isFinite(blobSize) || blobSize < 0 || blobSize > MAX_BASE_FILE) {
      return failClosed(changedPaths, linkPaths, diffHash);
    }
    totalReadBytes += blobSize;
    if (totalReadBytes > MAX_BASE_TOTAL) {
      return failClosed(changedPaths, linkPaths, diffHash);
    }

    const blobContent = execGitBuffer(
      repoPath,
      ["cat-file", "blob", blobSha],
      Math.max(1024, blobSize + 64),
    );
    if (blobContent === null || blobContent.length !== blobSize) {
      return failClosed(changedPaths, linkPaths, diffHash);
    }

    baseFiles.push({
      path: filePath,
      mode,
      content: new Uint8Array(blobContent.buffer, blobContent.byteOffset, blobContent.byteLength),
      size: blobContent.byteLength,
    });
  }

  const baseCheck = evaluateYoloSafeBase(baseFiles, usable);
  return {
    decision: baseCheck.ok ? pathCheck : baseCheck,
    changedPaths,
    linkPaths,
    diffHash,
  };
};
