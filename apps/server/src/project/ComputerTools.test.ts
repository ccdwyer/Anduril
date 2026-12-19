import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution, WindowsShellEnvironment } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import {
  checkComputerTools,
  checkGit,
  computerExecutable,
  installGit,
  projectExecutable,
} from "./ComputerTools.ts";

const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const computer =
  (
    platform: NodeJS.Platform,
    run: ProcessRunner.ProcessRunner["Service"]["run"],
    executables: Record<string, string>,
    env: NodeJS.ProcessEnv = {},
    home = "/home/user",
  ) =>
  <A, R>(operation: Effect.Effect<A, never, ProcessRunner.ProcessRunner | R>) =>
    operation.pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, { run }),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(SpawnExecutableResolution, (name) => executables[name]),
      Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({})),
    );

it.effect("ignores relative and empty PATH entries instead of searching the checkout", () =>
  Effect.gen(function* () {
    const command = yield* computerExecutable("git").pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: ".:bin::/usr/bin" }),
      Effect.provideService(
        SpawnExecutableResolution,
        (name, _platform, env) => `${env.PATH}/${name}`,
      ),
    );
    expect(command).toBe("/usr/bin/git");
  }),
);

it.effect("never takes a project's Git from the project folder, directly or through a link", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const windows = (yield* HostProcess.Platform) === "win32";
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "tools-" }));
    const name = windows ? "git.exe" : "git";
    const root = path.join(base, "project");
    const inside = path.join(root, "bin");
    const outside = path.join(base, "tools");
    for (const dir of [inside, outside]) {
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(path.join(dir, name), "", { mode: 0o755 });
    }
    const find = (...dirs: string[]) =>
      projectExecutable("git", root).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: dirs.join(windows ? ";" : ":"),
          PATHEXT: ".EXE",
        }),
      );
    expect(yield* find(inside)).toBeUndefined();
    expect((yield* find(inside, outside))?.toLowerCase()).toBe(
      path.join(outside, name).toLowerCase(),
    );
    if (windows) return;
    const link = path.join(base, "linked");
    yield* fs.symlink(inside, link);
    expect(yield* find(link)).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "never runs the Mac Git shim before developer tools are installed or counts embedded Node",
  () =>
    Effect.gen(function* () {
      const calls: ProcessRunner.ProcessRunInput[] = [];
      const tools = yield* checkComputerTools().pipe(
        computer(
          "darwin",
          (input) => {
            calls.push(input);
            return Effect.succeed(output("", 1));
          },
          { git: "/usr/bin/git" },
        ),
      );
      expect(tools).toEqual({ platform: "darwin", git: null, node: null, npm: null });
      expect(calls).toMatchObject([{ command: "/usr/bin/xcode-select", args: ["--print-path"] }]);
    }),
);

it.effect("checks only Git for team readiness and reads the installed Apple version", () =>
  Effect.gen(function* () {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    const git = yield* checkGit().pipe(
      computer(
        "darwin",
        (input) => {
          calls.push(input);
          return Effect.succeed(
            output(
              input.command === "/usr/bin/xcode-select"
                ? "/Library/Developer/CommandLineTools\n"
                : "git version 2.47.1 (Apple Git-159)\n",
            ),
          );
        },
        { git: "/usr/bin/git", node: "/usr/local/bin/node", npm: "/usr/local/bin/npm" },
      ),
    );
    expect(git).toBe("2.47.1");
    expect(calls.map(({ command }) => command)).toEqual(["/usr/bin/xcode-select", "/usr/bin/git"]);
  }),
);

it.effect(
  "reports executable versions independently and allows third-party Git on a Mac without Xcode",
  () =>
    Effect.gen(function* () {
      const tools = yield* checkComputerTools().pipe(
        computer(
          "darwin",
          ({ command, args, cwd }) => {
            expect(args).toEqual(["--version"]);
            expect(cwd).toBe("/home/user");
            if (command === "/opt/homebrew/bin/git")
              return Effect.succeed(output("git version 2.48.1\n"));
            if (command === "/usr/local/bin/node") return Effect.succeed(output("v22.9.0\n"));
            return Effect.fail(
              new ProcessRunner.ProcessTimeoutError({ command, argumentCount: 1, timeoutMs: 5000 }),
            );
          },
          { git: "/opt/homebrew/bin/git", node: "/usr/local/bin/node", npm: "/usr/local/bin/npm" },
        ),
      );
      expect(tools).toEqual({ platform: "darwin", git: "2.48.1", node: "22.9.0", npm: null });
    }),
);

it.effect(
  "recognizes Windows Git and npm.cmd and rejects unexpected output from a broken shim",
  () =>
    Effect.gen(function* () {
      const tools = yield* checkComputerTools().pipe(
        computer(
          "win32",
          ({ command }) =>
            Effect.succeed(
              output(
                command === "git.exe"
                  ? "git version 2.48.1.windows.1\r\n"
                  : command === "npm.cmd"
                    ? "10.4.1\r\n"
                    : "shim error: cannot find v22.1.0",
              ),
            ),
          { git: "git.exe", node: "node.exe", npm: "npm.cmd" },
        ),
      );
      expect(tools).toEqual({ platform: "windows", git: "2.48.1", node: null, npm: "10.4.1" });
    }),
);

it.layer(NodeServices.layer)("Git installer", (it) => {
  const temporaryHome = Effect.gen(function* () {
    return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  });
  it.effect("honors a previous launch after restart and recovers an abandoned lock", () =>
    Effect.gen(function* () {
      const home = yield* temporaryHome;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stamp = path.join(home, ".anduril-git-installer");
      let launches = 0;
      const start = installGit().pipe(
        computer(
          "darwin",
          () => {
            launches++;
            return Effect.succeed(output(""));
          },
          {},
          {},
          home,
        ),
      );
      yield* TestClock.setTime(1_000_000);
      yield* fs.writeFileString(stamp, "");
      yield* fs.utimes(stamp, 999, 999);
      expect(yield* start).toBe("busy");
      expect(launches).toBe(0);
      yield* fs.makeDirectory(stamp + ".lock");
      yield* fs.utimes(stamp + ".lock", 1, 1);
      yield* TestClock.adjust("16 minutes");
      expect(yield* start).toBe("started");
      expect(launches).toBe(1);
    }),
  );

  it.effect("requests only the native Git installer, leaving license acceptance to the user", () =>
    Effect.gen(function* () {
      const calls: ProcessRunner.ProcessRunInput[] = [];
      const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) => {
        calls.push(input);
        return Effect.succeed(output(""));
      };
      expect(yield* installGit().pipe(computer("darwin", run, {}, {}, yield* temporaryHome))).toBe(
        "started",
      );
      expect(
        yield* installGit().pipe(
          computer("win32", run, { "winget.exe": "winget.exe" }, {}, yield* temporaryHome),
        ),
      ).toBe("started");
      expect(
        yield* installGit().pipe(
          computer(
            "linux",
            run,
            { "gnome-software": "/usr/bin/gnome-software" },
            { WAYLAND_DISPLAY: "wayland-0" },
            yield* temporaryHome,
          ),
        ),
      ).toBe("started");
      expect(calls.map(({ command, args }) => [command, ...args])).toEqual([
        ["/usr/bin/xcode-select", "--install"],
        [
          "winget.exe",
          "install",
          "--id",
          "Git.Git",
          "--exact",
          "--source",
          "winget",
          "--interactive",
        ],
        ["/usr/bin/gnome-software", "--details-pkg=git"],
      ]);
    }),
  );

  it.effect(
    "falls back when the launcher fails or no supported graphical installer is available",
    () =>
      Effect.gen(function* () {
        const fail = () => Effect.die("unexpected installer");
        expect(yield* installGit().pipe(computer("win32", fail, {}))).toBe("manual");
        expect(
          yield* installGit().pipe(
            computer("linux", fail, { "gnome-software": "/usr/bin/gnome-software" }),
          ),
        ).toBe("manual");
        expect(
          yield* installGit().pipe(
            computer("darwin", () => Effect.succeed(output("", 1)), {}, {}, yield* temporaryHome),
          ),
        ).toBe("manual");
      }),
  );

  it.effect(
    "reports an open interactive installer without interrupting it or waiting for completion",
    () =>
      Effect.gen(function* () {
        const spawned = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const run = Effect.fnUntraced(function* (input: ProcessRunner.ProcessRunInput) {
          input.onSpawn?.();
          yield* Deferred.succeed(spawned, undefined);
          yield* Deferred.await(done);
          return output("");
        });
        const home = yield* temporaryHome;
        const result = yield* installGit().pipe(
          computer("win32", run, { "winget.exe": "winget.exe" }, {}, home),
          Effect.forkChild,
        );
        yield* Deferred.await(spawned);
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(result)).toBe("started");
        const again = yield* installGit().pipe(
          computer(
            "win32",
            () => Effect.succeed(output("")),
            { "winget.exe": "winget.exe" },
            {},
            home,
          ),
        );
        yield* Deferred.succeed(done, undefined);
        expect(again).toBe("busy");
      }),
  );
});
