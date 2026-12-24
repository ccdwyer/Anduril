// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses temporary directories to verify real 0700 filesystem boundaries and teardown wipes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Joins test temp paths.
import * as NodePath from "node:path";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { IsolationProbePort } from "./IsolationProbePort.ts";
import { makeFakeC1Layer } from "../fakes/FakeFleetPorts.ts";
import { makeWorkerAgent } from "../worker/WorkerAgent.ts";
import {
  DEFAULT_SCRUBBED_ENV_KEYS,
  createNodeIsolationSystemAdapter,
  formatProjectOsUser,
  layer as isolationProbeLayer,
  makeIsolationProbe,
  makeLayer,
  sanitizeProjectSlug,
  scrubEnvironment,
  type CommandProbeResult,
  type IsolationSystemAdapter,
} from "./IsolationProbe.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("Project / Beta!");
const SLOT_MAC_1 = SlotId.make("mac-01:interactive:1");

function makeTempRoot(): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-c1-isolation-test-"));
}

function makeFakeAdapter(overrides: {
  readonly platform?: NodeJS.Platform;
  readonly commandHandler?: (cmd: string, args: ReadonlyArray<string>) => CommandProbeResult;
  readonly clearClipboard?: () => boolean;
  readonly eraseSimulatorData?: (slotDir: string) => boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): IsolationSystemAdapter {
  const real = createNodeIsolationSystemAdapter();
  return {
    ...real,
    platform: () => overrides.platform ?? "darwin",
    runCommand: (cmd, args) =>
      overrides.commandHandler
        ? overrides.commandHandler(cmd, args)
        : { exitCode: 0, stdout: "0", stderr: "" },
    clearClipboard: () => (overrides.clearClipboard ? overrides.clearClipboard() : true),
    eraseSimulatorData: (os, slotDir) =>
      overrides.eraseSimulatorData
        ? overrides.eraseSimulatorData(slotDir)
        : real.eraseSimulatorData(os, slotDir),
    getProcessEnv: () =>
      overrides.env ?? {
        PATH: "/usr/bin:/bin",
        HOME: "/tmp/clean-home",
        GITHUB_TOKEN: "ghp_secret_fixture_value_12345",
        OPENAI_API_KEY: "sk-secret-fixture-value-12345",
        CUSTOM_PROJECT_SECRET: "super-secret",
      },
  };
}

describe("IsolationProbe (C1-5 OS isolation boundary & empirical fallback)", () => {
  it("formats deterministic per-project slugs and OS usernames", () => {
    const betaSlug = sanitizeProjectSlug("Project / Beta!");
    assert.match(betaSlug, /^project-be-[0-9a-f]{8}$/);
    assert.strictEqual(sanitizeProjectSlug("Project / Beta!"), betaSlug);
    assert.match(sanitizeProjectSlug("   "), /^project-[0-9a-f]{8}$/);
    const alphaSlug = sanitizeProjectSlug(PROJECT_ALPHA);
    const projectBetaSlug = sanitizeProjectSlug(PROJECT_BETA);
    assert.strictEqual(formatProjectOsUser(PROJECT_ALPHA), `factory-proj-${alphaSlug}`);
    assert.strictEqual(formatProjectOsUser(PROJECT_BETA), `factory-proj-${projectBetaSlug}`);
  });

  it("scrubs credential environment variables while keeping safe runtime variables", () => {
    const { sanitizedEnv, scrubbedKeys } = scrubEnvironment(
      {
        PATH: "/usr/bin",
        NODE_ENV: "test",
        GITHUB_TOKEN: "tok-1",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
        CUSTOM_VENDOR_API_KEY: "vendor-key",
        AUTH_COOKIE: "cookie-val",
      },
      ["EXTRA_SENSITIVE_VAR"],
    );

    assert.deepStrictEqual(sanitizedEnv, { PATH: "/usr/bin", NODE_ENV: "test" });
    assert.isTrue(scrubbedKeys.includes("GITHUB_TOKEN"));
    assert.isTrue(scrubbedKeys.includes("AWS_SECRET_ACCESS_KEY"));
    assert.isTrue(scrubbedKeys.includes("CUSTOM_VENDOR_API_KEY"));
    assert.isTrue(scrubbedKeys.includes("AUTH_COOKIE"));
    assert.isTrue(scrubbedKeys.includes("EXTRA_SENSITIVE_VAR"));
    assert.isTrue(DEFAULT_SCRUBBED_ENV_KEYS.every((key) => scrubbedKeys.includes(key)));
  });

  it.effect(
    "probeHost recommends os_user_and_exclusive_slot on macOS and Linux when supported",
    () =>
      Effect.gen(function* () {
        const rootDir = makeTempRoot();
        try {
          const macProbe = makeIsolationProbe({
            rootDir,
            hostOs: "macos",
            now: () => 1_700_000_001_000,
            adapter: makeFakeAdapter({ platform: "darwin" }),
          });
          const macResult = yield* macProbe.probeHost("macos");
          assert.strictEqual(macResult.os, "macos");
          assert.isTrue(macResult.supportsOsUserPerProject);
          assert.isTrue(macResult.supportsExclusiveInteractiveSlot);
          assert.strictEqual(macResult.recommendedMode, "os_user_and_exclusive_slot");

          const linuxProbe = makeIsolationProbe({
            rootDir,
            hostOs: "linux",
            now: () => 1_700_000_002_000,
            adapter: makeFakeAdapter({ platform: "linux" }),
          });
          const linuxResult = yield* linuxProbe.probeHost("linux");
          assert.strictEqual(linuxResult.os, "linux");
          assert.isTrue(linuxResult.supportsOsUserPerProject);
          assert.isTrue(linuxResult.supportsExclusiveInteractiveSlot);
          assert.strictEqual(linuxResult.recommendedMode, "os_user_and_exclusive_slot");
        } finally {
          NodeFS.rmSync(rootDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "probeHost automatically falls back to one_worker_per_project when OS user switching or teardown is unsupported",
    () =>
      Effect.gen(function* () {
        const rootDir = makeTempRoot();
        try {
          const noUserSwitchProbe = makeIsolationProbe({
            rootDir,
            hostOs: "linux",
            adapter: makeFakeAdapter({
              platform: "linux",
              commandHandler: (cmd) =>
                cmd === "sudo" || cmd === "runuser"
                  ? { exitCode: 1, stdout: "", stderr: "permission denied" }
                  : { exitCode: 0, stdout: "1000", stderr: "" },
            }),
          });
          const res1 = yield* noUserSwitchProbe.probeHost("linux");
          assert.isFalse(res1.supportsOsUserPerProject);
          assert.strictEqual(res1.recommendedMode, "one_worker_per_project");

          const noClipboardProbe = makeIsolationProbe({
            rootDir,
            hostOs: "macos",
            adapter: makeFakeAdapter({
              platform: "darwin",
              clearClipboard: () => false,
            }),
          });
          const res2 = yield* noClipboardProbe.probeHost("macos");
          assert.isFalse(res2.supportsExclusiveInteractiveSlot);
          assert.strictEqual(res2.recommendedMode, "one_worker_per_project");
        } finally {
          NodeFS.rmSync(rootDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "prepareProjectBoundary creates 0700 directories, assigns factory-proj-<slug> for headless, and scrubs credentials",
    () =>
      Effect.gen(function* () {
        const rootDir = makeTempRoot();
        try {
          const probe = makeIsolationProbe({
            rootDir,
            hostOs: "linux",
            adapter: makeFakeAdapter({ platform: "linux" }),
          });

          const headless = yield* probe.prepareProjectBoundary(PROJECT_ALPHA, "headless");
          assert.strictEqual(headless.isolationMode, "os_user_and_exclusive_slot");
          assert.strictEqual(headless.osUser, formatProjectOsUser(PROJECT_ALPHA));
          assert.strictEqual(NodeFS.statSync(headless.workspaceDir).mode & 0o777, 0o700);
          assert.isTrue(headless.scrubbedEnvKeys.includes("GITHUB_TOKEN"));
          assert.isTrue(headless.scrubbedEnvKeys.includes("CUSTOM_PROJECT_SECRET"));

          // Seed stale interactive browser profile & temp state before preparing interactive slot.
          const interactiveDir = NodePath.join(
            rootDir,
            "projects",
            sanitizeProjectSlug(PROJECT_ALPHA),
            "interactive",
          );
          NodeFS.mkdirSync(NodePath.join(interactiveDir, "browser-profile"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(interactiveDir, "browser-profile", "cookies.sqlite"),
            "stale-cookie",
          );

          const interactive = yield* probe.prepareProjectBoundary(PROJECT_ALPHA, "interactive");
          assert.strictEqual(interactive.osUser, null);
          assert.strictEqual(NodeFS.statSync(interactive.workspaceDir).mode & 0o777, 0o700);
          assert.isFalse(NodeFS.existsSync(NodePath.join(interactiveDir, "browser-profile")));
        } finally {
          NodeFS.rmSync(rootDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "teardownInteractiveSlot wipes browser profile, simulator data, clipboard, and temp dirs and fails if unclean",
    () =>
      Effect.gen(function* () {
        const rootDir = makeTempRoot();
        try {
          let clipboardWipes = 0;
          const probe = makeIsolationProbe({
            rootDir,
            hostOs: "macos",
            adapter: makeFakeAdapter({
              platform: "darwin",
              clearClipboard: () => {
                clipboardWipes += 1;
                return true;
              },
            }),
          });

          const slotDir = NodePath.join(rootDir, "slots", "mac-01_interactive_1");
          NodeFS.mkdirSync(NodePath.join(slotDir, "browser-profile"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(slotDir, "simulator-data"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(slotDir, "tmp"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(slotDir, "browser-profile", "session"), "alpha");
          NodeFS.writeFileSync(NodePath.join(slotDir, "simulator-data", "app.plist"), "alpha");
          NodeFS.writeFileSync(NodePath.join(slotDir, "tmp", "scratch.txt"), "alpha");

          const report = yield* probe.teardownInteractiveSlot(SLOT_MAC_1);
          assert.isTrue(report.clean);
          assert.isTrue(report.wipedBrowserProfile);
          assert.isTrue(report.wipedSimulatorData);
          assert.isTrue(report.wipedClipboard);
          assert.isTrue(report.wipedTempDir);
          assert.isAbove(clipboardWipes, 0);
          assert.isFalse(NodeFS.existsSync(NodePath.join(slotDir, "browser-profile")));
          assert.isFalse(NodeFS.existsSync(NodePath.join(slotDir, "simulator-data")));
          assert.isFalse(NodeFS.existsSync(NodePath.join(slotDir, "tmp")));

          // Failure case: simulator erase reports false -> teardown_failed error.
          const failingProbe = makeIsolationProbe({
            rootDir,
            hostOs: "macos",
            adapter: makeFakeAdapter({
              platform: "darwin",
              eraseSimulatorData: () => false,
            }),
          });
          const failedExit = yield* Effect.exit(failingProbe.teardownInteractiveSlot(SLOT_MAC_1));
          assert.isTrue(Exit.isFailure(failedExit));
          let blockedDir: string | undefined;
          const retryProbe = makeIsolationProbe({
            rootDir,
            hostOs: "macos",
            adapter: makeFakeAdapter({ eraseSimulatorData: (dir) => dir !== blockedDir }),
          });
          const boundary = yield* retryProbe.prepareProjectBoundary(
            PROJECT_ALPHA,
            "interactive",
            SLOT_MAC_1,
          );
          blockedDir = boundary.workspaceDir;
          const retry = retryProbe.teardownInteractiveSlot(SLOT_MAC_1);
          assert.strictEqual((yield* retry.pipe(Effect.flip)).reason, "teardown_failed");
          const handoff = retryProbe.prepareProjectBoundary(
            PROJECT_BETA,
            "interactive",
            SLOT_MAC_1,
          );
          assert.isTrue(Exit.isFailure(yield* Effect.exit(handoff)));
          assert.strictEqual((yield* retry.pipe(Effect.flip)).reason, "teardown_failed");
          blockedDir = undefined;
          const replacement = yield* handoff;
          assert.isFalse(NodeFS.existsSync(boundary.workspaceDir));
          assert.isTrue(NodeFS.existsSync(replacement.workspaceDir));
          assert.isTrue((yield* retry).clean);
          assert.isFalse(NodeFS.existsSync(replacement.workspaceDir));
          for (const adapter of [
            makeFakeAdapter({ clearClipboard: () => false }),
            makeFakeAdapter({ eraseSimulatorData: () => false }),
          ]) {
            const dirty = makeIsolationProbe({ rootDir, hostOs: "macos", adapter });
            const failure = yield* dirty
              .prepareProjectBoundary(PROJECT_ALPHA, "interactive", SLOT_MAC_1)
              .pipe(Effect.flip);
            assert.strictEqual(failure.reason, "boundary_prepare_failed");
          }
        } finally {
          NodeFS.rmSync(rootDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect.each([
    ["interactive", "remove"],
    ["headless", "remove"],
    ["headless", "chmod"],
    ["headless", "stat"],
  ] as const)(
    "does not certify a revocation wipe after %s slot preparation fails at %s",
    ([poolKind, failure]) =>
      Effect.gen(function* () {
        const rootDir = makeTempRoot();
        try {
          const old = makeIsolationProbe({ rootDir, adapter: makeFakeAdapter({}) });
          const slotId = SlotId.make("mac-01:" + poolKind + ":1");
          const { workspaceDir } = yield* old.prepareProjectBoundary(
            PROJECT_ALPHA,
            poolKind,
            slotId,
          );
          NodeFS.writeFileSync(NodePath.join(workspaceDir, "checkout"), "previous run");
          let blocked = failure === "remove";
          const adapter = makeFakeAdapter({
            eraseSimulatorData: (dir) => !blocked || dir !== workspaceDir,
          });
          const removePath = (dir: string) => {
            if (blocked && dir === workspaceDir) throw new Error("workspace busy");
            adapter.removePath(dir);
          };
          const restarted = makeIsolationProbe({
            rootDir,
            adapter: {
              ...adapter,
              removePath,
              ensureDir0700: (dir) => {
                adapter.ensureDir0700(dir);
                if (dir === workspaceDir && failure === "chmod") {
                  blocked = true;
                  throw new Error("chmod failed");
                }
              },
              readMode: (dir) => {
                if (dir === workspaceDir && failure === "stat") {
                  blocked = true;
                  return null;
                }
                return adapter.readMode(dir);
              },
            },
          });
          const fake = makeFakeC1Layer();
          const agent = yield* makeWorkerAgent({
            onWipeWorkspace: (dir) => {
              removePath(dir);
              return !adapter.pathExists(dir);
            },
          }).pipe(Effect.provideService(IsolationProbePort, restarted), Effect.provide(fake.layer));
          const workerId = WorkerId.make("mac-01");
          yield* agent.enroll({
            workerId,
            hostName: "mac.local",
            os: "macos",
            capabilities: ["os.macos"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 1,
          });
          const failed = yield* agent
            .acquireLease({
              projectId: PROJECT_ALPHA,
              requestId: FactoryRequestId.make("request"),
              runId: FactoryRunId.make("run"),
              stepId: FactoryStepId.make("step"),
              attemptId: FactoryAttemptId.make("attempt"),
              slotId,
              poolKind,
              emitterId: FactoryEmitterId.make("emitter"),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs: 30_000,
            })
            .pipe(Effect.flip);
          assert.strictEqual(failed.reason, "isolation_error");
          yield* fake.workerRegistry.service.revoke(workerId, "retired");
          assert.isFalse((yield* agent.handleRevocationWipe()).verifiedClean);
          assert.isTrue(NodeFS.existsSync(workspaceDir));
          blocked = false;
          assert.isTrue((yield* agent.handleRevocationWipe()).verifiedClean);
          assert.isFalse(NodeFS.existsSync(workspaceDir));
        } finally {
          NodeFS.rmSync(rootDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("exports live and customizable Effect layers for Wave 2 runtime wiring", () =>
    Effect.gen(function* () {
      const rootDir = makeTempRoot();
      try {
        const customLayer = makeLayer({
          rootDir,
          hostOs: "linux",
          adapter: makeFakeAdapter({ platform: "linux" }),
        });
        const probed = yield* Effect.gen(function* () {
          const service = yield* IsolationProbePort;
          return yield* service.probeHost("linux");
        }).pipe(Effect.provide(customLayer));
        assert.strictEqual(probed.recommendedMode, "os_user_and_exclusive_slot");
        assert.isDefined(isolationProbeLayer);
      } finally {
        NodeFS.rmSync(rootDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "starts a restarted worker with empty leased workspaces and leaves sibling slots intact",
    () =>
      Effect.gen(function* () {
        const rootDir = makeTempRoot();
        try {
          const options = { rootDir, adapter: makeFakeAdapter({}) };
          const first = makeIsolationProbe(options);
          const restarted = makeIsolationProbe(options);
          const leftovers = [];
          for (const pool of ["headless", "interactive"] as const) {
            const slot = SlotId.make("mac-01:" + pool + ":1");
            const sibling = SlotId.make("mac-01:" + pool + ":2");
            const previous = yield* first.prepareProjectBoundary(PROJECT_ALPHA, pool, slot);
            const other = yield* first.prepareProjectBoundary(PROJECT_ALPHA, pool, sibling);
            for (const boundary of [previous, other]) {
              NodeFS.writeFileSync(NodePath.join(boundary.workspaceDir, "checkout"), "old run");
            }
            const next = yield* restarted.prepareProjectBoundary(PROJECT_ALPHA, pool, slot);
            leftovers.push(...NodeFS.readdirSync(next.workspaceDir));
            assert.deepStrictEqual(NodeFS.readdirSync(other.workspaceDir), ["checkout"]);
          }
          assert.deepStrictEqual(leftovers, []);
        } finally {
          NodeFS.rmSync(rootDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R2-S2-13 & N-5: teardownInteractiveSlot removes the target slot's bound interactive dir while leaving sibling projects' interactive dirs intact",
    () =>
      Effect.gen(function* () {
        const rootDir = makeTempRoot();
        try {
          const probe = makeIsolationProbe({
            rootDir,
            hostOs: "macos",
            adapter: makeFakeAdapter({ platform: "darwin" }),
          });

          const build1 = yield* probe.prepareProjectBoundary(
            PROJECT_ALPHA,
            "headless",
            SlotId.make("mac-01:headless:1"),
          );
          const build2 = yield* probe.prepareProjectBoundary(
            PROJECT_ALPHA,
            "headless",
            SlotId.make("mac-01:headless:2"),
          );
          assert.notStrictEqual(build1.workspaceDir, build2.workspaceDir);

          const slotBeta = SlotId.make("mac-01:interactive:2");
          const alphaBoundary = yield* probe.prepareProjectBoundary(
            PROJECT_ALPHA,
            "interactive",
            SLOT_MAC_1,
          );
          const betaBoundary = yield* probe.prepareProjectBoundary(
            PROJECT_BETA,
            "interactive",
            slotBeta,
          );
          const alphaMarker = NodePath.join(alphaBoundary.workspaceDir, "active-session.txt");
          const betaMarker = NodePath.join(betaBoundary.workspaceDir, "active-session.txt");
          NodeFS.writeFileSync(alphaMarker, "alpha-in-use");
          NodeFS.writeFileSync(betaMarker, "beta-in-use");
          const siblingSlot = SlotId.make("mac-01:interactive:3");
          const sibling = yield* probe.prepareProjectBoundary(
            PROJECT_ALPHA,
            "interactive",
            siblingSlot,
          );
          const siblingMarker = NodePath.join(sibling.workspaceDir, "sibling-session.txt");
          NodeFS.writeFileSync(siblingMarker, "still-running");

          const slotDir = NodePath.join(rootDir, "slots", "mac-01_interactive_1");
          NodeFS.mkdirSync(NodePath.join(slotDir, "tmp"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(slotDir, "tmp", "scratch.txt"), "wipe-me");

          const report = yield* probe.teardownInteractiveSlot(SLOT_MAC_1);
          assert.isTrue(report.clean);
          assert.isFalse(NodeFS.existsSync(NodePath.join(slotDir, "tmp")));
          // Target slot's bound interactive dir MUST be removed on teardown (N-5).
          assert.isFalse(NodeFS.existsSync(alphaBoundary.workspaceDir));
          assert.isFalse(NodeFS.existsSync(alphaMarker));
          // Sibling project's active interactive workspace MUST remain intact (R2-S2-13).
          assert.isTrue(NodeFS.existsSync(betaBoundary.workspaceDir));
          assert.isTrue(NodeFS.existsSync(betaMarker));
          assert.isTrue(NodeFS.existsSync(siblingMarker), "same-project sibling slot was wiped");
          assert.isTrue((yield* probe.teardownInteractiveSlot(siblingSlot)).clean);
          assert.isFalse(NodeFS.existsSync(siblingMarker));
        } finally {
          NodeFS.rmSync(rootDir, { recursive: true, force: true });
        }
      }),
  );
});
