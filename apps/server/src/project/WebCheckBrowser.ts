import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";
import { makePlaywrightWebBrowserDriver } from "../factory/plugins/verifiers/web/WebBrowserDriver.ts";
import { projectExecutable } from "./ComputerTools.ts";
import { ProcessRunner } from "../processRunner.ts";

const probe = (repo?: string) =>
  Effect.suspend(() =>
    Effect.acquireUseRelease(
      makePlaywrightWebBrowserDriver().openSession({
        projectRoots: repo ? [repo] : [],
        headless: true,
        driver: "playwright",
        targetUrl: "http://127.0.0.1/",
        timeoutMs: 10_000,
      }),
      () => Effect.succeed(true),
      (session) => session.close(),
    ).pipe(Effect.orElseSucceed(() => false)),
  );

export function makeBrowserChecks(launch: Effect.Effect<boolean>) {
  let last: { ready: boolean; expires: number } | undefined;
  let pending: Fiber.Fiber<boolean> | undefined;
  let generation = 0;
  const fresh = Effect.gen(function* () {
    const attempt = ++generation;
    const ready = yield* launch;
    const now = yield* Clock.currentTimeMillis;
    // A slow Board refresh must not overwrite a newer install or manual check.
    if (attempt === generation) last = { ready, expires: now + (ready ? 60_000 : 12_000) };
    return ready;
  });
  const board = Effect.fn("WebCheckBrowser.board")(function* (scope: Scope.Scope) {
    const now = yield* Clock.currentTimeMillis;
    if (last && now < last.expires) return last.ready;
    pending ??= yield* Effect.forkIn(
      fresh.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            pending = undefined;
          }),
        ),
      ),
      scope,
    );
    // Keep the member list usable while a slow launch finishes in the server scope.
    return yield* Fiber.join(pending).pipe(
      Effect.timeoutOption("750 millis"),
      Effect.map(Option.getOrNull),
    );
  });
  return { fresh, board };
}

const checks = new WeakMap<
  ServerConfig["Service"],
  Map<string, ReturnType<typeof makeBrowserChecks>>
>();
const serverChecks = Effect.fn("WebCheckBrowser.serverChecks")(function* (repo?: string) {
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  if (!config) return makeBrowserChecks(probe(repo));
  const byRepo = checks.get(config) ?? new Map<string, ReturnType<typeof makeBrowserChecks>>();
  checks.set(config, byRepo);
  const key = repo ?? "";
  let server = byRepo.get(key);
  if (!server) {
    server = makeBrowserChecks(probe(repo));
    if (byRepo.size >= 64) byRepo.delete(byRepo.keys().next().value!);
    byRepo.set(key, server);
  }
  return server;
});

export const checkWebBrowser = Effect.fn("WebCheckBrowser.check")(function* (repo?: string) {
  return yield* (yield* serverChecks(repo)).fresh;
});

export const makeBoardBrowserCheck = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  return (repo?: string) => Effect.flatMap(serverChecks(repo), (checks) => checks.board(scope));
});

export const installWebBrowser = Effect.fn("WebCheckBrowser.install")(
  function* (workspaceRoot: string) {
    if (yield* checkWebBrowser(workspaceRoot)) return true;
    const runner = yield* ProcessRunner;
    const cli = yield* Effect.try({
      try: () =>
        NodeURL.fileURLToPath(
          new URL("./cli.js", import.meta.resolve("playwright-core/package.json")),
        ),
      catch: () => "unavailable" as const,
    });
    // A standalone Anduril executable cannot run a Node script or its download worker.
    const command = NodeSea.isSea()
      ? yield* projectExecutable("node", workspaceRoot)
      : yield* HostProcess.ExecutablePath;
    if (!command) return false;
    const result = yield* runner.run({
      command,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      args: [cli, "install", "--only-shell", "chromium"],
      cwd: yield* HostProcess.HomeDirectory,
      timeout: "10 minutes",
      maxOutputBytes: 1024 * 1024,
    });
    return result.code === 0 && !result.timedOut && (yield* checkWebBrowser(workspaceRoot));
  },
  Effect.orElseSucceed(() => false),
);
