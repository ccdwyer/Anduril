// oxlint-disable effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/node-builtin-import -- a Vitest reporter in the runner process, with no Effect runtime
// CI-only Vitest reporter that makes a hang name itself. The default reporter prints a file
// when it ends, so a file that never ends prints nothing. This prints each file as it starts
// and ends, every test that took 10 seconds or more, and every minute the tests that have been
// running longer than a minute.
// A worker blocked in a synchronous call reports nothing, so a file still running after
// five minutes also prints the process tree once, which shows the child it is waiting on.
import * as NodeChildProcess from "node:child_process";

import type { Reporter, TestCase, TestModule } from "vite-plus/test/node";

const HEARTBEAT_MS = 60_000;
const PROCESS_TREE_AFTER_MS = 5 * 60_000;
const SLOW_TEST_MS = 10_000;

const elapsed = (since: number) => `${Math.round((Date.now() - since) / 1000)}s`;

const processTree = () => {
  try {
    return NodeChildProcess.execFileSync("ps", ["-eo", "pid,ppid,etime,stat,args", "--forest"], {
      encoding: "utf8",
    });
  } catch (error) {
    return `[progress] could not list processes: ${String(error)}`;
  }
};

export default class CiProgressReporter implements Reporter {
  private readonly modules = new Map<string, number>();
  private readonly cases = new Map<string, { readonly name: string; readonly since: number }>();
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private printedProcessTree = false;

  onTestRunStart() {
    this.heartbeat = setInterval(() => this.report(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  onTestModuleStart(module: TestModule) {
    this.modules.set(module.relativeModuleId, Date.now());
    console.log(`[progress] start ${module.relativeModuleId}`);
  }

  onTestModuleEnd(module: TestModule) {
    const since = this.modules.get(module.relativeModuleId);
    this.modules.delete(module.relativeModuleId);
    const took = since === undefined ? "" : ` after ${elapsed(since)}`;
    console.log(`[progress] end ${module.relativeModuleId} (${module.state()})${took}`);
  }

  onTestCaseReady(test: TestCase) {
    this.cases.set(test.id, {
      name: `${test.module.relativeModuleId} > ${test.fullName}`,
      since: Date.now(),
    });
  }

  onTestCaseResult(test: TestCase) {
    const started = this.cases.get(test.id);
    this.cases.delete(test.id);
    if (started && Date.now() - started.since >= SLOW_TEST_MS) {
      console.log(
        `[progress] ${test.result().state} after ${elapsed(started.since)}: ${started.name}`,
      );
    }
  }

  onTestRunEnd() {
    clearInterval(this.heartbeat);
  }

  private report() {
    const now = Date.now();
    for (const [file, since] of this.modules) {
      console.log(`[progress] still running ${file} after ${elapsed(since)}`);
      if (!this.printedProcessTree && now - since >= PROCESS_TREE_AFTER_MS) {
        this.printedProcessTree = true;
        console.log(processTree());
      }
    }
    for (const { name, since } of this.cases.values()) {
      if (now - since >= HEARTBEAT_MS) {
        console.log(`[progress] slow test ${name} running for ${elapsed(since)}`);
      }
    }
  }
}
