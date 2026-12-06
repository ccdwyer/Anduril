/** The harnesses steering delivers to. */
export type SteeringHarness = "claudeAgent" | "codex";

/** An upstream turn item, as the activity ingestor sees it. */
export interface SteeringActionKind {
  readonly harness: SteeringHarness;
  readonly itemType: string;
  readonly toolName: string | null;
}

/**
 * Fable Q4 condition 2 (2026-12-05 23:48 UTC): the closed list of read-only actions per harness.
 * These never decide Applied. Anything else decides, shell commands included, since none can be
 * shown read-only. Claude's list follows its read-only tool set. Claude projects WebSearch and
 * WebFetch alike as `web_search` with no tool name, so neither can be shown read-only.
 */
const READ_ONLY_ACTIONS: Readonly<
  Record<
    SteeringHarness,
    ReadonlyArray<{ readonly itemType: string; readonly toolNames: ReadonlyArray<string> | "any" }>
  >
> = {
  claudeAgent: [
    { itemType: "dynamic_tool", toolNames: ["read", "glob", "grep", "ls"] },
    { itemType: "file_search", toolNames: "any" },
  ],
  codex: [
    { itemType: "file_search", toolNames: "any" },
    { itemType: "web_search", toolNames: "any" },
  ],
};

export const isReadOnlyAction = (action: SteeringActionKind): boolean =>
  READ_ONLY_ACTIONS[action.harness].some(
    (entry) =>
      entry.itemType === action.itemType &&
      (entry.toolNames === "any" ||
        (action.toolName !== null && entry.toolNames.includes(action.toolName.toLowerCase()))),
  );
