import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";
import { makePlaywrightWebBrowserDriver } from "../factory/plugins/verifiers/web/WebBrowserDriver.ts";
import { projectExecutable } from "./ComputerTools.ts";
import { ProcessRunner } from "../processRunner.ts";

const lastSuccess = new WeakMap<ServerConfig["Service"], number>();

// Only Board refreshes reuse a successful probe. Before spending, start the actual driver again.
export const checkWebBrowser = Effect.fn("WebCheckBrowser.check")(function* (cached = false) {
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const now = yield* Clock.currentTimeMillis;
  if (cached && config && (lastSuccess.get(config) ?? -Infinity) > now - 60_000) return true;
  const ready = yield* Effect.acquireUseRelease(
    makePlaywrightWebBrowserDriver().openSession({
      headless: true,
      driver: "playwright",
      targetUrl: "http://127.0.0.1/",
      timeoutMs: 10_000,
    }),
    () => Effect.succeed(true),
    (session) => session.close(),
  ).pipe(Effect.orElseSucceed(() => false));
  if (config) {
    if (ready) lastSuccess.set(config, now);
    else lastSuccess.delete(config);
  }
  return ready;
});

export const installWebBrowser = Effect.fn("WebCheckBrowser.install")(
  function* (workspaceRoot: string) {
    if (yield* checkWebBrowser()) return true;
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
    return result.code === 0 && !result.timedOut && (yield* checkWebBrowser());
  },
  Effect.orElseSucceed(() => false),
);
