import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { AuthAdministrativeClientScopes } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ComputerSetupResponse } from "@t3tools/contracts/computerSetup";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SqlClient from "effect/sql/SqlClient";
import { ProjectRoleError } from "../factory/roles/ProjectRolePort.ts";
import {
  checkProjectSetup,
  checkServerSetup,
  computerCheckTargets,
  makeSetupGate,
} from "./ComputerSetupHttp.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Path from "effect/Path";

import { runFactoryMigrations } from "../factory/FactoryMigrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ComputerSetup from "./ComputerSetup.ts";
import { checkGit } from "./ComputerTools.ts";
import { inspectDependencies } from "./ProjectDependencies.ts";
import { inspectPythonDependencies } from "./PythonDependencies.ts";

const database = Layer.effectDiscard(runFactoryMigrations()).pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);
const manifest = '{"dependencies":{"widget":"1.2.3"}}';
const installed = '{"name":"widget","version":"1.2.3"}';

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "computer-setup-" });
  const root = yield* fs.realPath(temp);
  const project = {
    id: ProjectId.make(path.basename(root)),
    workspaceRoot: path.join(root, "source"),
  };
  const source = (...parts: string[]) => path.join(project.workspaceRoot, ...parts);
  const target = (...parts: string[]) => path.join(root, "worktree", ...parts);
  const tools = path.join(root, "tools");
  yield* fs.makeDirectory(tools);
  const windows = (yield* HostProcess.Platform) === "win32";
  for (const name of ["node", "npm", windows ? "python" : "python3"]) {
    yield* fs.writeFileString(path.join(tools, windows ? name + ".exe" : name), "", {
      mode: 0o755,
    });
  }
  for (const dir of [source, target]) {
    yield* fs.makeDirectory(dir());
    yield* fs.writeFileString(dir("package.json"), manifest);
  }
  yield* fs.makeDirectory(source("node_modules", "widget"), { recursive: true });
  const pkg = path.join("node_modules", "widget", "package.json");
  yield* fs.writeFileString(source(pkg), installed);
  const environment = Effect.provideService(HostProcess.Environment, {
    PATH: tools,
    PATHEXT: ".EXE",
  });
  const inspect = ComputerSetup.inspectProjectSetup(project, null).pipe(environment);
  const prepare = (fingerprint: string) =>
    ComputerSetup.prepareProject(project, fingerprint).pipe(environment);
  const approve = Effect.gen(function* () {
    const status = yield* inspect;
    expect(status.dependencies).toEqual([{ kind: "ready", manager: "npm" }]);
    expect(yield* prepare(status.fingerprint)).toBeUndefined();
    expect((yield* inspect).approved).toBe(true);
  });
  const copy = ComputerSetup.prepareWorktreeDependencies(project.id, source(), target()).pipe(
    environment,
  );
  return {
    fs,
    project,
    source,
    target,
    pkg,
    inspect,
    prepare,
    approve,
    copy,
    environment,
    windows,
  };
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    database,
    Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) =>
        input.args.at(-1) === "--version" || input.args.includes("-c")
          ? Effect.succeed({
              stdout: input.args.includes("-c") ? "verified" : "10.9.1",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            })
          : Effect.die("Dependency setup must not launch installers in these fixtures"),
    }),
  ),
)("ComputerSetup", (it) => {
  it.effect(
    "shows tools without web controls to a non-startup administrator even if roles fail",
    () =>
      Effect.gen(function* () {
        const { environment } = yield* fixture;
        const server = {
          mode: "web",
          webChecksSetup: {
            enabled: false,
            building: false,
            managed: false,
            started: undefined,
            canTurnOff: false,
            failed: false,
            restarts: true,
            restartPending: () => true,
            replied: Effect.void,
            read: Effect.die("unexpected settings read"),
            save: () => Effect.die("unexpected save"),
          },
        } as const;
        const session = { subject: "another-admin", scopes: AuthAdministrativeClientScopes };
        for (const result of [
          Effect.succeedNone,
          Effect.fail(new ProjectRoleError({ reason: "store", message: "Role lookup failed" })),
        ]) {
          const reply: ComputerSetupResponse = yield* checkServerSetup(
            { action: "check" },
            session,
            server,
            () => result,
          ).pipe(environment);
          expect(reply.error).toBeUndefined();
          expect(reply.tools).toBeDefined();
          expect(reply.webChecks).toBeUndefined();
          const desktop = { ...server, mode: "desktop" } as const;
          expect(
            yield* checkServerSetup(
              { action: "check", projectId: ProjectId.make("shop") },
              session,
              desktop,
              () => result,
            ),
          ).toEqual({ webChecksOptIn: true });
          for (const command of [
            { action: "web-checks", enabled: true },
            { action: "building-off" },
          ] as const)
            expect(yield* checkServerSetup(command, session, server, () => result)).toEqual({
              error: "denied",
            });
        }
      }),
  );

  it.effect("turns building off only when the saved choice alone turned it on", () =>
    Effect.gen(function* () {
      const { environment } = yield* fixture;
      const saved: Array<string | undefined> = [];
      const turnOff = (canTurnOff: boolean) =>
        checkServerSetup(
          { action: "building-off" },
          { subject: "owner", scopes: AuthAdministrativeClientScopes },
          {
            mode: "web",
            webChecksSetup: {
              enabled: true,
              building: true,
              managed: false,
              started: "web",
              canTurnOff,
              failed: false,
              restarts: true,
              restartPending: () => true,
              replied: Effect.void,
              read: Effect.sync(() => (saved.length ? saved.at(-1) : "web") as "web" | undefined),
              save: (choice) => Effect.sync(() => void saved.push(choice)),
            },
          },
          () =>
            Effect.succeedSome({
              actorId: SteeringAuthorId.make("owner"),
              displayName: "Owner",
              globalOperator: true,
              rolesByProject: {},
            }),
        ).pipe(environment);
      expect(yield* turnOff(false)).toEqual({ error: "invalid" });
      expect(saved).toEqual([]);
      const reply: ComputerSetupResponse = yield* turnOff(true);
      expect(saved).toEqual([undefined]);
      expect(reply.webChecks).toMatchObject({
        saved: false,
        restarting: true,
        restartPending: true,
      });
    }),
  );

  it.effect("saves one choice per restart, and none for a project that is gone", () =>
    Effect.gen(function* () {
      const { environment } = yield* fixture;
      const saved: Array<string | undefined> = [];
      let restarts = 0;
      const server = {
        mode: "web" as const,
        webChecksSetup: {
          enabled: true,
          building: true,
          managed: false,
          started: "web" as const,
          canTurnOff: true,
          failed: false,
          restarts: true,
          restartPending: () => saved.length > 0,
          replied: Effect.sync(() => void (saved.length && restarts++)),
          read: Effect.sync(() => (saved.length ? saved.at(-1) : "web") as "building"),
          save: (choice: string | undefined) => Effect.sync(() => void saved.push(choice)),
        },
      };
      const session = { subject: "owner", scopes: AuthAdministrativeClientScopes };
      const owner = () =>
        Effect.succeedSome({
          actorId: SteeringAuthorId.make("owner"),
          displayName: "Owner",
          globalOperator: true,
          rolesByProject: {},
        });
      const gate = makeSetupGate(server);
      const ask = (
        command: Parameters<typeof checkProjectSetup>[0],
        project: Option.Option<{ deletedAt: string | null; archivedAt: string | null }>,
      ) =>
        gate(
          command,
          checkProjectSetup(command, session, server, owner, Effect.succeed(project), () =>
            Effect.fail("The project could not be read"),
          ),
        ).pipe(environment);
      const off = { action: "web-checks", enabled: false } as const;
      const at = "2026-12-21T00:00:00.000Z";
      for (const project of [
        Option.none(),
        Option.some({ deletedAt: at, archivedAt: null }),
        Option.some({ deletedAt: null, archivedAt: at }),
      ])
        for (const command of [off, { action: "building-off" }] as const)
          expect(yield* ask(command, project)).toEqual({ error: "unavailable" });
      expect({ saved, restarts }).toEqual({ saved: [], restarts: 0 });
      const here = Option.some({ deletedAt: null, archivedAt: null });
      // Once saved, the answer is about the restart, whatever else fails.
      const reply = yield* ask(off, here);
      expect(reply.webChecks).toMatchObject({ restarting: true, restartPending: true });
      expect(yield* ask({ action: "building-off" }, here)).toEqual({ error: "busy" });
      expect({ saved, restarts }).toEqual({ saved: ["building"], restarts: 1 });
    }),
  );

  it.effect("waits for web evidence before recommending a web verifier restart", () =>
    Effect.gen(function* () {
      const { project, fs, source } = yield* fixture;
      const targets = computerCheckTargets(yield* SqlClient.SqlClient, project).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      );
      assert.deepEqual(yield* targets, { choice: null, web: false, disabledBy: undefined });
      yield* fs.makeDirectory(source("android"));
      assert.deepEqual(yield* targets, { choice: "phone", web: false, disabledBy: undefined });
      yield* fs.writeFileString(source("index.html"), "");
      assert.deepEqual(yield* targets, { choice: "both", web: false, disabledBy: "all" });
    }),
  );

  it.effect("copies approved packages after a checkout touches unchanged manifests", () =>
    Effect.gen(function* () {
      const { fs, source, target, pkg, approve, copy, environment } = yield* fixture;
      const { fingerprint } = yield* inspectDependencies(source()).pipe(environment);
      assert.isNotNull(fingerprint);
      yield* fs.writeFileString(source("node_modules", ".anduril-dependencies"), fingerprint);
      yield* approve;
      yield* fs.utimes(source("package.json"), 2000000000, 2000000000);
      expect(yield* copy).toBe("ready");
      expect(yield* fs.readFileString(target(pkg))).toBe(installed);
    }),
  );

  it.effect("copies approved packages without sharing writable files with the source", () =>
    Effect.gen(function* () {
      const { fs, source, target, pkg, approve, copy, windows } = yield* fixture;
      if (!windows) yield* fs.symlink("widget", source("node_modules", "alias"));
      yield* approve;
      expect(yield* copy).toBe("ready");
      expect(yield* fs.readFileString(target(pkg))).toBe(installed);
      const edit = windows ? target(pkg) : target("node_modules", "alias", "package.json");
      yield* fs.writeFileString(edit, "worktree edit");
      expect(yield* fs.readFileString(target(pkg))).toBe("worktree edit");
      expect(yield* fs.readFileString(source(pkg))).toBe(installed);
    }),
  );

  it.effect(
    "prepares both Python and npm packages in the same worktree without running either installer",
    () =>
      Effect.gen(function* () {
        const { fs, source, target, pkg, inspect, prepare, copy, environment, windows } =
          yield* fixture;
        for (const dir of [source, target]) {
          yield* fs.writeFileString(dir("requirements.txt"), "requests==2.32.0");
        }
        const { fingerprint } = yield* inspectPythonDependencies(source()).pipe(environment);
        assert.isNotNull(fingerprint);
        const bin = windows ? "Scripts" : "bin";
        yield* fs.makeDirectory(source(".venv", bin), { recursive: true });
        yield* fs.writeFileString(source(".venv", bin, windows ? "python.exe" : "python"), "");
        yield* fs.writeFileString(source(".venv", "pyvenv.cfg"), "home = host");
        yield* fs.writeFileString(source(".venv", bin, "tool"), "#!" + source(".venv/bin/python"));
        yield* fs.writeFileString(source(".venv", ".anduril-requirements"), fingerprint);
        const status = yield* inspect;
        expect(status.dependencies).toEqual([
          { kind: "ready", manager: "npm" },
          { kind: "ready", manager: "Python" },
        ]);
        expect(yield* prepare(status.fingerprint)).toBeUndefined();
        expect(yield* copy).toBe("ready");
        expect(yield* fs.readFileString(target(pkg))).toBe(installed);
        expect((yield* inspectPythonDependencies(target()).pipe(environment)).kind).toBe("ready");
        if (yield* fs.exists(target(".venv", bin, "tool")))
          expect(yield* fs.readFileString(target(".venv", bin, "tool"))).not.toContain(source());
        yield* fs.writeFileString(target(".venv", "pyvenv.cfg"), "worktree edit");
        expect(yield* fs.readFileString(source(".venv", "pyvenv.cfg"))).toBe("home = host");
      }),
  );

  it.effect("does not copy packages before approval, after disabling, or for another project", () =>
    Effect.gen(function* () {
      const { fs, project, target, inspect, approve, copy } = yield* fixture;
      expect((yield* inspect).approved).toBe(false);
      expect(yield* copy).toBe("ready");
      expect(yield* fs.exists(target("node_modules"))).toBe(false);
      yield* approve;
      expect(
        yield* ComputerSetup.prepareWorktreeDependencies(
          ProjectId.make("other"),
          project.workspaceRoot,
          target(),
        ),
      ).toBe("ready");
      expect(yield* fs.exists(target("node_modules"))).toBe(false);
      yield* ComputerSetup.disablePreparation(project);
      expect((yield* inspect).approved).toBe(false);
      expect(yield* copy).toBe("ready");
      expect(yield* fs.exists(target("node_modules"))).toBe(false);
    }),
  );

  it.effect("keeps stale approvals revocable when a project drops its dependencies", () =>
    Effect.gen(function* () {
      const { fs, source, target, project, inspect, approve, copy } = yield* fixture;
      yield* approve;
      yield* fs.remove(source("package.json"));
      yield* fs.writeFileString(source("requirements.txt"), "# Nothing to install");
      expect((yield* inspect).dependencies).toHaveLength(0);
      expect(yield* inspect).toMatchObject({ approved: false, copyEnabled: true });
      expect(yield* copy).toBe("skipped");
      yield* fs.remove(target("package.json"));
      expect(yield* copy).toBe("ready");
      expect(yield* fs.exists(target("node_modules"))).toBe(false);
      yield* ComputerSetup.disablePreparation(project);
      expect((yield* inspect).copyEnabled).toBe(false);
    }),
  );

  it.effect("skips the copy without failing when either checkout's manifest changes", () =>
    Effect.gen(function* () {
      const { fs, source, target, inspect, prepare, approve, copy } = yield* fixture;
      yield* approve;
      const { fingerprint } = yield* inspect;
      yield* fs.writeFileString(target("package.json"), manifest + "\n");
      expect(yield* copy).toBe("skipped");
      expect(yield* fs.exists(target("node_modules"))).toBe(false);
      yield* fs.writeFileString(source("package.json"), manifest + "\n");
      expect(yield* prepare(fingerprint)).toBe("changed");
      expect((yield* inspect).approved).toBe(false);
      expect(yield* copy).toBe("skipped");
      expect(yield* fs.exists(target("node_modules"))).toBe(false);
    }),
  );

  it.effect("preserves existing destination files, directories and links", () =>
    Effect.gen(function* () {
      const { fs, source, target, approve, copy } = yield* fixture;
      yield* approve;
      const modules = target("node_modules");
      yield* fs.writeFileString(modules, "tracked");
      expect(yield* copy).toBe("skipped");
      expect(yield* fs.readFileString(modules)).toBe("tracked");
      yield* fs.remove(modules);
      yield* fs.makeDirectory(modules);
      expect(yield* copy).toBe("skipped");
      expect(yield* fs.readDirectory(modules)).toEqual([]);
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* fs.remove(modules, { recursive: true });
      yield* fs.symlink(source(), modules);
      expect(yield* copy).toBe("skipped");
      expect((yield* fs.lstat(modules)).type).toBe("SymbolicLink");
      expect(yield* fs.exists(source("widget"))).toBe(false);
    }),
  );

  it.effect("rejects dependency links that escape the project", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const { fs, source, target, approve, copy } = yield* fixture;
      yield* approve;
      yield* fs.symlink("../../tools", source("node_modules", "external"));
      expect(yield* copy).toBe("failed");
      expect(yield* fs.exists(target("node_modules", "external"))).toBe(false);
    }),
  );

  it.effect(
    "rejects an internal dependency link redirected back to the source by the worktree",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { fs, source, target, approve, copy } = yield* fixture;
        yield* fs.makeDirectory(source("lib"));
        yield* fs.writeFileString(source("lib", "index.js"), "original");
        yield* fs.symlink("../lib", source("node_modules", "alias"));
        yield* fs.symlink(source("lib"), target("lib"));
        yield* approve;
        expect(yield* copy).toBe("failed");
        expect(yield* fs.exists(target("node_modules", "alias", "index.js"))).toBe(false);
      }),
  );
});

it.live("requires a working Git checkout with an initial commit before advertising readiness", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "computer-setup-git-" });
    const project = { id: ProjectId.make("git-project"), workspaceRoot };
    const runner = yield* ProcessRunner.ProcessRunner;
    const version = yield* checkGit();
    expect(version).not.toBeNull();
    const inspect = ComputerSetup.inspectProjectSetup(project, version);
    expect((yield* ComputerSetup.inspectProjectSetup(project, null)).repository).toBe("no-git");
    expect((yield* inspect).repository).toBe("not-repository");
    const git = (...args: string[]) =>
      runner.run({
        command: "git",
        args: [
          "-C",
          workspaceRoot,
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "user.name=Test",
          "-c",
          "core.hooksPath=.no-hooks",
          ...args,
        ],
      });
    expect((yield* git("init", "-b", "main")).code).toBe(0);
    expect((yield* inspect).repository).toBe("no-commit");
    expect(yield* ComputerSetup.checkProjectReady(project)).toBe(false);
    expect((yield* git("commit", "--allow-empty", "--no-gpg-sign", "-m", "initial")).code).toBe(0);
    expect((yield* inspect).repository).toBe("ready");
    expect(yield* ComputerSetup.checkProjectReady(project)).toBe(true);

    // Agents start from the saved commit, so prepared packages must belong to it.
    const write = (file: string, text: string) =>
      fs.writeFileString(workspaceRoot + "/" + file, text);
    const commit = git("commit", "--no-gpg-sign", "-am", "save");
    yield* write("package.json", manifest);
    expect((yield* inspect).repository).toBe("unsaved");
    expect(yield* ComputerSetup.checkProjectReady(project)).toBe(false);
    expect((yield* git("add", "package.json")).code).toBe(0);
    expect((yield* commit).code).toBe(0);
    // A subfolder laid out as a bare repository must not supply Git's configuration.
    const nested = workspaceRoot + "/nested";
    expect((yield* git("init", "-q", "--bare", "nested")).code).toBe(0);
    const bare = (...args: string[]) => git("--git-dir=" + nested, ...args);
    expect((yield* bare("config", "core.bare", "false")).code).toBe(0);
    expect((yield* bare("config", "core.worktree", nested)).code).toBe(0);
    expect((yield* bare("commit", "--allow-empty", "--no-gpg-sign", "-m", "nested")).code).toBe(0);
    const nestedStatus = yield* ComputerSetup.inspectProjectSetup(
      { id: ProjectId.make("nested"), workspaceRoot: nested },
      version,
    );
    expect(nestedStatus.repository).toBe("not-repository");
    yield* fs.remove(nested, { recursive: true });
    yield* write("notes.txt", "unrelated");
    expect((yield* inspect).repository).toBe("ready");
    yield* write("package-lock.json", "{}");
    expect((yield* inspect).repository).toBe("unsaved");
    expect((yield* git("add", "package-lock.json")).code).toBe(0);
    expect((yield* commit).code).toBe(0);
    expect((yield* inspect).repository).toBe("ready");

    yield* write(".git/info/exclude", ".npmrc");
    yield* write(".npmrc", "save-exact=true");
    expect((yield* inspect).repository).toBe("ignored");
    yield* write("package.json", manifest + "\n");
    expect((yield* inspect).repository).toBe("ignored");
    yield* fs.remove(workspaceRoot + "/.npmrc");
    yield* write("package.json", manifest);
    expect((yield* inspect).repository).toBe("ready");

    yield* fs.remove(workspaceRoot + "/package.json");
    expect((yield* inspect).repository).toBe("unsaved");
    yield* write("package.json", '{"workspaces":["apps/*"]}');
    yield* fs.makeDirectory(workspaceRoot + "/apps/web", { recursive: true });
    yield* write("apps/web/package.json", manifest);
    expect((yield* git("add", "apps")).code).toBe(0);
    expect((yield* commit).code).toBe(0);
    expect((yield* inspect).repository).toBe("ready");
    yield* fs.remove(workspaceRoot + "/apps", { recursive: true });
    expect((yield* inspect).repository).toBe("unsaved");
    expect((yield* git("add", "-u")).code).toBe(0);
    expect((yield* inspect).repository).toBe("unsaved");

    // Git still finds the commit but cannot compare the files with it.
    yield* write(".git/index", "damaged");
    expect((yield* inspect).repository).toBe("unchecked");
    expect(yield* ComputerSetup.checkProjectReady(project)).toBe(false);
  }).pipe(
    Effect.provide(
      ProcessRunner.layer.pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, database))),
    ),
  ),
);
