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

/** The builder's base environment, before the provider instance's variables. */
export const builderEnvironment = (host: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(host)) {
    if (value !== undefined && BUILDER_ALLOWED_VARIABLES.has(name)) environment[name] = value;
  }
  environment.GIT_TERMINAL_PROMPT = "0";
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
  // Its own work and its delegated children, which inherit the builder role.
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_background_wait",
  "t3_submit_output",
  // Top-level threads it starts are builders or do not start (Q7, Fable 18:47 UTC).
  "create_threads",
  "t3_thread_launch",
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
  runAsUser: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-z_][a-z0-9_-]{0,31}$/))).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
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
    // By absolute path: the launch environment's PATH must not choose what performs the switch.
    command: "/usr/bin/sudo",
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
