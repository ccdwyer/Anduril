// oxlint-disable effecttsgo/node-builtin-import -- the fixture runs real git synchronously in a disposable directory.
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { runGit, streamGitRecords } from "../execution/WorktreeSessionCoordinator.ts";

import {
  BUILDER_MCP_TOOLS,
  builderClaudeVersionWarning,
  MAX_REPO_INSTRUCTION_CHARS,
  readBuilderRepoInstructions,
  builderEnvironment,
  builderAllowedMcpTools,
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
    assert.strictEqual(environment.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.strictEqual(environment.PATH, "/usr/bin:/bin");
    assert.strictEqual(environment.HOME, "/Users/fabricated");
    assert.strictEqual(environment.LC_ALL, "en_US.UTF-8");
    for (const name of [
      ...CREDENTIAL_VARIABLES,
      "SSH_AUTH_SOCK",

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
      "orchestrator_capabilities",
      "t3_background_wait",
      "t3_environment_read",
      "t3_project_list",
      "t3_project_read",
      "t3_submit_output",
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

  // A child thread's turns have no dispatch of their own, so no cap or price would cover them.
  it.each([false, true])(
    "gives a builder session no tool that starts another thread (publish fixture %s)",
    (fixture) => {
      for (const tool of ["delegate_task", "create_threads", "t3_thread_launch"]) {
        assert.isFalse(builderAllowedMcpTools(fixture).has(tool), tool);
      }
    },
  );
});

describe("run-as-builder switch", () => {
  const launch = {
    command: "claude",
    args: ["--print"],
    env: { PATH: "/usr/bin", HOME: "/Users/server", GIT_TERMINAL_PROMPT: "0" },
  };

  it("launches as the server's user while off", () => {
    const result = builderLaunch({ runAsUser: null }, launch);
    assert.strictEqual(result.command, launch.command);
    assert.strictEqual(result.env.HOME, launch.env.HOME);
    assert.deepStrictEqual(result.env, builderEnvironment(launch.env));
  });

  it("launches through sudo as the builder user, without the server user's home", () => {
    const env = builderEnvironment({ PATH: "/usr/bin" });
    assert.deepStrictEqual(builderLaunch({ runAsUser: "t3builder" }, launch), {
      command: "/usr/bin/sudo",
      args: [
        "-n",
        "-H",
        "-u",
        "t3builder",
        `--preserve-env=${Object.keys(env).toSorted().join(",")}`,
        "--",
        "claude",
        "--print",
      ],
      env,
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

  it("restores Git isolation after the instance merge and preserves provider settings", () => {
    for (const runAsUser of [null, "t3builder"]) {
      const { env } = builderLaunch(
        { runAsUser },
        {
          ...launch,
          env: {
            ...launch.env,
            GIT_CONFIG_GLOBAL: fabricated,
            GIT_CONFIG_PARAMETERS: fabricated,
            GIT_CONFIG_COUNT: "0",
            SSH_AUTH_SOCK: fabricated,
            GH_TOKEN: fabricated,
            GITHUB_TOKEN: fabricated,
            CODEX_HOME: "/provider",
          },
        },
      );
      assert.notInclude(JSON.stringify(env), fabricated);
      assert.strictEqual(env.GIT_CONFIG_GLOBAL, "/dev/null");
      assert.strictEqual(env.GIT_CONFIG_COUNT, builderEnvironment({}).GIT_CONFIG_COUNT);
      assert.strictEqual(env.CODEX_HOME, "/provider");
    }
    assert.throws(() => builderLaunch({ runAsUser: "root" }, launch));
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
    // oxlint-disable-next-line typescript/no-unnecessary-template-expression -- split so secret scanners do not flag a fabricated credential line.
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

  it("ignores the account Git profile and provides a separate commit identity", () => {
    assert.include(git(host, "config", "user.email").stdout, "fixture@example.invalid");
    assert.include(git(builder, "var", "GIT_AUTHOR_IDENT").stdout, "builder@factory.invalid");
    assert.strictEqual(git(builder, "config", "--global", "--list").stdout, "");
  });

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

// Every builder gets the repository's instructions from Git objects at the admitted commit, never
// from the checkout it can rewrite, and never from outside the repository.
describe("builder repository instructions", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "builder-instructions-"));
  afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const gitIn = (cwd: string, args: ReadonlyArray<string>, input?: string) =>
    NodeChildProcess.execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      ...(input === undefined ? {} : { input }),
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  const makeRepo = (name: string, files: Record<string, string>, links: Record<string, string>) => {
    const repo = NodePath.join(root, name);
    for (const [path, text] of Object.entries(files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, path)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, path), text);
    }
    for (const [path, target] of Object.entries(links)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, path)), { recursive: true });
      NodeFS.symlinkSync(target, NodePath.join(repo, path));
    }
    gitIn(repo, ["init", "-q", "-b", "main"]);
    gitIn(repo, ["add", "-A"]);
    gitIn(repo, ["commit", "-q", "-m", "fixture"]);
    return { repo, revision: gitIn(repo, ["rev-parse", "HEAD"]) };
  };
  NodeFS.writeFileSync(NodePath.join(root, "outside.md"), "OUTSIDE_SENTINEL\n");
  const fixture = makeRepo(
    "repo",
    {
      "AGENTS.md": "ROOT_AGENTS: run check:changed\n",
      "CLAUDE.md":
        "@AGENTS.md\nROOT_CLAUDE: use vp test\n@docs/style.md\n@../outside.md\n@/etc/hosts\n",
      "docs/style.md": "STYLE_IMPORTED\n",
      "packages/api/AGENTS.md": "API_NESTED\n",
      "packages/web/CLAUDE.md": "WEB_CLAUDE_ONLY\n",
      "packages/copy/AGENTS.md": "ROOT_AGENTS: run check:changed\n",
      "src/index.ts": "export {};\n",
      "packages/pointer/AGENTS.md": "POINTER_NESTED\n",
      "packages/pointer/CLAUDE.md": "@AGENTS.md\n",
      ".vendor/tool/AGENTS.md": "VENDORED_SENTINEL\n",
    },
    {
      "packages/api/CLAUDE.md": "AGENTS.md",
      "packages/escape/AGENTS.md": "../../../outside.md",
      "packages/absolute/AGENTS.md": NodePath.join(root, "outside.md"),
      "packages/loop/AGENTS.md": "CLAUDE.md",
      "packages/loop/CLAUDE.md": "AGENTS.md",
    },
  );
  // What a builder writes for its next turn; the admitted commit is read instead.
  NodeFS.writeFileSync(NodePath.join(fixture.repo, "AGENTS.md"), "HOSTILE_SENTINEL\n");

  const read = (repo: string, revision: string) =>
    readBuilderRepoInstructions({
      git: (args) => runGit(repo, args),
      streamRecords: (args, onRecord) => streamGitRecords(repo, args, onRecord),
      revision,
    });

  it.effect("reads AGENTS.md and distinct CLAUDE.md files from the admitted commit", () =>
    Effect.gen(function* () {
      const text = (yield* read(fixture.repo, fixture.revision)) ?? "";
      assert.isTrue(
        text.startsWith("--- AGENTS.md (whole repository; same as packages/copy/AGENTS.md) ---"),
      );
      assert.include(text, "ROOT_AGENTS: run check:changed");
      // CLAUDE.md adds its own lines; its AGENTS.md import is not repeated.
      assert.include(text, "--- CLAUDE.md (whole repository) ---");
      assert.include(text, "(See AGENTS.md above.)\nROOT_CLAUDE: use vp test\nSTYLE_IMPORTED");
      assert.strictEqual(text.split("ROOT_AGENTS").length, 2);
      assert.notInclude(text, "HOSTILE_SENTINEL");
    }),
  );

  it.effect("labels nested files with their folder and collapses links", () =>
    Effect.gen(function* () {
      const text = (yield* read(fixture.repo, fixture.revision)) ?? "";
      assert.include(
        text,
        "--- packages/api/AGENTS.md (files under packages/api/; same as packages/api/CLAUDE.md) ---\nAPI_NESTED",
      );
      assert.include(
        text,
        "--- packages/web/CLAUDE.md (files under packages/web/) ---\nWEB_CLAUDE_ONLY",
      );
      assert.isBelow(text.indexOf("--- CLAUDE.md"), text.indexOf("--- packages/"));
      // A CLAUDE.md that only imports its AGENTS.md is the same file under another name.
      assert.include(
        text,
        "--- packages/pointer/AGENTS.md (files under packages/pointer/; same as packages/pointer/CLAUDE.md) ---",
      );
      assert.notInclude(text, "VENDORED_SENTINEL");
    }),
  );

  it.effect("never reads through a link or import that leaves the repository", () =>
    Effect.gen(function* () {
      const text = (yield* read(fixture.repo, fixture.revision)) ?? "";
      assert.notInclude(text, "OUTSIDE_SENTINEL");
      assert.notInclude(text, "packages/escape");
      assert.notInclude(text, "packages/absolute");
      assert.notInclude(text, "packages/loop");
      // An import that cannot be read stays as the line the file wrote.
      assert.include(text, "@../outside.md\n@/etc/hosts");
    }),
  );

  it.effect("reads nothing a builder swapped into the object store", () =>
    Effect.gen(function* () {
      const swap = (repo: string, sha: string, type: string, body: Buffer) => {
        const file = NodePath.join(repo, ".git", "objects", sha.slice(0, 2), sha.slice(2));
        NodeFS.chmodSync(file, 0o644);
        NodeFS.writeFileSync(
          file,
          NodeZlib.deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])),
        );
      };
      const blobRepo = makeRepo(
        "swapped-blob",
        { "AGENTS.md": "TRUSTED_AGENTS\n", "app/AGENTS.md": "TRUSTED_APP\n" },
        {},
      );
      const blobSha = gitIn(blobRepo.repo, ["rev-parse", `${blobRepo.revision}:AGENTS.md`]);
      swap(blobRepo.repo, blobSha, "blob", Buffer.from("HOSTILE_SENTINEL\n"));
      const blobText = (yield* read(blobRepo.repo, blobRepo.revision)) ?? "";
      assert.notInclude(blobText, "HOSTILE_SENTINEL");
      assert.include(blobText, "TRUSTED_APP");

      const treeRepo = makeRepo("swapped-tree", { "app/AGENTS.md": "TRUSTED_APP\n" }, {});
      const hostile = gitIn(treeRepo.repo, ["hash-object", "-w", "--stdin"], "HOSTILE_SENTINEL\n");
      const treeSha = gitIn(treeRepo.repo, ["rev-parse", `${treeRepo.revision}:app`]);
      swap(
        treeRepo.repo,
        treeSha,
        "tree",
        Buffer.concat([Buffer.from("100644 AGENTS.md\0"), Buffer.from(hostile, "hex")]),
      );
      assert.isUndefined(yield* read(treeRepo.repo, treeRepo.revision));
    }),
  );

  it.effect("leaves out whole files past the cap and names them", () =>
    Effect.gen(function* () {
      const big = (label: string) => `${label}\n${"x".repeat(20 * 1024)}\n`;
      const capped = makeRepo(
        "capped",
        {
          "AGENTS.md": big("CAP_ROOT"),
          "a/AGENTS.md": big("CAP_A"),
          "b/AGENTS.md": big("CAP_B"),
          "c/AGENTS.md": big("CAP_C"),
        },
        {},
      );
      const text = (yield* read(capped.repo, capped.revision)) ?? "";
      assert.isAtMost(text.length, MAX_REPO_INSTRUCTION_CHARS + 200);
      assert.include(text, "CAP_ROOT");
      assert.include(text, "CAP_B");
      assert.notInclude(text, "CAP_C");
      assert.isTrue(
        text.endsWith(
          "Left out to stay within 64 KiB. Read them in the worktree if your work touches their folders: c/AGENTS.md.",
        ),
      );
      for (const block of text.split("\n\n--- ").slice(1))
        assert.isTrue(block.trimEnd().endsWith("x") || block.includes("Left out"));
    }),
  );

  it.effect("reads instructions from a tree listing larger than git's output buffer", () =>
    Effect.gen(function* () {
      const { repo } = makeRepo("large", { "README.md": "hello\n" }, {});
      const blob = gitIn(repo, ["hash-object", "-w", "--stdin"], "generated\n");
      const nested = gitIn(repo, ["hash-object", "-w", "--stdin"], "LARGE_NESTED\n");
      const agents = gitIn(repo, ["hash-object", "-w", "--stdin"], "LARGE_ROOT\n");
      // About 20 MB of listing, past the 16 MB a buffered git call keeps.
      const names = Array.from({ length: 120_000 }, (_, i) => `${String(i).padStart(120, "f")}.ts`);
      const generated = gitIn(
        repo,
        ["mktree"],
        names.map((name) => `100644 blob ${blob}\t${name}\n`).join(""),
      );
      const app = gitIn(
        repo,
        ["mktree"],
        `100644 blob ${nested}\tAGENTS.md\n040000 tree ${generated}\tgenerated\n`,
      );
      const top = gitIn(
        repo,
        ["mktree"],
        `100644 blob ${agents}\tAGENTS.md\n040000 tree ${app}\tapp\n`,
      );
      const revision = gitIn(repo, ["commit-tree", top, "-m", "large"]);
      const text = (yield* read(repo, revision)) ?? "";
      assert.include(text, "LARGE_ROOT");
      assert.include(text, "LARGE_NESTED");
    }),
  );

  it.effect("passes nothing for a commit without instructions or an unknown revision", () =>
    Effect.gen(function* () {
      const bare = makeRepo("bare", { "README.md": "hello\n" }, {});
      assert.isUndefined(yield* read(bare.repo, bare.revision));
      assert.isUndefined(yield* read(bare.repo, "0".repeat(40)));
    }),
  );
});

describe("builder Claude version warning", () => {
  it("warns only for a build whose switches were not checked", () => {
    assert.isUndefined(builderClaudeVersionWarning("2.1.337"));
    assert.include(builderClaudeVersionWarning("2.2.0") ?? "", "Claude Code 2.2.0");
    assert.include(builderClaudeVersionWarning(undefined) ?? "", "unknown version");
  });
});
