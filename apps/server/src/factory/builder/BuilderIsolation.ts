// oxlint-disable-next-line effecttsgo/node-builtin-import -- hashes Git objects to check them.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { McpCapability } from "../../mcp/McpInvocationContext.ts";

/**
 * B1-16 (Fable Q6): a builder inherits only these host names; its instance's variables, its own
 * provider profile included, are layered on top. Credentials, the SSH agent socket, the server's
 * provider profiles and any variable added later are absent because they are not listed.
 */
const BUILDER_ALLOWED_VARIABLES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TERM",
  "COLORTERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_COLLATE",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NUMERIC",
  "LC_TIME",
  "TZ",
]);

const PUSH_DISABLED_URL = "factory-builder-push-disabled://";

// Push URL prefixes rewritten to the disabled transport.
const PUSH_URL_PREFIXES = ["/", "file://", "https://", "http://", "ssh://", "git://", "git@"];

// Through GIT_CONFIG_COUNT, above every config file: no credential helper, and origin's push URL
// reset to a transport that does not exist. The prefix rewrites only add depth; a relative path,
// an scp-style host or another remote's pushurl gets past them. Having no credentials stops a
// publication push; the builder user is the boundary.
const BUILDER_GIT_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = [
  ["user.name", "Factory Builder"],
  ["user.email", "builder@factory.invalid"],
  ["credential.helper", ""],
  ["core.askPass", ""],
  ["remote.origin.pushurl", ""],
  ["remote.origin.pushurl", PUSH_DISABLED_URL],
  ...PUSH_URL_PREFIXES.map((prefix) => [`url.${PUSH_DISABLED_URL}.pushInsteadOf`, prefix] as const),
];

/**
 * B1-20 (Fable 2026-12-08 06:15 UTC): factory Bash timeout constants, never inherited from host
 * (not in BUILDER_ALLOWED_VARIABLES) and applied again after provider-instance environment merging
 * (Sol S3) so neither host nor instance config can lower or delete them on a builder session.
 */
export const BUILDER_BASH_TIMEOUT_ENV: Readonly<Record<string, string>> = {
  BASH_DEFAULT_TIMEOUT_MS: "1200000",
  BASH_MAX_TIMEOUT_MS: "1200000",
};

/**
 * Claude Code tools that start model work after the builder's metered turn has settled: a timer,
 * a watcher, a cron job, a cloud trigger or a background workflow wakes the CLI, which calls the
 * model before T3 can gate it. Background Bash and Agent go through the switches below.
 */
export const BUILDER_CLAUDE_DISALLOWED_TOOLS: ReadonlyArray<string> = [
  "Monitor",
  "ScheduleWakeup",
  "CronCreate",
  "CronDelete",
  "CronList",
  "RemoteTrigger",
  "Workflow",
];

/**
 * Claude Code builds whose code was searched for the switch, tool and settings names above (the SDK
 * bundle and the CLI installed on the build Mac). Behaviour is confirmed only by the manual check.
 */
const BUILDER_CLAUDE_CHECKED_VERSIONS: ReadonlySet<string> = new Set(["2.1.321", "2.1.337"]);

/** The plain warning a builder logs when its CLI is not one of those builds. */
export const builderClaudeVersionWarning = (version: string | undefined): string | undefined =>
  version !== undefined && BUILDER_CLAUDE_CHECKED_VERSIONS.has(version)
    ? undefined
    : `Factory builder started on Claude Code ${version ?? "(unknown version)"}, whose builder switches (no background tasks, cron, workflows or worktree hooks) were not checked for this version.`;

/**
 * Claude Code switches for a builder: no background Bash, Agent or MCP task (and no automatic
 * backgrounding of a long command), no cron, no workflows, no background memory writes.
 */
export const BUILDER_CLAUDE_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: "1",
};

/**
 * Codex config a builder runs with whatever the user's config.toml says: no native subagents
 * (their turns land on child threads no dispatch prices), no background memory model calls, no
 * hooks, goals, plugins or apps, and no hosted image generation.
 */
export const BUILDER_CODEX_CONFIG: Readonly<Record<string, boolean | number>> = {
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  // Catalog models declaring multi_agent_version still get agent tools without this.
  "agents.enabled": false,
  "features.memories": false,
  "features.hooks": false,
  "features.goals": false,
  "features.plugins": false,
  "features.apps": false,
  "features.image_generation": false,
  // Factory sends the repository's AGENTS.md from the admitted commit in the step prompt. Codex's
  // own read would load it twice, from a checkout the builder can rewrite between turns.
  project_doc_max_bytes: 0,
};

export const MAX_REPO_INSTRUCTION_CHARS = 64 * 1024;
const MAX_LINK_HOPS = 8;
// Bound the memory a hostile or huge tree can take; past them the builder gets no instructions.
const MAX_TREE_ENTRIES = 1_000_000;
const MAX_TREE_LISTING_CHARS = 256 * 1024 * 1024;
const INSTRUCTION_FILE_ORDER = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"];

interface GitOutput {
  readonly stdout: string;
  readonly code: number;
}

/** A path relative to the repository root, or null when it leaves the repository. */
const inRepository = (fromDirectory: string, target: string): string | null => {
  if (target.startsWith("/")) return null;
  const parts = fromDirectory === "" ? [] : fromDirectory.split("/");
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") parts.push(segment);
    else if (parts.pop() === undefined) return null;
  }
  return parts.length === 0 ? null : parts.join("/");
};

const directoryOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** Where a file applies: `.claude/CLAUDE.md` speaks for the folder that holds `.claude`. */
const scopeOf = (path: string) => {
  const directory = directoryOf(path);
  return path.endsWith(".claude/CLAUDE.md") ? directoryOf(directory) : directory;
};

// Dot-folders hold tooling and vendored copies whose instructions are not this repository's.
const isInstructionFile = (path: string) =>
  path === ".claude/CLAUDE.md" ||
  (/(^|\/)(AGENTS|CLAUDE)\.md$/.test(path) && !/(^|\/)\./.test(path));

/** A Git object id, SHA-1 or SHA-256 to match the id it should have. */
const gitObjectId = (type: string, body: Buffer, expected: string) =>
  NodeCrypto.createHash(expected.length === 64 ? "sha256" : "sha1")
    .update(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]))
    .digest("hex");

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
}

/**
 * Reads `ls-tree -r -t -z` records one at a time and rebuilds each tree object from its listed
 * entries, in Git's stored order, to check it hashes to its id. Git lists a tree's entries right
 * after the tree itself, so a tree is checked as soon as the listing leaves it and only the open
 * trees are held. Keeps the non-tree entries; null when any tree does not match.
 */
const makeTreeVerifier = (rootTree: string) => {
  const entries = new Map<string, TreeEntry>();
  const open: Array<{ path: string; sha: string; body: Array<Buffer> }> = [
    { path: "", sha: rootTree, body: [] },
  ];
  let failed = false;
  let listed = 0;
  const close = () => {
    const tree = open.pop()!;
    if (gitObjectId("tree", Buffer.concat(tree.body), tree.sha) !== tree.sha) failed = true;
  };
  const add = (record: string) => {
    if (failed) return false;
    const match = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(record);
    listed += record.length;
    if (match === null || entries.size >= MAX_TREE_ENTRIES || listed > MAX_TREE_LISTING_CHARS) {
      failed = true;
      return false;
    }
    const [, mode, type, sha, path] = match as unknown as [string, string, string, string, string];
    const parent = directoryOf(path);
    while (open.length > 0 && open.at(-1)!.path !== parent) close();
    if (failed || open.length === 0) {
      failed = true;
      return false;
    }
    const name = path.slice(path.lastIndexOf("/") + 1);
    open
      .at(-1)!
      .body.push(Buffer.from(`${mode.replace(/^0+/, "")} ${name}\0`), Buffer.from(sha, "hex"));
    if (type === "tree") open.push({ path, sha, body: [] });
    else entries.set(path, { mode, type, sha });
    return true;
  };
  const finish = () => {
    while (open.length > 0 && !failed) close();
    return failed ? null : entries;
  };
  return { add, finish };
};

/**
 * Instructions come from Git objects at the admitted revision, never the checkout a builder can
 * rewrite. Per folder `AGENTS.md` leads and a differing `CLAUDE.md` is added; links and imports
 * resolve inside the repository; duplicates collapse; files past the cap are named, not cut.
 */
export const readBuilderRepoInstructions = Effect.fn("readBuilderRepoInstructions")(function* <
  E,
>(input: {
  readonly git: (args: ReadonlyArray<string>) => Effect.Effect<GitOutput, E>;
  /** Git with each NUL-terminated record handed over as it arrives; false stops it. */
  readonly streamRecords: (
    args: ReadonlyArray<string>,
    onRecord: (record: string) => boolean,
  ) => Effect.Effect<{ readonly code: number }, E>;
  readonly revision: string;
}) {
  const { git, streamRecords, revision } = input;
  // The builder can write to the object store, and Git does not check what it reads back, so
  // the commit, every tree and every blob used is hashed here against the admitted revision.
  const commit = yield* git(["cat-file", "commit", revision]);
  const rootTree = /^tree ([0-9a-f]+)$/m.exec(commit.stdout)?.[1];
  if (commit.code !== 0 || rootTree === undefined) return undefined;
  if (gitObjectId("commit", Buffer.from(commit.stdout), revision) !== revision) return undefined;
  // Streamed: a large repository's listing outgrows any buffer held whole.
  const verifier = makeTreeVerifier(rootTree);
  const listing = yield* streamRecords(
    ["ls-tree", "-r", "-t", "-z", "--full-tree", rootTree],
    verifier.add,
  );
  if (listing.code !== 0) return undefined;
  const entries = verifier.finish();
  if (entries === null) return undefined;
  const files = [...entries.keys()].filter(
    (path) => entries.get(path)!.type === "blob" && isInstructionFile(path),
  );
  if (files.length === 0) return undefined;

  const blob = Effect.fnUntraced(function* (sha: string) {
    const out = yield* git(["cat-file", "blob", sha]);
    return out.code === 0 && gitObjectId("blob", Buffer.from(out.stdout), sha) === sha
      ? out.stdout
      : null;
  });
  // Follow links inside the repository; a link out of it, or a loop, reads as missing.
  const resolve = Effect.fnUntraced(function* (path: string) {
    let current = path;
    for (let hop = 0; hop <= MAX_LINK_HOPS; hop++) {
      const entry = entries.get(current);
      if (entry === undefined || entry.type !== "blob") return null;
      if (entry.mode !== "120000") return entry.sha;
      const target = yield* blob(entry.sha);
      const next = target === null ? null : inRepository(directoryOf(current), target);
      if (next === null) return null;
      current = next;
    }
    return null;
  });

  const byScope = new Map<string, Array<string>>();
  for (const path of files)
    byScope.set(scopeOf(path), [...(byScope.get(scopeOf(path)) ?? []), path]);
  const scopes = [...byScope.keys()].toSorted(
    (a, b) =>
      (a === "" ? 0 : a.split("/").length) - (b === "" ? 0 : b.split("/").length) ||
      a.localeCompare(b),
  );
  const order = (path: string) =>
    INSTRUCTION_FILE_ORDER.findIndex((name) => path === name || path.endsWith(`/${name}`));

  const sections: Array<{ path: string; scope: string; aliases: Array<string>; text: string }> = [];
  const bySha = new Map<string, (typeof sections)[number]>();
  const byText = new Map<string, (typeof sections)[number]>();
  for (const scope of scopes) {
    for (const path of byScope.get(scope)!.toSorted((a, b) => order(a) - order(b))) {
      const sha = yield* resolve(path);
      if (sha === null) continue;
      const same = bySha.get(sha);
      if (same !== undefined) {
        same.aliases.push(path);
        continue;
      }
      const raw = yield* blob(sha);
      if (raw === null) continue;
      const lines: Array<string> = [];
      const pointsTo = new Set<(typeof sections)[number]>();
      for (const line of raw.split("\n")) {
        const target = path.endsWith("CLAUDE.md") ? /^@([^\s~]\S*)\s*$/.exec(line)?.[1] : undefined;
        const importPath = target === undefined ? null : inRepository(directoryOf(path), target);
        const importSha = importPath === null ? null : yield* resolve(importPath);
        const shown = importSha === null ? undefined : bySha.get(importSha);
        if (shown !== undefined) {
          pointsTo.add(shown);
          lines.push(`(See ${shown.path} above.)`);
        } else lines.push((importSha === null ? null : yield* blob(importSha)) ?? line);
      }
      const text = lines.join("\n").trim();
      // A file that only imports one shown file, or repeats one, is that file under another name.
      const onlyImports =
        pointsTo.size === 1 && lines.every((line) => line.trim() === "" || line.startsWith("(See "))
          ? [...pointsTo][0]
          : undefined;
      const sameText = onlyImports ?? byText.get(text);
      if (sameText !== undefined) {
        sameText.aliases.push(path);
        bySha.set(sha, sameText);
        continue;
      }
      if (text === "") continue;
      const section = { path, scope, aliases: [], text };
      sections.push(section);
      bySha.set(sha, section);
      byText.set(text, section);
    }
  }

  const rendered: Array<string> = [];
  const leftOut: Array<string> = [];
  let length = 0;
  for (const section of sections) {
    const applies = section.scope === "" ? "whole repository" : `files under ${section.scope}/`;
    const also = section.aliases.length > 0 ? `; same as ${section.aliases.join(", ")}` : "";
    const block = `--- ${section.path} (${applies}${also}) ---\n${section.text}`;
    if (length + block.length + 2 > MAX_REPO_INSTRUCTION_CHARS) {
      leftOut.push(section.path);
      continue;
    }
    rendered.push(block);
    length += block.length + 2;
  }
  if (leftOut.length > 0)
    rendered.push(
      `Left out to stay within ${MAX_REPO_INSTRUCTION_CHARS / 1024} KiB. Read them in the worktree if your work touches their folders: ${leftOut.join(", ")}.`,
    );
  return rendered.length > 0 ? rendered.join("\n\n") : undefined;
});

/** The builder's base environment, before the provider instance's variables. */
export const builderEnvironment = (host: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(host)) {
    if (value !== undefined && BUILDER_ALLOWED_VARIABLES.has(name)) environment[name] = value;
  }
  environment.GIT_TERMINAL_PROMPT = "0";
  environment.GIT_CONFIG_GLOBAL = "/dev/null";
  environment.GIT_CONFIG_NOSYSTEM = "1";
  environment.GIT_CONFIG_COUNT = String(BUILDER_GIT_CONFIG.length);
  BUILDER_GIT_CONFIG.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  Object.assign(environment, BUILDER_BASH_TIMEOUT_ENV);
  return environment;
};

/**
 * MCP families a builder thread never gets: publication goes through the dispatcher only, and the
 * browser and device tools could act through accounts signed in there (D9 Condition 3).
 */
const BUILDER_WITHHELD_MCP_CAPABILITIES: ReadonlySet<McpCapability> = new Set([
  "pull-requests",
  "issues",
  "preview",
  "device",
]);

/**
 * D9 Condition 3 (Fable 2026-12-07 20:42 UTC): the only T3 tools a builder may list or call; a new
 * upstream tool is withheld until added here. Nothing that publishes, writes outside, changes MCP
 * or settings, acts on another thread, or reaches the network from a page (`html_preview`, Sol S2).
 */
export const BUILDER_MCP_TOOLS: ReadonlySet<string> = new Set([
  // Its own work. No child threads: their turns have no dispatch, so no cap or price covers them.
  "orchestrator_capabilities",
  "task_status",
  "task_cancel",
  "t3_background_wait",
  "t3_submit_output",
  // Reads.
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_wait",
  "t3_thread_search",
  "t3_project_list",
  "t3_project_read",
  "t3_worktree_list",
  "t3_worktree_status",
  "t3_environment_read",
  // Deferred tool listing; a call through it is held to this list too.
  "tool_search",
  "tool_call",
]);

/** Steering's disposable publish fixture tool (§ 3.7); it reaches only a local target. */
export const BUILDER_PUBLISH_FIXTURE_TOOL = "factory_fixture_publish";

/**
 * The tools a builder may use (Fable 2026-12-07 21:56 UTC): the fixture's tool joins the list
 * only while the fixture is on. Pass `FactoryPublishFixture.enabled`, the switch that registers it.
 */
export const builderAllowedMcpTools = (publishFixtureEnabled: boolean): ReadonlySet<string> =>
  publishFixtureEnabled
    ? new Set([...BUILDER_MCP_TOOLS, BUILDER_PUBLISH_FIXTURE_TOOL])
    : BUILDER_MCP_TOOLS;

export const builderMcpCapabilities = (
  capabilities: ReadonlySet<McpCapability>,
): ReadonlySet<McpCapability> =>
  new Set([...capabilities].filter((name) => !BUILDER_WITHHELD_MCP_CAPABILITIES.has(name)));

/**
 * The run-as-builder switch. Off (null) until Chris creates the unprivileged builder user and
 * its sign-in; the machine change is his (Fable Q6). Until then a builder on this Mac can still
 * read other projects' credential files.
 */
export const FactoryBuilderConfig = Schema.Struct({
  runAsUser: Schema.NullOr(
    Schema.String.check(Schema.isPattern(/^(?!root$)[a-z_][a-z0-9_-]{0,31}$/)),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type FactoryBuilderConfig = typeof FactoryBuilderConfig.Type;

const decodeBuilderConfig = Schema.decodeUnknownSync(FactoryBuilderConfig);

// Set by sudo for the target user, so never carried over from the server's user.
const TARGET_USER_VARIABLES: ReadonlySet<string> = new Set(["HOME", "USER", "LOGNAME", "SHELL"]);

/**
 * How to launch a builder process. With `runAsUser`, through `sudo -n` (sudoers allows only that
 * user), carrying over the builder environment except what belongs to the target user.
 */
export const builderLaunch = (
  config: FactoryBuilderConfig,
  launch: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
  },
): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} => {
  const { runAsUser } = decodeBuilderConfig(config);
  // Instance settings are merged after builderEnvironment. Restore Git policy at spawn.
  const isolated = Object.fromEntries(
    Object.entries(launch.env).filter(([name]) => !/^(GIT_|SSH_|GH_|GITHUB_)/i.test(name)),
  );
  Object.assign(isolated, builderEnvironment({}));
  if (runAsUser === null) return { ...launch, env: isolated };
  const env = Object.fromEntries(
    Object.entries(isolated).filter(([name]) => !TARGET_USER_VARIABLES.has(name)),
  );
  const carried = Object.keys(env);
  return {
    // By absolute path: the launch environment's PATH must not choose what performs the switch.
    command: "/usr/bin/sudo",
    args: [
      "-n",
      "-H",
      "-u",
      runAsUser,
      ...(carried.length > 0 ? [`--preserve-env=${carried.toSorted().join(",")}`] : []),
      "--",
      launch.command,
      ...launch.args,
    ],
    env,
  };
};
