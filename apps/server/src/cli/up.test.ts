import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { ServerConfig } from "../config.ts";
import { type ChecksChoice, terminalChecks } from "./savedChecks.ts";
import { webChecksSetup } from "./webChecks.ts";
import { upsertServiceEnv } from "./service.ts";
import { connectEnabled, planRoutes, statusCommand, upCommand } from "./up.ts";

const none = Option.none<boolean>();

it.each([
  {
    label: "a new machine starts from Anduril Connect and asks",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: true, lan: false }, ask: ["connect", "lan"] },
  },
  {
    label: "a build without Anduril Connect never offers it",
    setup: { installed: false, connect: null, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: false }, ask: ["lan"] },
  },
  {
    label: "a rerun starts from the current setup",
    setup: { installed: true, connect: false, lan: true },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: true }, ask: ["connect", "lan"] },
  },
  {
    label: "a route flag on a new machine turns on only that route",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: Option.some(true) },
    expected: { routes: { connect: false, lan: true }, ask: [] },
  },
  {
    label: "a route flag asks nothing and keeps the other route",
    setup: { installed: true, connect: true, lan: true },
    flags: { connect: none, lan: Option.some(false) },
    expected: { routes: { connect: true, lan: false }, ask: [] },
  },
])("$label", ({ setup, flags, expected }) => {
  expect(planRoutes(setup, flags)).toEqual(expected);
});

const SERVICE = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/t3code.service",
  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
} as const;

it.each([
  {
    label: "a CLI managed link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: false,
    revoked: false,
    on: true,
  },
  {
    label: "a link the app made",
    cliDesired: false,
    cliMode: "managed",
    managedTunnel: true,
    revoked: false,
    on: true,
  },
  {
    label: "a publish-only link with an old tunnel config",
    cliDesired: true,
    cliMode: "publish_only",
    managedTunnel: true,
    revoked: false,
    on: false,
  },
  {
    label: "a revoked link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: true,
    revoked: true,
    on: false,
  },
] as const)("Anduril Connect is on for $label: $on", ({ label: _, on, ...link }) => {
  expect(connectEnabled(link)).toBe(on);
});

// Prompts run only when both streams are terminals.
const asTerminal = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

const answering = (text: string) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      yield* Queue.offer(input, {
        input: Option.some(text),
        key: { name: text, ctrl: false, meta: false, shift: false },
      });
      return input;
    }),
    readLine: Effect.succeed(text),
    display: () => Effect.void,
  });

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("t3 up", (it) => {
  it.effect.each<{
    readonly label: string;
    readonly installed: boolean;
    readonly status?: Partial<BootService.BootServiceStatus>;
    readonly installFails?: boolean;
    readonly restartFails?: boolean;
    readonly fails?: boolean;
    readonly reportStatus?: boolean;
    /** Runs as if in a terminal, answering each question with this text. */
    readonly answer?: string;
    /** Lines the run prints, with `<baseDir>` standing for the test's home. */
    readonly prints?: ReadonlyArray<string>;
    readonly omits?: string;
    readonly json?: object;
    /** What the button saved for this home's terminal server. */
    readonly terminal?: "web" | "building";
    readonly env: string;
    readonly args: ReadonlyArray<string>;
    readonly installs: number;
    readonly restarts: number;
    readonly envAfter: string;
  }>([
    {
      label: "enables Android checks without opening a network route",
      installed: false,
      env: "",
      args: ["--android-checks"],
      envAfter: "T3CODE_LAN=false\nT3CODE_SERVICE_ANDROID_CHECKS=true\n",
      installs: 1,
      restarts: 0,
    },
    {
      label: "keeps web checks when adding iOS and turning off Android",
      installed: true,
      env: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\nT3CODE_SERVICE_ANDROID_CHECKS=true\n",
      args: ["--ios-checks", "--no-android-checks"],
      envAfter:
        "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\nT3CODE_SERVICE_ANDROID_CHECKS=false\nT3CODE_SERVICE_IOS_CHECKS=true\n",
      installs: 0,
      restarts: 1,
    },
    {
      label: "restores phone settings when the restart fails",
      installed: true,
      restartFails: true,
      fails: true,
      env: "T3CODE_LAN=false\nT3CODE_SERVICE_ANDROID_CHECKS=true\n",
      args: ["--ios-checks"],
      envAfter: "T3CODE_LAN=false\nT3CODE_SERVICE_ANDROID_CHECKS=true\n",
      installs: 0,
      restarts: 2,
    },
    {
      label: "enables checks without opening a network route",
      installed: false,
      env: "",
      args: ["--web-checks"],
      envAfter: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\n",
      installs: 1,
      restarts: 0,
    },
    {
      label: "restarts with checks enabled",
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--web-checks"],
      envAfter: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\n",
      installs: 0,
      restarts: 1,
    },
    {
      label: "keeps checks on when access is unchanged",
      installed: true,
      env: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\n",
      args: [],
      envAfter: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\n",
      installs: 0,
      restarts: 0,
    },
    {
      label: "keeps checks across a service upgrade",
      installed: true,
      env: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\n",
      args: ["--no-lan"],
      envAfter: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\n",
      installs: 1,
      restarts: 0,
      status: { current: false },
    },
    {
      label: "saves an explicit off",
      installed: true,
      env: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=true\n",
      args: ["--no-web-checks"],
      envAfter: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=false\n",
      installs: 0,
      restarts: 1,
    },
    {
      label: "declining a restart preserves the old choice",
      installed: true,
      env: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=false\n",
      args: ["--web-checks"],
      envAfter: "T3CODE_LAN=false\nT3CODE_SERVICE_WEB_CHECKS=false\n",
      installs: 0,
      restarts: 0,
      answer: "n",
    },
    {
      label: "a failed restart restores the absent setting",
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--web-checks"],
      envAfter: "T3CODE_LAN=false\n",
      installs: 0,
      restarts: 2,
      restartFails: true,
    },
    {
      label: "nothing changed",
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "the local network opens",
      prints: ["Run `anduril pair --base-dir <baseDir>`."],
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 1,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "a new service starts with its settings",
      installed: false,
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "a new service takes over web checks from the terminal",
      installed: false,
      terminal: "web",
      env: "",
      args: ["--android-checks"],
      installs: 1,
      restarts: 0,
      envAfter:
        "T3CODE_LAN=false\nT3CODE_SERVICE_ANDROID_CHECKS=true\nT3CODE_SERVICE_BUILDING=true\nT3CODE_SERVICE_WEB_CHECKS=true\n",
    },
    {
      label: "a new service takes over building without web checks",
      installed: false,
      terminal: "building",
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\nT3CODE_SERVICE_BUILDING=true\n",
    },
    {
      label: "a new service keeps building on when its web checks are declined",
      installed: false,
      terminal: "web",
      env: "",
      args: ["--lan", "--no-web-checks"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\nT3CODE_SERVICE_WEB_CHECKS=false\nT3CODE_SERVICE_BUILDING=true\n",
    },
    {
      label: "a new service keeps its own Factory setting",
      installed: false,
      terminal: "web",
      env: "ANDURIL_FACTORY=0\n",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "ANDURIL_FACTORY=0\nT3CODE_LAN=true\n",
    },
    {
      label: "preserves multiline values under keys with punctuation",
      installed: false,
      env: 'build.profile="local\nT3CODE_LAN=false\n"\napp:mode="dev\nT3CODE_LAN=false\n"\n',
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter:
        'build.profile="local\nT3CODE_LAN=false\n"\napp:mode="dev\nT3CODE_LAN=false\n"\nT3CODE_LAN=true\n',
    },
    {
      label: "a failed update keeps service.env matching the old service",
      // The old service still runs, so no foreground server is offered.
      prints: ["Fix that, then run `anduril up --base-dir <baseDir>` again."],
      installed: true,
      status: { current: false },
      installFails: true,
      env: "",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a failed restart puts service.env back and restarts on it",
      installed: true,
      restartFails: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 2,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "declining an update changes nothing",
      installed: true,
      status: { current: false },
      answer: "n",
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "no service manager still records the choice",
      installed: false,
      status: { supported: false },
      env: "",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "the old default is kept",
      installed: true,
      env: "",
      args: ["--yes"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
  ])("keeps service changes and access settings consistent: $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      if (input.terminal) yield* fs.writeFileString(`${baseDir}/web-checks`, input.terminal);
      let installs = 0;
      let restarts = 0;
      const status = {
        ...SERVICE,
        installed: input.installed,
        current: input.installed,
        ...input.status,
      };
      const bootService = BootService.BootService.of({
        status: Effect.succeed(status),
        withStopped: (operation) => operation,
        restart: Effect.sync(() => restarts++).pipe(
          Effect.andThen(
            input.restartFails === true
              ? Effect.fail(new BootService.BootServiceCommandError({ step: "restart" }))
              : Effect.succeed("restarted" as const),
          ),
        ),
        install: () =>
          status.otherBaseDir !== undefined
            ? Effect.fail(
                new BootService.BootServiceOtherBaseDirError({
                  installedBaseDir: status.otherBaseDir,
                  baseDir,
                }),
              )
            : input.installFails === true
              ? Effect.fail(
                  new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
                )
              : Effect.sync(() => {
                  installs++;
                  return {
                    program: ["t3"],
                    baseDir,
                    unitPath: status.unitPath,
                    logPath: status.logPath,
                  };
                }),
        uninstall: Effect.succeed(false),
      });

      if (input.answer !== undefined) yield* asTerminal;
      const run = input.reportStatus
        ? Command.runWith(statusCommand, { version: packageJson.version })
        : Command.runWith(upCommand, { version: packageJson.version });
      const { exit, lines } = yield* run(["--base-dir", baseDir, ...input.args]).pipe(
        Effect.provideService(BootService.BootService, bootService),
        Effect.provideService(HostProcess.Environment, {}),
        input.answer === undefined
          ? (effect) => effect
          : Effect.provideService(Terminal.Terminal, answering(input.answer)),
        Effect.exit,
        Effect.zipWith(TestConsole.logLines, (exit, lines) => ({
          exit,
          lines: lines.map(String),
        })),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      for (const line of input.prints ?? []) {
        expect(lines.join("\n")).toContain(line.replace("<baseDir>", baseDir));
      }
      if (input.omits !== undefined) {
        expect(lines.join("\n")).not.toContain(input.omits);
      }
      if (input.json !== undefined) {
        expect(JSON.parse(lines.join("\n"))).toMatchObject(input.json);
      }
      expect(exit._tag).toBe(
        input.restartFails === true || input.fails === true ? "Failure" : "Success",
      );
      expect({ installs, restarts }).toEqual({
        installs: input.installs,
        restarts: input.restarts,
      });
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.envAfter);
    }),
  );
});

it.effect("saves only explicit terminal choices and keeps service changes in service.env", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const file = config.baseDir + "/web-checks";
    const plain = {
      managed: true,
      started: undefined,
      service: { T3CODE_SERVICE_WEB_CHECKS: undefined, T3CODE_SERVICE_BUILDING: undefined },
      building: false,
      canTurnOff: false,
      failed: false,
      restart: undefined,
    };
    const terminal = yield* terminalChecks(config.baseDir);
    expect(yield* terminal.read).toBeUndefined();
    yield* fs.writeFileString(file, "web extra");
    expect(yield* terminal.read).toBeUndefined();
    yield* fs.remove(file);
    yield* fs.makeDirectory(file);
    expect(yield* terminal.read).toBeUndefined();
    yield* fs.remove(file);
    yield* terminal.save("web");
    expect(yield* terminal.read).toBe("web");
    yield* terminal.save("building");
    expect(yield* terminal.read).toBe("building");
    const desktop = yield* webChecksSetup(
      { ...config, mode: "desktop" },
      { ...plain, managed: false },
    );
    expect(yield* desktop.read).toBeUndefined();
    yield* desktop.save("web");
    expect(yield* desktop.read).toBe("web");
    expect(yield* terminal.read).toBe("building");
    yield* desktop.save("building");
    expect(yield* desktop.read).toBe("building");
    yield* desktop.save(undefined);
    expect(yield* desktop.read).toBeUndefined();
    // The restart must find the new choice already saved.
    let found: string | undefined;
    const restarting = yield* webChecksSetup(config, {
      ...plain,
      managed: false,
      restart: Effect.flatMap(terminal.read, (value) => Effect.sync(() => (found = value))),
    });
    yield* restarting.replied;
    expect(found).toBeUndefined();
    yield* fs.makeDirectory(config.baseDir + "/restart");
    expect(yield* Effect.flip(restarting.save("web"))).toBe("restart-folder");
    yield* fs.remove(config.baseDir + "/restart");
    expect(yield* restarting.read).toBe("building");
    // A change from somewhere else brings no restart.
    yield* terminal.save(undefined);
    expect(restarting.restartPending()).toBe(false);
    yield* restarting.save("web");
    expect(restarting.restartPending()).toBe(true);
    expect(found).toBeUndefined();
    yield* restarting.replied;
    expect(found).toBe("web");
    yield* terminal.save("building");
    const serviceFile = config.baseDir + "/service.env";
    const before = "T3CODE_LAN=true\nT3CODE_SERVICE_IOS_CHECKS=false\n";
    yield* fs.writeFileString(serviceFile, before);
    let restarts = 0;
    const service = BootService.BootService.of({
      status: Effect.succeed(SERVICE),
      install: () => Effect.die("unexpected installation"),
      uninstall: Effect.succeed(false),
      withStopped: (operation) => operation,
      restart: Effect.sync(() => (++restarts === 1 ? ("skipped" as const) : ("queued" as const))),
    });
    const setup = (started: ChecksChoice, web?: string, building?: string) =>
      webChecksSetup(config, {
        ...plain,
        started,
        service: { T3CODE_SERVICE_WEB_CHECKS: web, T3CODE_SERVICE_BUILDING: building },
      }).pipe(Effect.provideService(BootService.BootService, service));
    const off = yield* setup(undefined);
    expect(yield* Effect.flip(off.save("web"))).toBe("unavailable");
    expect(yield* fs.readFileString(serviceFile)).toBe(before);
    expect(off.restartPending()).toBe(false);
    yield* off.save("web");
    expect(off.restartPending()).toBe(true);
    expect(yield* off.read).toBe("web");
    expect(yield* Effect.flip(off.save("web"))).toBe("unavailable");
    const on = yield* setup("web", "true", "true");
    yield* on.save("building");
    expect(yield* on.read).toBe("building");
    expect(yield* fs.readFileString(serviceFile)).toBe(before + "T3CODE_SERVICE_BUILDING=true\n");
    expect(yield* terminal.read).toBe("building");
    expect(restarts).toBe(3);
    // Another change to either entry since this start wins over the button.
    expect(yield* Effect.flip((yield* setup(undefined)).save(undefined))).toBe("unavailable");
    expect(yield* Effect.flip((yield* setup("web", "true", "true")).save(undefined))).toBe(
      "unavailable",
    );
    expect(yield* fs.readFileString(serviceFile)).toBe(before + "T3CODE_SERVICE_BUILDING=true\n");
    expect(restarts).toBe(3);
    yield* (yield* setup("building", undefined, "true")).save(undefined);
    expect(yield* fs.readFileString(serviceFile)).toBe(before);
    expect(restarts).toBe(4);

    // Shutdown interrupts the request before the manager reports that it queued the restart.
    let handedOff = false;
    const interrupted = yield* webChecksSetup(config, plain).pipe(
      Effect.provideService(BootService.BootService, {
        ...service,
        restart: Effect.gen(function* () {
          const request = yield* Effect.fiber;
          request.interruptUnsafe();
          yield* Effect.yieldNow;
          handedOff = true;
          return "queued" as const;
        }),
      }),
    );
    const request = yield* interrupted.save("web").pipe(Effect.forkChild);
    expect(Exit.hasInterrupts(yield* Fiber.await(request))).toBe(true);
    expect(yield* interrupted.read).toBe("web");
    expect(handedOff).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.merge(
        FetchHttpClient.layer,
        ServerConfig.layerTest(".", { prefix: "checks-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = ["# my settings", "T3CODE_PORT=4000", "export T3CODE_LAN=0", "T3CODE_LAN=1", ""];
  expect(upsertServiceEnv(before.join("\n"), { T3CODE_LAN: "true", T3CODE_HOST: undefined })).toBe(
    ["# my settings", "T3CODE_PORT=4000", "T3CODE_LAN=true", ""].join("\n"),
  );
  expect(upsertServiceEnv("", { T3CODE_LAN: "false" })).toBe("T3CODE_LAN=false\n");
  expect(
    upsertServiceEnv('T3CODE_LAN="a\nb"\nCUSTOM="x\nT3CODE_LAN=y"\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM="x\nT3CODE_LAN=y"\n');
  expect(
    upsertServiceEnv('T3CODE_LAN=\u00a0"unused\nCUSTOM=keep\nEND="\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM=keep\nEND="\n');
  const long = `CUSTOM="${"\n".repeat(130_000)}"\n`;
  expect(upsertServiceEnv(`${long}T3CODE_LAN=true\n`, { T3CODE_LAN: "false" })).toBe(
    `${long}T3CODE_LAN=false\n`,
  );
});
