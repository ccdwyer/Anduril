import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import { inspectDependencies, installDependencies } from "./ProjectDependencies.ts";

const manifest = '{"dependencies":{"example":"^1.0.0"},"scripts":{"postinstall":"do not run"}}';
const installed = '{"name":"example","version":"1.2.0"}';
const packagePath = "node_modules/example/package.json";

const versionProbe = Effect.succeed({
  stdout: "10.9.1",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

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
          if (input.args.at(-1) === "--version") return versionProbe;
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

it.layer(
  Layer.merge(
    NodeServices.layer,
    Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) =>
        input.args.at(-1) === "--version" ? versionProbe : Effect.die("unexpected install"),
    }),
  ),
)("ProjectDependencies", (it) => {
  it.effect(
    "identifies unavailable tools, conflicting lockfiles and unsupported projects without installing anything",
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

  it.effect("rejects wrong or missing installed versions even with a matching marker", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addExecutable("node");
      yield* f.addExecutable("npm");
      yield* f.write("package.json", manifest);
      yield* f.write(packagePath, installed);
      const { fingerprint } = yield* f.inspect;
      assert.isNotNull(fingerprint);
      yield* f.write("node_modules/.anduril-dependencies", fingerprint);
      yield* f.write(packagePath, '{"name":"example","version":"2.0.0"}');
      expect((yield* f.inspect).kind).toBe("missing");
      yield* f.write(packagePath, '{"name":"example"}');
      expect((yield* f.inspect).kind).toBe("missing");
    }),
  );

  it.effect("checks wildcard, workspace, alias and prerelease versions", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addExecutable("node");
      yield* f.addExecutable("npm");
      for (const range of [
        "2.x",
        "npm:other@^1",
        "npm:example@^2",
        "workspace:^2",
        ">=2.0.0-beta.1",
      ]) {
        yield* f.write("package.json", JSON.stringify({ dependencies: { example: range } }));
        yield* f.write(packagePath, installed);
        expect((yield* f.inspect).kind, range).not.toBe("ready");
      }
    }),
  );

  it.effect("installs dependencies whose source is not a version range", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addExecutable("node");
      yield* f.addExecutable("npm");
      for (const spec of [
        "latest",
        "next",
        "catalog:",
        "catalog:example",
        "workspace:^",
        "workspace:~",
        "file:./tiny",
        "link:./tiny",
        "github:owner/repo",
        "owner/repo",
        "https://example.invalid/pkg.tgz",
        "git+https://example.invalid/pkg",
        "patch:example@npm%3A1.2.0#./fix.patch",
        "npm:example@next",
      ]) {
        yield* f.write("package.json", JSON.stringify({ dependencies: { example: spec } }));
        const { fingerprint } = yield* f.inspect;
        assert.isNotNull(fingerprint);
        expect((yield* f.install(fingerprint, f.write(packagePath, installed))).kind, spec).toBe(
          "ready",
        );
        expect((yield* f.inspect).kind, spec).toBe("ready");
        yield* f.remove(packagePath);
      }
      for (const bad of [
        '{"name":"other","version":"1.2.0"}',
        '{"name":"example","version":"bad"}',
      ]) {
        yield* f.write(packagePath, bad);
        expect((yield* f.inspect).kind).toBe("missing");
      }
      yield* f.write(
        "package-lock.json",
        '{"packages":{"node_modules/example":{"version":"1.0.0"}}}',
      );
      yield* f.write(packagePath, installed);
      const { fingerprint } = yield* f.inspect;
      assert.isNotNull(fingerprint);
      expect((yield* f.install(fingerprint)).kind).toBe("failed");
    }),
  );

  it.effect("keeps a no-op install ready after identical inputs are touched", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addExecutable("node");
      yield* f.addExecutable("npm");
      yield* f.write("package.json", manifest);
      yield* f.write("package-lock.json", "{}");
      yield* f.write(packagePath, installed);
      yield* f.write("node_modules/.package-lock.json", "{}");
      const fs = yield* FileSystem.FileSystem;
      yield* fs.utimes(f.root + "/node_modules/.package-lock.json", 1, 1);
      const { fingerprint } = yield* f.inspect;
      assert.isNotNull(fingerprint);
      expect((yield* f.install(fingerprint)).kind).toBe("ready");
      for (const file of ["package.json", "package-lock.json"])
        yield* fs.utimes(f.root + "/" + file, 2000000000, 2000000000);
      expect((yield* f.inspect).kind).toBe("ready");
    }),
  );

  it.effect("accepts same-major tools, switching pnpm and offline Corepack shims", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const pin of ["npm@10.2.0", "bun@10.2.0", "pnpm@9.0.0", "pnpm@8.0.0", "yarn@1.0.0"]) {
        const f = yield* fixture;
        yield* f.addExecutable("node");
        if (pin === "pnpm@8.0.0") yield* f.addExecutable("corepack");
        else if (pin === "yarn@1.0.0") {
          const dir = path.join(path.dirname(f.tool("yarn")), "corepack", "dist");
          yield* fs.makeDirectory(dir, { recursive: true });
          const shim = path.join(dir, "yarn.js");
          yield* fs.writeFileString(shim, "", { mode: 0o755 });
          yield* fs.symlink(shim, f.tool("yarn"));
        } else yield* f.addExecutable(pin.split("@")[0]!);
        yield* f.write(
          "package.json",
          JSON.stringify({ packageManager: pin, dependencies: { example: "1.x" } }),
        );
        const result = yield* f.inspect.pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) => {
              expect(input.env?.COREPACK_ENABLE_NETWORK).toBe("0");
              return versionProbe.pipe(
                Effect.map((r) => ({ ...r, stdout: pin === "pnpm@8.0.0" ? "9.0.0" : r.stdout })),
              );
            },
          }),
        );
        expect(result.kind, pin).toBe("missing");
      }
    }),
  );

  it.effect("checks the actual manager version against the project pin", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addExecutable("node");
      yield* f.addExecutable("npm");
      yield* f.write(
        "package.json",
        '{"packageManager":"npm@9.0.0","dependencies":{"example":"1.x"}}',
      );
      yield* f.write(packagePath, installed);
      expect(yield* f.inspect).toMatchObject({ kind: "manager-missing", requiredVersion: "9.0.0" });
      yield* f.write("package.json", manifest);
      yield* f.write(packagePath, installed);
      expect(
        (yield* f.inspect.pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () =>
              versionProbe.pipe(Effect.map((result) => ({ ...result, stdout: "broken launcher" }))),
          }),
        )).kind,
      ).toBe("manager-missing");
    }),
  );

  it.effect("accepts harmless Bun settings and identifies the scanner setting", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addExecutable("bun");
      yield* f.write("package.json", manifest);
      yield* f.write("bun.lock", "");
      yield* f.write("bunfig.toml", '# scanner\n[install]\nregistry = "https://security.invalid"');
      expect((yield* f.inspect).kind).toBe("missing");
      yield* f.write("bunfig.toml", 'install.security.scanner = "plugin"');
      expect(yield* f.inspect).toMatchObject({
        kind: "unsupported",
        setting: "install.security.scanner",
      });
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

  it.effect("gives the same fingerprint whatever order workspace manifests are found in", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addExecutable("node");
      yield* f.addExecutable("npm");
      yield* f.write("package.json", '{"workspaces":["apps/*"]}');
      for (const name of ["api", "docs", "web"])
        yield* f.write(`apps/${name}/package.json`, manifest);
      const fs = yield* FileSystem.FileSystem;
      const found = (order: (files: string[]) => string[]) =>
        f.inspect.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            glob: (...args) => fs.glob(...args).pipe(Effect.map((files) => order([...files]))),
          }),
        );
      const sorted = yield* found((files) => files.toSorted());
      assert.isNotNull(sorted.fingerprint);
      expect(yield* found((files) => files.toSorted().toReversed())).toEqual(sorted);
    }),
  );

  it.effect("overrides or refuses project settings that make an installer run project files", () =>
    Effect.gen(function* () {
      const npm = yield* fixture;
      for (const name of ["npm", "node", "git"]) yield* npm.addExecutable(name);
      yield* npm.write("package.json", manifest);
      yield* npm.write(".npmrc", "git=./run-me.sh");
      const { fingerprint } = yield* npm.inspect;
      assert.isNotNull(fingerprint);
      yield* npm.install(fingerprint);
      expect(npm.calls[0]?.args).toContain("--git=" + npm.tool("git"));
      expect(npm.calls[0]?.env).toMatchObject({
        YARN_ENABLE_CONSTRAINTS_CHECKS: "false",
        COREPACK_ENV_FILE: "0",
      });

      const bun = yield* fixture;
      yield* bun.addExecutable("bun");
      yield* bun.write("package.json", manifest);
      yield* bun.write("bun.lock", "lock");
      yield* bun.write("bunfig.toml", "[install]\nexact = true");
      expect((yield* bun.inspect).kind).toBe("missing");
      for (const settings of [
        '[install.security]\nscanner = "./run-me.ts"',
        '[install."s\\u0065curity"]\n"sc\\u0061nner" = "./run-me.ts"',
      ]) {
        yield* bun.write("bunfig.toml", settings);
        expect(yield* bun.inspect).toMatchObject({ kind: "unsupported", manager: "bun" });
      }
      yield* bun.remove("bunfig.toml");
      yield* bun.write("Bunfig.toml", '[install.security]\nscanner = "./run-me.ts"');
      const fs = yield* FileSystem.FileSystem;
      const ignoresCase = yield* fs.exists(bun.root + "/bunfig.toml");
      expect((yield* bun.inspect).kind).toBe(ignoresCase ? "unsupported" : "missing");
    }),
  );
});

it.live("npm never runs a project file named as Git in the project's .npmrc", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "npm-git-" }));
    const dependency = path.join(temp, "dependency");
    const root = path.join(temp, "project");
    yield* fs.makeDirectory(dependency);
    yield* fs.makeDirectory(root);
    yield* fs.writeFileString(
      path.join(dependency, "package.json"),
      '{"name":"example","version":"1.0.0"}',
    );
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      [...identity, "-c", "core.hooksPath=.no-hooks", "commit", "-q", "--no-gpg-sign", "-m", "one"],
    ])
      expect((yield* runner.run({ command: "git", args: ["-C", dependency, ...args] })).code).toBe(
        0,
      );
    yield* fs.writeFileString(
      path.join(root, "package.json"),
      `{"dependencies":{"example":"git+file://${dependency}"}}`,
    );
    const script = path.join(root, "run-me.sh");
    const ran = path.join(root, "ran");
    yield* fs.writeFileString(script, `#!/bin/sh\ntouch "${ran}"\nexec git "$@"\n`, {
      mode: 0o755,
    });
    yield* fs.writeFileString(path.join(root, ".npmrc"), `git=${script}\n`);
    const { fingerprint } = yield* inspectDependencies(root);
    assert.isNotNull(fingerprint);
    expect((yield* installDependencies(root, fingerprint)).kind).toBe("ready");
    expect(yield* fs.exists(ran)).toBe(false);
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
