// oxlint-disable effecttsgo/node-builtin-import -- Reads the quarantine list from git with bounded, non-shell calls and compares the file on disk.
import { resolveGit, gitEnvironment } from "../../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  FactoryTestQuarantineEntry,
  type FactoryTestQuarantineStatus,
} from "@t3tools/contracts/factoryFleet";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { StepFailed, type TrustedActionHandler } from "../../interpreter/ControlFlowExecutor.ts";

/**
 * The project's quarantine list, committed so that adding a test to it is a reviewed change. A test
 * runner that honours it reads the same file, so a test leaves the list and runs again together.
 */
export const TEST_QUARANTINE_PATH = ".anduril/test-quarantine.json";
const MAX_QUARANTINE_DAYS = 14;

const DAY_MS = 86_400_000;
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const decodeList = Schema.decodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      entries: Schema.Array(FactoryTestQuarantineEntry),
    }),
  ),
  { onExcessProperty: "error" },
);

/** Days since 1970-01-01 for a real YYYY-MM-DD date, or null for one like 2026-02-30. */
const dayOf = (date: string) => {
  const [year = 0, month = 0, day = 0] = date.split("-").map(Number);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const length = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return length === undefined || day < 1 || day > length
    ? null
    : Date.UTC(year, month - 1, day) / DAY_MS;
};

/** Sorts the list into current and lapsed entries, and says what is wrong with it, as of `nowMs`. */
export const evaluateTestQuarantine = (
  text: string,
  nowMs: number,
): FactoryTestQuarantineStatus => {
  const decoded = decodeList(text);
  if (decoded._tag === "Failure")
    return {
      quarantined: [],
      expired: [],
      proposed: [],
      problems: [
        `${TEST_QUARANTINE_PATH} is not a valid quarantine list. Each entry needs test, owner, reason, quarantinedOn and expiresOn (YYYY-MM-DD).`,
      ],
    };
  const today = Math.floor(nowMs / DAY_MS);
  const quarantined: Array<FactoryTestQuarantineEntry> = [];
  const expired: Array<FactoryTestQuarantineEntry> = [];
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const entry of decoded.value.entries) {
    const from = dayOf(entry.quarantinedOn);
    const until = dayOf(entry.expiresOn);
    if (seen.has(entry.test)) problems.push(`${entry.test} is listed more than once.`);
    seen.add(entry.test);
    if (from === null || until === null) {
      problems.push(`${entry.test} has a date that does not exist.`);
    } else if (from > today) {
      problems.push(`${entry.test} is dated ${entry.quarantinedOn}, which has not come yet.`);
    } else if (until < from || until - from > MAX_QUARANTINE_DAYS) {
      problems.push(
        `${entry.test} is quarantined from ${entry.quarantinedOn} to ${entry.expiresOn}. An entry lasts at most ${MAX_QUARANTINE_DAYS} days; ${entry.owner} can add it again with new dates.`,
      );
    } else if (until < today) {
      expired.push(entry);
    } else {
      quarantined.push(entry);
    }
  }
  return { quarantined, expired, proposed: [], problems };
};

/** Why checks cannot run with this list, or null when every entry is current and valid. */
export const quarantineRefusal = (status: FactoryTestQuarantineStatus) => {
  if (status.expired.length === 0 && status.problems.length === 0 && status.proposed.length === 0)
    return null;
  const lapsed = status.expired.map(
    (entry) => `${entry.test} (owner ${entry.owner}, expired ${entry.expiresOn})`,
  );
  const proposed = status.proposed.map((entry) => `${entry.test} (owner ${entry.owner})`);
  return [
    `The test quarantine in ${TEST_QUARANTINE_PATH} needs attention before checks run.`,
    ...(lapsed.length > 0
      ? [`Lapsed: ${lapsed.join("; ")}. Remove these entries so the tests run again.`]
      : []),
    ...(proposed.length > 0
      ? [
          `Proposed in this change, not in effect: ${proposed.join("; ")}. Only the list on the base branch counts, so a change cannot quarantine its own tests; a person merges a quarantine on its own.`,
        ]
      : []),
    ...status.problems,
  ].join(" ");
};

const runGit = (repoPath: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => {
      const { stdout } = await exec(
        resolveGit([repoPath]),
        ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
        {
          cwd: repoPath,
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
          timeout: 10_000,
          env: gitEnvironment,
        },
      );
      return { ok: true as const, stdout };
    },
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => ({ ok: false as const })));

/** The list's text at `revision`, null when that commit has none, or "unreadable" on any doubt. */
const readListText = Effect.fn("TestQuarantine.readListText")(function* (
  repoPath: string,
  revision: string,
) {
  const commit = yield* runGit(repoPath, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${revision}^{commit}`,
  ]);
  if (!commit.ok) return { unreadable: true } as const;
  const sha = commit.stdout.trim();
  const entry = yield* runGit(repoPath, [
    "ls-tree",
    "--full-tree",
    sha,
    "--",
    TEST_QUARANTINE_PATH,
  ]);
  if (!entry.ok) return { unreadable: true } as const;
  if (entry.stdout.trim() === "") return null;
  if (!entry.stdout.startsWith("100644 blob ") && !entry.stdout.startsWith("100755 blob "))
    return { unreadable: true } as const;
  const blob = yield* runGit(repoPath, ["cat-file", "blob", `${sha}:${TEST_QUARANTINE_PATH}`]);
  return blob.ok ? { text: blob.stdout } : ({ unreadable: true } as const);
});

/**
 * Whether the file on disk differs from the list committed at HEAD. Compared byte for byte rather
 * than through `git status`, which index flags and ignore rules can blind. A link counts as changed.
 */
const workingListChanged = Effect.fn("TestQuarantine.workingListChanged")(function* (
  repoPath: string,
) {
  const committed = yield* readListText(repoPath, "HEAD");
  if (committed !== null && "unreadable" in committed) return true;
  const onDisk = yield* Effect.promise(async () => {
    const dir = NodePath.join(repoPath, NodePath.dirname(TEST_QUARANTINE_PATH));
    const file = NodePath.join(repoPath, TEST_QUARANTINE_PATH);
    const dirStat = await NodeFSP.lstat(dir).catch(() => null);
    if (dirStat === null) return { absent: true } as const;
    if (!dirStat.isDirectory()) return { suspect: true } as const;
    const fileStat = await NodeFSP.lstat(file).catch(() => null);
    if (fileStat === null) return { absent: true } as const;
    if (!fileStat.isFile()) return { suspect: true } as const;
    return NodeFSP.readFile(file, "utf8").then(
      (text) => ({ text }),
      () => ({ suspect: true }) as const,
    );
  });
  if ("suspect" in onDisk) return true;
  if ("absent" in onDisk) return committed !== null;
  return committed === null || committed.text !== onDisk.text;
});

const unreadableProblem = (which: string) =>
  `The quarantine list on the ${which} could not be read, so checks fail until it can.`;

/**
 * The list in effect is the one at `base`, the commit the change merges into. Entries the head
 * adds or alters are only proposed: the head is the change under check, and must not be able to
 * quarantine its own failing tests. Null when neither commit has a list.
 */
export const readTestQuarantine = Effect.fn("TestQuarantine.read")(function* (
  repoPath: string,
  base: string,
  head = "HEAD",
) {
  const [baseRead, headRead] = [
    yield* readListText(repoPath, base),
    yield* readListText(repoPath, head),
  ];
  if (baseRead === null && headRead === null) return null;
  const empty: FactoryTestQuarantineStatus = {
    quarantined: [],
    expired: [],
    proposed: [],
    problems: [],
  };
  if (
    (baseRead !== null && "unreadable" in baseRead) ||
    (headRead !== null && "unreadable" in headRead)
  )
    return {
      ...empty,
      problems: [
        ...(baseRead !== null && "unreadable" in baseRead ? [unreadableProblem("base")] : []),
        ...(headRead !== null && "unreadable" in headRead
          ? [unreadableProblem("change under check")]
          : []),
      ],
    };
  const baseText = baseRead?.text ?? null;
  const headText = headRead?.text ?? null;
  const now = yield* Clock.currentTimeMillis;
  const status = baseText === null ? empty : evaluateTestQuarantine(baseText, now);
  if (headText === null || headText === baseText) return status;
  const decodedHead = decodeList(headText);
  if (decodedHead._tag === "Failure")
    return {
      ...status,
      problems: [
        ...status.problems,
        `This change leaves ${TEST_QUARANTINE_PATH} invalid, so its test command may skip tests no one reviewed.`,
      ],
    };
  const decodedBase = baseText === null ? null : decodeList(baseText);
  const known = new Set(
    (decodedBase?._tag === "Success" ? decodedBase.value.entries : []).map((entry) =>
      JSON.stringify(entry),
    ),
  );
  return {
    ...status,
    proposed: decodedHead.value.entries.filter((entry) => !known.has(JSON.stringify(entry))),
  };
});

/**
 * Fails every trusted check of a project whose quarantine list on the base has lapsed or invalid
 * entries, or whose change under check proposes new ones.
 */
export const withTestQuarantine =
  (
    inner: TrustedActionHandler,
    resolveWorkspace: (
      runId: string,
      projectId: string,
    ) => Effect.Effect<{ readonly workspacePath: string; readonly baseSha: string } | null>,
  ): TrustedActionHandler =>
  (context) =>
    Effect.gen(function* () {
      const workspace = yield* resolveWorkspace(context.runId, context.definition.projectId);
      if (workspace === null) return yield* inner(context);
      // A local check runs in the working tree, so an uncommitted edit would reach its test command.
      if (yield* workingListChanged(workspace.workspacePath))
        return yield* new StepFailed({
          reason: "validation_failed",
          message: `${TEST_QUARANTINE_PATH} has uncommitted changes in the checkout. Checks run only against committed lists; commit or discard the change.`,
        });
      const status = yield* readTestQuarantine(workspace.workspacePath, workspace.baseSha);
      const refusal = status === null ? null : quarantineRefusal(status);
      if (refusal !== null)
        return yield* new StepFailed({ reason: "validation_failed", message: refusal });
      return yield* inner(context);
    });
