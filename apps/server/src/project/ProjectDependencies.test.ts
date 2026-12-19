import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import { inspectDependencies, installDependencies } from "./ProjectDependencies.ts";

const manifest = '{"dependencies":{"example":"^1.0.0"},"scripts":{"postinstall":"do not run"}}';
const installed = '{"name":"example","version":"1.2.0"}';
const packagePath = "node_modules/example/package.json";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "anduril-deps-" });
  const tools = yield* fs.makeTempDirectoryScoped({ prefix: "anduril-tools-" });
  const windows = (yield* HostProcess.Platform) === "win32";
  const tool = (name: string) => path.join(tools, windows ? name + ".exe" : name);
  const addExecutable = (name: string) => fs.writeFileString(tool(name), "", { mode: 0o755 });
  const write = (file: string, contents: string) =>
    Effect.gen(function* () {
      const target = path.join(root, file);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, contents);
    });
  const remove = (file: string) => fs.remove(path.join(root, file));
  const environment = Effect.provideService(HostProcess.Environment, {
    PATH: tools,
    PATHEXT: ".EXE;.CMD",
  });
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const install = (
    fingerprint: string,
    action: Effect.Effect<unknown, PlatformError.PlatformError> = Effect.void,
    code = 0,
  ) =>
    installDependencies(root, fingerprint).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) => {
          calls.push(input);
          return action.pipe(
            Effect.orDie,
            Effect.as({
              stdout: "",
              stderr: "secret-registry-token",
              code: ChildProcessSpawner.ExitCode(code),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
          );
        },
      }),
      environment,
    );
  return {
    write,
    remove,
    addExecutable,
    install,
    calls,
    tool,
    root,
    inspect: inspectDependencies(root).pipe(environment),
  };
});

it.layer(NodeServices.layer)("ProjectDependencies", (it) => {
  it.effect(
    "identifies unavailable tools, conflicting lockfiles and unsupported projects without executing anything",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        expect((yield* f.inspect).kind).toBe("none");
        yield* f.write("Demo.csproj", "");
        expect(yield* f.inspect).toMatchObject({ kind: "unsupported", manager: ".NET" });
        yield* f.write("package.json", manifest);
        expect(yield* f.inspect).toMatchObject({ kind: "manager-missing", manager: "npm" });
        yield* f.addExecutable("npm");
        expect((yield* f.inspect).kind).toBe("manager-missing");
        yield* f.addExecutable("node");
        expect((yield* f.inspect).kind).toBe("missing");
        yield* f.write("package-lock.json", "{}");
        yield* f.write("yarn.lock", "");
        expect((yield* f.inspect).kind).toBe("ambiguous");
        yield* f.remove("package-lock.json");
        yield* f.write("package.json", '{"packageManager":"pnpm@10.0.0"}');
        expect((yield* f.inspect).kind).toBe("ambiguous");
        yield* f.write(
          "package.json",
          '{"packageManager":"yarn@https://untrusted.invalid/cli.js"}',
        );
        expect((yield* f.inspect).kind).toBe("unsupported");
        yield* f.write("package.json", '{"dependencies":{"../../unsafe":"1.0.0"}}');
        expect((yield* f.inspect).kind).toBe("unsupported");
        yield* f.write("package.json", "not json");
        expect((yield* f.inspect).kind).toBe("failed");
      }),
  );

  it.effect(
    "rejects an executable in the checkout and stale evidence from an existing install",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const windows = (yield* HostProcess.Platform) === "win32";
        yield* f.write("package.json", manifest);
        yield* f.write("package-lock.json", "{}");
        for (const manager of ["npm", "node"]) {
          yield* f.addExecutable(manager);
          yield* fs.writeFileString(path.join(f.root, path.basename(f.tool(manager))), "", {
            mode: 0o755,
          });
        }
        const entry = path.join(f.root, "node_modules/.package-lock.json");
        yield* f.write(packagePath, installed);
        yield* f.write("node_modules/.package-lock.json", "{}");
        const local = yield* inspectDependencies(f.root).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: f.root,
            ...(windows ? { PATHEXT: ".EXE" } : {}),
          }),
        );
        expect(local.kind).toBe("manager-missing");
        expect((yield* f.inspect).kind).toBe("ready");
        yield* fs.utimes(entry, 1, 1);
        expect((yield* f.inspect).kind).toBe("missing");
      }),
  );

  it.effect(
    "ties approval to file contents across worktrees and never trusts a folder or a successful process alone",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const other = yield* fixture;
        for (const dir of [f, other]) {
          yield* dir.addExecutable("node");
          yield* dir.addExecutable("npm");
          yield* dir.write("package.json", manifest);
          yield* dir.write(
            "package-lock.json",
            '{"packages":{"node_modules/example":{"version":"1.2.0"}}}',
          );
        }
        const first = yield* f.inspect;
        assert.isNotNull(first.fingerprint);
        expect((yield* other.inspect).fingerprint).toBe(first.fingerprint);
        yield* f.write("node_modules/stray.txt", "leave this alone");
        expect((yield* f.inspect).kind).toBe("missing");
        expect((yield* f.install(first.fingerprint)).kind).toBe("failed");
        yield* f.write(packagePath, '{"name":"example","version":"1.0.0"}');
        expect((yield* f.inspect).kind).toBe("missing");
        const ready = yield* f.install(first.fingerprint, f.write(packagePath, installed));
        expect(ready).toMatchObject({ kind: "ready", directories: [""] });
        expect(yield* f.inspect).toEqual(ready);
        yield* f.write(
          "package-lock.json",
          '{"packages":{"node_modules/example":{"version":"1.2.0"}},"changed":true}',
        );
        const changed = yield* f.inspect;
        expect(changed.kind).toBe("missing");
        expect(changed.fingerprint).not.toBe(first.fingerprint);
        expect((yield* f.install(first.fingerprint)).kind).toBe("failed");
        expect(f.calls).toHaveLength(2);
        assert.isNotNull(changed.fingerprint);
        expect((yield* f.install(changed.fingerprint, f.write("package.json", "{}"))).kind).toBe(
          "failed",
        );
        expect(f.calls).toHaveLength(3);
      }),
  );

  it.effect("uses Corepack when a project manager has no standalone launcher", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addExecutable("node");
      yield* f.addExecutable("corepack");
      yield* f.write("package.json", manifest);
      yield* f.write("pnpm-lock.yaml", "lock");
      const state = yield* f.inspect;
      assert.isNotNull(state.fingerprint);
      expect(state.kind).toBe("missing");
      expect(f.calls).toHaveLength(0);
      yield* f.install(state.fingerprint);
      expect(f.calls[0]).toMatchObject({
        command: f.tool("corepack"),
        args: [
          "pnpm",
          "install",
          "--frozen-lockfile",
          "--ignore-scripts",
          "--ignore-pnpmfile",
          "--prod=false",
        ],
      });
    }),
  );
  it.effect(
    "selects only local, script-free commands and keeps lockless npm installs lockless",
    () =>
      Effect.gen(function* () {
        for (const [manager, lock] of [
          ["npm", ""],
          ["pnpm", "pnpm-lock.yaml"],
          ["yarn", "yarn.lock"],
          ["bun", "bun.lockb"],
        ] as const) {
          const f = yield* fixture;
          yield* f.addExecutable(manager);
          if (manager !== "bun") yield* f.addExecutable("node");
          yield* f.write("package.json", manifest);
          if (lock) yield* f.write(lock, "lock");
          const state = yield* f.inspect;
          assert.isNotNull(state.fingerprint);
          expect(state.manager).toBe(manager);
          const failed = yield* f.install(state.fingerprint, Effect.void, 1);
          expect(failed).toEqual({ ...state, kind: "failed" });
          const [call] = f.calls;
          expect(call).toMatchObject({ command: f.tool(manager), shell: false, cwd: f.root });
          expect(call?.args[0]).toBe("install");
          expect(call?.args).toContain("--ignore-scripts");
          expect(call?.args).toContain(lock ? "--frozen-lockfile" : "--package-lock=false");
          expect(call?.args).not.toContain("do not run");
        }
      }),
  );

  it.effect(
    "verifies workspace copies and catches missing packages even after recording an install",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.addExecutable("node");
        yield* f.addExecutable("pnpm");
        yield* f.write("package.json", '{"packageManager":"pnpm@10.9.1"}');
        yield* f.write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
        yield* f.write("apps/web/package.json", manifest);
        const state = yield* f.inspect;
        assert.isNotNull(state.fingerprint);
        expect(state.kind).toBe("missing");
        const ready = yield* f.install(
          state.fingerprint,
          Effect.all([
            f.write("apps/web/" + packagePath, installed),
            f.write("node_modules/.modules.yaml", "layoutVersion: 5"),
          ]),
        );
        expect(ready).toMatchObject({ kind: "ready", directories: ["", "apps/web"] });
        yield* f.remove("apps/web/" + packagePath);
        expect((yield* f.inspect).kind).toBe("missing");
        yield* f.write("apps/web/package.json", '{"dependencies":{"example":"^2.0.0"}}');
        expect((yield* f.inspect).fingerprint).not.toBe(state.fingerprint);
      }),
  );
});
