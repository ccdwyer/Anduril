// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process for git with a fixed commit identity and date, and node:crypto for the branch name.
import { toolLookup, resolveGit, gitEnvironment } from "../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import type { IntegrationContentCheck } from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  checkedPaths,
  type ContentProblem,
  problemId,
  runContentChecks,
} from "./IntegrationContentChecks.ts";

export class FeatureIntegrationError extends Schema.TaggedError<FeatureIntegrationError>()(
  "FeatureIntegrationError",
  {
    reason: Schema.Literals(["invalid_input", "git"]),
    message: Schema.String,
  },
) {}

export interface IntegrationStepInput {
  readonly ticketId: string;
  readonly headSha: string;
}

export interface IntegrateFeatureInput {
  readonly generation?: number;
  readonly repoPath: string;
  readonly projectId: string;
  readonly featureId: string;
  readonly baseSha: string;
  /** Child heads in dependency order. Each one is merged onto the result of the ones before it. */
  readonly steps: ReadonlyArray<IntegrationStepInput>;
  /** Where the owned branch was left last time, or null when it should not exist yet. */
  readonly expectedHead: string | null;
  readonly prepareOnly?: boolean;
  /** The project's preset checks, run on the merged tree after every child, clean merges included. */
  readonly contentChecks?: ReadonlyArray<IntegrationContentCheck>;
}

/** One child merged in: `head` is the integration commit that contains it and every child before it. */
export interface IntegrationStep {
  readonly ticketId: string;
  readonly childHead: string;
  readonly head: string;
  readonly treeSha: string;
}

export interface IntegratedFeature {
  readonly ok: true;
  readonly branch: string;
  readonly baseSha: string;
  readonly head: string;
  readonly steps: ReadonlyArray<IntegrationStep>;
}

export type IntegrationResult =
  | IntegratedFeature
  | {
      readonly ok: false;
      readonly reason: "conflict";
      readonly conflictingTickets: ReadonlyArray<string>;
      readonly ticketId: string;
      readonly paths: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly reason: "content_check_failed";
      readonly ticketId: string;
      readonly headSha: string;
      /** Only problems this child's merge added: ones already on the tree before it do not count. */
      readonly problems: ReadonlyArray<ContentProblem>;
    }
  | {
      readonly ok: false;
      readonly reason: "not_built_on_base";
      readonly ticketId: string;
      readonly headSha: string;
    }
  | {
      readonly ok: false;
      readonly reason: "branch_moved";
      readonly branch: string;
      readonly expected: string | null;
      readonly actual: string | null;
    };

export type HeadVerdict =
  | { readonly verdict: "passed" }
  | { readonly verdict: "failed" | "blocked"; readonly detail: string };

export interface VerifiedIntegrationStep {
  readonly ticketId: string;
  readonly head: string;
  readonly treeSha: string;
  readonly verdict: HeadVerdict["verdict"];
  readonly detail?: string;
  /** True when the verdict came from an earlier check of this exact head instead of a new run. */
  readonly reused: boolean;
}

export interface IntegrationProof {
  readonly head: string;
  /** True only when every intermediate head passed, not just the final one. */
  readonly verified: boolean;
  readonly steps: ReadonlyArray<VerifiedIntegrationStep>;
  readonly firstFailure: {
    readonly ticketId: string;
    readonly head: string;
    readonly verdict: "failed" | "blocked";
    readonly detail: string;
  } | null;
}

const COMMIT_IDENTITY = { name: "Anduril Factory", email: "factory@anduril.invalid" };
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** The branch this feature owns. Derived from project and feature so two features never share one. */
export const integrationBranchOf = (projectId: string, featureId: string) =>
  `factory/feature-${NodeCrypto.createHash("sha256")
    .update(JSON.stringify(["feature-integration", projectId, featureId]))
    .digest("hex")
    .slice(0, 12)}`;

const isolatedGitEnv = (): NodeJS.ProcessEnv => ({
  ...gitEnvironment,
  LANG: "C",
  LC_ALL: "C",
});

const git = (cwd: string, args: ReadonlyArray<string>, extraEnv: Record<string, string> = {}) =>
  toolLookup(() => resolveGit([cwd])).pipe(
    Effect.mapError((message) => new FeatureIntegrationError({ reason: "git", message })),
    Effect.flatMap((gitPath) =>
      Effect.callback<{ readonly stdout: string; readonly code: number }, FeatureIntegrationError>(
        (resume) => {
          const child = NodeChildProcess.execFile(
            gitPath,
            [
              "--no-replace-objects",
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "core.fsmonitor=false",
              "-c",
              "protocol.allow=never",
              ...args,
            ],
            {
              cwd,
              env: { ...isolatedGitEnv(), ...extraEnv },
              timeout: GIT_TIMEOUT_MS,
              maxBuffer: GIT_MAX_BUFFER_BYTES,
              encoding: "utf8",
            },
            (error, stdout, stderr) => {
              if (error === null) {
                resume(Effect.succeed({ stdout, code: 0 }));
                return;
              }
              const code = (error as { code?: unknown }).code;
              if (typeof code === "number") {
                resume(Effect.succeed({ stdout: stdout ?? "", code }));
                return;
              }
              resume(
                Effect.fail(
                  new FeatureIntegrationError({
                    reason: "git",
                    message: `Git could not run ${args[0]}: ${stderr || error.message}`,
                  }),
                ),
              );
            },
          );
          return Effect.sync(() => {
            child.kill("SIGTERM");
          });
        },
      ),
    ),
  );

const gitOut = Effect.fn("FeatureIntegration.gitOut")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  extraEnv?: Record<string, string>,
) {
  const res = yield* git(cwd, args, extraEnv);
  if (res.code !== 0) {
    return yield* new FeatureIntegrationError({
      reason: "git",
      message: `Git ${args[0]} failed with exit ${res.code} in the integration repository.`,
    });
  }
  return res.stdout.trim();
});

const readBranch = (repoPath: string, ref: string) =>
  git(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
    Effect.map((res) => (res.code === 0 ? res.stdout.trim() : null)),
  );

/** The text of every file in a tree that one of the checks reads. */
const checkedFiles = Effect.fn("FeatureIntegration.checkedFiles")(function* (
  repoPath: string,
  tree: string,
  checks: ReadonlyArray<IntegrationContentCheck>,
) {
  const listing = yield* gitOut(repoPath, ["ls-tree", "-r", "-z", "--name-only", tree]);
  const files = new Map<string, string>();
  for (const path of checkedPaths(checks, listing.split("\0").filter(Boolean))) {
    const blob = yield* git(repoPath, ["cat-file", "blob", `${tree}:${path}`]);
    if (blob.code !== 0)
      return yield* new FeatureIntegrationError({
        reason: "git",
        message: `Git could not read ${path} from the integration tree.`,
      });
    files.set(path, blob.stdout);
  }
  return files;
});

const treeProblems = (
  repoPath: string,
  tree: string,
  checks: ReadonlyArray<IntegrationContentCheck>,
) =>
  checkedFiles(repoPath, tree, checks).pipe(Effect.map((files) => runContentChecks(checks, files)));

/** Two children that edit the same paths. */
export interface ChildOverlap {
  readonly ticketIds: readonly [string, string];
  readonly heads: readonly [string, string];
  readonly paths: ReadonlyArray<string>;
}

/**
 * Paths that two children both change since the feature's base: a hint for ordering and for where
 * a clean merge may still collide. It proves nothing; every intermediate head is still verified.
 */
export const findChildOverlaps = Effect.fn("FeatureIntegration.findChildOverlaps")(function* (
  repoPath: string,
  baseSha: string,
  steps: ReadonlyArray<IntegrationStepInput>,
) {
  for (const sha of [baseSha, ...steps.map((step) => step.headSha)]) {
    if (!OBJECT_ID.test(sha))
      return yield* new FeatureIntegrationError({
        reason: "invalid_input",
        message: `Overlap checks need full commit ids, not "${sha}".`,
      });
  }
  const changed: Array<ReadonlySet<string>> = [];
  for (const step of steps) {
    const diff = yield* gitOut(repoPath, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      baseSha,
      step.headSha,
    ]);
    changed.push(new Set(diff.split("\0").filter(Boolean)));
  }
  const overlaps: Array<ChildOverlap> = [];
  steps.forEach((first, i) => {
    steps.slice(i + 1).forEach((second, offset) => {
      const theirs = changed[i + 1 + offset]!;
      const paths = [...changed[i]!].filter((path) => theirs.has(path)).toSorted();
      if (paths.length > 0)
        overlaps.push({
          ticketIds: [first.ticketId, second.ticketId],
          heads: [first.headSha, second.headSha],
          paths,
        });
    });
  });
  return overlaps;
});

/**
 * Merges each child head, in order, onto the feature's base and moves the owned branch to the result.
 * Every child gets its own integration commit, so each intermediate head can be verified on its own.
 * Commits use a fixed identity and the child's commit date, so the same inputs give the same heads.
 */
export const integrateFeature = Effect.fn("FeatureIntegration.integrateFeature")(function* (
  input: IntegrateFeatureInput,
) {
  const { repoPath, baseSha, steps } = input;
  if (steps.length === 0) {
    return yield* new FeatureIntegrationError({
      reason: "invalid_input",
      message: "A feature integration needs at least one child head.",
    });
  }
  for (const sha of [baseSha, ...steps.map((step) => step.headSha), input.expectedHead]) {
    if (sha !== null && !OBJECT_ID.test(sha)) {
      return yield* new FeatureIntegrationError({
        reason: "invalid_input",
        message: `Integration needs full commit ids, not "${sha}".`,
      });
    }
  }
  for (const step of steps) {
    const ancestry = yield* git(repoPath, ["merge-base", "--is-ancestor", baseSha, step.headSha]);
    if (ancestry.code === 1) {
      return {
        ok: false,
        reason: "not_built_on_base",
        ticketId: step.ticketId,
        headSha: step.headSha,
      } satisfies IntegrationResult as IntegrationResult;
    }
    if (ancestry.code !== 0) {
      return yield* new FeatureIntegrationError({
        reason: "git",
        message: `Git could not compare ${step.ticketId}'s head with the feature base.`,
      });
    }
  }

  const checks = input.contentChecks ?? [];
  let known =
    checks.length === 0
      ? new Set<string>()
      : new Set((yield* treeProblems(repoPath, baseSha, checks)).map(problemId));
  let head = baseSha;
  const integrated: IntegrationStep[] = [];
  for (const step of steps) {
    const merge = yield* git(repoPath, [
      "merge-tree",
      "--write-tree",
      "--name-only",
      "-z",
      "--no-messages",
      head,
      step.headSha,
    ]);
    const [treeSha = "", ...paths] = merge.stdout.split("\0").filter((line) => line.length > 0);
    if (merge.code === 1) {
      const overlaps = yield* findChildOverlaps(
        repoPath,
        baseSha,
        steps.slice(0, integrated.length + 1),
      );
      const conflicts = overlaps
        .filter(
          (o) => o.ticketIds[1] === step.ticketId && o.paths.some((path) => paths.includes(path)),
        )
        .map((o) => o.ticketIds[0]);
      return {
        ok: false,
        reason: "conflict",
        // A rename can conflict without two identical paths. In that case preserve the whole prefix.
        conflictingTickets: conflicts.length ? conflicts : integrated.map((s) => s.ticketId),
        ticketId: step.ticketId,
        paths: [...new Set(paths)],
      } satisfies IntegrationResult as IntegrationResult;
    }
    if (merge.code !== 0 || !OBJECT_ID.test(treeSha)) {
      return yield* new FeatureIntegrationError({
        reason: "git",
        message: `Git could not merge ${step.ticketId} onto the integration branch.`,
      });
    }
    if (checks.length > 0) {
      const problems = yield* treeProblems(repoPath, treeSha, checks);
      const added = problems.filter((problem) => !known.has(problemId(problem)));
      if (added.length > 0)
        return {
          ok: false,
          reason: "content_check_failed",
          ticketId: step.ticketId,
          headSha: step.headSha,
          problems: added,
        } satisfies IntegrationResult as IntegrationResult;
      known = new Set(problems.map(problemId));
    }
    const date = yield* gitOut(repoPath, [
      "show",
      "-s",
      "--format=%cd",
      "--date=raw",
      step.headSha,
    ]);
    const commit = yield* gitOut(
      repoPath,
      [
        "commit-tree",
        "--no-gpg-sign",
        treeSha,
        "-p",
        head,
        "-p",
        step.headSha,
        "-m",
        `Integrate ${step.ticketId}\n\nFeature: ${input.featureId}\nChild-Head: ${step.headSha}`,
      ],
      {
        GIT_AUTHOR_NAME: COMMIT_IDENTITY.name,
        GIT_AUTHOR_EMAIL: COMMIT_IDENTITY.email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: COMMIT_IDENTITY.name,
        GIT_COMMITTER_EMAIL: COMMIT_IDENTITY.email,
        GIT_COMMITTER_DATE: date,
      },
    );
    head = commit;
    integrated.push({ ticketId: step.ticketId, childHead: step.headSha, head, treeSha });
  }

  const branch = integrationBranchOf(
    input.projectId,
    input.generation ? `${input.featureId}:revision:${input.generation}` : input.featureId,
  );
  const result: IntegratedFeature = { ok: true, branch, baseSha, head, steps: integrated };
  if (input.prepareOnly) return result as IntegrationResult;
  return yield* publishIntegration(repoPath, input.featureId, result, input.expectedHead);
});

export const publishIntegration = Effect.fn("FeatureIntegration.publish")(function* (
  repoPath: string,
  featureId: string,
  result: IntegratedFeature,
  expectedHead: string | null,
) {
  const { branch, head } = result;
  const ref = `refs/heads/${branch}`;
  const expected = expectedHead ?? "0".repeat(head.length);
  const moved = yield* git(repoPath, [
    "update-ref",
    "-m",
    `factory: integrate feature ${featureId}`,
    ref,
    head,
    expected,
  ]);
  if (moved.code !== 0) {
    const actual = yield* readBranch(repoPath, ref);
    if (actual !== head) {
      return {
        ok: false,
        reason: "branch_moved",
        branch,
        expected: expectedHead,
        actual,
      } satisfies IntegrationResult as IntegrationResult;
    }
  }
  return result as IntegrationResult;
});

/**
 * Checks every intermediate head of an integration. A head that already passed is reused only while
 * its commit id is unchanged, which pins the tree and every child merged before it. Failed or blocked
 * verdicts are never reused.
 */
export const verifyIntegration = Effect.fn("FeatureIntegration.verifyIntegration")(function* <E, R>(
  integration: IntegratedFeature,
  check: (head: string, treeSha: string) => Effect.Effect<HeadVerdict, E, R>,
  known: ReadonlyMap<string, VerifiedIntegrationStep>,
) {
  const steps: VerifiedIntegrationStep[] = [];
  for (const step of integration.steps) {
    const earlier = known.get(step.head);
    if (earlier !== undefined && earlier.verdict === "passed") {
      steps.push({
        ticketId: step.ticketId,
        head: step.head,
        treeSha: step.treeSha,
        verdict: "passed",
        reused: true,
      });
      continue;
    }
    const outcome = yield* check(step.head, step.treeSha);
    steps.push({
      ticketId: step.ticketId,
      head: step.head,
      treeSha: step.treeSha,
      reused: false,
      ...outcome,
    });
  }
  const failure = steps.find((step) => step.verdict !== "passed");
  return {
    head: integration.head,
    verified: steps.length > 0 && failure === undefined,
    steps,
    firstFailure:
      failure === undefined || failure.verdict === "passed"
        ? null
        : {
            ticketId: failure.ticketId,
            head: failure.head,
            verdict: failure.verdict,
            detail: failure.detail ?? "",
          },
  } satisfies IntegrationProof;
});
