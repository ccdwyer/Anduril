/**
 * Variables an agent harness sets in the shells it runs commands in: T3 Code's and Anduril's
 * thread id, Claude Code's, and Codex's. Guard rails only: an agent running as the same OS user
 * can unset them, so they keep honest agents out of owner-only commands, not determined ones.
 */
const AGENT_SHELL_MARKERS = [
  "T3CODE_THREAD_ID",
  "ANDURIL_THREAD_ID",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_THREAD_ID",
] as const;

/** Where the markers found before adoption are kept; adoption deletes inherited `T3CODE_*`. */
const AGENT_SHELL_RECORD = "ANDURIL_AGENT_SHELL";

const found = (env: Readonly<Record<string, string | undefined>>) =>
  AGENT_SHELL_MARKERS.filter((name) => env[name]?.trim());

/**
 * Run on the raw environment before `adoptAppEnvironment`, which drops a host T3 Code thread's
 * `T3CODE_THREAD_ID`. What it finds survives adoption, and reaches this process's children.
 */
export function recordAgentShellMarkers(env: Record<string, string | undefined>): void {
  const markers = found(env);
  if (markers.length > 0 && !env[AGENT_SHELL_RECORD]?.trim())
    env[AGENT_SHELL_RECORD] = markers.join(",");
}

/** The first agent-shell marker in the environment, or undefined in a person's own terminal. */
export const agentShellMarker = (
  env: Readonly<Record<string, string | undefined>>,
): string | undefined => env[AGENT_SHELL_RECORD]?.trim().split(",")[0] || found(env)[0];
