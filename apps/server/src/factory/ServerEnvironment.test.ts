// oxlint-disable effecttsgo/node-builtin-import -- Exercise native implicit environment inheritance in a fresh process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import { isFactoryServerOnlyKey, withoutFactorySecrets } from "@t3tools/shared/HostProcess";
import { factorySecretNames } from "@t3tools/shared/testing/factorySecretNames";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { serveCommand, checksCommand } from "../cli/serverCommand.ts";

it.effect("keeps web checks opt-in for terminal and service launches", () =>
  Effect.gen(function* () {
    const parsed: Array<boolean | undefined> = [];
    const serve = serveCommand.pipe(
      Command.withHandler(({ webChecks }) =>
        Effect.sync(() => {
          parsed.push(Option.getOrUndefined(webChecks));
        }),
      ),
    );
    const run = Command.runWith(serve, { version: "0.0.0" });
    yield* run([]);
    yield* run(["--no-lan"]);
    yield* run(["--web-checks"]);
    yield* run(["--no-web-checks"]);
    expect(parsed).toEqual([undefined, undefined, true, false]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("points web checks at the same home using the server's launch mode", () => {
  expect(
    checksCommand(false, "linux", "/custom home", "android", ["web", "ios"], {
      host: Option.some("127.0.0.1"),
      port: Option.some(4532),
      lan: Option.some(false),
      tailscaleServeEnabled: Option.none(),
      tailscaleServePort: Option.none(),
    }),
  ).toBe(
    "anduril serve --android-checks --web-checks --ios-checks --base-dir '/custom home' --host 127.0.0.1 --port 4532 --no-lan",
  );
  expect(
    checksCommand(false, "linux", undefined, "ios", ["web"], undefined, "node dist/bin.mjs"),
  ).toBe("node dist/bin.mjs serve --ios-checks --web-checks");
  expect(checksCommand(true, "darwin", undefined, "ios", ["web"])).toBe("anduril up --ios-checks");
  expect(checksCommand(false, "linux")).toBe("anduril serve --web-checks");
  expect(checksCommand(true, "darwin", "/custom home")).toBe(
    "anduril up --web-checks --base-dir '/custom home'",
  );
  expect(checksCommand(false, "win32", "D:/custom home")).toBe(
    'anduril serve --web-checks --base-dir "D:/custom home"',
  );
});

const publicEnv = {
  T3CODE_FACTORY_DEFAULT_MODEL: "test-model",
  T3CODE_FACTORY_EXECUTION_ENABLED: "1",
  ANDURIL_FACTORY_DEFAULT_MODEL: "test-model",
};
const canaries = Object.fromEntries(factorySecretNames.map((name) => [name, "disposable-canary"]));

it("filters explicit child environments without modifying the source", () => {
  const source = { ...publicEnv, ...canaries };
  expect(withoutFactorySecrets(source)).toEqual(publicEnv);
  expect(source).toEqual({ ...publicEnv, ...canaries });
});

it("classifies every setting the same under the name people set and the name the server reads", () => {
  const root = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
  const sources = NodeFS.globSync(["apps/server/src/**/*.ts", "packages/*/src/**/*.ts"], {
    cwd: root,
  }).map((file) => NodeFS.readFileSync(root + file, "utf8"));
  const names = new Set(
    sources.flatMap((text) =>
      Array.from(text.matchAll(/\b(?:T3CODE|ANDURIL)_([A-Z0-9_]+)\b/g), ([, name]) => name!),
    ),
  );
  expect(names).toContain("FACTORY_NATS_TOKEN");
  expect(
    [...names].filter(
      (name) =>
        isFactoryServerOnlyKey(`T3CODE_${name}`) !== isFactoryServerOnlyKey(`ANDURIL_${name}`),
    ),
  ).toEqual([]);
  // A Factory setting the server itself treats as secret must be on the rule.
  const redacted = sources.flatMap((text) =>
    Array.from(text.matchAll(/Redacted\("(\w*FACTORY_\w+)"/g), ([, name]) => name!),
  );
  expect(redacted).toContain("T3CODE_FACTORY_REDIS_URL");
  expect(redacted.filter((name) => !isFactoryServerOnlyKey(name))).toEqual([]);
});

it("keeps server configuration available while an implicitly spawned build inherits no credentials", () => {
  // Run in a disposable process. Neither this runner's real env nor its config
  // provider is read, mutated or forwarded to the probe.
  const probe = `
    import { execFileSync } from "node:child_process";
    import * as Config from "effect/Config";
    import * as ConfigProvider from "effect/ConfigProvider";
    import * as Effect from "effect/Effect";
    import { isolateFactoryEnvironment, serverValue } from "./ServerEnvironment.ts";
    import { scrubBuildText } from "./plugins/verifiers/MobileBuild.ts";
    const keys = ${JSON.stringify(factorySecretNames)};
    if (serverValue("FACTORY_LIVE_SFU_TOKEN") !== "disposable-canary") throw Error("fallback");
    const provider = isolateFactoryEnvironment();
    for (const name of keys) {
      const value = await Effect.runPromise(Config.String(name).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, provider)));
      if (value !== "disposable-canary" || serverValue(name) !== value) throw Error(name);
    }
    const child = execFileSync(process.execPath, ["-e",
      "if (Object.values(process.env).includes('disposable-canary') || process.env.T3CODE_FACTORY_DEFAULT_MODEL !== 'test-model') process.exit(1); process.stdout.write('ok')"
    ]);
    const log = scrubBuildText("found disposable-canary", { env: process.env, home: "/home/dev" });
    if (log !== "found [redacted]") throw Error(log);
    process.stdout.write(child);
  `;
  expect(
    NodeChildProcess.execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd: NodeURL.fileURLToPath(new URL(".", import.meta.url)),
      env: { ...publicEnv, ...canaries },
      encoding: "utf8",
    }),
  ).toBe("ok");
});

it("web checks respect administrator opt-outs and leave device verification and spending off", () => {
  const probe = `
    import * as Config from "effect/Config";
    import * as ConfigProvider from "effect/ConfigProvider";
    import * as Effect from "effect/Effect";
    import * as Option from "effect/Option";
    import { isolateFactoryEnvironment } from "./ServerEnvironment.ts";
    const provider = isolateFactoryEnvironment(!process.env.PHONE, !!process.env.ANDROID, !!process.env.IOS);
    for (const suffix of ["", "_VERIFIERS_ENABLED", "_WEB_VERIFIER", "_IOS_VERIFIER", "_ANDROID_VERIFIER", "_EXECUTION_ENABLED"]) {
      const value = await Effect.runPromise(Config.option(Config.String("T3CODE_FACTORY" + suffix)).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, provider)));
      process.stdout.write(Option.getOrElse(value, () => "-"));
    }
  `;
  const read = (env: Record<string, string>) =>
    NodeChildProcess.execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd: NodeURL.fileURLToPath(new URL(".", import.meta.url)),
      env,
      encoding: "utf8",
    });
  expect(read({ T3CODE_FACTORY_IOS_VERIFIER: "1", T3CODE_FACTORY_ANDROID_VERIFIER: "1" })).toBe(
    "11-00-",
  );
  expect(read({ PHONE: "1", ANDROID: "1" })).toBe("11001-");
  expect(read({ PHONE: "1", IOS: "1" })).toBe("11010-");
  expect(read({ ANDROID: "1", IOS: "1" })).toBe("11-11-");
  expect(read({ PHONE: "1", ANDROID: "1", T3CODE_FACTORY_ANDROID_VERIFIER: "0" })).toBe("11000-");
  expect(read({ T3CODE_FACTORY: "0" })).toBe("0-----");
  expect(read({ T3CODE_FACTORY_VERIFIERS_ENABLED: "0" })).toBe("10----");
  expect(read({ T3CODE_FACTORY_WEB_VERIFIER: "0" })).toBe("11000-");
});
