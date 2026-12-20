import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { BootService } from "../cloud/bootService.ts";
import type { ServerConfig } from "../config.ts";
import * as CliService from "./service.ts";

export const terminalChecks = Effect.fn("WebChecks.terminal")(function* (
  baseDir: string,
  mode: ServerConfig["Service"]["mode"] = "web",
) {
  const fs = yield* FileSystem.FileSystem;
  const filePath = (yield* Path.Path).join(
    baseDir,
    mode === "desktop" ? "desktop-web-checks" : "web-checks",
  );
  const read = fs.readFileString(filePath).pipe(
    Effect.map((value) => (value === "web" || value === "building" ? value : undefined)),
    Effect.orElseSucceed(() => undefined),
  );
  return {
    read,
    save: (enabled: boolean) =>
      writeFileStringAtomically({ filePath, contents: enabled ? "web" : "building" }),
  };
});

export const webChecksSetup = Effect.fn("WebChecks.setup")(function* (
  config: ServerConfig["Service"],
  managed: boolean,
  enabled: boolean,
  building: boolean,
) {
  const terminal = yield* terminalChecks(config.baseDir, config.mode);
  const read = managed
    ? CliService.readServiceEnv(config.baseDir).pipe(
        Effect.map(({ entries }) => entries.T3CODE_SERVICE_WEB_CHECKS === "true"),
      )
    : terminal.read.pipe(Effect.map((value) => value === "web"));
  const save = Effect.fn("WebChecks.save")(function* (next: boolean) {
    if (!managed) return yield* terminal.save(next);
    const current = yield* CliService.readServiceEnv(config.baseDir);
    if (current.entries.T3CODE_SERVICE_WEB_CHECKS !== (enabled ? "true" : undefined))
      return yield* Effect.fail("changed");
    // Keep Factory running when the owner later turns off just the web runner.
    const contents = CliService.upsertServiceEnv(current.contents, {
      T3CODE_SERVICE_WEB_CHECKS: next ? "true" : undefined,
      T3CODE_SERVICE_BUILDING: "true",
    });
    const write = (value: string) =>
      writeFileStringAtomically({ filePath: current.path, contents: value });
    const restart = Effect.flatMap(BootService, (service) => service.restart).pipe(
      Effect.provide(CliService.layer(config)),
      Effect.flatMap((outcome) => (outcome === "skipped" ? Effect.fail("restart") : Effect.void)),
      Effect.tapError(() =>
        CliService.readServiceEnv(config.baseDir).pipe(
          Effect.flatMap((latest) =>
            latest.contents === contents ? write(current.contents) : Effect.void,
          ),
          Effect.ignore,
        ),
      ),
    );
    // The manager can stop this request before its restart command returns.
    yield* write(contents).pipe(Effect.andThen(restart), Effect.uninterruptible);
  });
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof save>>>();
  return {
    managed,
    enabled,
    building,
    read: read.pipe(
      Effect.provideContext(context),
      Effect.mapError(() => "unavailable" as const),
    ),
    save: (next: boolean) =>
      save(next).pipe(
        Effect.provideContext(context),
        Effect.mapError(() => "unavailable" as const),
      ),
  };
});
