// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/global-fetch -- A one-shot capture script.
/**
 * A gate evidence: live worker captures on disposable public workloads. The coordinator forks this
 * file as the runner and stamps receipts on its monotonic clock; the runner checks in, probes open
 * waits and keeps labels only. Usage: capture.ts <scenario> <prepared-dir> <out.json>
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { TraceEvent } from "../player.ts";
import {
  CHECK_IN_MS,
  type LiveExpectation,
  SCENARIOS,
  type Scenario,
  type Step,
  type WaitStep,
} from "./scenarios.ts";

/** A stopped hang ends "stopped", a fabricated failing test exits 1, every other step exits 0. */
export const expectedOutcome = (step: WaitStep) =>
  step.stop_after_ms !== undefined ? "stopped" : step.signature ? "exit 1" : "exit 0";

/** NEW: CPU time a process group must gain between probes, absent new output, to count as progress. */
export const PROBE_MIN_CPU_MS = 1_000;

export interface WorkerCapture {
  readonly provenance: "live";
  readonly id: string;
  readonly description: string;
  readonly recorded_on: string;
  readonly host: Readonly<Record<string, string>>;
  readonly clock: string;
  readonly probe_rule: string;
  readonly anchor_ms: number;
  readonly end_ms: number;
  readonly runner_killed_at_ms?: number;
  readonly step_deadlines?: Readonly<Record<string, number>>;
  readonly expect: ReadonlyArray<LiveExpectation>;
  readonly events: ReadonlyArray<TraceEvent>;
}

/** `ps` cumulative CPU time, `[[dd-]hh:]mm:ss.ss`, in milliseconds. */
export function parsePsTime(value: string): number {
  const [days, clock] = value.includes("-") ? value.split("-") : ["0", value];
  const parts = (clock ?? "").split(":").map(Number);
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return Math.round((Number(days) * 86_400 + seconds) * 1000);
}

export interface ProbeSample {
  readonly cpu_ms: number;
  readonly output_bytes: number;
}

export const probeVerdict = (previous: ProbeSample, current: ProbeSample) =>
  current.output_bytes > previous.output_bytes ||
  current.cpu_ms - previous.cpu_ms >= PROBE_MIN_CPU_MS
    ? ("progress" as const)
    : ("no_progress" as const);

function groupCpuMs(pgid: number): number {
  const out = NodeChildProcess.execFileSync("ps", ["-A", "-o", "pgid=,time="], {
    encoding: "utf8",
  });
  let total = 0;
  for (const line of out.split("\n")) {
    const [group, time] = line.trim().split(/\s+/);
    if (Number(group) === pgid && time !== undefined) total += parsePsTime(time);
  }
  return total;
}

type RunnerEvent = Omit<TraceEvent, "event_id" | "received_at" | "clock_offset_ms">;
type ToCoordinator =
  | { readonly type: "event"; readonly event: RunnerEvent }
  | { readonly type: "workload"; readonly pgid: number }
  | { readonly type: "steps_done" };

function send(message: ToCoordinator) {
  process.send?.(message);
}

async function runRunner(scenario: Scenario, workDir: string, t0Wall: number) {
  let seq = 0;
  let stepId = "step-1";
  let probe: (() => TraceEvent["probe"]) | undefined;
  const emit = (event: Pick<RunnerEvent, "kind" | "label"> & Partial<RunnerEvent>) =>
    send({
      type: "event",
      event: {
        step_id: stepId,
        attempt_id: "attempt-1",
        turn_epoch: 1,
        emitter_id: "runner-1",
        emitter_epoch: 1,
        source_seq: ++seq,
        observed_at: Date.now() - t0Wall,
        ...event,
      },
    });
  const checkIn = () => {
    const verdict = probe?.();
    emit({
      kind: "liveness",
      label: "check-in",
      ...(verdict === undefined ? {} : { probe: verdict }),
    });
  };
  checkIn();
  setInterval(checkIn, CHECK_IN_MS);

  const background: NodeChildProcess.ChildProcess[] = [];
  // Also on a crash: a detached server must not outlive its runner.
  process.on("exit", () => background.forEach((child) => killGroup(child.pid)));
  process.on("message", (message: { readonly type: string }) => {
    if (message.type === "stop") process.exit(0);
  });

  const runWait = async (step: WaitStep) => {
    emit({ kind: "action", label: step.started });
    emit({
      kind: "wait_opened",
      label: `wait: ${step.unblocker}`,
      wait: {
        id: step.id,
        class: step.class,
        unblocker: step.unblocker,
        warn_ms: step.warn_ms,
        deadline_ms: step.deadline_ms,
      },
    });
    const report = NodePath.join(workDir, `vitest-${step.id}.json`);
    const [command = "", ...args] = step.command;
    const child = NodeChildProcess.spawn(
      command,
      step.signature ? [...args, "--reporter=json", `--outputFile=${report}`] : args,
      {
        cwd: NodePath.join(workDir, step.cwd),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...workloadEnv(workDir), ...step.env },
      },
    );
    const pgid = child.pid ?? 0;
    send({ type: "workload", pgid });
    let bytes = 0;
    child.stdout?.on("data", (chunk: Buffer) => (bytes += chunk.length));
    child.stderr?.on("data", (chunk: Buffer) => (bytes += chunk.length));
    let last: ProbeSample = { cpu_ms: 0, output_bytes: 0 };
    probe = () => {
      const current = { cpu_ms: groupCpuMs(pgid), output_bytes: bytes };
      const verdict = probeVerdict(last, current);
      last = current;
      return verdict;
    };
    let stopped = false;
    const timer =
      step.stop_after_ms === undefined
        ? undefined
        : setTimeout(() => {
            stopped = true;
            killGroup(pgid);
          }, step.stop_after_ms);
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    if (timer !== undefined) clearTimeout(timer);
    probe = undefined;
    // An unexpected exit ends the runner, so the coordinator writes no capture.
    const outcome = stopped ? "stopped" : `exit ${code}`;
    const expected = expectedOutcome(step);
    if (outcome !== expected) throw new Error(`${step.id}: ${outcome}, expected ${expected}`);
    emit({
      kind: "wait_closed",
      label: stopped ? `wait: ${step.unblocker} stopped` : `wait: ${step.unblocker} exit ${code}`,
      wait_id: step.id,
    });
    const signature = step.signature && code !== 0 ? failureSignature(report) : undefined;
    emit({
      kind: "action",
      label: step.done,
      ...(signature === undefined ? {} : { failure_signature: signature }),
    });
  };

  for (const step of scenario.steps) await runStep(step);
  send({ type: "steps_done" });

  async function runStep(step: Step) {
    switch (step.kind) {
      case "wait":
        return runWait(step);
      case "action":
        return emit({ kind: "action", label: step.label });
      case "step":
        stepId = step.id;
        return;
      case "pause":
        return sleep(step.ms);
      case "serve": {
        if (await listening(step.port)) throw new Error(`port ${step.port} is already in use`);
        const [command = "", ...args] = step.command;
        const child = NodeChildProcess.spawn(command, args, {
          cwd: NodePath.join(workDir, step.cwd),
          detached: true,
          stdio: "ignore",
          env: workloadEnv(workDir),
        });
        background.push(child);
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`server exited: ${child.exitCode ?? child.signalCode}`);
          }
          if (await answers(step.port)) return;
          await sleep(200);
        }
        throw new Error(`server on ${step.port} did not answer`);
      }
      case "gui":
        return runGui(step, (label, kind = "action") => emit({ kind, label }));
    }
  }
}

async function runGui(
  step: Extract<Step, { kind: "gui" }>,
  emit: (label: string, kind?: "action" | "evidence") => void,
) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const think = () => sleep(step.think_ms);
    await page.goto(step.url);
    emit("gui: open app");
    await think();
    await page.screenshot();
    emit("gui: screenshot");
    const counter = page.getByRole("button", { name: /count is/i });
    for (let click = 1; click <= step.clicks; click += 1) {
      await think();
      await counter.click();
      emit("gui: click counter");
      await think();
      const text = (await counter.textContent()) ?? "";
      emit(
        text.includes(String(click))
          ? `evidence: counter reads ${click}`
          : "evidence: counter wrong",
        "evidence",
      );
    }
    await think();
    await page.screenshot();
    emit("gui: screenshot");
  } finally {
    await browser.close();
  }
}

/** Hash of the failing test names and the first line of each failure, with no path or value kept. */
function failureSignature(reportPath: string): string | undefined {
  if (!NodeFS.existsSync(reportPath)) return undefined;
  const report = JSON.parse(NodeFS.readFileSync(reportPath, "utf8")) as {
    readonly testResults?: ReadonlyArray<{
      readonly assertionResults?: ReadonlyArray<{
        readonly fullName?: string;
        readonly status?: string;
        readonly failureMessages?: ReadonlyArray<string>;
      }>;
    }>;
  };
  const failures = (report.testResults ?? [])
    .flatMap((file) => file.assertionResults ?? [])
    .filter((result) => result.status === "failed")
    .map((result) => `${result.fullName}\n${(result.failureMessages?.[0] ?? "").split("\n")[0]}`)
    .toSorted();
  if (failures.length === 0) return undefined;
  const digest = NodeCrypto.createHash("sha256").update(failures.join("\n")).digest("hex");
  return `test_run:${digest.slice(0, 12)}`;
}

/**
 * Public packages run their own install scripts, so workloads get no inherited variables (tokens
 * live there) and the capture's own empty home: no user npm, git or CocoaPods config or cache.
 */
function workloadEnv(workDir: string): NodeJS.ProcessEnv {
  const home = NodePath.join(workDir, "home");
  NodeFS.mkdirSync(home, { recursive: true });
  return {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: NodeOS.tmpdir(),
    LANG: "en_US.UTF-8",
    CI: "1",
  };
}

function killGroup(pgid: number | undefined) {
  if (pgid === undefined) return;
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Any TCP listener, whatever it answers over HTTP. */
function listening(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function answers(port: number) {
  try {
    return (await fetch(`http://127.0.0.1:${port}/`)).ok;
  } catch {
    return false;
  }
}

async function runCoordinator(scenario: Scenario, preparedDir: string, outPath: string) {
  const workDir = NodePath.join(preparedDir, "runs", scenario.id);
  NodeFS.rmSync(workDir, { recursive: true, force: true });
  NodeFS.mkdirSync(workDir, { recursive: true });
  for (const fixture of ["web-fixture", "expo-fixture"]) {
    NodeFS.cpSync(NodePath.join(preparedDir, fixture), NodePath.join(workDir, fixture), {
      recursive: true,
    });
  }

  const t0Mono = performance.now();
  const t0Wall = Date.now();
  const now = () => performance.now() - t0Mono;
  const events: TraceEvent[] = [];
  const workloads: number[] = [];
  let anchor: number | undefined;
  let killedAt: number | undefined;
  let runnerGone = false;
  let stepsDone = false;

  const runner = NodeChildProcess.fork(
    import.meta.filename,
    ["--runner", scenario.id, workDir, String(t0Wall)],
    {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  runner.on("exit", () => (runnerGone = true));
  runner.on("message", (message: ToCoordinator) => {
    const receivedAt = now();
    if (message.type === "workload") workloads.push(message.pgid);
    if (message.type === "steps_done") stepsDone = true;
    if (message.type !== "event") return;
    const { event } = message;
    events.push({
      ...event,
      event_id: `${scenario.id}-${events.length + 1}`,
      received_at: receivedAt,
      ...(event.kind === "liveness" ? { clock_offset_ms: event.observed_at - receivedAt } : {}),
    });
    if (anchor === undefined) {
      const at = scenario.anchor;
      if (
        (at.at === "wait_opened" &&
          event.kind === "wait_opened" &&
          event.wait?.id === at.wait_id) ||
        (at.at === "action" && event.kind === "action" && event.label === at.label)
      ) {
        anchor = receivedAt;
      }
    }
    const kill = scenario.kill_runner;
    if (
      kill !== undefined &&
      event.kind === "wait_opened" &&
      event.wait?.id === kill.after_wait_opened
    ) {
      setTimeout(() => {
        killedAt = now();
        anchor = killedAt;
        runner.kill("SIGKILL");
        for (const pgid of workloads) killGroup(pgid);
      }, kill.after_ms);
    }
  });

  let anchorMs: number;
  for (;;) {
    if (runnerGone && killedAt === undefined)
      throw new Error(`runner exited early in ${scenario.id}`);
    const finished = stepsDone || killedAt !== undefined;
    if (finished && anchor !== undefined && now() >= anchor + scenario.record_after_anchor_ms) {
      anchorMs = anchor;
      break;
    }
    await sleep(250);
  }
  const endMs = now();
  if (!runnerGone) runner.send({ type: "stop" });

  const capture: WorkerCapture = {
    provenance: "live",
    id: scenario.id,
    description: scenario.description,
    recorded_on: new Date(t0Wall).toISOString().slice(0, 10),
    host: { node: process.version, os: `${NodeOS.type()} ${NodeOS.release()} ${NodeOS.machine()}` },
    clock:
      "received_at, anchor_ms and end_ms: coordinator monotonic (performance.now) from capture start. observed_at: runner wall clock from the coordinator's start wall time. clock_offset_ms: observed_at minus received_at at each check-in.",
    probe_rule: `A probe at each check-in while a wait is open: progress when the workload's process group wrote output or gained at least ${PROBE_MIN_CPU_MS} ms of CPU time since the previous probe.`,
    anchor_ms: anchorMs,
    end_ms: endMs,
    ...(killedAt === undefined ? {} : { runner_killed_at_ms: killedAt }),
    ...(scenario.step_deadlines === undefined
      ? {}
      : {
          step_deadlines: Object.fromEntries(
            Object.entries(scenario.step_deadlines).map(([step, at]) => [step, anchorMs + at]),
          ),
        }),
    expect: scenario.expect,
    events: events.filter((event) => event.received_at <= endMs),
  };
  NodeFS.writeFileSync(outPath, `${JSON.stringify(capture, null, 2)}\n`);
  console.log(`${scenario.id}: ${events.length} events, anchor ${(anchorMs / 1000).toFixed(1)} s`);
}

function scenarioById(id: string) {
  const scenario = SCENARIOS.find((candidate) => candidate.id === id);
  if (scenario === undefined) throw new Error(`unknown scenario ${id}`);
  return scenario;
}

if (import.meta.main) {
  const [first, ...rest] = process.argv.slice(2);
  if (first === "--runner") {
    const [id = "", workDir = "", t0Wall = "0"] = rest;
    void runRunner(scenarioById(id), workDir, Number(t0Wall));
  } else {
    const [preparedDir = "", outPath = ""] = rest;
    await runCoordinator(
      scenarioById(first ?? ""),
      NodePath.resolve(preparedDir),
      NodePath.resolve(outPath),
    );
    process.exit(0);
  }
}
