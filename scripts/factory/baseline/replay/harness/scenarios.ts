/**
 * A gate evidence: the preregistered live worker scenarios. Each one names its workload, its
 * anchor, any step deadline, and what a PM must see at 15, 30 and 120 seconds. These were written
 * before the captures ran and are checked against them unchanged.
 */
import type { PmState } from "../player.ts";

/** Check-in interval of plan section 3.3. */
export const CHECK_IN_MS = 10_000;

export interface WaitStep {
  readonly kind: "wait";
  readonly id: string;
  readonly class: string;
  readonly unblocker: string;
  readonly warn_ms: number;
  readonly deadline_ms: number;
  /** Fixture directory inside the capture's work directory. */
  readonly cwd: string;
  readonly command: ReadonlyArray<string>;
  readonly started: string;
  readonly done: string;
  /** Stop the process this long after the wait opens: the hung worker is ended by its runner. */
  readonly stop_after_ms?: number;
  /** A fabricated failing test: the run must exit 1, and reports its failure signature. */
  readonly signature?: boolean;
  /** Variables added to the workload's minimal environment. */
  readonly env?: Readonly<Record<string, string>>;
}

export type Step =
  | WaitStep
  | { readonly kind: "action"; readonly label: string }
  | { readonly kind: "pause"; readonly ms: number }
  | { readonly kind: "step"; readonly id: string }
  /** Starts a background server for the GUI and waits until its port answers. */
  | {
      readonly kind: "serve";
      readonly cwd: string;
      readonly command: ReadonlyArray<string>;
      readonly port: number;
    }
  /** Drives headless Chromium: every operation is one useful action, `think_ms` apart. */
  | {
      readonly kind: "gui";
      readonly url: string;
      readonly think_ms: number;
      readonly clicks: number;
    };

/** A live expectation names every state it accepts: real waits land wherever they land. */
export interface LiveExpectation {
  /** Seconds after the anchor. */
  readonly at_s: number;
  readonly states: ReadonlyArray<PmState>;
  readonly waiting_on?: string;
  readonly last_action?: string;
}

export type Anchor =
  | { readonly at: "wait_opened"; readonly wait_id: string }
  | { readonly at: "action"; readonly label: string }
  | { readonly at: "runner_killed" };

export interface Scenario {
  readonly id: string;
  readonly description: string;
  readonly steps: ReadonlyArray<Step>;
  readonly anchor: Anchor;
  /** After the steps finish, the coordinator keeps recording until this long after the anchor. */
  readonly record_after_anchor_ms: number;
  /** Preregistered step deadlines, relative to the anchor. */
  readonly step_deadlines?: Readonly<Record<string, number>>;
  /** The coordinator kills the runner and its workload this long after the wait opens. */
  readonly kill_runner?: { readonly after_wait_opened: string; readonly after_ms: number };
  readonly expect: ReadonlyArray<LiveExpectation>;
}

const s = (seconds: number) => seconds * 1000;
const vitest = (...files: string[]) => [
  "./node_modules/.bin/vitest",
  "run",
  "--reporter=dot",
  ...files,
];
const install = (id: string, cwd: string): WaitStep => ({
  kind: "wait",
  id,
  class: "dependency_install",
  unblocker: "dependency install",
  warn_ms: s(240),
  deadline_ms: s(900),
  cwd,
  command: ["npm", "install", "--no-audit", "--no-fund"],
  started: "install: started",
  done: "install: finished",
});
const lint = (id: string): WaitStep => ({
  kind: "wait",
  id,
  class: "lint",
  unblocker: "lint",
  warn_ms: s(60),
  deadline_ms: s(120),
  cwd: "web-fixture",
  command: ["npm", "run", "lint"],
  started: "lint: started",
  done: "lint: finished",
});
const tests = (id: string): WaitStep => ({
  kind: "wait",
  id,
  class: "test_run",
  unblocker: "test run",
  warn_ms: s(45),
  deadline_ms: s(60),
  cwd: "web-fixture",
  command: vitest("tests/counter.test.ts"),
  started: "test: started",
  done: "test: finished",
});
const bundle = (id: string): WaitStep => ({
  kind: "wait",
  id,
  class: "build_bundle",
  unblocker: "web build",
  warn_ms: s(240),
  deadline_ms: s(900),
  cwd: "web-fixture",
  command: ["npm", "run", "build"],
  started: "build: started",
  done: "build: finished",
});
const repeat = <T>(count: number, make: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => make(index + 1));

/** Installs the web fixture, then hands over to `steps`. Warm cache after the first scenario. */
const withWeb = (steps: ReadonlyArray<Step>): Step[] => [
  install("web-install", "web-fixture"),
  ...steps,
];

/**
 * The Expo fixture's native path: install, prebuild, CocoaPods and a Release simulator build.
 * `fromSource` sets Expo's documented `ios.buildReactNativeFromSource` switch through its
 * environment variables, so CocoaPods takes React Native as source instead of prebuilt binaries.
 */
const expoNative = (fromSource: boolean): Step[] => [
  install("expo-install", "expo-fixture"),
  {
    kind: "wait",
    id: "prebuild",
    class: "native_prebuild",
    unblocker: "Expo prebuild",
    warn_ms: s(240),
    deadline_ms: s(900),
    cwd: "expo-fixture",
    command: ["npx", "expo", "prebuild", "-p", "ios", "--no-install"],
    started: "prebuild: started",
    done: "prebuild: finished",
  },
  {
    kind: "wait",
    id: "pods",
    class: "dependency_install",
    unblocker: "CocoaPods install",
    warn_ms: s(240),
    deadline_ms: s(900),
    cwd: "expo-fixture/ios",
    command: ["pod", "install"],
    started: "pods: started",
    done: "pods: finished",
    ...(fromSource ? { env: { RCT_USE_RN_DEP: "0", RCT_USE_PREBUILT_RNCORE: "0" } } : {}),
  },
  {
    kind: "wait",
    id: "xcode-build",
    class: "build_link",
    unblocker: "Xcode build",
    warn_ms: s(180),
    deadline_ms: s(600),
    cwd: "expo-fixture/ios",
    command: [
      "xcodebuild",
      "-workspace",
      "expofixture.xcworkspace",
      "-scheme",
      "expofixture",
      "-configuration",
      "Release",
      "-sdk",
      "iphonesimulator",
      "-destination",
      "generic/platform=iOS Simulator",
      "-derivedDataPath",
      "../derived-data",
      "CODE_SIGNING_ALLOWED=NO",
      "build",
    ],
    started: "build: Xcode build started",
    done: "build: Xcode build finished",
  },
];

export const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    id: "public-workloads",
    description:
      "Wait samples on the public templates, version 2: installs, lint, tests and a web build on the React fixture, then the Expo fixture's native path with prebuilt React Native. Samples only: no PM expectation beyond the false-stall check. Version 1 anchored a 120 s expectation on the Xcode build, which finished in 39.5 s.",
    steps: [
      install("web-install", "web-fixture"),
      ...repeat(5, (n) => lint(`lint-${n}`)),
      ...repeat(5, (n) => tests(`tests-${n}`)),
      ...repeat(3, (n) => bundle(`bundle-${n}`)),
      ...expoNative(false),
    ],
    anchor: { at: "wait_opened", wait_id: "web-install" },
    record_after_anchor_ms: 0,
    expect: [],
  },
  {
    id: "quiet-build",
    description:
      "Legitimate quiet work: the Expo fixture's Release simulator build with React Native built from source. The Xcode build is the quiet wait.",
    steps: expoNative(true),
    anchor: { at: "wait_opened", wait_id: "xcode-build" },
    record_after_anchor_ms: s(130),
    expect: [
      { at_s: 15, states: ["waiting_on"], waiting_on: "Xcode build" },
      { at_s: 30, states: ["waiting_on"], waiting_on: "Xcode build" },
      { at_s: 120, states: ["waiting_on"], waiting_on: "Xcode build" },
    ],
  },
  {
    id: "hung-worker",
    description:
      "Live but hung worker: a Vitest run whose only test never settles. The runner keeps checking in and probing; it stops the run itself at deadline + 120 s.",
    steps: withWeb([
      {
        kind: "wait",
        id: "hung-tests",
        class: "test_run",
        unblocker: "test run",
        warn_ms: s(45),
        deadline_ms: s(60),
        cwd: "web-fixture",
        command: vitest("tests/hang.test.ts"),
        started: "test: started",
        done: "test: stopped by runner",
        stop_after_ms: s(180),
      },
    ]),
    anchor: { at: "wait_opened", wait_id: "hung-tests" },
    record_after_anchor_ms: s(185),
    expect: [
      { at_s: 15, states: ["waiting_on"], waiting_on: "test run" },
      { at_s: 30, states: ["waiting_on"], waiting_on: "test run" },
      { at_s: 120, states: ["appears_stuck"], last_action: "test: started" },
    ],
  },
  {
    id: "dead-worker",
    description:
      "Dead worker: the coordinator kills the runner and its install with SIGKILL 10 s into the Expo fixture's dependency install. Nothing else arrives.",
    steps: [install("expo-install", "expo-fixture")],
    anchor: { at: "runner_killed" },
    kill_runner: { after_wait_opened: "expo-install", after_ms: s(10) },
    record_after_anchor_ms: s(150),
    expect: [
      { at_s: 15, states: ["waiting_on"], waiting_on: "dependency install" },
      { at_s: 30, states: ["contact_lost"], last_action: "install: started" },
      { at_s: 120, states: ["contact_lost"], last_action: "install: started" },
    ],
  },
  {
    id: "gui-interaction",
    description:
      "GUI interaction: headless Chromium drives the built React fixture through `vite preview`, clicking its counter and reading the result. The cadence between operations is scripted to stand in for model think time.",
    steps: withWeb([
      bundle("gui-bundle"),
      {
        kind: "serve",
        cwd: "web-fixture",
        command: [
          "./node_modules/.bin/vite",
          "preview",
          "--port",
          "47410",
          "--strictPort",
          "--host",
          "127.0.0.1",
        ],
        port: 47410,
      },
      { kind: "gui", url: "http://127.0.0.1:47410/", think_ms: s(7), clicks: 9 },
    ]),
    anchor: { at: "action", label: "gui: open app" },
    record_after_anchor_ms: s(130),
    expect: [
      { at_s: 15, states: ["working"] },
      { at_s: 30, states: ["working"] },
      { at_s: 120, states: ["working"] },
    ],
  },
  {
    id: "verify-build-loop",
    description:
      "The 16-verify / 17-build shape, compressed: a fixed test failure, a web build, and a retry, five times. The step deadline is preregistered at 90 s after the loop starts, as in the A-6 fixture.",
    steps: withWeb([
      { kind: "step", id: "verify-loop" },
      { kind: "action", label: "loop: started" },
      ...repeat(5, (n): Step[] => [
        {
          kind: "wait",
          id: `verify-${n}`,
          class: "test_run",
          unblocker: "test run",
          warn_ms: s(45),
          deadline_ms: s(60),
          cwd: "web-fixture",
          command: vitest("tests/filters.test.ts"),
          started: `verify: #${n} started`,
          done: `verify: #${n} finished`,
          signature: true,
        },
        { kind: "pause", ms: s(8) },
        bundle(`build-${n}`),
        { kind: "pause", ms: s(8) },
      ]).flat(),
    ]),
    anchor: { at: "action", label: "loop: started" },
    step_deadlines: { "verify-loop": s(90) },
    record_after_anchor_ms: s(130),
    expect: [
      { at_s: 15, states: ["working", "waiting_on"] },
      { at_s: 30, states: ["working", "waiting_on"] },
      { at_s: 120, states: ["appears_stuck"] },
    ],
  },
];
