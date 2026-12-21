import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { ServerConfig } from "../config.ts";

/** Web checks include building. Undefined: neither was turned on. */
export type ChecksChoice = "web" | "building" | undefined;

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
    Effect.map((value): ChecksChoice =>
      value === "web" || value === "building" ? value : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  return {
    read,
    save: (choice: ChecksChoice) =>
      choice === undefined
        ? fs.remove(filePath, { force: true })
        : writeFileStringAtomically({ filePath, contents: choice }),
  };
});

/** What a new background service takes over from this home's terminal server, as the button writes it. */
export const terminalChecksForService = Effect.fn("WebChecks.for_service")(function* (
  baseDir: string,
  entries: Readonly<Record<string, string | undefined>>,
) {
  const decided = Object.keys(entries).some((key) =>
    /^(((T3CODE|ANDURIL|T3)_)?FACTORY(_|$)|T3CODE_SERVICE_BUILDING$)/i.test(key),
  );
  const terminal = decided ? undefined : yield* (yield* terminalChecks(baseDir)).read;
  if (terminal === undefined) return {};
  return {
    T3CODE_SERVICE_BUILDING: "true",
    ...(terminal === "web" && entries.T3CODE_SERVICE_WEB_CHECKS === undefined
      ? { T3CODE_SERVICE_WEB_CHECKS: "true" }
      : {}),
  };
});
