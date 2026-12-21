import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import { BootService } from "../cloud/bootService.ts";
import type { ServerConfig } from "../config.ts";
import { type ChecksChoice, terminalChecks } from "./savedChecks.ts";
import * as CliService from "./service.ts";

export const webChecksSetup = Effect.fn("WebChecks.setup")(function* (
  config: ServerConfig["Service"],
  {
    managed,
    started,
    building,
    canTurnOff,
    failed,
    restart,
  }: {
    readonly managed: boolean;
    /** The choice this server started with. */
    readonly started: ChecksChoice;
    readonly building: boolean;
    readonly canTurnOff: boolean;
    readonly failed: boolean;
    /** Starts a terminal server again by itself, where the computer allows it. */
    readonly restart: Effect.Effect<void> | undefined;
  },
) {
  const enabled = started === "web";
  const terminal = yield* terminalChecks(config.baseDir, config.mode);
  const read = managed
    ? CliService.readServiceEnv(config.baseDir).pipe(
        Effect.map(({ entries }): ChecksChoice =>
          entries.T3CODE_SERVICE_WEB_CHECKS === "true"
            ? "web"
            : entries.T3CODE_SERVICE_BUILDING === "true"
              ? "building"
              : undefined,
        ),
      )
    : terminal.read;
  let changed = false;
  const save = Effect.fn("WebChecks.save")(function* (next: ChecksChoice) {
    if (!managed) {
      yield* terminal.save(next);
      changed = true;
      return;
    }
    const current = yield* CliService.readServiceEnv(config.baseDir);
    if (current.entries.T3CODE_SERVICE_WEB_CHECKS !== (enabled ? "true" : undefined))
      return yield* Effect.fail("changed");
    // Keep Factory running when the owner later turns off just the web runner.
    const contents = CliService.upsertServiceEnv(current.contents, {
      T3CODE_SERVICE_WEB_CHECKS: next === "web" ? "true" : undefined,
      T3CODE_SERVICE_BUILDING: next === undefined ? undefined : "true",
    });
    const write = (value: string) =>
      writeFileStringAtomically({ filePath: current.path, contents: value });
    const restartService = Effect.flatMap(BootService, (service) => service.restart).pipe(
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
    yield* write(contents).pipe(Effect.andThen(restartService), Effect.uninterruptible);
  });
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof save>>>();
  return {
    managed,
    enabled,
    building,
    started,
    canTurnOff,
    failed,
    restarts: managed || restart !== undefined,
    replied: Effect.suspend(() => (changed && restart ? restart : Effect.void)),
    read: read.pipe(
      Effect.provideContext(context),
      Effect.mapError(() => "unavailable" as const),
    ),
    save: (next: ChecksChoice) =>
      save(next).pipe(
        Effect.provideContext(context),
        Effect.mapError(() => "unavailable" as const),
      ),
  };
});
