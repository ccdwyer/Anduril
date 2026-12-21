import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { ServerConfig } from "../config.ts";

/** Whether these settings already say anything about Factory, building or checks, on or off. */
export const choosesChecks = (settings: Readonly<Record<string, string | undefined>>) =>
  Object.keys(settings).some((key) =>
    /^(((T3CODE|ANDURIL|T3)_)?FACTORY(_|$)|T3CODE_SERVICE_(BUILDING|[A-Z]+_CHECKS)$)/i.test(key),
  );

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
