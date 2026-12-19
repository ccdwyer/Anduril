import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { inspectPythonDependencies, installPythonDependencies } from "./PythonDependencies.ts";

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
          Effect.gen(function* () {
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
      assert.deepStrictEqual(yield* inspectPythonDependencies(copy), installed);
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
  }).pipe(Effect.provide(NodeServices.layer)),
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
  }).pipe(Effect.provide(NodeServices.layer)),
);
