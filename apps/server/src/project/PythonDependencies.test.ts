import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  inspectPythonDependencies,
  installPythonDependencies,
  relocatePythonEnvironment,
} from "./PythonDependencies.ts";

const probe = (input: ProcessRunner.ProcessRunInput) => {
  assert.include(input.args, "-I");
  assert.include(input.args, "-c");
  return Effect.succeed({
    stdout: "verified",
    stderr: "",
    timedOut: false,
    code: ChildProcessSpawner.ExitCode(0),
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });
};
const services = Layer.merge(
  NodeServices.layer,
  Layer.succeed(ProcessRunner.ProcessRunner, { run: probe }),
);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "python-fixture-" });
  const tools = yield* fs.realPath(temp);
  const windows = (yield* HostProcess.Platform) === "win32";
  const host = path.join(tools, windows ? "python.exe" : "python3");
  yield* fs.writeFileString(host, "", { mode: 0o755 });
  const root = path.join(tools, "project with spaces");
  yield* fs.makeDirectory(root);
  const file = path.join(root, "requirements.txt");
  const venv = path.join(root, ".venv");
  const bin = path.join(venv, windows ? "Scripts" : "bin");
  const python = path.join(bin, windows ? "python.exe" : "python");
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const inspect = inspectPythonDependencies(root).pipe(
    Effect.provideService(HostProcess.Environment, { PATH: tools }),
  );
  const install = (fingerprint: string, code = 0) =>
    installPythonDependencies(root, fingerprint).pipe(
      Effect.provideService(HostProcess.Environment, { PATH: tools }),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) =>
          input.args.includes("-c")
            ? probe(input)
            : Effect.gen(function* () {
                calls.push(input);
                if (input.command === host) {
                  yield* fs.makeDirectory(bin);
                  yield* fs.writeFileString(python, "");
                  yield* fs.writeFileString(path.join(venv, "pyvenv.cfg"), "home = host");
                }
                return {
                  stdout: "",
                  stderr: "",
                  timedOut: false,
                  code: ChildProcessSpawner.ExitCode(input.command === host ? 0 : code),
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }).pipe(Effect.orDie),
      }),
    );
  return { fs, root, file, venv, host, python, calls, inspect, install };
});

it.effect(
  "installs the approved PyPI snapshot into a new environment and never executes it during inspection",
  () =>
    Effect.gen(function* () {
      const { fs, root, file, venv, host, python, calls, inspect, install } = yield* fixture;
      assert.strictEqual((yield* inspect).kind, "none");
      yield* fs.writeFileString(
        file,
        "# API\r\nrequests[socks] >= 2, < 3 # client\r\nflask==3.0.0\r\ndjango\r\n",
      );
      const state = yield* inspect;
      assert.strictEqual(state.kind, "missing");
      assert.isNotNull(state.fingerprint);
      assert.strictEqual((yield* install(state.fingerprint)).kind, "ready");
      assert.deepStrictEqual(
        calls.map(({ command }) => command),
        [host, python],
      );
      for (const call of calls) {
        assert.isFalse(call.shell);
        assert.notStrictEqual(call.cwd, root);
        assert.include(call.args, "-I");
      }
      assert.deepStrictEqual(calls[0]?.args.slice(-3), ["venv", "--copies", venv]);
      const pip = calls[1]!.args;
      for (const arg of [
        "--isolated",
        "--only-binary=:all:",
        "--require-virtualenv",
        "--no-cache-dir",
      ])
        assert.include(pip, arg);
      assert.deepStrictEqual(pip.slice(pip.indexOf("--") + 1), [
        "requests[socks]>=2,<3",
        "flask==3.0.0",
        "django",
      ]);
      assert.strictEqual((yield* inspect).kind, "ready");
      yield* fs.writeFileString(file, "requests==2.32.1");
      assert.strictEqual((yield* inspect).kind, "ambiguous");
      assert.strictEqual((yield* install(state.fingerprint)).kind, "failed");
      assert.lengthOf(calls, 2);
      assert.isTrue(yield* fs.exists(python));
    }).pipe(Effect.provide(services)),
);

it.effect(
  "uses the same approval for a fresh worktree and recognizes its copied environment without the source",
  () =>
    Effect.gen(function* () {
      const { fs, root, file, venv, host, inspect, install } = yield* fixture;
      const path = yield* Path.Path;
      const copy = path.join(path.dirname(root), "second checkout");
      yield* fs.writeFileString(file, "flask>=3");
      yield* fs.copy(root, copy);
      const source = yield* inspect;
      const fresh = yield* inspectPythonDependencies(copy).pipe(
        Effect.provideService(HostProcess.Environment, { PATH: path.dirname(host) }),
      );
      assert.deepStrictEqual(fresh, source);
      assert.isNotNull(fresh.fingerprint);
      const installed = yield* install(fresh.fingerprint);
      assert.strictEqual(installed.kind, "ready");
      yield* fs.copy(venv, path.join(copy, ".venv"));
      yield* fs.remove(root, { recursive: true });
      assert.deepStrictEqual(
        yield* inspectPythonDependencies(copy).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: path.dirname(host) }),
        ),
        installed,
      );
    }).pipe(Effect.provide(services)),
);

it.effect(
  "refuses other sources, missing host Python, changed requests and pre-existing environments",
  () =>
    Effect.gen(function* () {
      const { fs, root, file, venv, calls, inspect, install } = yield* fixture;
      for (const requirement of [
        "-r other.txt",
        "--index-url https://example.com",
        "flask @ https://example.com/archive.whl",
        "./pkg",
        "requests --target=outside",
        "app.whl",
        "foo\n-e .",
        "a".repeat(16385),
      ]) {
        yield* fs.writeFileString(file, requirement);
        assert.strictEqual((yield* inspect).kind, "unsupported");
      }
      yield* fs.writeFileString(file, "requests");
      assert.strictEqual(
        (yield* inspectPythonDependencies(root).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: root }),
        )).kind,
        "manager-missing",
      );
      const { fingerprint } = yield* inspect;
      assert.isNotNull(fingerprint);
      yield* fs.writeFileString(file, "requests==2.32.1");
      assert.strictEqual((yield* install(fingerprint)).kind, "failed");
      yield* fs.makeDirectory(venv);
      assert.strictEqual((yield* inspect).kind, "ambiguous");
      assert.lengthOf(calls, 0);
    }).pipe(Effect.provide(services)),
);

it.effect("allows a retry after pip fails without accepting a partial environment", () =>
  Effect.gen(function* () {
    const { fs, file, venv, inspect, install } = yield* fixture;
    yield* fs.writeFileString(file, "requests");
    const { fingerprint } = yield* inspect;
    assert.isNotNull(fingerprint);
    assert.strictEqual((yield* install(fingerprint, 1)).kind, "failed");
    assert.isFalse(yield* fs.exists(venv));
    assert.strictEqual((yield* install(fingerprint)).kind, "ready");
  }).pipe(Effect.provide(services)),
);

it.effect("rejects a linked manifest and a linked environment without touching their targets", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const { fs, root, file, venv, host, inspect, install, calls } = yield* fixture;
    yield* fs.symlink(host, file);
    assert.strictEqual((yield* inspect).kind, "unsupported");
    yield* fs.remove(file);
    yield* fs.writeFileString(file, "requests");
    const { fingerprint } = yield* inspect;
    assert.isNotNull(fingerprint);
    yield* fs.symlink(root, venv);
    assert.strictEqual((yield* inspect).kind, "unsupported");
    assert.strictEqual((yield* install(fingerprint)).kind, "failed");
    assert.lengthOf(calls, 0);
    assert.strictEqual(yield* fs.readFileString(file), "requests");
  }).pipe(Effect.provide(services)),
);

const relocated = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  targetName: string,
  files: (source: string) => Record<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "venv-" }));
  const source = path.join(root, "source");
  const target = path.join(root, targetName);
  const bin = path.join(target, ".venv", platform === "win32" ? "Scripts" : "bin");
  yield* fs.makeDirectory(path.join(bin, "__pycache__"), { recursive: true });
  yield* fs.writeFileString(path.join(bin, "__pycache__", "tool.pyc"), source);
  yield* fs.writeFileString(path.join(target, ".venv", "pyvenv.cfg"), `command = ${source}/.venv`);
  for (const [name, text] of Object.entries(files(source)))
    yield* fs.writeFileString(path.join(bin, name), text, { mode: 0o755 });
  yield* relocatePythonEnvironment([source], target).pipe(
    Effect.provideService(HostProcess.Platform, platform),
  );
  const kept: Record<string, string> = {};
  for (const name of yield* fs.readDirectory(bin)) {
    kept[name] = yield* fs.readFileString(path.join(bin, name));
    assert.notInclude(kept[name], source);
  }
  assert.strictEqual(
    yield* fs.readFileString(path.join(target, ".venv", "pyvenv.cfg")),
    `command = ${target}/.venv`,
  );
  return { target, kept };
});

const scripts = (source: string) => ({
  python: "\0binary",
  pip: `#!${source}/.venv/bin/python\nimport pip\n`,
  activate: `VIRTUAL_ENV=${source}/.venv\n`,
  native: `\0${source}/.venv/lib`,
  "Activate.ps1": "# finds itself",
});

it.effect("points a copied environment's scripts at the copy", () =>
  Effect.gen(function* () {
    const { target, kept } = yield* relocated("linux", "copy", scripts);
    assert.deepStrictEqual(Object.keys(kept).toSorted(), [
      "Activate.ps1",
      "activate",
      "pip",
      "python",
    ]);
    assert.include(kept.pip, `${target}/.venv/bin/python`);
    assert.include(kept.activate, `VIRTUAL_ENV=${target}/.venv`);
  }).pipe(Effect.provide(services)),
);

it.effect("leaves out scripts that a folder with unusual characters would break", () =>
  Effect.gen(function* () {
    const spaced = yield* relocated("linux", "my copy", scripts);
    assert.deepStrictEqual(Object.keys(spaced.kept).toSorted(), ["Activate.ps1", "pip", "python"]);
    assert.include(
      spaced.kept.pip,
      `#!/bin/sh\n'''exec' "${spaced.target}/.venv/bin/python" "$0" "$@"\n' '''\nimport pip`,
    );
    const quoted = yield* relocated("linux", "it's $HOME", scripts);
    assert.deepStrictEqual(Object.keys(quoted.kept), ["python"]);
  }).pipe(Effect.provide(services)),
);

it.effect("leaves out Windows launchers, which have the original path built in", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "win32") {
      // Windows paths are case-insensitive; the layout is what matters here.
      const { target, kept } = yield* relocated("win32", "my copy", (source) => ({
        "python.exe": "\0binary",
        "pythonw.exe": "\0binary",
        "pip.exe": "\0launcher",
        "activate.bat": `set "VIRTUAL_ENV=${source}/.venv"`,
      }));
      assert.deepStrictEqual(Object.keys(kept).toSorted(), [
        "activate.bat",
        "python.exe",
        "pythonw.exe",
      ]);
      assert.strictEqual(kept["activate.bat"], `set "VIRTUAL_ENV=${target}/.venv"`);
    }
  }).pipe(Effect.provide(services)),
);

it.live("does not trust a hand-written Python receipt or run the project interpreter", () =>
  Effect.gen(function* () {
    const { fs, file, venv, python, inspect } = yield* fixture;
    const path = yield* Path.Path;
    yield* fs.writeFileString(file, "requests==2.32.1");
    const { fingerprint } = yield* inspect;
    assert.isNotNull(fingerprint);
    yield* fs.makeDirectory(path.dirname(python), { recursive: true });
    yield* fs.writeFileString(python, "not an interpreter", { mode: 0o755 });
    yield* fs.writeFileString(path.join(venv, "pyvenv.cfg"), "home = host");
    yield* fs.writeFileString(path.join(venv, ".anduril-requirements"), fingerprint);
    assert.strictEqual((yield* inspect).kind, "ambiguous");
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.live("keeps installed packages when the host has neither packaging nor pip", () =>
  Effect.gen(function* () {
    const { fs, root, file, venv } = yield* fixture;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    yield* fs.writeFileString(file, "tiny-pkg>=1");
    const { fingerprint } = yield* inspectPythonDependencies(root);
    assert.isNotNull(fingerprint);
    let metadata = "";
    const isolated = Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => {
        if (input.args.includes("venv")) {
          return runner.run({
            ...input,
            args: [...input.args.slice(0, -1), "--without-pip", venv],
          });
        }
        if (input.args.includes("pip")) {
          // Supply wheel metadata locally, leaving the actual host and venv probes intact.
          return Effect.gen(function* () {
            const [site] = yield* fs.glob(["lib/python*/site-packages", "Lib/site-packages"], {
              root: venv,
            });
            assert.isDefined(site);
            const dist = path.join(venv, site, "tiny_pkg-1.0.dist-info");
            yield* fs.makeDirectory(dist);
            metadata = path.join(dist, "METADATA");
            yield* fs.writeFileString(metadata, "Name: tiny-pkg\nVersion: 1.0\n");
            return {
              stdout: "",
              stderr: "",
              timedOut: false,
              code: ChildProcessSpawner.ExitCode(0),
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }).pipe(Effect.orDie);
        }
        return runner.run({
          ...input,
          args: input.args.flatMap((arg) => (arg === "-I" ? ["-I", "-S"] : [arg])),
        });
      },
    });
    const installed = yield* installPythonDependencies(root, fingerprint).pipe(isolated);
    assert.strictEqual(installed.kind, "ready");
    assert.isTrue(yield* fs.exists(path.join(venv, ".anduril-requirements")));
    assert.strictEqual((yield* inspectPythonDependencies(root).pipe(isolated)).kind, "ready");
    yield* fs.writeFileString(metadata, "Name: another-pkg\nVersion: 1.0\n");
    assert.strictEqual((yield* inspectPythonDependencies(root).pipe(isolated)).kind, "ambiguous");
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
