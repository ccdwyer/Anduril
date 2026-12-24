// oxlint-disable effecttsgo/node-builtin-import -- Checks out the head being verified with real git and digests it.
import { resolveGit, toolLookup, fetchEnvironment } from "./TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  CriterionId,
  type CriterionPlatform,
  type CriterionSpec,
  Sha256Hex,
} from "@t3tools/contracts/factoryEvidence";
import {
  FactoryVerifyHeadPlatform,
  type FactoryVerifyHeadRefKind,
  type FactoryVerifyHeadRun,
} from "@t3tools/contracts/factoryExecution";
import { LOCAL_COORDINATOR_WORKER_ID } from "@t3tools/contracts/factoryFleet";
import { parsePersonLook, parseWebExpectation } from "@t3tools/contracts/factoryIdeation";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { SourceControlProviderRegistry } from "../../sourceControl/SourceControlProviderRegistry.ts";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { ensureLocalCoordinator } from "../execution/LocalCoordinatorWorker.ts";
import { resolveServerProjectWorkspaceBinding } from "../execution/ProjectWorkspaceBinding.ts";
import { readBaselineFindings, runGit } from "../execution/WorktreeSessionCoordinator.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import {
  parseButtonAction,
  parseVisibleAssertion,
} from "../plugins/verifiers/VerifierAssertions.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";

/**
 * "Verify this head": a candidate whose head a person or agent chose instead of a builder turn.
 * It is recorded as an ordinary candidate manifest, so the candidate job loop verifies it with the
 * same checkout, lease, runners, verdict checks and coverage rules. `factory_verify_head_runs`
 * records the origin, so nothing mistakes it for a builder's candidate.
 */

export class VerifyHeadError extends Schema.TaggedError<VerifyHeadError>()("VerifyHeadError", {
  reason: Schema.Literals(["invalid_input", "not_found", "conflict", "unavailable", "store"]),
  message: Schema.String,
}) {}

const fail = (reason: VerifyHeadError["reason"], message: string) =>
  Effect.fail(new VerifyHeadError({ reason, message }));

const PLATFORM_NAMES: Record<CriterionPlatform, string> = {
  web: "web",
  ios: "iOS",
  android: "Android",
};
const PLATFORM_TAG = /^\[(web|ios|android)\]\s*/i;
const LIST_MARKER = /^(?:[-*•]|\d+[.)])\s+/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const PULL_REQUEST_REF = /^(?:pr:|#)(\d+)$/i;
const MAX_CRITERIA = 50;
const MAX_CRITERION_LENGTH = 1000;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const VERIFY_HEAD_STEP_ID = "verify-head";
const VERIFY_HEAD_REVISION = FactoryIntentRevision.make(1);
const FINAL_STATUSES = new Set(["verified", "failed", "blocked", "superseded"]);

export interface ParsedCriterion {
  readonly text: string;
  readonly platform: CriterionPlatform | null;
}

/**
 * One criterion per line, in the verifiers' assertion grammar. A list marker is dropped, `#`
 * starts a comment, and a leading `[ios]`, `[android]` or `[web]` limits a line to one platform.
 */
export const parseCriteriaText = (text: string) => {
  const criteria: Array<ParsedCriterion> = [];
  const warnings: Array<string> = [];
  let needsPerson = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    line = line.replace(LIST_MARKER, "");
    const tag = PLATFORM_TAG.exec(line);
    const platform = tag ? (tag[1]!.toLowerCase() as CriterionPlatform) : null;
    if (tag) line = line.slice(tag[0].length).trim();
    if (line === "") continue;
    if (parsePersonLook(line) !== null) needsPerson = true;
    criteria.push({ text: line.slice(0, MAX_CRITERION_LENGTH), platform });
    if (
      parseVisibleAssertion(line) === null &&
      parseButtonAction(line) === null &&
      !(platform !== "ios" && platform !== "android" && parseWebExpectation(line))
    )
      warnings.push(
        `"${line}" is not in the supported grammar, so the verifiers will report it as blocked. Write it as 'The screen shows "…"' or 'After tapping "…", the page shows "…"'.`,
      );
  }
  return { criteria, warnings, needsPerson };
};

interface GitResult {
  readonly stdout: string;
  readonly code: number;
}

/** A fetch needs the user's own git setup (remotes, credentials), unlike local reads. */
const fetchGit = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<GitResult, VerifyHeadError> =>
  toolLookup(() => ({ gitPath: resolveGit([cwd]), env: fetchEnvironment(cwd) })).pipe(
    Effect.mapError((message) => new VerifyHeadError({ reason: "unavailable", message })),
    Effect.flatMap(({ gitPath, env }) =>
      Effect.callback<GitResult>((resume) => {
        const child = NodeChildProcess.execFile(
          gitPath,
          ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
          {
            cwd,
            env,
            timeout: 120_000,
            encoding: "utf8",
          },
          (error, stdout) =>
            resume(
              Effect.succeed({ stdout, code: error === null ? 0 : (error.code as number) || 1 }),
            ),
        );
        return Effect.sync(() => child.kill());
      }),
    ),
  );

const gitLine = (cwd: string, args: ReadonlyArray<string>) =>
  runGit(cwd, args).pipe(
    Effect.map((result) => (result.code === 0 ? result.stdout.trim() : null)),
    Effect.orElseSucceed(() => null),
  );

const commitOf = (cwd: string, revision: string) =>
  gitLine(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`]);

interface ResolvedHead {
  readonly headSha: string;
  readonly refKind: FactoryVerifyHeadRefKind;
  readonly branchName: string;
  /** What the change is measured against, for changed paths; null means its first parent. */
  readonly baseRevision: string | null;
  readonly pullRequestUrl: string | null;
}

const primaryRemote = Effect.fn("VerifyHead.primaryRemote")(function* (repoPath: string) {
  const remotes = (yield* gitLine(repoPath, ["remote"]))?.split("\n").filter(Boolean) ?? [];
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
});

/** The commit must be in the repository's object store before a worktree can check it out. */
const ensureCommit = Effect.fn("VerifyHead.ensureCommit")(function* (
  repoPath: string,
  sha: string,
  fallbackRefs: ReadonlyArray<string>,
) {
  if ((yield* commitOf(repoPath, sha)) === sha) return true;
  const remote = yield* primaryRemote(repoPath);
  if (remote === null) return false;
  for (const ref of [sha, ...fallbackRefs]) {
    yield* fetchGit(repoPath, ["fetch", "--quiet", "--no-tags", "--", remote, ref]);
    if ((yield* commitOf(repoPath, sha)) === sha) return true;
  }
  return false;
});

const resolvePullRequest = Effect.fn("VerifyHead.resolvePullRequest")(function* (
  repoPath: string,
  number: string,
) {
  const registry = yield* Effect.serviceOption(SourceControlProviderRegistry);
  if (Option.isNone(registry))
    return yield* fail("unavailable", "Pull requests cannot be read on this server.");
  const changeRequest = yield* registry.value.resolveHandle({ cwd: repoPath }).pipe(
    Effect.flatMap(({ provider, context }) =>
      provider.getChangeRequest({
        cwd: repoPath,
        ...(context ? { context } : {}),
        reference: number,
      }),
    ),
    Effect.mapError(
      (error) =>
        new VerifyHeadError({
          reason: "not_found",
          message: `Pull request #${number} could not be read from the repository's host: ${error.message}`,
        }),
    ),
  );
  const headSha = changeRequest.headSha?.toLowerCase();
  if (!headSha || !FULL_SHA.test(headSha))
    return yield* fail(
      "unavailable",
      `The repository's host did not report the commit pull request #${number} ends on, so it cannot be verified.`,
    );
  const fetched = yield* ensureCommit(repoPath, headSha, [
    `refs/pull/${number}/head`,
    `refs/merge-requests/${number}/head`,
    changeRequest.headRefName,
  ]);
  if (!fetched)
    return yield* fail(
      "not_found",
      `Commit ${headSha.slice(0, 12)} of pull request #${number} could not be fetched into the project's repository.`,
    );
  const remote = yield* primaryRemote(repoPath);
  return {
    headSha,
    refKind: "pull_request",
    branchName: changeRequest.headRefName,
    baseRevision: remote ? `${remote}/${changeRequest.baseRefName}` : changeRequest.baseRefName,
    pullRequestUrl: changeRequest.url,
  } satisfies ResolvedHead;
});

/** A commit id, a branch (local, then the primary remote's), or `pr:N`. */
const resolveHead = Effect.fn("VerifyHead.resolveHead")(function* (
  repoPath: string,
  ref: string,
  baseBranch: string | undefined,
) {
  const trimmed = ref.trim();
  if (
    trimmed === "" ||
    trimmed.startsWith("-") ||
    /[\s\0~^:?*[\\]/.test(trimmed.replace(/^pr:/i, ""))
  )
    return yield* fail("invalid_input", `"${ref}" is not a commit, branch or pr:N reference.`);
  yield* toolLookup(() => resolveGit([repoPath])).pipe(
    Effect.mapError((message) => new VerifyHeadError({ reason: "unavailable", message })),
  );
  const pr = PULL_REQUEST_REF.exec(trimmed);
  if (pr) return yield* resolvePullRequest(repoPath, pr[1]!);
  const base = baseBranch ?? null;
  const lower = trimmed.toLowerCase();
  if (FULL_SHA.test(lower)) {
    if (!(yield* ensureCommit(repoPath, lower, [])))
      return yield* fail(
        "not_found",
        `Commit ${lower.slice(0, 12)} is not in the project's repository.`,
      );
    return {
      headSha: lower,
      refKind: "commit",
      branchName: `verify-head/${lower.slice(0, 12)}`,
      baseRevision: base,
      pullRequestUrl: null,
    } satisfies ResolvedHead;
  }
  const remote = yield* primaryRemote(repoPath);
  let headSha = yield* commitOf(repoPath, `refs/heads/${trimmed}`);
  if (headSha === null && remote !== null) {
    yield* fetchGit(repoPath, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      remote,
      `+refs/heads/${trimmed}:refs/remotes/${remote}/${trimmed}`,
    ]);
    headSha = yield* commitOf(repoPath, `refs/remotes/${remote}/${trimmed}`);
  }
  if (headSha === null && /^[0-9a-f]{7,39}$/.test(lower))
    headSha = yield* commitOf(repoPath, lower);
  if (headSha === null)
    return yield* fail(
      "not_found",
      `"${trimmed}" is not a branch or commit in the project's repository.`,
    );
  return {
    headSha,
    refKind: FULL_SHA.test(headSha) && headSha.startsWith(lower) ? "commit" : "branch",
    branchName: trimmed,
    baseRevision: base,
    pullRequestUrl: null,
  } satisfies ResolvedHead;
});

/** The merge base with the base branch; for a head already on it, the head's first parent. */
const resolveBase = Effect.fn("VerifyHead.resolveBase")(function* (
  repoPath: string,
  head: ResolvedHead,
) {
  if (head.baseRevision !== null) {
    const base =
      (yield* commitOf(repoPath, head.baseRevision)) ??
      (yield* commitOf(repoPath, `refs/remotes/origin/${head.baseRevision}`));
    const mergeBase = base ? yield* gitLine(repoPath, ["merge-base", base, head.headSha]) : null;
    if (mergeBase && mergeBase !== head.headSha) return mergeBase;
  }
  return (yield* commitOf(repoPath, `${head.headSha}^1`)) ?? EMPTY_TREE;
});

const changedPathsBetween = Effect.fn("VerifyHead.changedPaths")(function* (
  repoPath: string,
  baseSha: string,
  headSha: string,
) {
  const result = yield* runGit(repoPath, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    baseSha,
    headSha,
    "--",
  ]).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "", code: 1 })));
  if (result.code !== 0)
    return yield* fail("unavailable", "The files this head changes could not be listed.");
  return result.stdout
    .split("\0")
    .filter((path) => path.length > 0)
    .toSorted();
});

/** Platforms with an enabled verifier, as the pipeline infers them from each binding. */
const enabledVerifierPlatforms = Effect.fn("VerifyHead.enabledVerifierPlatforms")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const rows = yield* sql<{ plugin_name: string; config_json: string }>`
    SELECT b.plugin_name, b.config_json FROM factory_plugin_project_bindings b
    JOIN factory_plugins p ON p.name = b.plugin_name
    WHERE b.project_id = ${projectId} AND b.enabled = 1 AND p.kind = 'verifier'
  `.pipe(Effect.orElseSucceed(() => []));
  const platforms = new Set<CriterionPlatform>();
  for (const row of rows) {
    const configured = Option.getOrUndefined(decodeBindingConfig(row.config_json))?.platform;
    platforms.add(
      configured === "web" || configured === "ios" || configured === "android"
        ? configured
        : row.plugin_name.includes("ios")
          ? "ios"
          : row.plugin_name.includes("android")
            ? "android"
            : "web",
    );
  }
  return platforms;
});

const decodeBindingConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ platform: Schema.optional(Schema.Unknown) })),
);
const PlatformsJson = Schema.fromJsonString(Schema.Array(FactoryVerifyHeadPlatform));
const encodePlatforms = Schema.encodeSync(PlatformsJson);
const decodePlatforms = Schema.decodeUnknownOption(PlatformsJson);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

interface VerifyHeadRow {
  readonly candidate_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly run_id: string;
  readonly ref: string;
  readonly ref_kind: FactoryVerifyHeadRefKind;
  readonly head_sha: string;
  readonly base_sha: string;
  readonly pull_request_url: string | null;
  readonly platforms_json: string;
  readonly requested_by: string;
  readonly requested_via: string;
  readonly command_id: string;
  readonly workspace_path: string;
  readonly repo_path: string;
  readonly workspace_removed_at_ms: number | null;
  readonly created_at_ms: number;
}

export interface StartVerifyHeadInput {
  readonly projectId: string;
  readonly ref: string;
  readonly criteria: string;
  readonly platforms?: ReadonlyArray<FactoryVerifyHeadPlatform> | undefined;
  readonly commandId: string;
  /** A project principal's actor id, or the MCP caller that asked. */
  readonly requestedBy: string;
  readonly requestedVia: "rpc" | "mcp";
}

const selectRun = (sql: SqlClient.SqlClient, where: "candidate" | "command", value: string) =>
  (where === "candidate"
    ? sql<VerifyHeadRow>`SELECT * FROM factory_verify_head_runs WHERE candidate_id = ${value}`
    : sql<VerifyHeadRow>`SELECT * FROM factory_verify_head_runs WHERE command_id = ${value}`
  ).pipe(
    Effect.map((rows) => rows[0]),
    Effect.mapError((error) => new VerifyHeadError({ reason: "store", message: error.message })),
  );

const removeWorkspace = (repoPath: string, workspacePath: string) =>
  runGit(repoPath, ["worktree", "remove", "--force", "--", workspacePath]).pipe(
    Effect.andThen(
      Effect.sync(() => NodeFS.rmSync(workspacePath, { recursive: true, force: true })),
    ),
    Effect.ignore,
  );

/** The checkout is only read while the job runs; a finished run frees it. */
const releaseWorkspace = Effect.fn("VerifyHead.releaseWorkspace")(function* (
  sql: SqlClient.SqlClient,
  row: VerifyHeadRow,
  status: string,
) {
  if (row.workspace_removed_at_ms !== null || !FINAL_STATUSES.has(status)) return;
  yield* removeWorkspace(row.repo_path, row.workspace_path);
  yield* sql`UPDATE factory_verify_head_runs SET workspace_removed_at_ms = ${yield* Clock.currentTimeMillis}
    WHERE candidate_id = ${row.candidate_id} AND workspace_removed_at_ms IS NULL`.pipe(
    Effect.ignore,
  );
});

/**
 * Starts verification of an existing head. The candidate it records is verified by the candidate
 * job loop like any builder's; the returned id is that candidate's.
 */
export const startVerifyHead = Effect.fn("VerifyHead.startVerifyHead")(function* (
  input: StartVerifyHeadInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* ExecutionLedgerStore;
  const coordinator = yield* FactoryCoordinator;
  const verdicts = yield* VerdictPort;
  const roles = yield* ProjectRolePort;
  const workers = yield* WorkerRegistryPort;
  const projectId = input.projectId.trim();
  const commandId = input.commandId.trim();
  if (projectId === "" || commandId === "")
    return yield* fail("invalid_input", "A project and a command id are required.");

  const replay = yield* selectRun(sql, "command", commandId);
  if (replay) {
    if (replay.project_id !== projectId || replay.ref !== input.ref.trim())
      return yield* fail("conflict", "This command id was already used to verify another head.");
    return yield* readVerifyHead(replay.candidate_id);
  }

  const parsed = parseCriteriaText(input.criteria);
  if (parsed.criteria.length === 0)
    return yield* fail("invalid_input", "Write at least one acceptance criterion, one per line.");
  if (parsed.needsPerson)
    return yield* fail(
      "invalid_input",
      "Nobody looks at a build that is verified this way. Write criteria the verifiers can check, or build this as a request and look at it before you approve it.",
    );
  if (parsed.criteria.length > MAX_CRITERIA)
    return yield* fail("invalid_input", `Verify at most ${MAX_CRITERIA} criteria at once.`);

  const binding = yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql));
  if (!binding?.repoPath)
    return yield* fail(
      "not_found",
      "This project has no repository to check out. Set its repository in the Board first.",
    );
  if (binding.requiresConfirmation)
    return yield* fail(
      "invalid_input",
      "Confirm the project's repository in the Board before verifying a head.",
    );
  const repoPath = binding.repoPath;

  const enabled = yield* enabledVerifierPlatforms(sql, projectId);
  const tagged = new Set(parsed.criteria.flatMap((c) => (c.platform ? [c.platform] : [])));
  const platforms: ReadonlyArray<CriterionPlatform> = input.platforms?.length
    ? [...new Set(input.platforms)]
    : tagged.size > 0
      ? [...tagged]
      : [...enabled];
  if (platforms.length === 0)
    return yield* fail(
      "invalid_input",
      [
        "No verifier is turned on for this project. To set one up from a terminal:",
        `1. \`${APP_CLI_NAME} factory verifier add --project ${projectId} --preset <file>\`, with a web, iOS or Android preset (examples in docs/factory/b2/presets).`,
        `2. For iOS or Android, \`${APP_CLI_NAME} factory devices provision --platform <ios|android> --project ${projectId} --update-preset\` creates a device and puts it in that preset.`,
        "3. Run verify again.",
        "Or turn a verifier on in the Board's Project setup.",
      ].join("\n"),
    );
  const off = platforms.filter((platform) => !enabled.has(platform));
  if (off.length > 0)
    return yield* fail(
      "invalid_input",
      `${off.map((platform) => PLATFORM_NAMES[platform]).join(" and ")} verification is not turned on for this project.`,
    );
  const specs = parsed.criteria.flatMap((criterion) =>
    criterion.platform === null
      ? platforms.map((platform) => ({ text: criterion.text, platform }))
      : platforms.includes(criterion.platform)
        ? [{ text: criterion.text, platform: criterion.platform }]
        : [],
  );
  if (specs.length === 0)
    return yield* fail("invalid_input", "No criterion is for the platforms chosen.");

  const head = yield* resolveHead(repoPath, input.ref, binding.baseBranch);
  const baseSha = yield* resolveBase(repoPath, head);
  const changedPaths = yield* changedPathsBetween(repoPath, baseSha, head.headSha);
  const baselineFindings = yield* readBaselineFindings(
    repoPath,
    baseSha,
    head.headSha,
    changedPaths,
  );

  const worker = yield* ensureLocalCoordinator(workers).pipe(
    Effect.mapError(
      (error) => new VerifyHeadError({ reason: "unavailable", message: error.message }),
    ),
  );
  if (worker === undefined)
    return yield* fail("unavailable", "This server's own worker could not be enrolled.");

  const id = NodeCrypto.randomUUID();
  const config = yield* Effect.serviceOption(ServerConfig);
  const worktreeRoot =
    binding.worktreeRoot ??
    Option.getOrUndefined(Option.map(config, (c) => NodePath.join(c.worktreesDir, "factory")));
  if (worktreeRoot === undefined)
    return yield* fail("unavailable", "No folder is set for Factory checkouts on this server.");
  const workspacePath = NodePath.join(worktreeRoot, "verify-head", id);
  yield* Effect.sync(() => NodeFS.mkdirSync(NodePath.dirname(workspacePath), { recursive: true }));
  const added = yield* runGit(repoPath, [
    "worktree",
    "add",
    "--detach",
    "--",
    workspacePath,
    head.headSha,
  ]).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "", code: 1 })));
  if (added.code !== 0 || (yield* gitLine(workspacePath, ["rev-parse", "HEAD"])) !== head.headSha)
    return yield* fail(
      "unavailable",
      `Commit ${head.headSha.slice(0, 12)} could not be checked out for verification.`,
    );

  const requestId = FactoryRequestId.make(`verify-head:${id}`);
  const runId = FactoryRunId.make(`verify-head:${id}`);
  const candidateId = `cand:verify-head:${id}`;
  const now = yield* Clock.currentTimeMillis;
  const buildDigest = sha256(
    encodeJson({ origin: "verify_head", baseSha, headSha: head.headSha, changedPaths }),
  );
  const criteria: ReadonlyArray<CriterionSpec> = specs.map((spec, index) => ({
    criterionId: CriterionId.make(`${requestId}:${spec.platform}:${index + 1}`),
    requestId,
    intentRevision: VERIFY_HEAD_REVISION,
    platform: spec.platform,
    title: TrimmedNonEmptyString.make(spec.text.slice(0, 120)),
    expectationText: TrimmedNonEmptyString.make(spec.text),
    textSha256: Sha256Hex.make(sha256(spec.text)),
    scopeStepIds: [FactoryStepId.make(VERIFY_HEAD_STEP_ID)],
    createdAtMs: NonNegativeInt.make(now),
  }));

  // The manifest insert enqueues the job, so everything it reads is written before it.
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* roles.bindRequestProject(requestId, ProjectId.make(projectId));
        yield* coordinator.advanceIntentRevision({
          requestId,
          expected: FactoryIntentRevision.make(0),
          commandId,
        });
        yield* verdicts.freezeCriteria({
          requestId,
          intentRevision: VERIFY_HEAD_REVISION,
          criteria,
        });
        const correlation = yield* ledger.createCorrelation({
          correlationId: `corr:verify-head:${id}`,
          projectId,
          requestId,
          intentRevision: VERIFY_HEAD_REVISION,
          status: "verify_head",
          repoPath,
          worktreeRoot,
          workspacePath,
          baseSha,
          ...(binding.repo ? { repo: binding.repo } : {}),
          ...(binding.baseBranch ? { baseBranch: binding.baseBranch } : {}),
        });
        yield* sql`
          INSERT INTO factory_verify_head_runs (
            candidate_id, project_id, request_id, run_id, ref, ref_kind, head_sha, base_sha,
            pull_request_url, platforms_json, requested_by, requested_via, command_id,
            workspace_path, repo_path, created_at_ms
          ) VALUES (
            ${candidateId}, ${projectId}, ${requestId}, ${runId}, ${input.ref.trim()}, ${head.refKind},
            ${head.headSha}, ${baseSha}, ${head.pullRequestUrl}, ${encodePlatforms(platforms)},
            ${input.requestedBy}, ${input.requestedVia}, ${commandId}, ${workspacePath},
            ${repoPath}, ${now}
          )
        `;
        yield* ledger.recordCandidateManifest({
          candidateId,
          correlationId: correlation.correlationId,
          projectId,
          requestId,
          runId,
          stepId: VERIFY_HEAD_STEP_ID,
          attemptId: `verify-head:${id}`,
          workerId: LOCAL_COORDINATOR_WORKER_ID,
          leaseId: `verify-head:${id}`,
          leaseFence: 0,
          baseSha,
          headSha: head.headSha,
          branchName: head.branchName,
          workspacePath,
          buildId: `build:${head.headSha.slice(0, 12)}:${buildDigest.slice(0, 12)}`,
          buildDigest,
          changedPaths,
          baselineFindings,
          status: "committed",
        });
      }),
    )
    .pipe(
      Effect.tapError(() => removeWorkspace(repoPath, workspacePath)),
      Effect.mapError((error) => new VerifyHeadError({ reason: "store", message: error.message })),
    );
  const started = yield* readVerifyHead(candidateId);
  return { ...started, warnings: parsed.warnings };
});

/** The run's origin, job state and current verdicts; a finished run's checkout is removed. */
export const readVerifyHead = Effect.fn("VerifyHead.readVerifyHead")(function* (
  verificationId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* ExecutionLedgerStore;
  const verdicts = yield* VerdictPort;
  const row = yield* selectRun(sql, "candidate", verificationId);
  if (!row) return yield* fail("not_found", "No verification of a head has that id.");
  const job = yield* ledger
    .getCandidateVerification(row.candidate_id)
    .pipe(
      Effect.mapError((error) => new VerifyHeadError({ reason: "store", message: error.message })),
    );
  const manifest = Option.getOrUndefined(
    yield* ledger
      .getCandidateManifestById(row.candidate_id)
      .pipe(Effect.orElseSucceed(() => Option.none())),
  );
  const status = job?.status ?? "pending";
  yield* releaseWorkspace(sql, row, status);
  const report = yield* verdicts
    .evaluateRun({
      requestId: FactoryRequestId.make(row.request_id),
      runId: FactoryRunId.make(row.run_id),
      expectedIntentRevision: VERIFY_HEAD_REVISION,
      expectedHeadRevision: row.head_sha,
      ...(manifest ? { expectedBuildId: manifest.buildId } : {}),
    })
    .pipe(Effect.orElseSucceed(() => null));
  return {
    verificationId: row.candidate_id,
    origin: "verify_head",
    projectId: ProjectId.make(row.project_id),
    requestId: FactoryRequestId.make(row.request_id),
    runId: FactoryRunId.make(row.run_id),
    ref: row.ref,
    refKind: row.ref_kind,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    pullRequestUrl: row.pull_request_url,
    platforms: Option.getOrElse(decodePlatforms(row.platforms_json), () => []),
    requestedBy: row.requested_by,
    requestedVia: row.requested_via === "mcp" ? "mcp" : "rpc",
    createdAtMs: row.created_at_ms,
    status: status as FactoryVerifyHeadRun["status"],
    detail: job?.detail ?? null,
    criteria:
      report?.criteria ??
      (yield* verdicts
        .listCriteria(FactoryRequestId.make(row.request_id))
        .pipe(Effect.orElseSucceed(() => []))),
    verdicts: report?.verdicts ?? [],
    acceptance: report?.acceptance ?? null,
    warnings: [] as Array<string>,
  } satisfies FactoryVerifyHeadRun;
});
