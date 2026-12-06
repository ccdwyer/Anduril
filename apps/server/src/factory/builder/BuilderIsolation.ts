import * as Schema from "effect/Schema";

import type { McpCapability } from "../../mcp/McpInvocationContext.ts";

/**
 * B1-16 (Fable Q6, 2026-12-06 00:55 UTC), part one: what a builder process inherits. It starts
 * empty and takes only these names from the host; the provider instance's own variables are
 * layered on top by the caller. Credential variables (GitHub, 1Password, cloud, the SSH agent
 * socket) are absent because they are not listed, and so is any variable added later.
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
  "TZ",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
]);

const isAllowed = (name: string) => BUILDER_ALLOWED_VARIABLES.has(name) || name.startsWith("LC_");

const PUSH_DISABLED_URL = "factory-builder-push-disabled://";

// Prefixes a push URL can start with; each is rewritten to the disabled transport.
const PUSH_URL_PREFIXES = ["/", "file://", "https://", "http://", "ssh://", "git://", "git@"];

/**
 * Git config for every git a builder runs, through `GIT_CONFIG_COUNT`, which outranks every
 * config file. An empty `credential.helper` drops the helpers configured below it, an empty
 * `pushurl` drops origin's, and the rest send pushes to a transport that does not exist.
 * Worktree-scoped config would need `extensions.worktreeConfig` on the user's shared repository.
 */
const BUILDER_GIT_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = [
  ["credential.helper", ""],
  ["core.askPass", ""],
  ["remote.origin.pushurl", ""],
  ["remote.origin.pushurl", PUSH_DISABLED_URL],
  ...PUSH_URL_PREFIXES.map((prefix) => [`url.${PUSH_DISABLED_URL}.pushInsteadOf`, prefix] as const),
];

/** The builder's base environment, before the provider instance's variables. */
export const builderEnvironment = (host: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(host)) {
    if (value !== undefined && isAllowed(name)) environment[name] = value;
  }
  environment.GIT_TERMINAL_PROMPT = "0";
  environment.GIT_CONFIG_NOSYSTEM = "1";
  environment.GIT_CONFIG_COUNT = String(BUILDER_GIT_CONFIG.length);
  BUILDER_GIT_CONFIG.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return environment;
};

/** MCP families a builder thread never gets: publication goes through the dispatcher only. */
const BUILDER_WITHHELD_MCP_CAPABILITIES: ReadonlySet<McpCapability> = new Set([
  "pull-requests",
  "issues",
]);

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
  runAsUser: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-z_][a-z0-9_-]{0,31}$/))),
});
export type FactoryBuilderConfig = typeof FactoryBuilderConfig.Type;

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
  if (config.runAsUser === null) return launch;
  const carried = Object.keys(launch.env).filter((name) => !TARGET_USER_VARIABLES.has(name));
  const env = Object.fromEntries(
    Object.entries(launch.env).filter(([name]) => !TARGET_USER_VARIABLES.has(name)),
  );
  return {
    command: "sudo",
    args: [
      "-n",
      "-H",
      "-u",
      config.runAsUser,
      ...(carried.length > 0 ? [`--preserve-env=${carried.toSorted().join(",")}`] : []),
      "--",
      launch.command,
      ...launch.args,
    ],
    env,
  };
};
