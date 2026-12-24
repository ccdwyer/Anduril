// oxlint-disable effecttsgo/node-builtin-import -- Verifies heads of a real git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import type { CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import { lookSentence } from "@t3tools/contracts/factoryIdeation";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { SourceControlProviderRegistry } from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import * as Ledger from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { isCurrentCandidate } from "./CandidateRerun.ts";
import { verifyNextCandidate } from "./CandidateVerification.ts";
import { makeFakeVerdictPort } from "./fakes/FakeVerificationPorts.ts";
import { FactoryVerificationPipeline } from "./VerificationRuntime.ts";
import { SCENARIOS } from "../../../scripts/mobile-live-check/scenarios.ts";
import {
  toolPolicy,
  outsideProject,
  hostToolEnvironment,
  resolveGit,
  fetchEnvironment,
} from "./TrustedTools.ts";
import { isolationAvailable } from "./CandidateIsolation.ts";
import { streamGitRecords } from "../execution/WorktreeSessionCoordinator.ts";
import { readTestQuarantine } from "../fleet/checks/TestQuarantine.ts";
import { parseCriteriaText, readVerifyHead, startVerifyHead } from "./VerifyHead.ts";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();

const commit = (repo: string, file: string, text: string, message: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repo, file), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
};

/** A project repository with `main`, a `feature` branch, and a remote holding PR 7's head. */
const makeRepos = () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "verify-head-")),
  );
  const remote = NodePath.join(root, "remote.git");
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const base = commit(repo, "index.html", "<h1>Store</h1>", "base");
  git(repo, "checkout", "-q", "-b", "feature");
  const feature = commit(repo, "web/banner.html", "<p>Spring sale</p>", "banner");
  git(repo, "checkout", "-q", "main");
  git(root, "init", "-q", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  // A pull request head that only the host has.
  git(repo, "checkout", "-q", "-b", "pr-only");
  const prHead = commit(repo, "web/footer.html", "<p>Footer</p>", "footer");
  git(repo, "push", "-q", "origin", `${prHead}:refs/pull/7/head`);
  git(repo, "checkout", "-q", "main");
  git(repo, "branch", "-q", "-D", "pr-only");
  git(repo, "reflog", "expire", "--expire=now", "--all");
  git(repo, "gc", "-q", "--prune=now");
  return { root, repo, base, feature, prHead, worktreeRoot: NodePath.join(root, "worktrees") };
};

it("keeps unrelated Git-managed tools and operator helpers outside the project's worktrees", () => {
  const { root, repo } = makeRepos();
  const sibling = NodePath.join(root, "linked");
  const tools = NodePath.join(root, "operator");
  const bin = NodePath.join(tools, "node_modules", ".bin");
  try {
    git(repo, "worktree", "add", "-q", "--detach", sibling);
    NodeFS.mkdirSync(bin, { recursive: true });
    git(tools, "init", "-q");
    for (const dir of [repo, sibling, bin]) {
      NodeFS.writeFileSync(NodePath.join(dir, "git"), "marker", { mode: 0o755 });
      NodeFS.writeFileSync(
        NodePath.join(dir, "helper"),
        "#!/bin/sh\necho " + (dir === bin ? "operator" : "project") + "\n",
        { mode: 0o755 },
      );
    }
    const alias = NodePath.join(tools, "alias");
    NodeFS.symlinkSync(sibling, alias);
    const outward = NodePath.join(repo, "external");
    NodeFS.symlinkSync(bin, outward);
    assert.isFalse(outsideProject(NodePath.join(outward, "git"), [repo]));
    assert.isTrue(outsideProject(bin, [repo]));
    assert.isTrue(outsideProject(NodePath.join(bin, "git"), [repo]));
    assert.isFalse(outsideProject(NodePath.join(bin, "git"), [tools]));
    assert.isFalse(outsideProject(NodePath.join(sibling, "git"), [repo]));
    assert.isFalse(outsideProject(NodePath.join(repo, "git"), [sibling]));
    assert.isFalse(outsideProject(NodePath.join(alias, "git"), [repo]));
    const path = [repo, sibling, alias, bin].join(NodePath.delimiter);
    const missing = NodePath.join(root, "missing");
    const fallback = resolveGit([sibling], { preferred: missing, path });
    assert.strictEqual(fallback, NodePath.join(bin, "git"));
    assert.strictEqual(resolveGit([repo], { preferred: fallback, path: "" }), fallback);
    assert.throws(
      () => resolveGit([repo], { preferred: missing, path: sibling }),
      "Install Git outside the project to run this check.",
    );
    const env = fetchEnvironment(sibling, { PATH: path });
    assert.strictEqual(
      NodeChildProcess.execFileSync("helper", [], { cwd: repo, env, encoding: "utf8" }).trim(),
      "operator",
    );
    const android = {
      ANDROID_AVD_HOME: "avds",
      ANDROID_USER_HOME: "user",
      ANDROID_EMULATOR_HOME: "emulator",
      JAVA_HOME: "java",
    };
    assert.include(hostToolEnvironment(android, [repo]), android);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it.effect("returns normal check failures when every Git location is excluded", () =>
  Effect.gen(function* () {
    const root = NodePath.parse(process.cwd()).root;
    const quarantine = yield* readTestQuarantine(root, "HEAD");
    assert.lengthOf(quarantine!.problems, 2);
    const error = yield* Effect.flip(streamGitRecords(root, ["ls-files"], () => true));
    assert.strictEqual(error.reason, "git_error");
    assert.strictEqual(error.message, "Install Git outside the project to run this check.");
  }),
);

function toolFixture() {
  const root = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-tools-")),
  );
  const repo = NodePath.join(root, "Widget");
  NodeFS.mkdirSync(NodePath.join(repo, ".git"), { recursive: true });
  return { root, repo };
}

it("refuses malformed worktree metadata without trusting a partial list", () => {
  const { root, repo } = toolFixture();
  const linked = NodePath.join(repo, ".git", "worktrees");
  const message = /Git worktree metadata/;
  try {
    NodeFS.writeFileSync(linked, "file");
    assert.throws(() => resolveGit([repo]), message);
    NodeFS.unlinkSync(linked);
    NodeFS.mkdirSync(linked);
    const entry = NodePath.join(linked, "entry");
    NodeFS.mkdirSync(entry);
    const pointer = NodePath.join(entry, "gitdir");
    NodeFS.writeFileSync(NodePath.join(linked, ".DS_Store"), "stray");
    assert.doesNotThrow(() => resolveGit([repo]));
    NodeFS.writeFileSync(pointer, "");
    assert.doesNotThrow(() => resolveGit([repo]));
    for (const invalid of ["x".repeat(8193), "a\0b", "a\nb"]) {
      NodeFS.writeFileSync(pointer, invalid);
      assert.throws(() => resolveGit([repo]), message);
    }
    const other = NodePath.join(root, "other");
    NodeFS.mkdirSync(other);
    NodeFS.writeFileSync(pointer, other);
    assert.isFalse(outsideProject(other, [repo]));
    assert.isTrue(outsideProject(root, [repo]));
    const alias = NodePath.join(root, "alias");
    NodeFS.mkdirSync(alias);
    const dot = NodePath.join(alias, ".git");
    NodeFS.symlinkSync(NodePath.join(repo, ".git"), dot);
    assert.isFalse(outsideProject(repo, [alias]));
    assert.isFalse(outsideProject(other, [alias]));
    NodeFS.unlinkSync(dot);
    NodeFS.symlinkSync("missing", dot);
    assert.throws(() => resolveGit([alias]), message);
    NodeFS.unlinkSync(dot);
    NodeFS.writeFileSync(dot, "malformed");
    assert.throws(() => resolveGit([alias]), message);
    NodeFS.mkdirSync(NodePath.join(linked, "incomplete"));
    NodeFS.writeFileSync(pointer, "");
    for (let index = 0; index < 1024; index++) {
      const dir = NodePath.join(linked, String(index));
      NodeFS.mkdirSync(dir);
      NodeFS.writeFileSync(
        NodePath.join(dir, "gitdir"),
        NodePath.join(root, String(index), ".git"),
      );
    }
    assert.doesNotThrow(() => resolveGit([repo]));
    NodeFS.writeFileSync(pointer, NodePath.join(other, ".git"));
    assert.throws(() => resolveGit([repo]), message);
    NodeFS.symlinkSync(".git", NodePath.join(root, ".git"));
    assert.throws(() => resolveGit([root]), message);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps Git available while worktrees are added and removed", async () => {
  const { root, repo } = makeRepos();
  const run = NodeUtil.promisify(NodeChildProcess.execFile);
  const expected = resolveGit([repo]);
  const linked = NodePath.join(root, "temporary");
  let refusals = 0;
  try {
    for (let round = 0; round < 8; round++) {
      for (const args of [
        ["add", "-q", "--detach", linked],
        ["remove", linked],
      ]) {
        const operation = run(expected, ["worktree", ...args], { cwd: repo });
        for (let lookup = 0; lookup < 64; lookup++) {
          try {
            if (resolveGit([repo]) !== expected) refusals++;
          } catch {
            refusals++;
          }
        }
        await operation;
      }
    }
    assert.strictEqual(refusals, 0);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("refuses a different spelling of the checkout on case-insensitive volumes", (context) => {
  const { root, repo } = toolFixture();
  try {
    const alias = NodePath.join(root, "widget");
    if (!NodeFS.existsSync(alias)) return context.skip();
    NodeFS.writeFileSync(NodePath.join(repo, "adb"), "marker");
    const alternate = NodePath.join(alias, "adb");
    assert.isTrue(NodeFS.existsSync(alternate));
    assert.isFalse(outsideProject(alternate, [repo]));
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("excludes writable directories without excluding tools in a dotfiles repository", () => {
  const { root, repo } = toolFixture();
  try {
    const writable = NodePath.join(repo, "cache");
    const tools = NodePath.join(repo, ".nvm");
    NodeFS.mkdirSync(writable);
    NodeFS.mkdirSync(tools);
    const policy = toolPolicy([], [writable]);
    assert.isFalse(policy.allowed(writable));
    assert.isTrue(policy.allowed(tools));
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("resolves PATH Git independently of which project ran first", () => {
  const { root, repo } = toolFixture();
  try {
    for (const dir of [root, repo])
      NodeFS.writeFileSync(NodePath.join(dir, "git"), "marker", { mode: 0o755 });
    const missing = NodePath.join(root, "missing");
    const path = [repo, root].join(NodePath.delimiter);
    assert.strictEqual(
      resolveGit([repo], { preferred: missing, path }),
      NodePath.join(root, "git"),
    );
    assert.strictEqual(resolveGit([], { preferred: missing, path }), NodePath.join(repo, "git"));
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("shares in-flight and completed isolation probes independently per project", async () => {
  const first = isolationAvailable("first-project");
  const second = isolationAvailable("second-project");
  const again = isolationAvailable("first-project");
  await Promise.all([first, second, again]);
  assert.strictEqual(again, first);
  assert.strictEqual(isolationAvailable("second-project"), second);
});

const PROJECT = "project-shop";

const servicesFor = (
  repos: ReturnType<typeof makeRepos>,
  roles: ReturnType<typeof makeFakeProjectRoleStore>,
) => {
  const verdicts = makeFakeVerdictPort();
  return Layer.mergeAll(
    Ledger.layerWith({ checkBuilds: false }),
    FactoryCoordinator.layer,
    WorkerRegistry.layer,
    LeaseStore.layer,
    Layer.succeed(VerdictPort, verdicts),
    Layer.succeed(ProjectRolePort, roles.service),
    Layer.succeed(
      SourceControlProviderRegistry,
      SourceControlProviderRegistry.of({
        resolveLink: () => Effect.die("unused"),
        get: () => Effect.die("unused"),
        resolve: () => Effect.die("unused"),
        discover: Effect.succeed([]),
        resolveHandle: () =>
          Effect.succeed({
            context: null,
            provider: {
              getChangeRequest: ({ reference }: { reference: string }) =>
                Effect.succeed({
                  provider: "github",
                  number: Number(reference),
                  title: "Footer",
                  url: `https://example.com/shop/pull/${reference}`,
                  baseRefName: "main",
                  headRefName: "footer",
                  headSha: repos.prHead,
                  state: "open",
                  updatedAt: Option.none(),
                }),
            } as never,
          }),
      }),
    ),
  ).pipe(
    Layer.provideMerge(
      Layer.effectDiscard(
        Effect.gen(function* () {
          yield* runFactoryMigrations();
          yield* runFleetMigrations();
          yield* runFactoryExecutionMigrations();
          yield* runFactoryPluginMigrations();
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO factory_plugins (
              name, version, kind, capabilities_json, secret_names_json, config_schema_json,
              registered_at_ms
            ) VALUES ('factory.verifier.web', '1', 'verifier', '[]', '[]', '{}', 0),
              ('factory.verifier.ios', '1', 'verifier', '[]', '[]', '{}', 0)`;
          yield* sql`
            INSERT INTO factory_plugin_project_bindings (
              project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
            ) VALUES (${PROJECT}, 'factory.verifier.web', 1, '{}', '{}', 0),
              (${PROJECT}, 'factory.verifier.ios', 0, '{}', '{}', 0)`;
        }),
      ),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
            [PROJECT]: {
              repoPath: repos.repo,
              worktreeRoot: repos.worktreeRoot,
              baseBranch: "main",
            },
          }),
        }),
      ),
    ),
  );
};

const withRepos = <A, E>(
  body: (
    repos: ReturnType<typeof makeRepos>,
    roles: ReturnType<typeof makeFakeProjectRoleStore>,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof servicesFor>>>,
) =>
  Effect.gen(function* () {
    const repos = makeRepos();
    const roles = makeFakeProjectRoleStore();
    return yield* body(repos, roles).pipe(
      Effect.provide(servicesFor(repos, roles)),
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(repos.root, { recursive: true, force: true })),
      ),
    );
  });

const BANNER = 'The screen shows "Spring sale".';

const start = (ref: string, extra: Partial<Parameters<typeof startVerifyHead>[0]> = {}) =>
  startVerifyHead({
    projectId: PROJECT,
    ref,
    criteria: BANNER,
    commandId: `cmd-${ref}`,
    requestedBy: "owner",
    requestedVia: "rpc",
    ...extra,
  });

it("reads one criterion per line, with platform tags and comments", () => {
  const steps = 'Tick "Milk". Press button "Clear finished". Then "Milk" is gone.';
  assert.isEmpty(parseCriteriaText("[web] " + steps).warnings);
  assert.isNotEmpty(parseCriteriaText("[ios] " + steps).warnings);
  const parsed = parseCriteriaText(
    `# Banner\n- ${BANNER}\n\n[ios] The home screen shows "Sale" and does not show "Old".\nBanner is visible`,
  );
  assert.deepStrictEqual(parsed.criteria, [
    { text: BANNER, platform: null },
    { text: 'The home screen shows "Sale" and does not show "Old".', platform: "ios" },
    { text: "Banner is visible", platform: null },
  ]);
  assert.strictEqual(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0]!, /Banner is visible.*blocked/);
  // Nobody looks at a build that is verified this way.
  assert.isFalse(parsed.needsPerson);
  assert.isTrue(parseCriteriaText(`[web] ${lookSentence}The banner is green`).needsPerson);
});

it("warns about a mobile live-check criterion only when the device verifiers can only block it", () => {
  for (const scenario of SCENARIOS)
    for (const check of scenario.checks) {
      const warned = parseCriteriaText(`[ios] ${check.criterion}`).warnings.length > 0;
      if (warned) assert.deepStrictEqual(check.expected, ["blocked"], check.criterion);
      if (check.criterion.startsWith('Shows "')) assert.isFalse(warned, check.criterion);
    }
});

it.effect("verifies a branch through the candidate job loop, as an external head", () =>
  withRepos((repos, roles) =>
    Effect.gen(function* () {
      const run = yield* start("feature");
      assert.strictEqual(run.origin, "verify_head");
      assert.strictEqual(run.refKind, "branch");
      assert.strictEqual(run.headSha, repos.feature);
      assert.strictEqual(run.baseSha, repos.base);
      assert.strictEqual(run.status, "pending");
      assert.deepStrictEqual(run.platforms, ["web"]);
      assert.strictEqual(run.requestedBy, "owner");
      assert.deepStrictEqual(
        run.criteria.map((c: CriterionSpec) => [c.platform, c.expectationText]),
        [["web", BANNER]],
      );
      assert.deepStrictEqual(
        yield* roles.service.getProjectForRequest(run.requestId),
        Option.some(PROJECT),
      );

      const ledger = yield* Ledger.ExecutionLedgerStore;
      const manifest = Option.getOrThrow(
        yield* ledger.getCandidateManifestById(run.verificationId),
      );
      assert.deepStrictEqual(manifest.changedPaths, ["web/banner.html"]);
      assert.strictEqual(git(manifest.workspacePath, "rev-parse", "HEAD"), repos.feature);
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      assert.isTrue(
        yield* isCurrentCandidate(ledger, coordinator, manifest, FactoryIntentRevision.make(1)),
      );

      const launched: Array<string | undefined> = [];
      const status = yield* verifyNextCandidate().pipe(
        Effect.provideService(FactoryVerificationPipeline, {
          runVerificationForAttempt: (input) =>
            Effect.sync(() => {
              launched.push(input.candidateId);
              return {
                skipped: true,
                reason: "no_enabled_verifier_bindings",
                launchedPlugins: [],
                evaluation: null,
              };
            }),
        }),
      );
      assert.deepStrictEqual(launched, [run.verificationId]);
      assert.strictEqual(status, "blocked");
      const finished = yield* readVerifyHead(run.verificationId);
      assert.strictEqual(finished.status, "blocked");
      assert.strictEqual(finished.detail, "no_enabled_verifier_bindings");
      assert.isFalse(NodeFS.existsSync(manifest.workspacePath));
    }),
  ),
);

it.effect("verifies a pull request at the head its host reports", () =>
  withRepos((repos) =>
    Effect.gen(function* () {
      const run = yield* start("pr:7");
      assert.strictEqual(run.refKind, "pull_request");
      assert.strictEqual(run.headSha, repos.prHead);
      assert.strictEqual(run.baseSha, repos.base);
      assert.strictEqual(run.pullRequestUrl, "https://example.com/shop/pull/7");
    }),
  ),
);

it.effect("verifies a merged commit against its first parent", () =>
  withRepos((repos) =>
    Effect.gen(function* () {
      git(repos.repo, "merge", "-q", "--no-ff", "-m", "merge feature", "feature");
      const merged = git(repos.repo, "rev-parse", "HEAD");
      const run = yield* start(merged);
      assert.strictEqual(run.refKind, "commit");
      assert.strictEqual(run.headSha, merged);
      assert.strictEqual(run.baseSha, repos.base);
    }),
  ),
);

it.effect("replays a command, and refuses one reused for another head", () =>
  withRepos(() =>
    Effect.gen(function* () {
      const first = yield* start("feature", { commandId: "same" });
      const again = yield* start("feature", { commandId: "same" });
      assert.strictEqual(again.verificationId, first.verificationId);
      const other = yield* start("main", { commandId: "same" }).pipe(Effect.flip);
      assert.strictEqual(other.reason, "conflict");
    }),
  ),
);

it.effect("names the commands that set up a verifier when none is on", () =>
  withRepos(() =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_plugin_project_bindings SET enabled = 0`;
      const error = yield* start("feature").pipe(Effect.flip);
      assert.strictEqual(error.reason, "invalid_input");
      assert.include(error.message, `anduril factory verifier add --project ${PROJECT} --preset`);
      assert.include(
        error.message,
        `anduril factory devices provision --platform <ios|android> --project ${PROJECT} --update-preset`,
      );
    }),
  ),
);

it.effect.each([
  ["an unknown branch", "nope", {}, "not_found", /not a branch or commit/],
  ["an option-like ref", "--upload-pack=x", {}, "invalid_input", /not a commit, branch/],
  ["no criteria", "feature", { criteria: "# nothing" }, "invalid_input", /at least one/],
  ["a platform that is off", "feature", { platforms: ["ios"] }, "invalid_input", /iOS/],
  ["another project", "feature", { projectId: "elsewhere" }, "not_found", /no repository/],
] as const)("refuses %s", ([, ref, extra, reason, message]) =>
  withRepos((repos) =>
    Effect.gen(function* () {
      const error = yield* start(ref, extra as never).pipe(Effect.flip);
      assert.strictEqual(error.reason, reason);
      assert.match(error.message, message);
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{
        n: number;
      }>`SELECT COUNT(*) AS n FROM factory_candidate_manifests`;
      assert.strictEqual(row?.n, 0);
      assert.deepStrictEqual(
        NodeFS.existsSync(NodePath.join(repos.worktreeRoot, "verify-head"))
          ? NodeFS.readdirSync(NodePath.join(repos.worktreeRoot, "verify-head"))
          : [],
        [],
      );
    }),
  ),
);
