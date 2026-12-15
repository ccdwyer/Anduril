// oxlint-disable effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- a Vitest reporter in the runner process, with no Effect runtime
// CI-only Vitest reporter that makes a hang name itself. The default reporter prints a file
// when it ends, so a file that never ends prints nothing. This prints each file as it starts
// and ends, and every minute names the tests that have been running longer than a minute.
import type { Reporter, TestCase, TestModule } from "vite-plus/test/node";

const HEARTBEAT_MS = 60_000;

const elapsed = (since: number) => `${Math.round((Date.now() - since) / 1000)}s`;

export default class CiProgressReporter implements Reporter {
  private readonly modules = new Map<string, number>();
  private readonly cases = new Map<string, { readonly name: string; readonly since: number }>();
  private heartbeat: ReturnType<typeof setInterval> | undefined;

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
    this.cases.delete(test.id);
  }

  onTestRunEnd() {
    clearInterval(this.heartbeat);
  }

  private report() {
    const now = Date.now();
    for (const [file, since] of this.modules) {
      console.log(`[progress] still running ${file} after ${elapsed(since)}`);
    }
    for (const { name, since } of this.cases.values()) {
      if (now - since >= HEARTBEAT_MS) {
        console.log(`[progress] slow test ${name} running for ${elapsed(since)}`);
      }
    }
  }
}
