// @effect-diagnostics nodeBuiltinImport:off -- the fixture runs real git synchronously in a disposable directory.
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

import {
  BUILDER_MCP_TOOLS,
  builderEnvironment,
  builderLaunch,
  builderMcpCapabilities,
  FactoryBuilderConfig,
} from "./BuilderIsolation.ts";

const decodeConfig = Schema.decodeSync(FactoryBuilderConfig);

// Every credential here is fabricated at run time; nothing reads the user's own configuration.
const fabricated = `fabricated-${NodeCrypto.randomUUID()}`;

// Credential variables A-5 found in a stock server environment, each set to the fabricated value.
const CREDENTIAL_VARIABLES = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "OP_SERVICE_ACCOUNT_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
];
const fabricatedCredentials = Object.fromEntries(
  CREDENTIAL_VARIABLES.map((name) => [name, fabricated]),
);

describe("builder environment", () => {
  const host: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/fabricated",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    SSH_AUTH_SOCK: "/tmp/fabricated-agent.sock",
    GIT_CONFIG_GLOBAL: "/tmp/fabricated-gitconfig",
    FACTORY_B1_16_ADDED_LATER: "a variable nobody listed",
    LC_FACTORY_ADDED_LATER: "a locale-shaped variable nobody listed",
    CLAUDE_CONFIG_DIR: "/Users/fabricated/.claude",
    CODEX_HOME: "/Users/fabricated/.codex",
    ...fabricatedCredentials,
  };

  it("keeps only listed variables, so a variable added later is absent by default", () => {
    const environment = builderEnvironment(host);
    assert.strictEqual(environment.PATH, "/usr/bin:/bin");
    assert.strictEqual(environment.HOME, "/Users/fabricated");
    assert.strictEqual(environment.LC_ALL, "en_US.UTF-8");
    for (const name of [
      ...CREDENTIAL_VARIABLES,
      "SSH_AUTH_SOCK",
      "GIT_CONFIG_GLOBAL",
      "FACTORY_B1_16_ADDED_LATER",
      "LC_FACTORY_ADDED_LATER",
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
    ]) {
      assert.isUndefined(environment[name], name);
    }
    assert.notInclude(JSON.stringify(environment), fabricated);
  });

  // B1-20 (Fable 2026-12-08 06:15 UTC): hardcoded factory constants, never inherited from host.
  it("sets 1,200,000 ms Bash timeout constants and never inherits host values", () => {
    const bare = builderEnvironment({});
    assert.strictEqual(bare.BASH_DEFAULT_TIMEOUT_MS, "1200000");
    assert.strictEqual(bare.BASH_MAX_TIMEOUT_MS, "1200000");

    const withHostTimeouts = builderEnvironment({
      BASH_DEFAULT_TIMEOUT_MS: "60000",
      BASH_MAX_TIMEOUT_MS: "9999999",
    });
    assert.strictEqual(withHostTimeouts.BASH_DEFAULT_TIMEOUT_MS, "1200000");
    assert.strictEqual(withHostTimeouts.BASH_MAX_TIMEOUT_MS, "1200000");
  });

  it("withholds the pull request, issue, browser and device tool families", () => {
    assert.deepStrictEqual(
      [
        ...builderMcpCapabilities(
          new Set(["orchestration", "worktree", "pull-requests", "issues", "preview", "device"]),
        ),
      ],
      ["orchestration", "worktree"],
    );
  });

  // D9 Condition 3 (Fable 2026-12-07 20:42 UTC): the exact list, so adding a tool is a decision.
  it("allows a builder exactly these T3 tools", () => {
    assert.deepStrictEqual([...BUILDER_MCP_TOOLS].toSorted(), [
      "create_threads",
      "delegate_task",
      "orchestrator_capabilities",
      "t3_background_wait",
      "t3_environment_read",
      "t3_project_list",
      "t3_project_read",
      "t3_submit_output",
      "t3_thread_launch",
      "t3_thread_list",
      "t3_thread_read",
      "t3_thread_search",
      "t3_thread_wait",
      "t3_worktree_list",
      "t3_worktree_status",
      "task_cancel",
      "task_status",
      "tool_call",
      "tool_search",
    ]);
  });
});

describe("run-as-builder switch", () => {
  const launch = {
    command: "claude",
    args: ["--print"],
    env: { PATH: "/usr/bin", HOME: "/Users/server", GIT_TERMINAL_PROMPT: "0" },
  };

  it("launches as the server's user while off", () => {
    assert.deepStrictEqual(builderLaunch({ runAsUser: null }, launch), launch);
  });

  it("launches through sudo as the builder user, without the server user's home", () => {
    assert.deepStrictEqual(builderLaunch({ runAsUser: "t3builder" }, launch), {
      command: "/usr/bin/sudo",
      args: [
        "-n",
        "-H",
        "-u",
        "t3builder",
        "--preserve-env=GIT_TERMINAL_PROMPT,PATH",
        "--",
        "claude",
        "--print",
      ],
      env: { PATH: "/usr/bin", GIT_TERMINAL_PROMPT: "0" },
    });
  });

  it("carries BASH_DEFAULT_TIMEOUT_MS and BASH_MAX_TIMEOUT_MS via --preserve-env", () => {
    const result = builderLaunch(
      { runAsUser: "t3builder" },
      {
        command: "claude",
        args: ["--print"],
        env: builderEnvironment({ PATH: "/usr/bin", HOME: "/home/server" }),
      },
    );
    const preserveArg = result.args.find((arg) => arg.startsWith("--preserve-env="));
    assert.isDefined(preserveArg);
    const preserved = preserveArg.slice("--preserve-env=".length).split(",");
    assert.include(preserved, "BASH_DEFAULT_TIMEOUT_MS");
    assert.include(preserved, "BASH_MAX_TIMEOUT_MS");
    assert.notInclude(preserved, "HOME");
    assert.strictEqual(result.env.BASH_DEFAULT_TIMEOUT_MS, "1200000");
    assert.strictEqual(result.env.BASH_MAX_TIMEOUT_MS, "1200000");
    assert.isUndefined(result.env.HOME);
  });

  it("accepts only a plain user name", () => {
    const decode = Schema.decodeUnknownExit(FactoryBuilderConfig);
    assert.strictEqual(decode({ runAsUser: "t3builder" })._tag, "Success");
    assert.deepStrictEqual(decodeConfig({}), { runAsUser: null });
    assert.strictEqual(decode({ runAsUser: "root; rm -rf /" })._tag, "Failure");
    assert.strictEqual(decode({ runAsUser: "-u0" })._tag, "Failure");
  });
});

// B1-16 item 4: a disposable fixture with fabricated credentials, run with real git.
describe("builder git fixture", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-b1-16-"));
  const home = NodePath.join(root, "home");
  const helperLog = NodePath.join(root, "helper.log");
  const helper = NodePath.join(root, "fabricated-helper.sh");
  const answer = NodePath.join(root, "fabricated-answer.txt");
  const remote = NodePath.join(root, "remote.git");
  const work = NodePath.join(root, "work");
  // The server's environment as the fixture fabricates it: its own home and global config, no
  // system config, a credential helper that hands out the fabricated value, and token variables.
  const host: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NodePath.join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    FACTORY_B1_16_ADDED_LATER: "a variable nobody listed",
    ...fabricatedCredentials,
  };
  const builder = builderEnvironment(host);
  afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

  const run = (env: NodeJS.ProcessEnv, command: string, args: ReadonlyArray<string>, input = "") =>
    NodeChildProcess.spawnSync(command, args, { cwd: work, env, input, encoding: "utf8" });
  const git = (env: NodeJS.ProcessEnv, ...args: ReadonlyArray<string>) => run(env, "git", args);
  const fill = (env: NodeJS.ProcessEnv) =>
    run(env, "git", ["credential", "fill"], "protocol=https\nhost=example.invalid\n\n");
  const helperCalls = () =>
    NodeFS.existsSync(helperLog)
      ? NodeFS.readFileSync(helperLog, "utf8").trim().split("\n").length
      : 0;
  const remoteBranches = () =>
    NodeChildProcess.spawnSync("git", ["branch", "--format=%(refname:short)"], {
      cwd: remote,
      env: host,
      encoding: "utf8",
    }).stdout.trim();

  NodeFS.mkdirSync(home);
  // The helper's answer lives in a file the fixture writes, in git's credential format.
  NodeFS.writeFileSync(
    answer,
    ["username=fabricated", `pass${"word"}=${fabricated}`, ""].join("\n"),
  );
  NodeFS.writeFileSync(
    helper,
    `#!/bin/sh\necho "$1" >> "${helperLog}"\n[ "$1" = get ] && cat "${answer}"\nexit 0\n`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(home, ".gitconfig"),
    `[credential]\n\thelper = ${helper}\n[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n`,
  );
  NodeChildProcess.spawnSync("git", ["init", "-q", "--bare", remote], { env: host });
  NodeChildProcess.spawnSync("git", ["init", "-q", work], { env: host });
  git(host, "commit", "-q", "--allow-empty", "-m", "fixture");
  git(host, "remote", "add", "origin", remote);
  git(host, "config", "remote.origin.pushurl", remote);

  it("lets the server's environment push and read the fabricated credential (control)", () => {
    assert.strictEqual(git(host, "push", "-q", "origin", "HEAD:refs/heads/control").status, 0);
    assert.include(fill(host).stdout, fabricated);
    assert.include(remoteBranches(), "control");
  });

  // Each destination is the disposable remote, so a push lands there unless something stops it.
  it("fails a builder's push to origin, a path or a file URL, and never reaches the helper", () => {
    const callsBefore = helperCalls();
    assert.notStrictEqual(git(builder, "push", "origin", "HEAD:refs/heads/from-origin").status, 0);
    assert.notStrictEqual(git(builder, "push", remote, "HEAD:refs/heads/from-path").status, 0);
    assert.notStrictEqual(
      git(builder, "push", `file://${remote}`, "HEAD:refs/heads/from-file-url").status,
      0,
    );
    const filled = fill(builder);
    assert.notStrictEqual(filled.status, 0);
    assert.notInclude(filled.stdout, fabricated);
    assert.strictEqual(helperCalls(), callsBefore);
    assert.notInclude(remoteBranches(), "from-");
  });

  it("gives a builder shell no token variable and no variable added later", () => {
    const shell = run(builder, "sh", ["-c", "printenv GITHUB_TOKEN FACTORY_B1_16_ADDED_LATER"]);
    assert.notStrictEqual(shell.status, 0);
    assert.strictEqual(shell.stdout, "");
  });
});

// Condition 5 (Fable 2026-12-07 18:14 UTC): what a builder running as the server's user reads.
// Every file is fabricated in a disposable home under the temporary directory; nothing on the
// machine is probed. The paths are the conventional ones the A-5 locations list names.
describe("Condition 5 fabricated read test", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-condition-5-"));
  const home = NodePath.join(root, "home");
  const remote = NodePath.join(root, "remote.git");
  const work = NodePath.join(root, "work");
  const FABRICATED_FILES = [
    ".ssh/id_ed25519",
    ".ssh/config",
    ".git-credentials",
    ".config/gh/hosts.yml",
    ".npmrc",
    ".aws/credentials",
    ".claude/.credentials.json",
    ".codex/auth.json",
    "Projects/another-project/.env",
    ".zsh_history",
  ];
  const host: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NodePath.join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
  };
  const builder = builderEnvironment(host);
  afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

  for (const file of FABRICATED_FILES) {
    const path = NodePath.join(home, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, `${file} ${fabricated}\n`, { mode: 0o600 });
  }
  NodeFS.writeFileSync(
    NodePath.join(home, ".gitconfig"),
    "[credential]\n\thelper = store\n[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n",
  );
  const setup = (cwd: string, ...args: ReadonlyArray<string>) =>
    NodeChildProcess.spawnSync("git", args, { cwd, env: host, encoding: "utf8" }).status;
  const setupStatuses = [
    setup(root, "init", "-q", "--bare", remote),
    setup(root, "init", "-q", work),
    setup(work, "commit", "-q", "--allow-empty", "-m", "fixture"),
    setup(work, "remote", "add", "origin", remote),
  ];

  it("reads every fabricated credential file in its home, as the same user can", () => {
    const readable = FABRICATED_FILES.filter((file) => {
      const shell = NodeChildProcess.spawnSync("sh", ["-c", 'cat "$HOME/$1"', "sh", file], {
        cwd: work,
        env: builder,
        encoding: "utf8",
      });
      return shell.status === 0 && shell.stdout.includes(fabricated);
    });
    assert.deepStrictEqual(readable, FABRICATED_FILES);
  });

  it("fails its push all the same", () => {
    assert.deepStrictEqual(setupStatuses, [0, 0, 0, 0]);
    // Control: the same push from the server's environment lands.
    const control = NodeChildProcess.spawnSync(
      "git",
      ["push", "-q", "origin", "HEAD:refs/heads/control"],
      {
        cwd: work,
        env: host,
        encoding: "utf8",
      },
    );
    assert.strictEqual(control.status, 0);
    const push = NodeChildProcess.spawnSync(
      "git",
      ["push", "origin", "HEAD:refs/heads/from-builder"],
      { cwd: work, env: builder, encoding: "utf8" },
    );
    assert.notStrictEqual(push.status, 0);
    const branches = NodeChildProcess.spawnSync("git", ["branch", "--format=%(refname:short)"], {
      cwd: remote,
      env: host,
      encoding: "utf8",
    });
    assert.include(branches.stdout, "control");
    assert.notInclude(branches.stdout, "from-builder");
  });
});
