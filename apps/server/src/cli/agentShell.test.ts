import { adoptAppEnvironment } from "@t3tools/contracts/appIdentity";
import { describe, expect, it } from "@effect/vitest";

import { agentShellMarker, recordAgentShellMarkers } from "./agentShell.ts";

/** What `bin.ts` does to the environment it starts with, before any command reads it. */
const startCli = (raw: Record<string, string>) => {
  const env: Record<string, string | undefined> = { PATH: "/usr/bin", ...raw };
  recordAgentShellMarkers(env);
  adoptAppEnvironment(env);
  return env;
};

describe("agent-shell markers", () => {
  it.each([
    ["a host T3 Code thread", { T3CODE_THREAD_ID: "thread-host" }, "T3CODE_THREAD_ID"],
    [
      "an Anduril thread named by its own variable",
      { ANDURIL_THREAD_ID: "t" },
      "ANDURIL_THREAD_ID",
    ],
    ["Claude Code", { CLAUDECODE: "1" }, "CLAUDECODE"],
    ["Claude Code's entry point", { CLAUDE_CODE_ENTRYPOINT: "cli" }, "CLAUDE_CODE_ENTRYPOINT"],
    ["Codex", { CODEX_THREAD_ID: "codex-thread" }, "CODEX_THREAD_ID"],
  ])("finds %s in a shell that was never adopted", (_who, raw, marker) => {
    expect(agentShellMarker(startCli(raw))).toBe(marker);
  });

  it("would miss a host T3 Code thread if the markers were read after adoption", () => {
    const env: Record<string, string | undefined> = { T3CODE_THREAD_ID: "thread-host" };
    adoptAppEnvironment(env);
    expect(env.T3CODE_THREAD_ID).toBeUndefined();
    expect(agentShellMarker(env)).toBeUndefined();
  });

  it("finds the thread of a shell an Anduril server started, which is already adopted", () => {
    const env = startCli({ ANDURIL_ENV_ADOPTED: "1", T3CODE_THREAD_ID: "thread-builder" });
    expect(agentShellMarker(env)).toBe("T3CODE_THREAD_ID");
  });

  it("keeps the markers for the children of an adopted process", () => {
    const parent = startCli({ T3CODE_THREAD_ID: "thread-host" });
    const child = startCli(
      Object.fromEntries(
        Object.entries(parent).filter((entry): entry is [string, string] => !!entry[1]),
      ),
    );
    expect(agentShellMarker(child)).toBe("T3CODE_THREAD_ID");
  });

  it("finds nothing in a person's own terminal, adopted or not", () => {
    expect(agentShellMarker(startCli({ HOME: "/Users/dev" }))).toBeUndefined();
    expect(agentShellMarker(startCli({ ANDURIL_ENV_ADOPTED: "1" }))).toBeUndefined();
    expect(agentShellMarker(startCli({ CLAUDECODE: " " }))).toBeUndefined();
  });
});
