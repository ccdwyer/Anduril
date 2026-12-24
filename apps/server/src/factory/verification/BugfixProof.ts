// oxlint-disable effecttsgo/node-builtin-import -- Runs the change's tests in throwaway git checkouts of the base and head commits.
import { resolveGit, gitEnvironment, toolLookup } from "./TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  type FactoryBugfixProofUnprovenReason,
  FactoryBugfixProofView,
} from "@t3tools/contracts/factoryExecution";
import type { FactoryBugTicketReason } from "@t3tools/contracts/factoryIntake";
import { PresetTestCommand } from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  isolationFailure,
  ensureCandidateDirectory,
  isolationAvailable,
  isolationProblem,
  isolationName,
  runIsolated,
} from "./CandidateIsolation.ts";
import type { CandidateManifestRecord } from "../execution/ExecutionLedgerStore.ts";
import {
  type BugfixVerdict,
  describeBugfixVerdict,
  judgeBase,
  judgeBugfixProof,
  parseJUnitReport,
  parseNameStatus,
  selectProofFiles,
  type TestCaseResult,
  type TestRunResult,
} from "./BugfixProofJudge.ts";

/**
 * Proof that a bug ticket's fix fixes the bug: the tests the change adds or edits, with their
 * test-only support files, run on a clean checkout of the base commit and must fail an assertion
 * there, then run on a clean checkout of the head commit and pass. Anything short of that is
 * "unproven" or "disproven", and CandidateVerification hands both to a person.
 */

// Error trackers report crashes and errors, so what they open is a bug by definition.
const BUG_SOURCES = ["bugsnag", "sentry"];
const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_TAIL_CHARS = 2_000;

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export class BugfixProofError extends Schema.TaggedError<BugfixProofError>()("BugfixProofError", {
  message: Schema.String,
}) {}

const storeError = (message: string) => () => new BugfixProofError({ message });

const decodePresetFields = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      tests: Schema.optional(PresetTestCommand),
      errorTrackerBugs: Schema.optional(Schema.Boolean),
    }),
  ),
);

/** The bug-proof fields of the project's enabled verifier presets. */
const enabledPresetFields = Effect.fn("BugfixProof.enabledPresetFields")(function* (
  projectId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table'
      AND name = 'factory_plugin_project_bindings'`;
  if (!installed) return [];
  const bindings = yield* sql<{ configJson: string }>`
      SELECT b.config_json AS configJson
      FROM factory_plugin_project_bindings b JOIN factory_plugins p ON p.name = b.plugin_name
      WHERE b.project_id = ${projectId} AND p.kind = 'verifier'
        AND b.enabled = 1 AND b.requires_review = 0`;
  return bindings.flatMap(({ configJson }) => Option.toArray(decodePresetFields(configJson)));
});

/**
 * An owner's marker wins over the automatic sources. Those stick: a GitHub issue that ever carried
 * the bug label stays a bug, since anyone who can triage the repository can remove a label.
 */
export const bugTicketReason = (input: {
  readonly kinds: ReadonlyArray<string | null | undefined>;
  readonly sources: ReadonlyArray<string>;
  readonly githubLabel: boolean;
  readonly errorTrackerBugs: boolean;
}): FactoryBugTicketReason | null => {
  // Two owners disagreeing on one request's items: the proof stays required.
  if (input.kinds.includes("bug")) return "marked";
  if (input.kinds.includes("not_bug")) return "not_bug";
  if (input.githubLabel) return "github_label";
  if (input.errorTrackerBugs && input.sources.some((source) => BUG_SOURCES.includes(source)))
    return "error_tracker";
  return null;
};

/**
 * What the automatic rules need for a project's requests: which of them came from a GitHub issue
 * that ever carried the bug label, and whether error-tracker items count.
 */
export const readBugTicketSignals = Effect.fn("BugfixProof.readBugTicketSignals")(
  function* (projectId: string, requestIds: ReadonlyArray<string>) {
    const sql = yield* SqlClient.SqlClient;
    const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table'
      AND name = 'factory_source_threads'`;
    const labelled =
      installed && requestIds.length > 0
        ? yield* sql<{ requestId: string }>`SELECT DISTINCT t.source_request_id AS requestId
            FROM factory_source_threads t
            JOIN factory_source_events e
              ON e.project_id = t.project_id AND e.thread_key = t.thread_key
            WHERE t.project_id = ${projectId} AND t.source = 'github_issues'
              AND t.source_request_id IN ${sql.in([...requestIds])}
              AND json_extract(e.snapshot_json, '$.bug') = 1`
        : [];
    const presets = yield* enabledPresetFields(projectId);
    return {
      labelledRequestIds: new Set(labelled.map((row) => row.requestId)),
      errorTrackerBugs: !presets.some((preset) => preset.errorTrackerBugs === false),
    };
  },
  Effect.mapError(storeError("Could not read whether the request is a bug ticket.")),
);

const isBugRequest = Effect.fn("BugfixProof.isBugRequest")(
  function* (projectId: string, requestId: string) {
    const sql = yield* SqlClient.SqlClient;
    const [installed] = yield* sql`SELECT 1 FROM pragma_table_info('factory_work_items')
      WHERE name = 'ticket_kind'`;
    const rows = installed
      ? yield* sql<{ kind: string | null; source: string }>`SELECT ticket_kind AS kind, source
          FROM factory_work_items WHERE project_id = ${projectId} AND request_id = ${requestId}`
      : [];
    const signals = yield* readBugTicketSignals(projectId, [requestId]);
    const reason = bugTicketReason({
      kinds: rows.map((row) => row.kind),
      sources: rows.map((row) => row.source),
      githubLabel: signals.labelledRequestIds.has(requestId),
      errorTrackerBugs: signals.errorTrackerBugs,
    });
    return reason !== null && reason !== "not_bug";
  },
  Effect.mapError(storeError("Could not read whether the request is a bug ticket.")),
);

const encodeTestCommand = Schema.encodeEffect(Schema.fromJsonString(PresetTestCommand));

export type ProjectTestCommand =
  | { readonly kind: "found"; readonly tests: PresetTestCommand }
  | { readonly kind: "unproven"; readonly reason: FactoryBugfixProofUnprovenReason };

/** The tests command of the project's enabled verifier presets; they must agree if several set one. */
export const readProjectTestCommand = Effect.fn("BugfixProof.readProjectTestCommand")(
  function* (projectId: string) {
    const found = new Map<string, PresetTestCommand>();
    for (const { tests } of yield* enabledPresetFields(projectId))
      if (tests) found.set(yield* encodeTestCommand(tests), tests);
    const [only, ...others] = found.values();
    if (!only) return { kind: "unproven", reason: "no_test_command" } as ProjectTestCommand;
    if (others.length > 0)
      return { kind: "unproven", reason: "conflicting_test_commands" } as ProjectTestCommand;
    return { kind: "found", tests: only } as ProjectTestCommand;
  },
  Effect.mapError(storeError("Could not read the project's verifier presets.")),
);

interface RunRecord {
  readonly isolation: string | null;
  readonly network: string;
  readonly ran: boolean;
  readonly problem: string | null;
  readonly exitCode: number | null;
  readonly reportSha256: string | null;
  readonly outputTail: string;
  readonly cases: readonly TestCaseResult[];
}

export interface BugfixProofEvidence {
  readonly testFiles: readonly string[];
  readonly supportFiles: readonly string[];
  readonly dependencyFiles: readonly string[];
  readonly command: readonly string[] | null;
  readonly base: RunRecord | null;
  readonly head: RunRecord | null;
}

export interface BugfixProofResult {
  readonly verdict: BugfixVerdict;
  readonly detail: string;
  readonly evidence: BugfixProofEvidence;
}

const toRunResult = (record: RunRecord): TestRunResult =>
  record.ran ? { ran: true, cases: record.cases } : { ran: false, problem: record.problem ?? "" };

const proofEnv = (root: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: NodePath.join(root, "home"),
  TMPDIR: NodePath.join(root, "tmp"),
  TZ: "UTC",
  CI: "1",
  NODE_ENV: "test",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
});

async function readReport(path: string) {
  const file = await NodeFS.promises.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return null;
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset === stat.size ? data.toString("utf8", 0, offset) : null;
  } finally {
    await file.close();
  }
}

const tail = (text: unknown) => String(text ?? "").slice(-OUTPUT_TAIL_CHARS);

const run = async (
  original: string,
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
  signal: AbortSignal,
  setup = false,
) => {
  const [file, ...args] = argv;
  const result = await runIsolated(
    {
      original,
      checkout: cwd,
      cwd,
      env,
      binary: file!,
      args,
      install: setup,
      localConnections: !setup,
    },
    timeout,
    64 * 1024 * 1024,
    signal,
  ).catch((error: unknown) => ({ problem: isolationFailure(error) }));
  if ("problem" in result) return { started: false as const, problem: result.problem };
  return {
    exitCode: result?.limited ? null : (result?.code ?? null),
    output: tail(result?.output),
    started: true as const,
    timedOut: result?.limited,
  };
};

const git = (
  gitPath: string,
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) =>
  execFile(gitPath, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env: { ...env, ...gitEnvironment, GIT_ALLOW_PROTOCOL: "file" },
    signal,
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
    encoding: "buffer",
  }).then(({ stdout }) => stdout);

/**
 * Transport clones keep the full history readable without sharing writable objects with the source.
 */
export const runBugfixProof = Effect.fn("BugfixProof.run")(function* (input: {
  readonly repoPath: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly tests: ProjectTestCommand;
}) {
  const shas = { baseSha: input.baseSha, headSha: input.headSha };
  const root = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const dir = await NodeFS.promises.mkdtemp(
          NodePath.join(NodeOS.tmpdir(), "anduril-bugfix-proof-"),
        );
        await NodeFS.promises.mkdir(NodePath.join(dir, "home"));
        await NodeFS.promises.mkdir(NodePath.join(dir, "tmp"));
        return await NodeFS.promises.realpath(dir);
      },
      catch: storeError("Could not create a folder for the bug-fix proof."),
    }),
    (dir) =>
      Effect.promise(() =>
        NodeFS.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }),
      ),
  );
  const gitPath = yield* toolLookup(() => resolveGit([input.repoPath], { writable: [root] })).pipe(
    Effect.mapError((message) => new BugfixProofError({ message })),
  );
  const env = proofEnv(root);
  const changes = yield* Effect.tryPromise({
    try: (signal) =>
      git(
        gitPath,
        input.repoPath,
        ["diff", "--name-status", "-z", "-M", input.baseSha, input.headSha, "--"],
        env,
        signal,
      ).then((out) => parseNameStatus(out.toString("utf8"))),
    catch: storeError("Could not list the files the change touches."),
  });
  const selection = selectProofFiles(changes);
  const unproven = (
    reason: FactoryBugfixProofUnprovenReason,
    evidence: Partial<BugfixProofEvidence> = {},
  ): BugfixProofResult => {
    const verdict: BugfixVerdict = {
      outcome: "unproven",
      reason,
      failedOnBase: [],
      erroredOnBase: 0,
    };
    return {
      verdict,
      detail: describeBugfixVerdict(verdict, shas),
      evidence: {
        testFiles: [],
        supportFiles: [],
        dependencyFiles: [],
        command: null,
        base: null,
        head: null,
        ...evidence,
      },
    };
  };
  if (selection.kind === "unproven")
    return unproven(selection.reason, {
      dependencyFiles: selection.reason === "dependencies_changed" ? selection.files : [],
    });
  const files = { testFiles: selection.testFiles, supportFiles: selection.supportFiles };
  if (input.tests.kind === "unproven") return unproven(input.tests.reason, files);
  const tests = input.tests.tests;
  const timeout = tests.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  const runAt = (label: "base" | "head", sha: string) =>
    Effect.tryPromise({
      try: async (signal): Promise<RunRecord> => {
        const checkout = NodePath.join(root, label);
        const work = NodePath.join(root, label + "-work");
        const sandboxEnv = proofEnv(work);
        await NodeFS.promises.mkdir(sandboxEnv.HOME!, { recursive: true });
        await NodeFS.promises.mkdir(sandboxEnv.TMPDIR!);
        const report = NodePath.join(sandboxEnv.TMPDIR!, NodeCrypto.randomUUID() + ".xml");
        await git(
          gitPath,
          root,
          ["clone", "--quiet", "--no-local", "--no-checkout", "--", input.repoPath, checkout],
          env,
          signal,
        );
        await git(gitPath, checkout, ["checkout", "--quiet", "--detach", sha, "--"], env, signal);
        if (label === "base") {
          // The head's version of each test and support file, over the base's source.
          for (const path of [...selection.testFiles, ...selection.supportFiles]) {
            const bytes = await git(
              gitPath,
              checkout,
              ["cat-file", "blob", `${input.headSha}:${path}`],
              env,
              signal,
            );
            const target = NodePath.join(checkout, path);
            await ensureCandidateDirectory(checkout, NodePath.dirname(target));
            if (
              (await NodeFS.promises.realpath(NodePath.dirname(target))) !==
              NodePath.dirname(target)
            )
              throw new Error("Unsafe test path");
            await NodeFS.promises.writeFile(target, bytes, {
              flag:
                NodeFS.constants.O_WRONLY |
                NodeFS.constants.O_CREAT |
                NodeFS.constants.O_TRUNC |
                NodeFS.constants.O_NOFOLLOW,
            });
          }
        }
        let isolation: string | null = null;
        const network: string[] = [];
        const notRun = (
          problem: string,
          exitCode: number | null,
          outputTail: string,
        ): RunRecord => ({
          isolation,
          network: network.join("; "),
          ran: false,
          problem,
          exitCode,
          reportSha256: null,
          outputTail,
          cases: [],
        });
        if (!(await isolationAvailable(input.repoPath))) return notRun(isolationProblem, null, "");

        if (tests.setupCommand) {
          const setup = await run(
            input.repoPath,
            tests.setupCommand,
            checkout,
            sandboxEnv,
            timeout,
            signal,
            true,
          );
          if (!setup.started) return notRun(setup.problem, null, "");
          isolation = isolationName;
          network.push("setup: network on");
          if (setup.exitCode !== 0)
            return notRun(
              setup.timedOut ? "setup command timed out" : "setup command failed",
              setup.exitCode,
              setup.output,
            );
        }
        const argv = tests.command.flatMap((arg) =>
          arg === "{files}" ? selection.testFiles : [arg.replaceAll("{report}", report)],
        );
        const result = await run(input.repoPath, argv, checkout, sandboxEnv, timeout, signal);
        if (!result.started) return notRun(result.problem, null, "");
        isolation = isolationName;
        network.push(
          isolation === "sandbox-exec"
            ? "tests: network off, local connections allowed"
            : "tests: network off",
        );
        if (result.exitCode === null)
          return notRun(
            result.timedOut
              ? "tests exceeded the time or output limit"
              : "tests command could not start",
            null,
            result.output,
          );
        const xml = await readReport(report).catch(() => null);
        const cases = xml === null ? null : parseJUnitReport(xml);
        if (cases === null)
          return notRun(
            result.timedOut
              ? "tests command timed out"
              : result.started
                ? "tests command wrote no JUnit report"
                : "tests command could not start",
            result.exitCode,
            result.output,
          );
        return {
          isolation,
          network: network.join("; "),
          ran: true,
          problem: null,
          exitCode: result.exitCode,
          reportSha256: NodeCrypto.createHash("sha256").update(xml!).digest("hex"),
          outputTail: result.output,
          cases,
        };
      },
      catch: storeError(`Could not check out the ${label} commit for the bug-fix proof.`),
    });

  const base = yield* runAt("base", input.baseSha);
  const settled = judgeBase(toRunResult(base));
  const head = settled ? null : yield* runAt("head", input.headSha);
  const verdict = head ? judgeBugfixProof(toRunResult(base), toRunResult(head)) : settled!;
  const problem =
    verdict.outcome === "unproven"
      ? ((verdict.reason === "base_did_not_run" ? base.problem : head?.problem) ?? undefined)
      : undefined;
  return {
    verdict,
    detail:
      describeBugfixVerdict(verdict, shas, problem ? `(${problem})` : undefined) +
      (base.isolation ? ` ${base.isolation}: ${base.network}.` : ""),
    evidence: { ...files, dependencyFiles: [], command: tests.command, base, head },
  } satisfies BugfixProofResult;
});

const Cases = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeCases = Schema.encodeEffect(Cases);
const encodeEvidence = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Keeps the latest proof of each candidate, tied to the two commits it ran. */
const recordBugfixProof = Effect.fn("BugfixProof.record")(
  function* (
    candidate: Pick<
      CandidateManifestRecord,
      "candidateId" | "projectId" | "requestId" | "runId" | "attemptId" | "baseSha" | "headSha"
    >,
    result: BugfixProofResult,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    const { verdict } = result;
    const failedOnBaseJson = yield* encodeCases(verdict.failedOnBase);
    const notPassingOnHeadJson = yield* encodeCases(
      verdict.outcome === "disproven" ? verdict.notPassingOnHead : [],
    );
    const evidenceJson = yield* encodeEvidence(result.evidence);
    yield* sql`INSERT INTO factory_bugfix_proofs (
      candidate_id, project_id, request_id, run_id, attempt_id, base_sha, head_sha,
      outcome, reason, detail, failed_on_base_json, not_passing_on_head_json, evidence_json,
      recorded_at_ms
    ) VALUES (
      ${candidate.candidateId}, ${candidate.projectId}, ${candidate.requestId}, ${candidate.runId},
      ${candidate.attemptId}, ${candidate.baseSha}, ${candidate.headSha}, ${verdict.outcome},
      ${verdict.outcome === "unproven" ? verdict.reason : null}, ${result.detail},
      ${failedOnBaseJson}, ${notPassingOnHeadJson}, ${evidenceJson}, ${now}
    ) ON CONFLICT (candidate_id) DO UPDATE SET
      attempt_id = excluded.attempt_id, base_sha = excluded.base_sha, head_sha = excluded.head_sha,
      outcome = excluded.outcome, reason = excluded.reason, detail = excluded.detail,
      failed_on_base_json = excluded.failed_on_base_json,
      not_passing_on_head_json = excluded.not_passing_on_head_json,
      evidence_json = excluded.evidence_json, recorded_at_ms = excluded.recorded_at_ms`;
  },
  Effect.mapError(storeError("Could not record the bug-fix proof.")),
);

const ProofRow = Schema.Struct({
  outcome: FactoryBugfixProofView.fields.outcome,
  reason: FactoryBugfixProofView.fields.reason,
  baseSha: Schema.String,
  headSha: Schema.String,
  detail: Schema.String,
  evidenceJson: Schema.fromJsonString(Schema.Struct({ testFiles: Schema.Array(Schema.String) })),
  failedOnBaseJson: Cases,
  notPassingOnHeadJson: Cases,
  recordedAtMs: Schema.Number,
});
const decodeRow = Schema.decodeUnknownEffect(ProofRow);

/** The recorded proof for a candidate, for the PM and the Board. */
export const readBugfixProof = Effect.fn("BugfixProof.read")(
  function* (candidateId: string) {
    const sql = yield* SqlClient.SqlClient;
    const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table'
      AND name = 'factory_bugfix_proofs'`;
    if (!installed) return undefined;
    const [row] = yield* sql`SELECT outcome, reason, base_sha AS "baseSha", head_sha AS "headSha",
      detail, evidence_json AS "evidenceJson", failed_on_base_json AS "failedOnBaseJson",
      not_passing_on_head_json AS "notPassingOnHeadJson", recorded_at_ms AS "recordedAtMs"
    FROM factory_bugfix_proofs WHERE candidate_id = ${candidateId}`;
    if (!row) return undefined;
    const decoded = yield* decodeRow(row);
    return {
      outcome: decoded.outcome,
      reason: decoded.reason,
      baseSha: decoded.baseSha,
      headSha: decoded.headSha,
      detail: decoded.detail,
      testFiles: decoded.evidenceJson.testFiles,
      failedOnBase: decoded.failedOnBaseJson,
      notPassingOnHead: decoded.notPassingOnHeadJson,
      recordedAtMs: decoded.recordedAtMs,
    } satisfies FactoryBugfixProofView;
  },
  Effect.mapError(storeError("Could not read the bug-fix proof.")),
);

export type CandidateBugfixProof =
  | { readonly kind: "proof"; readonly result: BugfixProofResult }
  | { readonly kind: "error"; readonly message: string };

/** Runs and records the proof when the candidate's request is a bug ticket; null otherwise. */
export const proveCandidateBugfix = Effect.fn("BugfixProof.proveCandidate")(
  function* (
    candidate: Pick<
      CandidateManifestRecord,
      | "candidateId"
      | "projectId"
      | "requestId"
      | "runId"
      | "attemptId"
      | "baseSha"
      | "headSha"
      | "workspacePath"
    >,
  ) {
    if (!(yield* isBugRequest(candidate.projectId, candidate.requestId))) return null;
    const tests = yield* readProjectTestCommand(candidate.projectId);
    const result = yield* runBugfixProof({
      repoPath: candidate.workspacePath,
      baseSha: candidate.baseSha,
      headSha: candidate.headSha,
      tests,
    });
    yield* recordBugfixProof(candidate, result);
    return { kind: "proof", result } as CandidateBugfixProof;
  },
  Effect.scoped,
  Effect.catchTags({
    BugfixProofError: (error) =>
      Effect.succeed({ kind: "error", message: error.message } as CandidateBugfixProof),
  }),
);

/**
 * What the proof does to a candidate whose checks passed: proven adds a note; disproven fails it;
 * unproven, or a proof that could not run, blocks it for a person.
 */
export function bugfixProofOutcome(proof: CandidateBugfixProof | null) {
  if (proof === null) return { status: "verified" as const, note: null };
  if (proof.kind === "error")
    return {
      status: "blocked" as const,
      note: `Bug fix unproven: ${proof.message} A person must confirm the change fixes the bug.`,
    };
  const { verdict, detail } = proof.result;
  if (verdict.outcome === "proven") return { status: "verified" as const, note: detail };
  return {
    status: verdict.outcome === "disproven" ? ("failed" as const) : ("blocked" as const),
    note: detail,
  };
}
