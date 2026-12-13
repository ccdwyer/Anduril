import { describeLandedChange, type LandedChange } from "./LandedChangeLookup.ts";

export type ConfidenceLevel = "high" | "medium" | "low";

/** Never a bare number: the level always travels with the facts that produced it. */
export interface BlameConfidence {
  readonly level: ConfidenceLevel | "none";
  readonly inputs: ReadonlyArray<{ readonly name: string; readonly value: unknown }>;
}

export type BlameDecision =
  | {
      readonly status: "assigned";
      readonly change: LandedChange;
      readonly confidence: BlameConfidence & { readonly level: ConfidenceLevel };
    }
  | {
      readonly status: "unassigned";
      readonly reason: string;
      readonly confidence: BlameConfidence | null;
    };

export const unassigned = (reason: string): BlameDecision => ({
  status: "unassigned",
  reason,
  confidence: null,
});

/**
 * The commit a release name carries, such as `web@4f2c9a1` or a bare SHA. A short token needs a
 * hex letter, so version numbers and dates never pass as commits.
 */
export const releaseCommitToken = (
  release: string,
): { readonly token: string } | { readonly reason: string } => {
  const tokens = new Set(
    [...release.matchAll(/(?<![0-9a-z])([0-9a-f]{7,64})(?![0-9a-z])/gi)]
      .map((match) => match[1]!.toLowerCase())
      .filter((token) => token.length >= 40 || /[a-f]/.test(token)),
  );
  if (tokens.size === 0) {
    return {
      reason: `Release ${release} does not name a commit, so it cannot be matched to a landed change.`,
    };
  }
  if (tokens.size > 1) {
    return { reason: `Release ${release} names more than one commit, so it cannot be matched.` };
  }
  return { token: [...tokens][0]! };
};

export type RangeBase =
  | { readonly kind: "release"; readonly release: string; readonly sha: string }
  | { readonly kind: "assumed"; readonly sha: string };

export interface ReleaseFacts {
  readonly release: string;
  readonly releaseSha: string;
  readonly base: RangeBase;
  /** First-parent commits in (base, release], newest first. */
  readonly rangeCommits: ReadonlyArray<string>;
  /** Landed Factory changes whose merge commit is in the range, with the paths each touched. */
  readonly candidates: ReadonlyArray<{
    readonly change: LandedChange;
    readonly changedPaths: ReadonlyArray<string>;
  }>;
  readonly framePaths: ReadonlyArray<string>;
}

/** Blame needs exactly one Factory change, and a person's commits beside it need a frame match. */
export const decideBlame = (facts: ReleaseFacts): BlameDecision => {
  const labels = facts.candidates.map((candidate) => describeLandedChange(candidate.change));
  const others = facts.rangeCommits.length - facts.candidates.length;
  const baseInput =
    facts.base.kind === "release"
      ? `release ${facts.base.release} at ${facts.base.sha}`
      : `assumed: no earlier release is known, so only the change at the release commit (base ${facts.base.sha})`;
  const inputs = (matched: ReadonlyArray<string>) => [
    { name: "release_commit", value: facts.releaseSha },
    { name: "range_base", value: baseInput },
    { name: "factory_changes_in_release", value: labels },
    { name: "other_commits_in_release", value: others },
    { name: "stack_frames_in_changed_files", value: matched },
  ];

  if (facts.candidates.length === 0) {
    return {
      status: "unassigned",
      reason: `No Factory change landed in release ${facts.release} (${facts.rangeCommits.length} ${plural(facts.rangeCommits.length, "commit")}).`,
      confidence: { level: "none", inputs: inputs([]) },
    };
  }
  if (facts.candidates.length > 1) {
    return {
      status: "unassigned",
      reason: `${facts.candidates.length} Factory changes landed in release ${facts.release}: ${labels.join(", ")}. Blame needs exactly one.`,
      confidence: { level: "none", inputs: inputs([]) },
    };
  }

  const [only] = facts.candidates;
  const matched = facts.framePaths.filter((path) => only!.changedPaths.includes(path));
  if (others > 0 && matched.length === 0) {
    return {
      status: "unassigned",
      reason: `Release ${facts.release} has 1 Factory change (${labels[0]}) and ${others} other ${plural(others, "commit")}, and no stack frame is in a file that change touched.`,
      confidence: { level: "none", inputs: inputs(matched) },
    };
  }
  const level: ConfidenceLevel =
    others === 0 && matched.length > 0 && facts.base.kind === "release" ? "high" : "medium";
  return {
    status: "assigned",
    change: only!.change,
    confidence: { level, inputs: inputs(matched) },
  };
};

const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);
