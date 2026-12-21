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
import { Command } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { ServerConfig } from "../config.ts";
import { terminalChecks } from "./savedChecks.ts";
import { webChecksSetup } from "./webChecks.ts";
import { PackagedServer, turnOnChecksInNewHome, upsertServiceEnv } from "./service.ts";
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
    /** Files this home already has. Runs as the packaged server, which decides for a new home. */
    readonly packagedHome?: Readonly<Record<string, string>>;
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
      label: "a new home starts with building and web checks",
      installed: false,
      packagedHome: {},
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\nT3CODE_SERVICE_WEB_CHECKS=true\n",
    },
    {
      label: "a new home keeps an explicit off",
      installed: false,
      packagedHome: {},
      env: "",
      args: ["--lan", "--no-web-checks"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\nT3CODE_SERVICE_WEB_CHECKS=false\n",
    },
    {
      label: "an existing home stays off",
      installed: false,
      packagedHome: { "userdata/statev2.sqlite": "" },
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "the service takes over the choice made in a terminal",
      installed: false,
      packagedHome: { "userdata/statev2.sqlite": "", "web-checks": "building" },
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\nT3CODE_SERVICE_BUILDING=true\n",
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
      yield* fs.makeDirectory(`${baseDir}/userdata`);
      for (const [file, contents] of Object.entries(input.packagedHome ?? {}))
        yield* fs.writeFileString(`${baseDir}/${file}`, contents);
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
        Effect.provideService(PackagedServer, input.packagedHome !== undefined),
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

it.effect.each<{
  readonly label: string;
  readonly file?: readonly [string, string];
  readonly config?: Partial<ServerConfig["Service"]>;
  readonly packaged?: boolean;
  readonly saved?: "web" | "building";
}>([
  { label: "a new home", saved: "web" },
  { label: "a home with a database", file: ["userdata/statev2.sqlite", ""] },
  { label: "a home with an older database", file: ["userdata/state.sqlite", ""] },
  { label: "a saved off", file: ["web-checks", "building"], saved: "building" },
  { label: "a desktop choice", file: ["desktop-web-checks", "building"] },
  { label: "a service choice", file: ["service.env", "T3CODE_SERVICE_WEB_CHECKS=false\n"] },
  { label: "a service Factory setting", file: ["service.env", "ANDURIL_FACTORY=0\n"] },
  { label: "a service network choice", file: ["service.env", "T3CODE_LAN=true\n"], saved: "web" },
  { label: "the desktop app", config: { mode: "desktop" } },
  { label: "a development server", config: { devUrl: new URL("http://localhost:5733") } },
  { label: "a server run from source", packaged: false },
])("turns on building and web checks only in a new home: $label", (input) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "new-home-test-" });
    yield* fs.makeDirectory(`${baseDir}/userdata`);
    if (input.file) yield* fs.writeFileString(`${baseDir}/${input.file[0]}`, input.file[1]);
    yield* turnOnChecksInNewHome({
      mode: "web",
      devUrl: undefined,
      ...input.config,
      baseDir,
      dbPath: `${baseDir}/userdata/statev2.sqlite`,
    }).pipe(Effect.provideService(PackagedServer, input.packaged ?? true));
    expect(yield* (yield* terminalChecks(baseDir)).read).toBe(input.saved);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("saves only explicit terminal choices and keeps service changes in service.env", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const file = config.baseDir + "/web-checks";
    const terminal = yield* terminalChecks(config.baseDir);
    expect(yield* terminal.read).toBeUndefined();
    yield* fs.writeFileString(file, "web extra");
    expect(yield* terminal.read).toBeUndefined();
    yield* fs.remove(file);
    yield* fs.makeDirectory(file);
    expect(yield* terminal.read).toBeUndefined();
    yield* fs.remove(file);
    yield* terminal.save(true);
    expect(yield* terminal.read).toBe("web");
    yield* terminal.save(false);
    expect(yield* terminal.read).toBe("building");
    const desktop = yield* webChecksSetup({ ...config, mode: "desktop" }, false, false, false);
    expect(yield* desktop.read).toBe(false);
    yield* desktop.save(true);
    expect(yield* desktop.read).toBe(true);
    expect(yield* terminal.read).toBe("building");
    yield* desktop.save(false);
    expect(yield* desktop.read).toBe(false);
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
    const setup = (enabled: boolean) =>
      webChecksSetup(config, true, enabled, enabled).pipe(
        Effect.provideService(BootService.BootService, service),
      );
    const off = yield* setup(false);
    expect(yield* Effect.flip(off.save(true))).toBe("unavailable");
    expect(yield* fs.readFileString(serviceFile)).toBe(before);
    yield* off.save(true);
    expect(yield* off.read).toBe(true);
    expect(yield* Effect.flip(off.save(true))).toBe("unavailable");
    const on = yield* setup(true);
    yield* on.save(false);
    expect(yield* on.read).toBe(false);
    expect(yield* fs.readFileString(serviceFile)).toBe(before + "T3CODE_SERVICE_BUILDING=true\n");
    expect(yield* terminal.read).toBe("building");
    expect(restarts).toBe(3);

    // Shutdown interrupts the request before the manager reports that it queued the restart.
    let handedOff = false;
    const interrupted = yield* webChecksSetup(config, true, false, true).pipe(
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
    const request = yield* interrupted.save(true).pipe(Effect.forkChild);
    expect(Exit.hasInterrupts(yield* Fiber.await(request))).toBe(true);
    expect(yield* interrupted.read).toBe(true);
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
