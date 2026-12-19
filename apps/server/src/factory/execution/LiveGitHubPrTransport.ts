// oxlint-disable effecttsgo/node-builtin-import -- Live GitHub PR transport invokes git and gh via execFile.
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as NodeChildProcess from "node:child_process";

import * as Config from "effect/Config";

import * as Effect from "effect/Effect";

import * as Schema from "effect/Schema";

import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";

import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";

// Keep only the diagnostic itself. A command line or remote URL can contain private data.
export const githubProblem = (detail: string, operation: "push" | "read" | "create") => {
  const match = (kind: "tool" | "login" | "branch" | "push" | "create", pattern: RegExp) => {
    const text = pattern.exec(detail)?.[0];
    return text ? { githubIssue: { kind, detail: text } } : undefined;
  };
  if (operation === "push")
    return (
      match("branch", /stale info|would clobber existing tag|non-fast-forward|already exists/i) ??
      match(
        "push",
        /permission to [\w./-]+ denied|write access to repository not granted|permission denied \(publickey\)|requested URL returned error: 403|authentication failed/i,
      )
    );
  return (
    match("tool", /spawn gh ENOENT|gh: command not found/i) ??
    match(
      "login",
      operation === "create"
        ? /HTTP 401: Bad credentials/i
        : /gh auth login|not logged (?:in|into)|HTTP 401: Bad credentials|authentication required/i,
    ) ??
    (operation === "create"
      ? match(
          "create",
          /(?:HTTP 403: |GraphQL: )Resource not accessible by (?:integration|personal access token)/i,
        )
      : undefined)
  );
};

export const pendingGitHubNames = (row: Record<string, unknown>) => {
  const checks = new Set<string>();
  const reviewers = new Set<string>();
  const add = (names: Set<string>, name: unknown) => {
    if (typeof name !== "string" || names.size >= 6) return;
    const text = name
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .trim()
      .slice(0, 80);
    if (text) names.add(text);
  };
  if (Array.isArray(row.statusCheckRollup))
    for (const item of row.statusCheckRollup) {
      if (item?.__typename === "StatusContext" && item.state === "PENDING")
        add(checks, item.context);
      if (
        item?.__typename === "CheckRun" &&
        ["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"].includes(item.status)
      )
        add(checks, item.name);
    }
  if (Array.isArray(row.reviewRequests))
    for (const item of row.reviewRequests) add(reviewers, item?.login ?? item?.slug ?? item?.name);
  return { checks: [...checks], reviewers: [...reviewers] };
};

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const EXEC_TIMEOUT_MS = 60_000;
const EXEC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const runExecFile = (
  binary: string,
  args: ReadonlyArray<string>,
  cwd?: string,
): Effect.Effect<
  { readonly stdout: string; readonly stderr: string },
  { readonly message: string; readonly stderr: string }
> =>
  Effect.callback((resume) => {
    const child = NodeChildProcess.execFile(
      binary,
      [...args],
      {
        ...(cwd !== undefined ? { cwd } : {}),
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: EXEC_MAX_BUFFER_BYTES,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed({ stdout: stdout ?? "", stderr: stderr ?? "" }));
          return;
        }
        resume(
          Effect.fail({
            message: error.message,
            stderr: stderr ?? "",
          }),
        );
      },
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

/**
 * Fail-closed `GitHubPrTransportPort` used when `T3CODE_FACTORY_GITHUB_PR_ENABLED !== "1"`.
 * Never falls back to `--no-verify` local force-merge.
 */
export const makeFailClosedGitHubPrTransport = (
  detail?: string,
): GitHubPrDeliveryService.GitHubPrTransportPort["Service"] => {
  const msg =
    detail ??
    `GitHub PR transport is disabled (unimplemented). Set ${APP_ENV_PREFIX}FACTORY_GITHUB_PR_ENABLED=1 to enable live git/gh PR delivery.`;
  return GitHubPrDeliveryService.GitHubPrTransportPort.of({
    pushBranch: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.pushBranch")(() =>
      Effect.fail(
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "push_failed",
          message: msg,
        }),
      ),
    ),
    findPullRequests: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.findPullRequests")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "readback_failed",
            message: msg,
          }),
        ),
    ),
    createPullRequest: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.createPullRequest")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "create_failed",
            message: msg,
          }),
        ),
    ),
    mergePullRequest: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.mergePullRequest")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "merge_failed",
            message: msg,
          }),
        ),
    ),
  });
};

const ghObjectId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const isGitHubBranchRef = Schema.is(
  Schema.Struct({
    ref: Schema.String,
    object: Schema.Struct({ type: Schema.Literal("commit"), sha: ghObjectId }),
  }),
);
const GhPrJsonRow = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  baseRefName: Schema.String,
  baseRefOid: Schema.optional(ghObjectId),
  headRefName: Schema.String,
  isCrossRepository: Schema.Literal(false),
  headRefOid: ghObjectId,
  body: Schema.String,
  mergeCommit: Schema.optional(Schema.NullOr(Schema.Struct({ oid: ghObjectId }))),
});
const isGhPr = Schema.is(GhPrJsonRow);

const reviewThreadQuery = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url headRefOid baseRefName baseRefOid
      latestReviews(first: 100) {
        totalCount
        nodes { state isMinimized author { login } commit { oid } }
      }
      reviewThreads(first: 100, after: $endCursor) {
        totalCount
        nodes { id isResolved }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
const mergeActivityQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url state headRefOid headRefName baseRefName body
      mergeCommit { oid }
      mergeQueueEntry { state }
      autoMergeRequest { enabledAt }
    }
  }
}`;
const isMergeActivityReadback = Schema.is(
  Schema.Struct({
    errors: Schema.optional(Schema.Array(Schema.Never)),
    data: Schema.Struct({
      repository: Schema.Struct({
        pullRequest: Schema.Struct({
          url: Schema.String,
          state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
          headRefOid: ghObjectId,
          headRefName: Schema.String,
          baseRefName: Schema.String,
          body: Schema.String,
          mergeCommit: Schema.NullOr(Schema.Struct({ oid: ghObjectId })),
          mergeQueueEntry: Schema.NullOr(Schema.Struct({ state: Schema.String })),
          autoMergeRequest: Schema.NullOr(
            Schema.Struct({ enabledAt: Schema.NullOr(Schema.String) }),
          ),
        }),
      }),
    }),
  }),
);
const isThreadReadback = Schema.is(
  Schema.NonEmptyArray(
    Schema.Struct({
      errors: Schema.optional(Schema.Array(Schema.Never)),
      data: Schema.Struct({
        repository: Schema.Struct({
          pullRequest: Schema.Struct({
            url: Schema.String,
            headRefOid: ghObjectId,
            baseRefName: Schema.String,
            baseRefOid: ghObjectId,
            latestReviews: Schema.Struct({
              totalCount: Schema.Number,
              nodes: Schema.Array(
                Schema.Struct({
                  state: Schema.String,
                  isMinimized: Schema.Boolean,
                  author: Schema.NullOr(Schema.Struct({ login: Schema.NonEmptyString })),
                  commit: Schema.NullOr(Schema.Struct({ oid: ghObjectId })),
                }),
              ),
            }),
            reviewThreads: Schema.Struct({
              totalCount: Schema.Number,
              nodes: Schema.Array(
                Schema.Struct({ id: Schema.NonEmptyString, isResolved: Schema.Boolean }),
              ),
              pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
            }),
          }),
        }),
      }),
    }),
  ),
);

const landedPrQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number url body state baseRefName headRefName isCrossRepository headRefOid
      mergeCommit { oid tree { oid } parents(first: 3) { nodes { oid } } }
    }
  }
}`;
const ghOid = Schema.Struct({ oid: ghObjectId });
const isLandedReadback = Schema.is(
  Schema.Struct({
    errors: Schema.optional(Schema.Array(Schema.Never)),
    data: Schema.Struct({
      repository: Schema.Struct({
        pullRequest: Schema.Struct({
          ...GhPrJsonRow.fields,
          mergeCommit: Schema.Struct({
            oid: ghObjectId,
            tree: ghOid,
            parents: Schema.Struct({ nodes: Schema.Array(ghOid) }),
          }),
        }),
      }),
    }),
  }),
);

const ghPrFields =
  "number,url,state,baseRefName,headRefName,isCrossRepository,headRefOid,body,mergeCommit";

const resolveGhTarget = Effect.fn("ExecutionRuntime.resolveGhTarget")((repo: string) =>
  GitHubPrDeliveryService.resolvePrTarget(repo).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Failed to resolve the configured GitHub host", { cause }),
    ),
    Effect.mapError(
      () =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "ambiguous_readback",
          message: "Cannot resolve the configured GitHub host.",
        }),
    ),
  ),
);

const readGhPr = (
  value: unknown,
  input: { readonly headBranch: string; readonly baseBranch: string },
): GitHubPrDeliveryService.RemotePullRequestView | null => {
  if (
    !isGhPr(value) ||
    value.baseRefName !== input.baseBranch ||
    value.headRefName !== input.headBranch ||
    (value.state === "MERGED") !== !!value.mergeCommit
  )
    return null;
  return {
    prNumber: value.number,
    prUrl: value.url,
    state: value.state === "OPEN" ? "open" : value.state === "MERGED" ? "merged" : "closed",
    baseBranch: value.baseRefName,
    headBranch: value.headRefName,
    headSha: value.headRefOid,
    body: value.body,
    mergeCommitSha: value.mergeCommit?.oid ?? null,
    mergeMethod: null,
  };
};

const queryGhPr = (
  execute: typeof runExecFile,
  pr: typeof GhPrJsonRow.Type,
  query: string,
  ...options: string[]
) => {
  const [, , host, owner, name] = pr.url.split("/");
  return execute("gh", [
    "api",
    "graphql",
    "--hostname",
    host!,
    ...options,
    "-f",
    `query=${query}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `number=${pr.number}`,
  ]);
};

const readLandedGhPr = Effect.fn("ExecutionRuntime.readLandedGhPr")(function* (
  execute: typeof runExecFile,
  pr: typeof GhPrJsonRow.Type,
  requestMarker: string,
  baseSha: string,
  mergeMethod: ExecutionLedgerStore.ExecutionMergeMethod,
) {
  const viewRes = yield* queryGhPr(execute, pr, landedPrQuery).pipe(
    Effect.mapError(
      (err) =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "readback_failed",
          message: `GitHub readback failed after merge #${pr.number}: ${err.stderr || err.message}`,
        }),
    ),
  );

  const parsed = yield* decodeJsonUnknown(viewRes.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "ambiguous_readback",
          message: `Failed parsing GitHub readback after merge: ${String(cause)}`,
        }),
    ),
  );
  const row = isLandedReadback(parsed) ? parsed.data.repository.pullRequest : null;
  const parents = row?.mergeCommit.parents.nodes;
  if (
    row?.state !== "MERGED" ||
    row.number !== pr.number ||
    row.url.toLowerCase() !== pr.url.toLowerCase() ||
    !row.body.includes(requestMarker) ||
    (pr.state === "MERGED" && row.mergeCommit.oid !== pr.mergeCommit?.oid) ||
    !parents ||
    parents[0]?.oid !== baseSha ||
    (mergeMethod === "merge"
      ? parents.length !== 2 || parents[1]?.oid !== pr.headRefOid
      : parents.length !== 1) ||
    row.headRefOid !== pr.headRefOid ||
    row.baseRefName !== pr.baseRefName ||
    row.headRefName !== pr.headRefName
  ) {
    return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
      reason: "ambiguous_readback",
      message: `PR #${pr.number} merge state could not be confirmed from GitHub readback.`,
    });
  }

  return {
    merged: true,
    mergeCommitSha: row.mergeCommit.oid,
    landedBaseSha: baseSha,
    landedTreeSha: row.mergeCommit.tree.oid,
    mergeMethod,
  };
});

/**
 * One parent cannot tell a squash from the last commit of a rebase, so a squash receipt also
 * needs the tree: adding the PR to the parent must give the landed tree, and removing the PR
 * from the landed tree must give the parent's tree.
 */
const readSquashGhPr = Effect.fn("ExecutionRuntime.readSquashGhPr")(function* (
  execute: typeof runExecFile,
  pr: typeof GhPrJsonRow.Type,
  input: {
    readonly requestMarker: string;
    readonly pendingBaseSha: string;
    readonly workspacePath: string | undefined;
  },
) {
  const unconfirmed = () =>
    new GitHubPrDeliveryService.GitHubPrTransportError({
      reason: "ambiguous_readback",
      message: `PR #${pr.number} squash landing could not be confirmed from GitHub and the resulting tree.`,
    });
  const viewRes = yield* queryGhPr(execute, pr, landedPrQuery).pipe(
    Effect.mapError(
      (err) =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "readback_failed",
          message: `GitHub readback failed after merge #${pr.number}: ${err.stderr || err.message}`,
        }),
    ),
  );
  const parsed = yield* decodeJsonUnknown(viewRes.stdout).pipe(Effect.mapError(unconfirmed));
  const row = isLandedReadback(parsed) ? parsed.data.repository.pullRequest : null;
  const landedSha = pr.mergeCommit?.oid;
  const [parent, ...extraParents] = row?.mergeCommit.parents.nodes ?? [];
  const workspacePath = input.workspacePath;
  if (
    !workspacePath ||
    !landedSha ||
    !parent ||
    extraParents.length > 0 ||
    row?.state !== "MERGED" ||
    row.number !== pr.number ||
    row.url.toLowerCase() !== pr.url.toLowerCase() ||
    !row.body.includes(input.requestMarker) ||
    row.mergeCommit.oid !== landedSha ||
    row.headRefOid !== pr.headRefOid ||
    row.baseRefName !== pr.baseRefName ||
    row.headRefName !== pr.headRefName
  ) {
    return yield* unconfirmed();
  }
  const tree = row.mergeCommit.tree.oid;
  const git = (...args: string[]) =>
    execute("git", ["--no-replace-objects", ...args], workspacePath).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.mapError(unconfirmed),
    );
  const baseRef = `refs/heads/${pr.baseRefName}`;
  const [baseTip, advertised] = (yield* git("ls-remote", "--exit-code", "origin", baseRef)).split(
    "\t",
  );
  if (!baseTip || advertised !== baseRef) return yield* unconfirmed();
  yield* git("fetch", "--no-tags", "--no-write-fetch-head", "origin", baseRef);
  yield* git("merge-base", "--is-ancestor", landedSha, baseTip);
  yield* git("merge-base", "--is-ancestor", input.pendingBaseSha, parent.oid);
  // Measure the PR from the base, not the parent. The parent may already contain PR commits.
  const forkPoint = yield* git("merge-base", input.pendingBaseSha, pr.headRefOid);
  const withPr = yield* git(
    "merge-tree",
    "--write-tree",
    "--no-messages",
    parent.oid,
    pr.headRefOid,
  );
  const withoutPr = yield* git(
    "merge-tree",
    "--write-tree",
    "--no-messages",
    `--merge-base=${pr.headRefOid}`,
    landedSha,
    forkPoint,
  );
  if (
    (yield* git("show", "-s", "--format=%T %P", landedSha)) !== `${tree} ${parent.oid}` ||
    withPr !== tree ||
    withoutPr !== (yield* git("rev-parse", "--verify", `${parent.oid}^{tree}`))
  ) {
    return yield* unconfirmed();
  }
  return {
    landedBaseSha: parent.oid,
    landedTreeSha: tree,
    landedAfterBaseSha: input.pendingBaseSha,
  };
});

const readReadyGitHubPr = Effect.fn("ExecutionRuntime.GitHubPrTransport.readReadyGitHubPr")(
  function* (
    execute: typeof runExecFile,
    input: GitHubPrDeliveryService.PrReviewTarget & { readonly verifiedBaseSha?: string },
  ) {
    const changed = (reason: "merge_blocked" | "readback_failed" | "ambiguous_readback") =>
      new GitHubPrDeliveryService.GitHubPrTransportError({
        reason,
        message:
          "The pull request changed. Confirm the remote branch and merge state before retrying delivery.",
      });
    const readReadiness = Effect.fn("ExecutionRuntime.GitHubPrTransport.readReadiness")(function* (
      allowPending: boolean,
      previous?: { readonly url: string; readonly baseRefOid: string },
      withdrawals?: Parameters<typeof GitHubPrDeliveryService.gitHubMergeHold>[2],
    ) {
      const check = yield* execute("gh", [
        "pr",
        "view",
        String(input.prNumber),
        "--repo",
        input.repo,
        "--json",
        `${ghPrFields},baseRefOid,isDraft,reviewDecision,reviews,reviewRequests,mergeStateStatus,statusCheckRollup`,
      ]).pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "readback_failed",
              ...githubProblem(err.stderr || err.message, "read"),
              message: `Unable to verify review and checks for PR #${input.prNumber}: ${err.stderr || err.message}`,
            }),
        ),
      );
      const readiness = yield* decodeJsonUnknown(check.stdout).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("GitHub merge readiness failed to decode", { cause }),
        ),
        Effect.mapError(
          () =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "ambiguous_readback",
              message: "GitHub returned unreadable merge readiness.",
            }),
        ),
      );
      const matchesTarget = yield* resolveGhTarget(input.repo);
      const matchesPr = (row: unknown): row is typeof GhPrJsonRow.Type =>
        isGhPr(row) &&
        row.number === input.prNumber &&
        row.headRefOid === input.expectedHeadSha &&
        row.headRefName === input.expectedHeadBranch &&
        row.baseRefName === input.expectedBaseBranch &&
        matchesTarget({ prNumber: row.number, prUrl: row.url }) &&
        row.body.includes(input.requestMarker);
      const samePr = matchesPr(readiness);
      if (
        !samePr ||
        !readiness.baseRefOid ||
        readiness.state === "MERGED" ||
        readiness.mergeCommit != null ||
        (previous && readiness.url.toLowerCase() !== previous.url.toLowerCase())
      ) {
        // A matching merge still needs the next scan to verify its parents and tree.
        return yield* changed(
          samePr && readiness.state === "MERGED" && readiness.mergeCommit
            ? "readback_failed"
            : "ambiguous_readback",
        );
      }
      if (readiness.state === "CLOSED") {
        return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "pr_closed",
          message: `Reopen PR #${input.prNumber} on GitHub before retrying delivery.`,
        });
      }
      if (previous && readiness.baseRefOid !== previous.baseRefOid)
        return yield* changed("merge_blocked");
      const hold = GitHubPrDeliveryService.gitHubMergeHold(readiness, input, withdrawals);
      if (
        hold !== null &&
        !(
          allowPending &&
          (hold.reason === "pr_pending_review" || hold.reason === "pr_pending_checks")
        )
      ) {
        // A rewritten base is what the owner must fix first, so it outranks any hold.
        yield* confirmVerifiedBase(execute, input, readiness.baseRefOid);
        return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
          ...pendingGitHubNames(readiness),
          reason: hold.reason ?? (hold.feedback ? "merge_failed" : "merge_blocked"),
          ...(hold.feedback ? { feedback: hold.feedback } : {}),
          message: `PR #${input.prNumber} held: ${hold.message}. Retry delivery after resolution.`,
        });
      }
      return { ...readiness, baseRefOid: readiness.baseRefOid };
    });
    // Unresolved conversations need action even when checks or reviews are pending.
    const readiness = yield* readReadiness(true);
    const review = Effect.gen(function* () {
      const pages = yield* queryGhPr(
        execute,
        readiness,
        reviewThreadQuery,
        "--paginate",
        "--slurp",
      ).pipe(
        Effect.flatMap(({ stdout }) => decodeJsonUnknown(stdout)),
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to read PR review conversations", { cause }),
        ),
        Effect.mapError(
          () =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "readback_failed",
              message: `Unable to read review conversations on PR #${input.prNumber}. Retry delivery after checking GitHub access.`,
            }),
        ),
      );
      const incomplete = () =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "ambiguous_readback",
          message:
            "Review conversations are incomplete or the PR changed. Refresh the PR and retry delivery.",
        });
      if (!isThreadReadback(pages)) return yield* incomplete();
      const threads = pages.flatMap(({ data }) => data.repository.pullRequest.reviewThreads.nodes);
      const { latestReviews, reviewThreads } = pages[pages.length - 1]!.data.repository.pullRequest;
      if (
        latestReviews.nodes.length !== latestReviews.totalCount ||
        new Set(threads.map((thread) => thread.id)).size !== threads.length ||
        pages.some(({ data }, index) => {
          const pr = data.repository.pullRequest;
          return (
            pr.url.toLowerCase() !== readiness.url.toLowerCase() ||
            pr.headRefOid !== input.expectedHeadSha ||
            pr.baseRefName !== input.expectedBaseBranch ||
            pr.reviewThreads.pageInfo.hasNextPage !== index < pages.length - 1
          );
        })
      ) {
        return yield* incomplete();
      }
      // Activity on the same PR invalidates this scan but keeps it eligible for a fresh one.
      if (
        pages.some(({ data }) => {
          const pr = data.repository.pullRequest;
          return (
            pr.baseRefOid !== readiness.baseRefOid ||
            pr.reviewThreads.totalCount !== reviewThreads.totalCount
          );
        })
      )
        return yield* changed("merge_blocked");
      if (reviewThreads.totalCount !== threads.length) return yield* incomplete();
      const unresolved = threads.some((thread) => !thread.isResolved);
      const withdrawals = latestReviews.nodes
        .filter(
          (review) =>
            (review.state === "DISMISSED" ||
              (!review.isMinimized && review.state === "CHANGES_REQUESTED")) &&
            (review.commit === null || review.commit.oid === input.expectedHeadSha),
        )
        .map(({ author, state, commit }) => ({
          login: author?.login.toLowerCase() ?? null,
          // Only feedback tied to this commit can authorize a correction.
          requestsChanges: commit !== null && state === "CHANGES_REQUESTED",
        }));
      const current = yield* readReadiness(unresolved, readiness, withdrawals);
      if (unresolved) {
        yield* confirmVerifiedBase(execute, input, current.baseRefOid);
        return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "merge_failed",
          feedback: "changes_requested",
          message: `PR #${input.prNumber} held. Resolve outstanding review conversations before retrying delivery.`,
        });
      }
      return current;
    });
    return { ...(yield* review), confirmReady: Effect.asVoid(review) };
  },
);

/** Refuses while the base branch no longer contains the commit the build was verified on. */
const confirmVerifiedBase = Effect.fn("ExecutionRuntime.GitHubPrTransport.confirmVerifiedBase")(
  function* (
    execute: typeof runExecFile,
    input: GitHubPrDeliveryService.PrReviewTarget & { readonly verifiedBaseSha?: string },
    baseRefOid: string,
  ) {
    const verified = input.verifiedBaseSha;
    if (verified !== undefined && verified !== baseRefOid) {
      const defaultHost =
        (yield* Config.String("GH_HOST").pipe(
          Config.withDefault("github.com"),
          Effect.orElseSucceed(() => "github.com"),
        )) || "github.com";
      const [name, owner, host = defaultHost] = input.repo.split("/").reverse();
      const unreadable = (detail: string) =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "readback_failed",
          message: `Could not confirm ${input.expectedBaseBranch} still contains the verified base ${verified.slice(0, 7)}: ${detail}. Check GitHub access, then retry delivery.`,
        });
      if (!Schema.is(ghObjectId)(verified)) return yield* unreadable("not a commit id");
      // "ahead" or "identical" means the current base still contains the verified one.
      const status = yield* execute("gh", [
        "api",
        `repos/${owner}/${name}/compare/${verified}...${baseRefOid}`,
        "--hostname",
        host,
        "--jq",
        ".status",
      ]).pipe(
        Effect.mapError((err) => unreadable(err.stderr || err.message)),
        Effect.map(({ stdout }) => stdout.trim()),
      );
      if (status !== "ahead" && status !== "identical") {
        return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
          reason:
            status === "behind" || status === "diverged" ? "merge_blocked" : "readback_failed",
          message:
            status === "behind" || status === "diverged"
              ? `${input.expectedBaseBranch} was rewritten since this build was verified on ${verified.slice(0, 7)}, so it no longer contains the commit this build was made from. Restore ${input.expectedBaseBranch} on GitHub and retry delivery, or start a new request to build this change on the current ${input.expectedBaseBranch}.`
              : `GitHub returned an unknown comparison for ${input.expectedBaseBranch}. Retry delivery.`,
        });
      }
    }
  },
);

/**
 * Production `GitHubPrTransportPort` bridging to `execFile("git", ...)` + `execFile("gh", ...)`.
 * Strictly enforces remote PR creation + `--match-head-commit` provider merge; NEVER local `--no-verify` merge.
 */
export const makeLiveGitHubPrTransport = (
  execute = runExecFile,
): GitHubPrDeliveryService.GitHubPrTransportPort["Service"] =>
  GitHubPrDeliveryService.GitHubPrTransportPort.of({
    pushBranch: Effect.fn("ExecutionRuntime.GitHubPrTransport.pushBranch")(function* (input) {
      const targetError = () =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "push_failed",
          message:
            "The workspace must have exactly one origin push URL matching the bound GitHub repository.",
        });
      const readPushUrls = execute(
        "git",
        ["remote", "get-url", "--push", "--all", "origin"],
        input.workspacePath,
      ).pipe(Effect.mapError(targetError));
      const urls = yield* readPushUrls;
      const defaultHost =
        (yield* Config.String("GH_HOST").pipe(
          Config.withDefault("github.com"),
          Effect.mapError(targetError),
        )) || "github.com";
      if (!GitHubPrDeliveryService.matchesFactoryPushTarget(input.repo, urls.stdout, defaultHost))
        return yield* targetError();
      const changedHead = () =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "eligibility_changed",
          message: "The checkout changed. Verify and approve the current commit before publishing.",
        });
      const checkHead = execute(
        "git",
        ["--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}"],
        input.workspacePath,
      ).pipe(
        Effect.mapError(changedHead),
        Effect.flatMap(({ stdout }) =>
          stdout.trim() === input.headSha ? Effect.void : Effect.fail(changedHead()),
        ),
      );
      yield* checkHead;
      const previous = input.expectedPreviousHeadSha;
      if (previous !== undefined) {
        const invalidRepair = () =>
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "eligibility_changed",
            message: "The correction must build on the recorded pull request commit.",
          });
        if (!Schema.is(ghObjectId)(previous) || !Schema.is(ghObjectId)(input.headSha)) {
          return yield* invalidRepair();
        }
        yield* execute(
          "git",
          ["--no-replace-objects", "merge-base", "--is-ancestor", previous, input.headSha],
          input.workspacePath,
        ).pipe(Effect.mapError(invalidRepair));
      }
      yield* input.beforePush();
      if ((yield* readPushUrls).stdout !== urls.stdout) return yield* targetError();
      yield* checkHead;
      yield* execute(
        "git",
        [
          "push",
          "--set-upstream",
          // An empty lease requires a new ref. Only a reviewed repair may advance an existing one.
          `--force-with-lease=refs/heads/${input.branchName}:${previous ?? ""}`,
          "origin",
          `${input.headSha}:refs/heads/${input.branchName}`,
        ],
        input.workspacePath,
      ).pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "push_failed",
              ...githubProblem(err.stderr || err.message, "push"),
              message: `git push failed for ${input.branchName}: ${err.stderr || err.message}`,
            }),
        ),
      );
      // PR creation accepts a branch name, so confirm its tip before recording create intent.
      // Corrections already read back the original PR and its head after the push.
      if (previous === undefined) {
        const [name, owner, host = defaultHost] = input.repo.split("/").reverse();
        const branch = input.branchName.split("/").map(encodeURIComponent).join("/");
        const unconfirmed = () =>
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message:
              "The published branch does not confirm the verified head. Check the branch before retrying.",
          });
        const confirmHead = execute("gh", [
          "api",
          `repos/${owner}/${name}/git/ref/heads/${branch}`,
          "--hostname",
          host,
        ]).pipe(
          Effect.flatMap(({ stdout }) => decodeJsonUnknown(stdout)),
          Effect.mapError(unconfirmed),
          Effect.flatMap((result) =>
            isGitHubBranchRef(result) &&
            result.ref === `refs/heads/${input.branchName}` &&
            result.object.sha === input.headSha
              ? Effect.void
              : Effect.fail(unconfirmed()),
          ),
        );
        yield* confirmHead;
        return { pushed: true as const, confirmHead };
      }
      return { pushed: true as const };
    }),

    findPullRequests: Effect.fn("ExecutionRuntime.GitHubPrTransport.findPullRequests")(
      function* (input) {
        const res = yield* execute("gh", [
          "pr",
          "list",
          "--repo",
          input.repo,
          "--state",
          "all",
          // Filtering by base would hide a retargeted PR and allow a duplicate.
          "--head",
          input.headBranch,
          "--limit",
          "20",
          "--json",
          ghPrFields,
        ]).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "readback_failed",
                ...githubProblem(err.stderr || err.message, "read"),
                message: `gh pr list failed for ${input.repo} (${input.headBranch}): ${err.stderr || err.message}`,
              }),
          ),
        );

        const json = yield* decodeJsonUnknown(res.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: `Failed parsing gh pr list JSON output: ${String(cause)}`,
              }),
          ),
        );
        if (!Array.isArray(json)) {
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: "GitHub PR lookup did not return a list.",
          });
        }
        const results: Array<GitHubPrDeliveryService.RemotePullRequestView> = [];
        for (const item of json) {
          const pr = readGhPr(item, input);
          if (!pr || !pr.body.includes(input.requestMarker)) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "ambiguous_readback",
              message: "GitHub returned an incomplete or unrelated PR for the Factory branch.",
            });
          }
          if (json.length === 1 && input.expectedMergeBaseSha && pr.state === "merged") {
            const matchesTarget = yield* resolveGhTarget(input.repo);
            if (!matchesTarget(pr) || !isGhPr(item)) {
              return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: "The merged PR does not match the configured repository.",
              });
            }
            const unconfirmed = (error: GitHubPrDeliveryService.GitHubPrTransportError) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: error.reason,
                message: error.message,
                landing: {
                  number: pr.prNumber,
                  url: pr.prUrl,
                  head: pr.headSha,
                  reason: error.reason === "readback_failed" ? "unavailable" : "history",
                },
              });
            if (input.expectedMergeMethod === "squash") {
              const squash = yield* readSquashGhPr(execute, item, {
                requestMarker: input.requestMarker,
                pendingBaseSha: input.expectedMergeBaseSha,
                workspacePath: input.workspacePath,
              }).pipe(Effect.mapError(unconfirmed));
              results.push({ ...pr, mergeMethod: "squash", ...squash });
              continue;
            }
            const history = yield* readLandedGhPr(
              execute,
              item,
              input.requestMarker,
              input.expectedMergeBaseSha,
              "merge",
            ).pipe(Effect.mapError(unconfirmed));
            results.push({
              ...pr,
              mergeMethod: history.mergeMethod,
              landedBaseSha: history.landedBaseSha,
              landedTreeSha: history.landedTreeSha,
            });
          } else {
            results.push(pr);
          }
        }
        return results;
      },
    ),

    createPullRequest: Effect.fn("ExecutionRuntime.GitHubPrTransport.createPullRequest")(
      function* (input) {
        const created = yield* execute("gh", [
          "pr",
          "create",
          "--repo",
          input.repo,
          "--base",
          input.baseBranch,
          "--head",
          input.headBranch,
          "--title",
          input.title,
          "--body",
          input.body,
        ]).pipe(
          Effect.mapError((err) => {
            const detail = err.stderr || err.message;
            // Only explicit authentication/permission failures and known invalid
            // refs prove rejection. In particular, GitHub also uses 403 for throttling.
            const problem = githubProblem(detail, "create");
            const refused =
              problem?.githubIssue.kind === "create" ||
              problem?.githubIssue.kind === "login" ||
              problem?.githubIssue.kind === "tool" ||
              /GraphQL: (?:Base ref must be a branch|Head ref must be a branch|No commits between )/i.test(
                detail,
              );
            const duplicate = /(?:GraphQL: )?A pull request already exists for /i.test(detail);
            return new GitHubPrDeliveryService.GitHubPrTransportError({
              ...problem,
              reason: duplicate ? "already_open" : refused ? "create_failed" : "ambiguous_readback",
              message: `gh pr create failed for ${input.repo}: ${detail}`,
            });
          }),
        );

        const prUrl = created.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
        const matchesTarget = yield* resolveGhTarget(input.repo);
        const prNumber = Number(prUrl.match(/\/pull\/([1-9]\d*)$/)?.[1]);
        if (!matchesTarget({ prNumber, prUrl })) {
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: "gh pr view returned incomplete PR metadata.",
          });
        }
        const viewRes = yield* execute("gh", [
          "pr",
          "view",
          String(prNumber),
          "--repo",
          input.repo,
          "--json",
          ghPrFields,
        ]).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "readback_failed",
                message: `gh pr view failed after create: ${err.stderr || err.message}`,
              }),
          ),
        );

        const parsed = yield* decodeJsonUnknown(viewRes.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: `Failed parsing gh pr view JSON output: ${String(cause)}`,
              }),
          ),
        );
        const pr = readGhPr(parsed, input);
        if (!pr || pr.prNumber !== prNumber || !matchesTarget(pr)) {
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: "gh pr view returned incomplete PR metadata.",
          });
        }
        return pr;
      },
    ),

    checkPullRequest: Effect.fn("ExecutionRuntime.GitHubPrTransport.checkPullRequest")(
      function* (input) {
        const readiness = yield* readReadyGitHubPr(execute, input);
        // A hold on a rewritten base stays until the base contains the verified commit again.
        yield* confirmVerifiedBase(execute, input, readiness.baseRefOid);
      },
    ),

    readMergeActivity: Effect.fn("ExecutionRuntime.GitHubPrTransport.readMergeActivity")(
      function* (input) {
        const defaultHost =
          (yield* Config.String("GH_HOST").pipe(
            Config.withDefault("github.com"),
            Effect.orElseSucceed(() => "github.com"),
          )) || "github.com";
        const [name, owner, host = defaultHost] = input.repo.split("/").reverse();
        const unreadable = new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "readback_failed",
          message: `Could not read whether GitHub is still merging PR #${input.prNumber}.`,
        });
        const reply = yield* execute("gh", [
          "api",
          "graphql",
          "--hostname",
          host,
          "-f",
          `query=${mergeActivityQuery}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `number=${input.prNumber}`,
        ]).pipe(
          Effect.flatMap(({ stdout }) => decodeJsonUnknown(stdout)),
          Effect.mapError(() => unreadable),
        );
        if (!isMergeActivityReadback(reply)) return yield* unreadable;
        const pr = reply.data.repository.pullRequest;
        const matchesTarget = yield* resolveGhTarget(input.repo);
        const active = (detail: string) => ({ status: "active" as const, detail });
        if (
          !matchesTarget({ prNumber: input.prNumber, prUrl: pr.url }) ||
          pr.headRefOid !== input.expectedHeadSha ||
          pr.headRefName !== input.expectedHeadBranch ||
          pr.baseRefName !== input.expectedBaseBranch ||
          !pr.body.includes(input.requestMarker)
        )
          return active(`PR #${input.prNumber} no longer matches the recorded branch and head.`);
        if (pr.state !== "OPEN" || pr.mergeCommit)
          return active(
            `PR #${input.prNumber} is ${pr.state === "OPEN" ? "merged" : pr.state.toLowerCase()}.`,
          );
        if (pr.mergeQueueEntry) return active(`PR #${input.prNumber} is in the merge queue.`);
        if (pr.autoMergeRequest)
          return active(`PR #${input.prNumber} is set to merge automatically.`);
        return { status: "idle" as const };
      },
    ),

    readReviewRequirement: Effect.fn("ExecutionRuntime.GitHubPrTransport.readReviewRequirement")(
      function* (input) {
        const defaultHost =
          (yield* Config.String("GH_HOST").pipe(
            Config.withDefault("github.com"),
            Effect.orElseSucceed(() => "github.com"),
          )) || "github.com";
        const [name, owner, host = defaultHost] = input.repo.split("/").reverse();
        const branch = encodeURIComponent(input.baseBranch);
        // GitHub hides protection from callers without admin access behind a bare 404,
        // so only its named "not protected" answers mean the rule is absent.
        const read = (path: string) =>
          execute("gh", ["api", `repos/${owner}/${name}/${path}`, "--hostname", host]).pipe(
            Effect.flatMap(({ stdout }) => decodeJsonUnknown(stdout)),
            Effect.map((body) => ({ body })),
            Effect.catch((error) =>
              Effect.succeed(
                "stderr" in error &&
                  /\b(Branch not protected|Required pull request reviews not enabled) \(HTTP 404\)/.test(
                    error.stderr,
                  )
                  ? ("missing" as const)
                  : ("unreadable" as const),
              ),
            ),
          );
        const classic = yield* read(`branches/${branch}/protection/required_pull_request_reviews`);
        const rules = yield* read(`rules/branches/${branch}`);
        const unreadable = { status: "unreadable" } as const;
        if (classic === "unreadable" || rules === "unreadable") return unreadable;
        const count = (value: unknown) =>
          value && typeof value === "object" && "required_approving_review_count" in value
            ? value.required_approving_review_count
            : undefined;
        const counts: unknown[] = [];
        if (classic !== "missing") counts.push(count(classic.body));
        if (rules !== "missing") {
          if (!Array.isArray(rules.body)) return unreadable;
          for (const rule of rules.body) {
            if (rule && typeof rule === "object" && "type" in rule && rule.type === "pull_request")
              counts.push(count("parameters" in rule ? rule.parameters : undefined));
          }
        }
        const approvals = counts.filter(
          (value): value is number => Number.isSafeInteger(value) && (value as number) >= 0,
        );
        if (approvals.length !== counts.length) return unreadable;
        return approvals.length
          ? ({ status: "known", approvals: Math.max(...approvals) } as const)
          : ({ status: "unprotected" } as const);
      },
    ),

    mergePullRequest: Effect.fn("ExecutionRuntime.GitHubPrTransport.mergePullRequest")(
      function* (input) {
        const readiness = yield* readReadyGitHubPr(execute, input);
        yield* confirmVerifiedBase(execute, input, readiness.baseRefOid);
        const methodFlag =
          input.mergeMethod === "squash"
            ? "--squash"
            : input.mergeMethod === "rebase"
              ? "--rebase"
              : "--merge";
        const args = [
          "pr",
          "merge",
          String(input.prNumber),
          "--repo",
          input.repo,
          methodFlag,
          "--match-head-commit",
          input.expectedHeadSha,
        ];
        if (input.commitTitle !== undefined && input.commitTitle.trim().length > 0) {
          args.push("--subject", input.commitTitle);
        }
        if (input.commitMessage !== undefined && input.commitMessage.trim().length > 0) {
          args.push("--body", input.commitMessage);
        }

        if (input.beforeMerge)
          yield* input.beforeMerge(readiness.baseRefOid, readiness.confirmReady);
        yield* execute("gh", args).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "merge_failed",
                message: `gh pr merge #${input.prNumber} failed: ${err.stderr || err.message}`,
              }),
          ),
        );

        return yield* readLandedGhPr(
          execute,
          readiness,
          input.requestMarker,
          readiness.baseRefOid,
          input.mergeMethod,
        );
      },
    ),
  });
