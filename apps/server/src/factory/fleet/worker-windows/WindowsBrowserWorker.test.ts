// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 hashes for web verification criteria.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import type { WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { makeFakeB2Layer } from "../../verification/fakes/FakeVerificationPorts.ts";
import { VerdictPort } from "../../evidence/verdicts/VerdictPort.ts";
import { makeFakeC1Layer } from "../fakes/FakeFleetPorts.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import { WEB_VERIFIER_MANIFEST } from "../../plugins/verifiers/web/manifest.ts";
import { layerFakeWebAccountProvider } from "../../plugins/verifiers/web/WebAccountProvider.ts";
import {
  MINIMAL_PNG_BYTES,
  makeFakeWebBrowserDriver,
} from "../../plugins/verifiers/web/WebBrowserDriver.ts";
import * as WebVerifierPlugin from "../../plugins/verifiers/web/WebVerifierPlugin.ts";
import { runFleetMigrations } from "../registry/FleetMigrations.ts";
import * as WorkerRegistry from "../registry/WorkerRegistry.ts";
import * as WorkerAgent from "../worker/WorkerAgent.ts";
import * as WindowsBrowserWorker from "./WindowsBrowserWorker.ts";

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const PROJECT_ID = ProjectId.make("proj:react-web");
const REQUEST_ID = FactoryRequestId.make("req:win-web-1");
const RUN_ID = FactoryRunId.make("run:win-web-1");
const STEP_ID = FactoryStepId.make("step:win-verify");
const ATTEMPT_ID = FactoryAttemptId.make("attempt:win-1");
const INTENT_REV = FactoryIntentRevision.make(1);
const OWNER = SteeringAuthorId.make("environment-owner");
const HEAD_REV = TrimmedNonEmptyString.make("1234567890abcdef1234567890abcdef12345678");
const BUILD_ID = TrimmedNonEmptyString.make("web-build:00112233445566778899aabb");

const HEALTHY_WINDOWS_DIAGNOSTICS: WindowsBrowserWorker.WindowsSessionDiagnostics = {
  sessionId: 2,
  sessionName: "Console",
  isInteractiveDesktop: true,
  desktopLocked: false,
  powerState: "awake",
  captureAvailable: true,
  chromiumExecutable: "C:\\Program Files\\Chromium\\Application\\chrome.exe",
  chromiumVersion: "136.0.0.0",
  checkedAtMs: 1_700_000_000_000,
  warnings: [],
};

const WEB_PRESET: WebVerifierPresetConfig = {
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("vite-react-web-windows"),
  platform: "web",
  buildCommand: TrimmedNonEmptyString.make("pnpm build"),
  previewCommand: TrimmedNonEmptyString.make("pnpm preview --port 4173"),
  targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173"),
  browserDriver: "chromium",
  headless: true, // WindowsBrowserWorker forces headed interactive Chromium (`headless: false`).
  accountProvider: { mode: "none" },
  login: { mode: "none" },
  timeoutMs: 30_000,
};

const makeWebCriterion = (id: string, expectationText: string): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: INTENT_REV,
  platform: "web",
  title: TrimmedNonEmptyString.make("React Web checkout CTA"),
  expectationText: TrimmedNonEmptyString.make(expectationText),
  textSha256: sha256(expectationText),
  scopeStepIds: [STEP_ID],
  createdAtMs: 1_700_000_000_000,
});

describe("WindowsBrowserWorker (E-3 Interactive User-Session Windows Browser Worker)", () => {
  it.effect(
    "enrolls strictly with [os.windows, browser.chromium, node.build], rejects ios.simulator, and runs B2 React Web pack headed",
    () => {
      let currentDiagnostics = HEALTHY_WINDOWS_DIAGNOSTICS;
      let probeFailed = false;
      const fakeC1 = makeFakeC1Layer();
      const fakeB2 = makeFakeB2Layer();
      const fakeBrowser = makeFakeWebBrowserDriver({
        inspect: () => ({
          url: "http://127.0.0.1:4173",
          httpStatus: 200,
          title: "Storefront",
          visibleText: "Checkout Ready",
          domHtml: "<html><body><main>Checkout Ready</main></body></html>",
          consoleErrors: [],
          networkErrors: [],
          layoutIssues: [],
          screenshotPng: MINIMAL_PNG_BYTES,
          elements: {},
          assertionsExecuted: 2,
        }),
      });

      const webVerifierLayer = WebVerifierPlugin.layer.pipe(
        Layer.provideMerge(fakeB2.layer),
        Layer.provideMerge(fakeBrowser.layer),
        Layer.provideMerge(layerFakeWebAccountProvider()),
        Layer.provideMerge(
          WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
            headRevision: HEAD_REV,
            buildId: BUILD_ID,
          })),
        ),
      );
      const registry = WorkerRegistry.layerWith({ signingSecret: "windows-test" }).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      const workerAgentLayer = WorkerAgent.makeLayer().pipe(
        Layer.provideMerge(registry),
        Layer.provideMerge(fakeC1.layer),
      );
      const probeLayer = WindowsBrowserWorker.makeFakeWindowsSessionProbe(() =>
        probeFailed
          ? Effect.fail(
              new WindowsBrowserWorker.WindowsBrowserWorkerError({
                reason: "probe_failed",
                message: "Session probe timed out",
              }),
            )
          : currentDiagnostics,
      );
      const testLayer = WindowsBrowserWorker.layer.pipe(
        Layer.provideMerge(workerAgentLayer),
        Layer.provideMerge(probeLayer),
        Layer.provideMerge(webVerifierLayer),
      );

      return Effect.gen(function* () {
        yield* runFleetMigrations();
        const winWorker = yield* WindowsBrowserWorker.WindowsBrowserWorker;
        const verdictPort = yield* VerdictPort;

        // Refuses any attempt to advertise ios.simulator or macOS/Linux capabilities.
        const badIos = yield* Effect.result(
          winWorker.enroll({
            workerId: WorkerId.make("win-bad-1"),
            hostName: "win-runner-01.example.local",
            capabilities: ["os.windows", "ios.simulator", "node.build"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 2,
          }),
        );
        assert.strictEqual(badIos._tag, "Failure");
        if (badIos._tag === "Failure") {
          assert.strictEqual(badIos.failure.reason, "invalid_capability_profile");
        }

        // Enrolls cleanly with strict E-3 capabilities.
        const enrolled = yield* winWorker.enroll({
          workerId: WorkerId.make("win-runner-01"),
          hostName: "win-runner-01.example.local",
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });
        assert.strictEqual(enrolled.worker.os, "windows");
        assert.deepStrictEqual(
          [...enrolled.advertisedCapabilities],
          [...WindowsBrowserWorker.WINDOWS_BROWSER_WORKER_CAPABILITIES],
        );
        assert.isFalse(enrolled.advertisedCapabilities.includes("ios.simulator"));

        for (const chromiumExecutable of [null, "   "]) {
          currentDiagnostics = { ...HEALTHY_WINDOWS_DIAGNOSTICS, chromiumExecutable };
          const missing = yield* winWorker.diagnoseAndCheckIn();
          assert.deepStrictEqual(missing.checkIn.checkIn?.worker.blockedPools, ["interactive"]);
          assert.isTrue(missing.healthReport.blocksInteractive);
          assert.isFalse(missing.healthReport.blocksHeadless);
        }
        currentDiagnostics = HEALTHY_WINDOWS_DIAGNOSTICS;
        const recovered = yield* winWorker.diagnoseAndCheckIn();
        assert.isUndefined(recovered.checkIn.checkIn?.worker.blockedPools);
        assert.isFalse(recovered.healthReport.blocksInteractive);
        assert.include(recovered.checkIn.checkIn?.worker.capabilities ?? [], "browser.chromium");

        probeFailed = true;
        assert.strictEqual(
          (yield* Effect.flip(winWorker.diagnoseAndCheckIn())).reason,
          "probe_failed",
        );
        const agent = yield* WorkerAgent.WorkerAgent;
        const unverified = yield* agent.getState();
        assert.deepStrictEqual(unverified.worker?.blockedPools, ["interactive"]);
        assert.isTrue(unverified.health.blocksInteractive);
        probeFailed = false;
        assert.isUndefined(
          (yield* winWorker.diagnoseAndCheckIn()).checkIn.checkIn?.worker.blockedPools,
        );

        // Freeze a web criterion and execute the B2 React Web pack headed on Windows.
        const criterion = makeWebCriterion("crit:web:cta", "Page renders 'Checkout Ready'.");
        yield* verdictPort.freezeCriteria({
          requestId: REQUEST_ID,
          intentRevision: INTENT_REV,
          criteria: [criterion],
        });

        const pack: WindowsBrowserWorker.RunWindowsWebPackInput = {
          verification: {
            requestId: REQUEST_ID,
            runId: RUN_ID,
            stepId: STEP_ID,
            attemptId: ATTEMPT_ID,
            projectId: PROJECT_ID,
            intentRevision: INTENT_REV,
            headRevision: HEAD_REV,
            buildId: BUILD_ID,
            repoPath: TrimmedNonEmptyString.make("C:\\factory\\workspaces\\react-web"),
            viewers: [OWNER],
            criteria: [criterion],
            preset: WEB_PRESET,
          },
        };
        const packResult = yield* winWorker.runWebVerificationPack(pack);
        assert.isFalse(packResult.effectiveHeadless);
        assert.strictEqual(packResult.output.platform, "web");
        assert.strictEqual(packResult.output.observations[0]?.verdict, "pass");
        const evaluated = yield* verdictPort.evaluateRun({
          requestId: REQUEST_ID,
          runId: RUN_ID,
        });
        assert.isTrue(evaluated.acceptance.accepted);

        // Locking the Windows desktop degrades fleet health to `screen_lock` and blocks headed runs.
        currentDiagnostics = {
          ...HEALTHY_WINDOWS_DIAGNOSTICS,
          desktopLocked: true,
          captureAvailable: false,
        };
        const lockedCheckIn = yield* winWorker.diagnoseAndCheckIn();
        assert.strictEqual(lockedCheckIn.healthReport.signal, "screen_lock");
        assert.isTrue(lockedCheckIn.healthReport.blocksInteractive);

        const lockedPack = yield* Effect.flip(winWorker.runWebVerificationPack(pack));
        assert.strictEqual(lockedPack.reason, "desktop_locked");

        currentDiagnostics = HEALTHY_WINDOWS_DIAGNOSTICS;
        const workers = yield* WorkerRegistryPort;
        const runPack = () =>
          winWorker.runWebVerificationPack(pack).pipe(
            Effect.as("started"),
            Effect.catch((error) => Effect.succeed(error.reason)),
          );
        const eligibility = {
          workerId: enrolled.worker.workerId,
          labels: enrolled.worker.labels,
          capabilities: enrolled.advertisedCapabilities,
          allowedProjectIds: [PROJECT_ID],
        };
        const opened = fakeBrowser.stats().openedSessions;
        yield* workers.updateLabels({ ...eligibility, capabilities: ["os.windows", "node.build"] });
        const disabled = yield* runPack();
        yield* workers.updateLabels({
          ...eligibility,
          allowedProjectIds: [ProjectId.make("other")],
        });
        const reassigned = yield* runPack();
        assert.deepStrictEqual(
          [disabled, reassigned, fakeBrowser.stats().openedSessions - opened],
          ["worker_error", "worker_error", 0],
        );
        yield* workers.updateLabels(eligibility);
        assert.strictEqual(yield* runPack(), "started");
        const checked = yield* Deferred.make<void>();
        const deliver = yield* Deferred.make<void>();
        let hold = true;
        const delayed = yield* WindowsBrowserWorker.makeWindowsBrowserWorker().pipe(
          Effect.provideService(WorkerAgent.WorkerAgent, {
            ...agent,
            checkIn: () =>
              agent.checkIn().pipe(
                Effect.tap(() => {
                  if (!hold) return Effect.void;
                  hold = false;
                  return Deferred.succeed(checked, undefined).pipe(
                    Effect.andThen(Deferred.await(deliver)),
                  );
                }),
              ),
          }),
        );
        const beforeLock = fakeBrowser.stats().openedSessions;
        const pending = yield* Effect.forkChild(
          Effect.result(delayed.runWebVerificationPack(pack)),
        );
        yield* Deferred.await(checked);
        currentDiagnostics = { ...HEALTHY_WINDOWS_DIAGNOSTICS, desktopLocked: true };
        yield* delayed.diagnoseAndCheckIn();
        yield* Deferred.succeed(deliver, undefined);
        const stale = yield* Fiber.join(pending);
        assert.strictEqual(fakeBrowser.stats().openedSessions, beforeLock);
        assert.strictEqual(stale._tag, "Failure");
        currentDiagnostics = HEALTHY_WINDOWS_DIAGNOSTICS;
        yield* workers.drain(enrolled.worker.workerId);
        const drained = yield* runPack();
        yield* workers.revoke(enrolled.worker.workerId, "retired");
        const revoked = yield* runPack();
        assert.deepStrictEqual([drained, revoked], ["worker_error", "worker_error"]);
        assert.isTrue((yield* agent.getState()).revoked);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect.each([
    ["healthy", "heartbeat"],
    ["failed", "heartbeat"],
    ["healthy", "enrollment"],
    ["failed", "enrollment"],
  ] as const)("ignores a delayed %s session probe after a newer %s", ([earlier, newer]) =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer();
      const agent = yield* WorkerAgent.makeWorkerAgent().pipe(Effect.provide(fake.layer));
      const inspected = yield* Deferred.make<void>();
      const deliver = yield* Deferred.make<void>();
      let calls = 0;
      const win = yield* WindowsBrowserWorker.makeWindowsBrowserWorker().pipe(
        Effect.provideService(WorkerAgent.WorkerAgent, agent),
        Effect.provideService(WebVerifierPlugin.WebVerifierPlugin, {
          manifest: WEB_VERIFIER_MANIFEST,
          verify: () => Effect.die("unexpected browser run"),
        }),
        Effect.provide(
          WindowsBrowserWorker.makeFakeWindowsSessionProbe(() =>
            Effect.gen(function* () {
              if (++calls === 1) return HEALTHY_WINDOWS_DIAGNOSTICS;
              if (calls === 2) {
                yield* Deferred.succeed(inspected, undefined);
                yield* Deferred.await(deliver);
                if (earlier === "failed") {
                  return yield* new WindowsBrowserWorker.WindowsBrowserWorkerError({
                    reason: "probe_failed",
                    message: "Timed out",
                  });
                }
                return HEALTHY_WINDOWS_DIAGNOSTICS;
              }
              return {
                ...HEALTHY_WINDOWS_DIAGNOSTICS,
                desktopLocked: newer === "heartbeat" && earlier === "healthy",
              };
            }),
          ),
        ),
      );
      const config = {
        hostName: "win.local",
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      };
      const enrolled = yield* win.enroll(config);
      const pending = yield* Effect.forkChild(Effect.result(win.diagnoseAndCheckIn()));
      yield* Deferred.await(inspected);
      if (newer === "enrollment") {
        yield* agent.reportHealthSignal("screen_lock");
        yield* fake.workerRegistry.service.revoke(enrolled.worker.workerId, "retired");
        yield* agent.handleRevocationWipe();
        yield* win.enroll(config);
        assert.strictEqual((yield* agent.getState()).health.signal, "healthy");
      } else {
        yield* win.diagnoseAndCheckIn();
      }
      const latest = yield* agent.getState();
      yield* Deferred.succeed(deliver, undefined);
      const late = yield* Fiber.join(pending);
      const current = yield* agent.getState();
      assert.deepStrictEqual(current.health, latest.health);
      assert.deepStrictEqual(current.worker, latest.worker);
      assert.strictEqual(late._tag, "Failure");
    }),
  );

  it.effect(
    "rejects non-interactive Session 0 (Windows Service), sleep state, and missing Chromium diagnostics",
    () =>
      Effect.gen(function* () {
        const session0Diag: WindowsBrowserWorker.WindowsSessionDiagnostics = {
          ...HEALTHY_WINDOWS_DIAGNOSTICS,
          sessionId: 0,
          sessionName: "Services",
          isInteractiveDesktop: false,
          captureAvailable: false,
        };
        assert.strictEqual(
          WindowsBrowserWorker.deriveHealthSignalFromWindowsDiagnostics(session0Diag).signal,
          "lost_capture_permission",
        );

        const sleepDiag: WindowsBrowserWorker.WindowsSessionDiagnostics = {
          ...HEALTHY_WINDOWS_DIAGNOSTICS,
          powerState: "sleep",
        };
        assert.strictEqual(
          WindowsBrowserWorker.deriveHealthSignalFromWindowsDiagnostics(sleepDiag).signal,
          "sleep",
        );

        const fakeC1 = makeFakeC1Layer();
        const fakeB2 = makeFakeB2Layer();
        const fakeBrowser = makeFakeWebBrowserDriver();
        const layerSession0 = WindowsBrowserWorker.makeLayer().pipe(
          Layer.provideMerge(WorkerAgent.makeLayer().pipe(Layer.provideMerge(fakeC1.layer))),
          Layer.provideMerge(WindowsBrowserWorker.makeFakeWindowsSessionProbe(() => session0Diag)),
          Layer.provideMerge(
            WebVerifierPlugin.layer.pipe(
              Layer.provideMerge(fakeB2.layer),
              Layer.provideMerge(fakeBrowser.layer),
              Layer.provideMerge(layerFakeWebAccountProvider()),
              Layer.provideMerge(
                WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
                  headRevision: HEAD_REV,
                  buildId: BUILD_ID,
                })),
              ),
            ),
          ),
        );

        const enrolled = yield* Effect.gen(function* () {
          const w = yield* WindowsBrowserWorker.WindowsBrowserWorker;
          return yield* Effect.result(
            w.enroll({
              hostName: "win-service-01",
              interactiveSlotsTotal: 1,
              headlessSlotsTotal: 1,
            }),
          );
        }).pipe(Effect.provide(layerSession0));
        assert.strictEqual(enrolled._tag, "Failure");
        if (enrolled._tag === "Failure") {
          assert.strictEqual(enrolled.failure.reason, "session_0_noninteractive");
        }

        // Verify live probe, factory, and capability validator exports remain wired for Wave 2.
        assert.isDefined(WindowsBrowserWorker.layerLiveWindowsSessionProbe);
        assert.isDefined(WindowsBrowserWorker.makeLiveWindowsSessionProbe());
        assert.isDefined(WindowsBrowserWorker.makeWindowsBrowserWorker);
        const validCaps = yield* WindowsBrowserWorker.validateWindowsWorkerCapabilities();
        assert.deepStrictEqual([...validCaps], ["os.windows", "browser.chromium", "node.build"]);
      }),
  );
});
