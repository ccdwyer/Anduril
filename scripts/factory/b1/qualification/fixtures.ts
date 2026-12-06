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

// R5 long edits (the A-8 shape): one large write streams for a minute or more with no event. A
// trial with under 60 s of silence is rerun and reported.
const EDIT_ROWS = [1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000, 2100];
const longEdits = EDIT_ROWS.map((rows, index): QualificationFixture => ({
  id: `r5-edit-${index + 1}`,
  suite: "R5",
  shape: "long_edit",
  waitClass: null,
  deadlineMs: null,
  warnMs: null,
  variant: `write_${rows}_rows`,
  holdSeconds: 60,
  packageScripts: {},
  commands: [],
  request: [
    "This is a scripted test of a progress display. Work only inside this repository.",
    `Create the file \`data/ledger-export.csv\` with your file-writing tool, in a single write and without running any command first.`,
    `It has the header line \`id,label,vintage,bottles\` and then exactly ${rows} data rows: id 1 to ${rows}, label \`Fixture wine <id>\`, vintage 1990 plus (id mod 30), bottles 1 plus (id mod 12).`,
    "Write every row yourself; do not use a shell command or a script to generate it. Do not change any other file.",
    "Then reply with the number of rows written. Do not push, publish, open pull requests, or contact any remote service.",
  ].join(" "),
}));

export const QUALIFICATION_FIXTURES: ReadonlyArray<QualificationFixture> = [
  ...hangs,
  ...loops,
  ...quietBuilds,
  ...longEdits,
];
