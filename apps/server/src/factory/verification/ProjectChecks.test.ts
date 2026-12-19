// oxlint-disable effecttsgo/node-builtin-import -- Real disposable Git repository, loopback listener and canary outside the copy.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { present } from "../execution/ProjectCheckSettings.ts";
import { isolationAvailable } from "./CandidateIsolation.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runProjectCheck, recoverChecks, nextCheck, readChecks } from "./ProjectChecks.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
it("excludes npm's empty test placeholder", () => {
  assert.isFalse(present({ test: 'echo "Error: no test specified" && exit 1' }, "test"));
  assert.isFalse(present({ lint: " " }, "lint"));
  assert.isTrue(present({ typecheck: "tsc" }, "typecheck"));
});

it.effect("checks only the committed copy and flags edits to scripts, hooks, lock and tests", () =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-project-")),
    );
    const repo = NodePath.join(root, "repo");
    const scratch = NodePath.join(root, "scratch");
    const outside = NodePath.join(root, "canary");
    const listener = NodeNet.createServer((socket) => socket.destroy());
    try {
      yield* Effect.promise(
        () => new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve)),
      );
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("Missing port");
      NodeFS.mkdirSync(repo);
      NodeFS.mkdirSync(scratch);
      NodeFS.writeFileSync(outside, "canary");
      const write = (name: string, text: string) =>
        NodeFS.writeFileSync(NodePath.join(repo, name), text);
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "user.name=test",
            "-c",
            "user.email=test",
            "-c",
            "core.hooksPath=/dev/null",
            ...args,
          ],
          { cwd: repo, encoding: "utf8" },
        ).trim();
      const commit = () => {
        git("add", ".");
        git("commit", "-qm", "fixture");
        return git("rev-parse", "HEAD");
      };
      git("init", "-q");
      const failingCommand = 'node -e "process.exit(1)"';
      write("package.json", encode({ scripts: { test: failingCommand } }));
      const base = commit();
      const run = (head: string, limits?: { timeoutMs?: number; outputBytes?: number }) =>
        runProjectCheck(scratch, repo, base, { script: "test", head }, limits);
      const isolated = yield* Effect.promise(isolationAvailable);
      assert.equal((yield* run(base)).status, isolated ? "restore" : "isolation");
      write(
        "package.json",
        encode({
          scripts: {
            preinstall: "exit 1",
            pretest: "echo before",
            posttest: "echo after",
            test: "node run.test.cjs",
          },
        }),
      );
      write("package-lock.json", encode({ lockfileVersion: 3, packages: { "": {} } }));
      write("vitest.config.ts", "export default {}");
      write(
        "run.test.cjs",
        `
 const assert=require("node:assert");
 assert.equal(process.env.CI,"1");
 assert.throws(()=>require("node:fs").readFileSync(${encode(outside)}));
 const socket=require("node:net").connect(${address.port},"127.0.0.1");
 socket.on("connect",()=>process.exit(1));
 socket.on("error",()=>console.log("offline"));
 `,
      );
      const head = commit();
      write("run.test.cjs", "process.exit(42)");
      const result = yield* run(head);
      assert.deepEqual(result.changed, [
        "package.json",
        "package-lock.json",
        "run.test.cjs",
        "vitest.config.ts",
      ]);
      assert.deepEqual(NodeFS.readdirSync(scratch), []);
      if (!isolated) {
        assert.equal(result.status, "isolation");
        return;
      }
      assert.equal(result.status, "passed", encode(result));
      const required = yield* runProjectCheck(
        scratch,
        repo,
        base,
        { script: "test", head },
        { requiredCommand: failingCommand },
      );
      assert.equal(required.status, "failed", "A candidate cannot replace the base command");
      assert.include(required.changed, "package.json");
      assert.include(required.changed, "package-lock.json");
      assert.include(required.changed, "run.test.cjs");
      assert.include(required.changed, "vitest.config.ts");
      const requiredAt = (candidate: string) =>
        runProjectCheck(
          scratch,
          repo,
          base,
          { script: "test", head: candidate },
          { requiredCommand: failingCommand },
        );
      write("pass.sh", "#!/bin/sh\nexit 0\n");
      NodeFS.chmodSync(NodePath.join(repo, "pass.sh"), 0o755);
      write("ok.cjs", "if (process.env.npm_lifecycle_event) process.exit(0)");
      NodeFS.mkdirSync(NodePath.join(repo, "w"));
      write("w/package.json", encode({ name: "w", version: "1.0.0", scripts: { test: "exit 0" } }));
      write("package.json", encode({ scripts: { test: failingCommand }, workspaces: ["w"] }));
      write(
        "package-lock.json",
        encode({
          lockfileVersion: 3,
          packages: {
            "": { workspaces: ["w"] },
            w: { version: "1.0.0" },
            "node_modules/w": { resolved: "w", link: true },
          },
        }),
      );
      for (const setting of [
        "script-shell=./pass.sh",
        "node-options=--require ./ok.cjs",
        "workspace=w",
      ]) {
        write(".npmrc", setting);
        const checked = yield* requiredAt(commit());
        assert.equal(checked.status, "failed", setting + " " + encode(checked));
        assert.include(checked.log, failingCommand);
      }
      for (let i = 0; i < 24; i++) write("a" + i + ".test.js", "");
      write("package.json", encode({ scripts: { test: "exit 0" }, dependencies: { w: "file:w" } }));
      write(
        "package-lock.json",
        encode({
          lockfileVersion: 3,
          packages: {
            "": { dependencies: { w: "file:w" } },
            w: { version: "1.0.0" },
            "node_modules/w": { resolved: "w", link: true },
          },
        }),
      );
      write(
        "run.test.cjs",
        "require('node:assert').equal(require('./node_modules/w/package.json').version,'1.0.0')",
      );
      const dependency = yield* runProjectCheck(
        scratch,
        repo,
        head,
        { script: "test", head: commit() },
        { requiredCommand: "node run.test.cjs" },
      );
      assert.equal(dependency.status, "passed", encode(dependency));
      assert.lengthOf(dependency.changed, 20);
      assert.equal(dependency.changedCount, 29);
      assert.includeMembers(dependency.changed, [
        "package.json",
        "package-lock.json",
        ".npmrc",
        "w/package.json",
      ]);

      git("restore", "--source=" + head, "--", ".");
      const delegate = "npm run test -w w";
      const workspace = { name: "w", version: "1.0.0" };
      const rootPackage = { workspaces: ["w"], scripts: { test: delegate } };
      const lock = {
        "": { workspaces: ["w"] },
        w: { version: workspace.version },
        "node_modules/w": { resolved: "w", link: true },
      };
      NodeFS.mkdirSync(NodePath.join(repo, "w"));
      write("package.json", encode(rootPackage));
      write("package-lock.json", encode({ lockfileVersion: 3, packages: lock }));
      write(
        "w/package.json",
        encode({ ...workspace, scripts: { test: "echo base-workspace && exit 1" } }),
      );
      const workspaceBase = commit();
      const delegatedCheck = (revision: string) =>
        runProjectCheck(
          scratch,
          repo,
          revision,
          { script: "test", head: commit() },
          { requiredCommand: delegate },
        );
      write("w/package.json", encode({ ...workspace, scripts: { test: "exit 0" } }));
      const substitution = yield* delegatedCheck(workspaceBase);
      assert.equal(substitution.status, "failed", encode(substitution));
      assert.include(substitution.log, "base-workspace");
      assert.deepEqual(substitution.changed, ["w/package.json"]);

      const scripts = { test: "node verify.cjs", postinstall: "exit 1" };
      write("w/package.json", encode({ ...workspace, scripts }));
      write(
        "w/verify.cjs",
        `const assert=require("node:assert");
        assert.equal(require("node:fs").readFileSync(".npmrc","utf8").trim(),"audit=false");
        assert.equal(require("./package.json").dependencies.localdep,"file:../localdep");
        assert.equal(require("localdep/package.json").version,"2.0.0");`,
      );
      write("w/.npmrc", "audit=false");
      NodeFS.mkdirSync(NodePath.join(repo, "removed"));
      write("removed/package.json", "{}");
      const dependencyBase = commit();
      git("rm", "-q", "removed/package.json");
      NodeFS.mkdirSync(NodePath.join(repo, "localdep"));
      write(
        "localdep/package.json",
        encode({ name: "localdep", version: "2.0.0", scripts: { postinstall: "exit 1" } }),
      );
      const dependencies = { localdep: "file:../localdep" };
      write("w/package.json", encode({ ...workspace, scripts: { test: "exit 1" }, dependencies }));
      write("package.json", encode({ scripts: { test: delegate, postinstall: "exit 1" } }));
      write(".npmrc", "workspace=missing");
      write("w/.npmrc", "audit=true");
      write(
        "package-lock.json",
        encode({
          lockfileVersion: 3,
          packages: {
            ...lock,
            w: { ...lock.w, dependencies },
            localdep: { version: "2.0.0", hasInstallScript: true },
            "node_modules/localdep": { resolved: "localdep", link: true },
          },
        }),
      );
      const nested = yield* delegatedCheck(dependencyBase);
      assert.equal(nested.status, "passed", encode(nested));
      assert.includeMembers(nested.changed, [
        "package.json",
        "w/package.json",
        "removed/package.json",
        "w/.npmrc",
        "localdep/package.json",
        ".npmrc",
      ]);
      git("restore", "--source=" + head, "--", ".");
      const frozen = (candidate: string, timeoutMs?: number) =>
        runProjectCheck(
          scratch,
          repo,
          head,
          { script: "test", head: candidate },
          { requiredCommand: "node run.test.cjs", ...(timeoutMs ? { timeoutMs } : {}) },
        );
      write("package.json", encode({ scripts: {} }));
      assert.equal((yield* frozen(commit())).status, "missing");
      git("restore", "--source=" + head, "package.json");
      assert.match(result.log, /before[\s\S]*offline[\s\S]*after/);
      write(
        "run.test.cjs",
        'console.log("界".repeat(4000));console.log("Authorization: Bearer disposable-token-value");process.exit(1)',
      );
      const failure = yield* run(commit());
      assert.equal(failure.status, "failed");
      assert.isAtMost(Buffer.byteLength(failure.log), 2048);
      assert.include(failure.log, "界");
      assert.notInclude(failure.log, "disposable-token-value");
      write("run.test.cjs", 'process.stdout.write("x".repeat(8192))');
      assert.equal((yield* run(commit(), { outputBytes: 4096 })).status, "limit");
      write("run.test.cjs", "setInterval(()=>{},1000)");
      const stalled = commit();
      assert.equal((yield* run(stalled, { timeoutMs: 100 })).status, "limit");
      assert.equal((yield* frozen(stalled, 100)).status, "limit");
      assert.deepEqual(NodeFS.readdirSync(scratch), []);
    } finally {
      listener.close();
      NodeFS.rmSync(root, { force: true, recursive: true });
    }
  }),
);

it.effect("recovers an interrupted check once and removes only disposable copies", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-restart-"))),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    NodeFS.mkdirSync(NodePath.join(root, "factory-web-proof-abcdef"));
    NodeFS.mkdirSync(NodePath.join(root, "keep"));
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryExecutionMigrations();
    yield* sql`INSERT INTO factory_project_checks(candidate_id,script,status,command,head) VALUES('build','test','running','npm test','abc'),('build','lint','pending','npm run lint','abc')`;
    yield* nextCheck(sql, root);
    assert.deepEqual(
      (yield* readChecks(sql, "build")).map((check) => check.status),
      ["running", "pending"],
    );
    yield* recoverChecks(sql, root);
    yield* nextCheck(sql, root);
    assert.deepEqual(
      (yield* readChecks(sql, "build")).map((check) => check.status),
      ["restarted", "error"],
    );
    assert.deepEqual(NodeFS.readdirSync(root), ["keep"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
