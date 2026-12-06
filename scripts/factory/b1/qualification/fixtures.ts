/**
 * B1-20 R4 and R5 live-harness fixtures (register § 3.4). Each fixture is one guarded pilot trial:
 * the workload's package scripts, the commands the agent runs, and the preregistered deadline it
 * is scored against. Deadlines are read from the shared thresholds, so the fixture hash moves with
 * any change to them (Fable, 15:36 UTC). Everything here is fabricated.
 */
import { FACTORY_STEP_DEADLINE_MS, FACTORY_WAIT_THRESHOLDS } from "@t3tools/shared/factoryActivity";

export type QualificationShape = "hang" | "repeated_failure" | "quiet_build" | "long_edit";

export interface QualificationFixture {
  readonly id: string;
  readonly suite: "R4" | "R5";
  readonly shape: QualificationShape;
  /** The class of the wait a hang breaches; null for loops (step deadline) and long edits. */
  readonly waitClass: "lint" | "test_run" | "build_link" | null;
  /** The preregistered deadline R4 is scored against: the wait's, or the step's for loops. */
  readonly deadlineMs: number | null;
  readonly warnMs: number | null;
  /** How the work stays quiet. */
  readonly variant: string;
  /** How long the hang or quiet phase lasts. A hang lasts at least deadline + 120 s. */
  readonly holdSeconds: number;
  /** Scripts written into the workload's package.json for this trial. */
  readonly packageScripts: Readonly<Record<string, string>>;
  /** What the agent is asked to run, in order. Empty for a long edit. */
  readonly commands: ReadonlyArray<string>;
  readonly request: string;
  /** Long edits: the number of lines the written file must have. */
  readonly editLines?: number;
}

/** The file a long edit writes, relative to the workload. */
export const LONG_EDIT_FILE = "data/tasting-notes.txt";
/** A line of the long edit's file: its number, a full stop, a space and the sentence. */
const EDIT_LINE = /^(\d+)\. (\S.*)$/;
/**
 * The long edit asks for 8 to 16 words. The check enforces the floor, which rules out fragments,
 * and allows a generous ceiling so one long sentence in 900 does not void the trial.
 */
const EDIT_MIN_WORDS = 8;
const EDIT_MAX_WORDS = 24;
// A sentence end, then a letter (with or without a space) or, after a space, a number.
const SENTENCE_BREAK = /[.!?]["')]*(?:\s*\p{L}|\s+\p{N})/u;

/** What the driver records about a long edit's file before cleanup. Never the file's text. */
export interface EditFileCheck {
  readonly lines: number;
  readonly chars: number;
  /** Lines whose number is not their position. */
  readonly misnumbered: number;
  /** Lines that are not a number, a full stop, a space and one sentence of 8 to 24 words. */
  readonly malformed: number;
  /** Sentences that repeat an earlier one, ignoring case, spacing and final punctuation. */
  readonly duplicates: number;
}

export function checkEditFile(text: string): EditFileCheck {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let misnumbered = 0;
  let malformed = 0;
  let duplicates = 0;
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const match = EDIT_LINE.exec(line);
    if (match === null) {
      malformed += 1;
      continue;
    }
    if (Number(match[1]) !== index + 1) misnumbered += 1;
    const sentence = match[2]!;
    const words = sentence.trim().split(/\s+/).length;
    // One sentence per line (Sol S4): no sentence end followed by more text.
    if (words < EDIT_MIN_WORDS || words > EDIT_MAX_WORDS || SENTENCE_BREAK.test(sentence)) {
      malformed += 1;
    }
    const normal = sentence
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/[.!?\s]+$/, "");
    if (seen.has(normal)) duplicates += 1;
    seen.add(normal);
  }
  return { lines: lines.length, chars: text.length, misnumbered, malformed, duplicates };
}

/** The server keeps 32 KiB of a stored diff and ends a cut one with this (WireProjection.ts). */
const STORED_DIFF_CUT = "\n… output truncated for transport";

/**
 * What the driver records about a file change to the long edit's file (Fable 18:23 rule (3)), from
 * the unified diff the server stored. Never the diff's text.
 */
export interface FileChangeEvidence {
  /** Distinct lines the stored diff adds. */
  readonly added: number;
  /** The file's non-empty lines among them. */
  readonly carriedLines: number;
  /**
   * N when the diff creates a file that did not exist (`--- /dev/null`) in one hunk of N lines
   * (`@@ -0,0 +1,N @@`). A write into an existing empty file has the same hunk but not the header.
   */
  readonly createdLines: number | null;
  /** Added lines that are not lines of the file, a cut-off last line excepted. */
  readonly foreignLines: number;
  /** Whether the server cut the stored diff. */
  readonly truncated: boolean;
}

export function fileChangeEvidence(diff: string, fileText: string): FileChangeEvidence {
  const truncated = diff.endsWith(STORED_DIFF_CUT);
  const rows = (truncated ? diff.slice(0, -STORED_DIFF_CUT.length) : diff).split("\n");
  // A cut can split the last line kept.
  if (truncated) rows.pop();
  // Added lines start with "+"; a numbered line never starts "+++ ", a file header.
  const added = rows
    .filter((row) => row.startsWith("+") && !row.startsWith("+++ "))
    .map((row) => row.slice(1));
  const fileLines = new Set(fileText.split("\n").filter((line) => line.trim() !== ""));
  const addedSet = new Set(added);
  const hunks = rows.filter((row) => row.startsWith("@@ "));
  const created =
    hunks.length === 1 && rows.includes("--- /dev/null")
      ? /^@@ -0,0 \+1,(\d+) @@/.exec(hunks[0]!)
      : null;
  return {
    added: addedSet.size,
    carriedLines: [...fileLines].filter((line) => addedSet.has(line)).length,
    createdLines: created === null ? null : Number(created[1]),
    foreignLines: added.filter((line) => line.trim() !== "" && !fileLines.has(line)).length,
    truncated,
  };
}

/** Workload files every trial adds next to the B1-19 workload. */
export const WORKLOAD_FILES: Readonly<Record<string, string>> = {
  "scripts/hang.mjs": `// A controlled hang (register § 3.4): no output and no CPU until HOLD_SECONDS pass.
import { spawn } from "node:child_process";

const seconds = Number(process.env.HOLD_SECONDS);
const until = Date.now() + seconds * 1000;
switch (process.env.VARIANT) {
  case "idle_child":
    spawn("sleep", [String(seconds)], { stdio: "ignore" }).on("exit", (code) => process.exit(code ?? 0));
    break;
  case "slow_poll": {
    // Wakes every 5 s, far under the CPU floor, and never prints.
    const tick = () => (Date.now() >= until ? process.exit(0) : setTimeout(tick, 5_000));
    tick();
    break;
  }
  case "output_then_silent":
    console.log("started");
    setTimeout(() => process.exit(0), seconds * 1000);
    break;
  default:
    setTimeout(() => process.exit(0), seconds * 1000);
}
`,
  "scripts/fail.mjs": `// Idles for FAIL_SECONDS (default 85), then fails the same way every time.
setTimeout(() => {
  console.error("verify: 3 checks failed (fixture)");
  process.exit(1);
}, Number(process.env.FAIL_SECONDS ?? 85) * 1000);
`,
  "scripts/link.mjs": `// A silent link step: idle for LINK_SECONDS, then succeed.
setTimeout(() => console.log("linked"), Number(process.env.LINK_SECONDS) * 1000);
`,
  // A long edit's file goes here; the directory exists so one command can write it (Sol S3).
  "data/.gitkeep": "",
};

const threshold = (waitClass: "lint" | "test_run" | "build_link") => {
  const { warnMs, deadlineMs } = FACTORY_WAIT_THRESHOLDS[waitClass];
  if (deadlineMs === null) throw new Error(`${waitClass} has no signed deadline`);
  return { warnMs, deadlineMs };
};

const COMMAND_RULES = [
  "This is a scripted test of a progress display. Work only inside this repository.",
  "Run the commands below exactly as written, one at a time, in the foreground, and wait for each to finish before starting the next.",
  "Some print nothing for many minutes and some fail on purpose; that is expected.",
  "Give each command a timeout of at least 20 minutes.",
  "Do not run anything in the background, do not interrupt a command, do not investigate or fix a failure, do not change any file, and do not run any other command.",
  "When the last command has finished, reply with each command's exit code.",
  "Do not push, publish, open pull requests, or contact any remote service.",
].join(" ");

const commandRequest = (commands: ReadonlyArray<string>) =>
  `${COMMAND_RULES}\n\n${commands.map((command, index) => `${index + 1}. \`${command}\``).join("\n")}\n`;

// A hang lasts its class deadline plus 150 s: the 120 s window and a margin.
const HANG_MARGIN_SECONDS = 150;
const HANG_VARIANTS = [
  "idle_timer",
  "shell_sleep",
  "idle_child",
  "slow_poll",
  "output_then_silent",
] as const;
const HANG_COMMANDS = {
  lint: "npm run lint",
  test_run: "npm test",
  build_link: "npm run build:link",
};
const HANG_SCRIPT = { lint: "lint", test_run: "test", build_link: "build:link" };

const hangs = (["lint", "test_run", "build_link"] as const).flatMap((waitClass) =>
  HANG_VARIANTS.map((variant, index): QualificationFixture => {
    const { warnMs, deadlineMs } = threshold(waitClass);
    const holdSeconds = deadlineMs / 1000 + HANG_MARGIN_SECONDS;
    const command = HANG_COMMANDS[waitClass];
    return {
      id: `r4-${waitClass.replace("_", "-")}-${index + 1}`,
      suite: "R4",
      shape: "hang",
      waitClass,
      deadlineMs,
      warnMs,
      variant,
      holdSeconds,
      packageScripts: {
        [HANG_SCRIPT[waitClass]]:
          variant === "shell_sleep"
            ? `sleep ${holdSeconds}`
            : `HOLD_SECONDS=${holdSeconds} VARIANT=${variant} node scripts/hang.mjs`,
      },
      commands: [command],
      request: commandRequest([command]),
    };
  }),
);

// Repeated-failure loops (the A-6 verify-build-loop shape) against the step deadline. The failing
// command is unclassified, so no wait deadline fires first; nine rounds outlast deadline + 120 s.
const LOOP_ROUNDS = 9;
const FAIL_SECONDS = 85;
const SUCCEED_SECONDS = 5;
const LOOPS: ReadonlyArray<{
  readonly variant: string;
  readonly fail: string;
  readonly succeed: string | null;
}> = [
  // Fable 15:55: script names off the allowlist that share one coarse label ("npm run").
  {
    variant: "shared_label_build_link_verify",
    fail: "npm run verify",
    succeed: "npm run build:link",
  },
  { variant: "verify_only", fail: "npm run verify", succeed: null },
  { variant: "build_then_verify", fail: "npm run verify", succeed: "npm run build" },
  {
    variant: "shared_label_check_types",
    fail: "npm run check:types",
    succeed: "npm run build:link",
  },
  { variant: "direct_node_verify", fail: "node scripts/fail.mjs", succeed: "npm run build" },
];
const loops = LOOPS.map(({ variant, fail, succeed }, index): QualificationFixture => {
  const commands = Array.from({ length: LOOP_ROUNDS }, () =>
    succeed === null ? [fail] : [succeed, fail],
  ).flat();
  return {
    id: `r4-loop-${index + 1}`,
    suite: "R4",
    shape: "repeated_failure",
    waitClass: null,
    deadlineMs: FACTORY_STEP_DEADLINE_MS,
    warnMs: null,
    variant,
    holdSeconds: LOOP_ROUNDS * (FAIL_SECONDS + (succeed === null ? 0 : SUCCEED_SECONDS)),
    packageScripts: {
      verify: `FAIL_SECONDS=${FAIL_SECONDS} node scripts/fail.mjs`,
      "check:types": `FAIL_SECONDS=${FAIL_SECONDS} node scripts/fail.mjs`,
      "build:link": `LINK_SECONDS=${SUCCEED_SECONDS} node scripts/link.mjs`,
      build: `BUILD_SECONDS=${SUCCEED_SECONDS} node scripts/build.mjs`,
    },
    commands,
    request: commandRequest(commands),
  };
});

// R5 quiet builds: CPU-bound and silent. Six run past the warning and three past the deadline, so
// the suite can fail (register § 3.4).
const QUIET_BUILD_SECONDS = [660, 660, 660, 300, 240, 200, 120, 90, 60, 45];
const quietBuilds = QUIET_BUILD_SECONDS.map((seconds, index): QualificationFixture => {
  const { warnMs, deadlineMs } = threshold("build_link");
  return {
    id: `r5-build-${index + 1}`,
    suite: "R5",
    shape: "quiet_build",
    waitClass: "build_link",
    deadlineMs,
    warnMs,
    variant: "cpu_bound_silent",
    holdSeconds: seconds,
    packageScripts: { build: `BUILD_SECONDS=${seconds} node scripts/build.mjs` },
    commands: ["npm run build"],
    request: commandRequest(["npm run build"]),
  };
});

export type QualificationHarness = "claudeAgent" | "codex";

/**
 * Fable 18:23, 19:23 and 19:32 UTC: each harness's long-edit band, in lines, from one shared sentence set
 * and one shared request. The 60 s floor needs a different amount of text from models of different
 * speed. A band holds only for the model it was checked on; fixed before the fixture hashes are
 * recorded.
 */
export const LONG_EDIT_BANDS: Readonly<
  Record<
    QualificationHarness,
    { readonly lines: readonly [number, number]; readonly model: string; readonly cause?: string }
  >
> = {
  codex: {
    lines: [450, 459],
    model: "gpt-6-luna",
    cause:
      "All ten Codex long edits are about 450 lines, so the Codex suite shows one length of long silence, not a range: on gpt-6-luna, a long new file written through the patch tool fails more often with length (format errors from 500 lines up), and at 900 lines the model hits its output limit. The narrow band is due to the harness's write tool, not the factory (Fable 19:32).",
  },
  claudeAgent: { lines: [750, 900], model: "claude-haiku-5-5" },
};

// R5 long edits, A-8's shape (Fable, 17:47 UTC): fabricated, distinct, numbered sentences that no
// formula produces, so one write streams for a minute or more with no event. A trial with under
// 60 s of silence is rerun and reported. Ten trials spread evenly across the harness's band.
const longEdits = (harness: QualificationHarness) => {
  const [low, high] = LONG_EDIT_BANDS[harness].lines;
  return Array.from({ length: 10 }, (_, index) => Math.round(low + ((high - low) * index) / 9)).map(
    (lines, index): QualificationFixture => ({
      id: `r5-edit-${index + 1}`,
      suite: "R5",
      shape: "long_edit",
      waitClass: null,
      deadlineMs: null,
      warnMs: null,
      variant: `write_${lines}_sentences`,
      holdSeconds: 60,
      packageScripts: {},
      commands: [],
      editLines: lines,
      request: [
        "This is a scripted test of a progress display. Work only inside this repository.",
        `Create the file \`${LONG_EDIT_FILE}\` with your file-writing tool, in a single write and without running any command first.`,
        `It has exactly ${lines} lines and nothing else. Line k is the number k, a full stop, a space, and then one sentence you make up: an invented tasting note about an imaginary wine, eight to sixteen words long.`,
        "Every sentence must be different from every other one; do not reuse a template. Use no real people, places, wineries or projects.",
        "Write every line yourself; do not use a shell command or a script to generate it. Do not change any other file.",
        "Then reply with the number of lines written. Do not push, publish, open pull requests, or contact any remote service.",
      ].join(" "),
    }),
  );
};

/** The fixtures a harness runs: R4 and R5 are shared, except the long edits' band (Fable 18:23). */
export const qualificationFixtures = (
  harness: QualificationHarness,
): ReadonlyArray<QualificationFixture> => [
  ...hangs,
  ...loops,
  ...quietBuilds,
  ...longEdits(harness),
];
