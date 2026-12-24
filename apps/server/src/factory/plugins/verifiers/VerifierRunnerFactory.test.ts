// oxlint-disable effecttsgo/node-builtin-import -- Uses node:child_process/crypto/fs/os/path for deterministic test workspaces and SHA-256 hashes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { compareWebChecks } from "../../verification/CompareWebChecks.ts";
import { retainBuild } from "../../preview/BuildFiles.ts";
import * as Isolation from "../../verification/CandidateIsolation.ts";
import { expect, vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import {
  type VerifierRunInput,
  type WebVerifierPresetConfig,
  VerifierPresetConfig,
} from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Ideation from "../../ideation/IdeationEngine.ts";
import { runFactoryIdeationMigrations } from "../../ideation/IdeationMigrations.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../../config.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as B2Runtime from "../../verification/VerificationRuntime.ts";
import { FactoryCoordinator } from "../../FactoryCoordinator.ts";
import { LeasePort } from "../../fleet/leases/LeasePort.ts";
import * as Ledger from "../../execution/ExecutionLedgerStore.ts";
import { ProjectRoleError, ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import {
  makeFakeB2Layer,
  makeFakeVerdictPort,
} from "../../verification/fakes/FakeVerificationPorts.ts";
import { PluginHostPort } from "../host/PluginHostPort.ts";
import { VerdictPort, VerdictPortError } from "../../evidence/verdicts/VerdictPort.ts";
import { SteeringTemplateUses } from "../../steering/templates/SteeringTemplateUses.ts";
import { runFactoryPluginMigrations } from "../host/PluginMigrations.ts";
import * as PluginRegistry from "../host/PluginRegistry.ts";
import * as VerifierLauncher from "../host/VerifierLauncher.ts";
import { makeFakeAndroidEmulatorDriver } from "./android/AndroidEmulatorDriver.ts";
import { testApk } from "./android/apkFixture.ts";
import {
  androidSdkFolder,
  LSOF_BIN,
  makeMobileBuildReuse,
  scrubBuildOutput,
} from "./MobileBuild.ts";
import { computeAndroidApkBuildIdentity } from "./android/AndroidVerifierPlugin.ts";
import { ANDROID_VERIFIER_MANIFEST, ANDROID_VERIFIER_PLUGIN_NAME } from "./android/manifest.ts";
import { makeFakeIosAccountProvider } from "./ios/IosAccountProvider.ts";
import { makeFakeIosSimulatorDriver } from "./ios/IosSimulatorDriver.ts";
import { IOS_VERIFIER_MANIFEST, IOS_VERIFIER_PLUGIN_NAME } from "./ios/manifest.ts";
import {
  buildMobileAtHead,
  makeProductionVerifierRunners,
  readAnnotatedScreen,
  runPresetBuildAtRevision,
  webBuildToolProblem,
  validateVerifierCandidateInput,
  type ProductionVerifierRunOutput,
} from "./VerifierRunnerFactory.ts";
import { readCommittedWebsite } from "./PlainSite.ts";
import { WEB_VERIFIER_MANIFEST, WEB_VERIFIER_PLUGIN_NAME } from "./web/manifest.ts";
import { makeFakeWebAccountProvider } from "./web/WebAccountProvider.ts";
import { makeFakeWebBrowserDriver, MINIMAL_PNG_BYTES } from "./web/WebBrowserDriver.ts";
import { computeBuildDirectoryDigest } from "./web/WebVerifierPlugin.ts";

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const PROJECT_ID = ProjectId.make("proj:runner-factory");
const REQUEST_ID = FactoryRequestId.make("req:rf-1");
const RUN_ID = FactoryRunId.make("run:rf-1");
const STEP_ID = FactoryStepId.make("step:verify");
const ATTEMPT_ID = FactoryAttemptId.make("attempt:rf-1");
const INTENT_REV = FactoryIntentRevision.make(1);
const OWNER = SteeringAuthorId.make("environment-owner");
const VALID_HEAD = TrimmedNonEmptyString.make("abcdef1234567890abcdef1234567890abcdef12");
const VALID_BUILD = TrimmedNonEmptyString.make("web-build:11223344556677889900aabb");

const VALID_WEB_PRESET = {
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("react-web-vite"),
  platform: "web",
  buildCommand: TrimmedNonEmptyString.make("pnpm build"),
  previewCommand: TrimmedNonEmptyString.make("pnpm preview"),
  targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173"),
  accountProvider: { mode: "none" },
  login: { mode: "none" },
} satisfies WebVerifierPresetConfig;

const makeWebCriterion = (id: string, expectationText: string): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: INTENT_REV,
  platform: "web",
  title: TrimmedNonEmptyString.make("Web check"),
  expectationText: TrimmedNonEmptyString.make(expectationText),
  textSha256: sha256(expectationText),
  scopeStepIds: [STEP_ID],
  createdAtMs: 1_700_000_000_000,
});

const makeValidWebInput = (overrides?: Partial<VerifierRunInput>): VerifierRunInput => ({
  requestId: REQUEST_ID,
  runId: RUN_ID,
  stepId: STEP_ID,
  attemptId: ATTEMPT_ID,
  projectId: PROJECT_ID,
  intentRevision: INTENT_REV,
  headRevision: VALID_HEAD,
  buildId: VALID_BUILD,
  repoPath: TrimmedNonEmptyString.make("/workspace/candidate-app"),
  viewers: [OWNER],
  criteria: [makeWebCriterion("crit:web:1", "Page displays 'Archive'")],
  preset: VALID_WEB_PRESET,
  ...overrides,
});

const webRunners = (browser: ReturnType<typeof makeFakeWebBrowserDriver>) =>
  makeProductionVerifierRunners({
    web: {
      browserDriver: browser.service,
      accountProvider: makeFakeWebAccountProvider(),
      targetInspector: {
        inspectTarget: () => Effect.succeed({ headRevision: VALID_HEAD, buildId: VALID_BUILD }),
      },
      serveImmutableBuildDir: false,
    },
    enableIos: false,
    enableAndroid: false,
  }).verifierRunners;

it.effect.each([
  "unchanged",
  "changed",
  "unrelated platform",
  "lease lost",
  "unavailable first",
  "unavailable last",
  "crash first",
  "fail first",
  "both pass",
  "invalid first",
  "invalid last",
  "store last",
  "added during browser check",
  "added during final report",
  "proof lost before final report",
  "unavailable after restart",
] as const)("checks the committed preset after reopening a queued verification (%s)", (preset) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync("/tmp/t3-queued-verifier-")),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const sqlite = NodeSqliteClient.layer({ filename: NodePath.join(root, "factory.sqlite") });
    const runtime = B2Runtime.layerWith({ verifierRunners: [] }).pipe(
      Layer.provide(Layer.effectDiscard(runMigrations())),
      Layer.provideMerge(Ledger.layerWith({ checkBuilds: false })),
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(root, NodePath.join(root, "server")),
          sqlite,
          Layer.mock(FactoryCoordinator, {
            currentIntentRevision: () => Effect.succeed(INTENT_REV),
          }),
          Layer.mock(LeasePort, { verifyActiveFence: () => Effect.succeed({ valid: true }) }),
        ),
      ),
      Layer.provideMerge(Ideation.layer.pipe(Layer.provide(sqlite))),
      Layer.provide(NodeServices.layer),
    );
    const input = makeValidWebInput();
    const bind = (path: string) =>
      Effect.gen(function* () {
        return yield* (yield* PluginHostPort).bindProject({
          projectId: PROJECT_ID,
          pluginName: WEB_VERIFIER_PLUGIN_NAME,
          enabled: true,
          config: { ...VALID_WEB_PRESET, targetUrl: VALID_WEB_PRESET.targetUrl + path },
        });
      });

    const extra = {
      ...WEB_VERIFIER_MANIFEST,
      name: TrimmedNonEmptyString.make(
        preset.endsWith(" last") ? "other.verifier.web" : "extra.verifier.web",
      ),
    };
    const addVerifier = (plugins: PluginHostPort["Service"]) =>
      Effect.gen(function* () {
        yield* plugins.registerPlugin(extra);
        yield* plugins.bindProject({
          projectId: PROJECT_ID,
          pluginName: extra.name,
          enabled: true,
          config: preset.startsWith("invalid")
            ? { ...VALID_WEB_PRESET, buildCommand: "true" }
            : VALID_WEB_PRESET,
        });
      });
    const candidate = yield* Effect.gen(function* () {
      const verdicts = yield* VerdictPort;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      yield* bind("/checkout");
      if (preset === "unavailable after restart") {
        const reviews = yield* Ideation.IdeationEngine;
        yield* reviews.startSession({
          sessionId: "sess:queued",
          projectId: PROJECT_ID,
          requestId: REQUEST_ID,
          ownerActorId: OWNER,
        });
        yield* reviews.submitScreenshotAnnotations({
          projectId: PROJECT_ID,
          requestId: REQUEST_ID,
          artifactId: "art:prior",
          artifactSha256: "c".repeat(64),
          headSha: "deadbeef0001",
          buildId: "prior",
          criterionId: "crit:web:1",
          intentRevision: 0,
          authorId: OWNER,
          submissionId: "sub:queued",
          marks: [{ n: 1, kind: "pin", x: 0.2, y: 0.6, comment: 'Show "Archive"' }],
        });
      }
      if (preset.endsWith(" first") || preset.endsWith(" last") || preset === "both pass") {
        yield* addVerifier(yield* PluginHostPort);
      }
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: INTENT_REV,
        criteria: [makeWebCriterion("crit:web:1", "Page displays 'Vite + React'")],
      });
      const correlation = yield* ledger.createCorrelation({
        correlationId: "corr:queued",
        projectId: PROJECT_ID,
        requestId: REQUEST_ID,
        interpretedRunId: RUN_ID,
        intentRevision: INTENT_REV,
        status: "running",
      });
      const manifest = {
        baselineFindings: [],
        candidateId: "cand:queued",
        correlationId: correlation.correlationId,
        projectId: PROJECT_ID,
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_ID,
        attemptId: ATTEMPT_ID,
        workerId: "worker",
        leaseId: "lease",
        leaseFence: 1,
        baseSha: "base",
        headSha: VALID_HEAD,
        branchName: "candidate",
        workspacePath: input.repoPath,
        buildId: VALID_BUILD,
        buildDigest: sha256("candidate"),
        changedPaths: ["index.html"],
      };
      if (preset === "lease lost") {
        const lost = yield* Effect.flip(
          ledger.recordCandidateManifest({
            ...manifest,
            verifyLease: Effect.fail({ message: "lease lost" }),
          }),
        );
        assert.strictEqual(lost.reason, "conflict");
        assert.isUndefined(yield* ledger.getCandidateVerification(manifest.candidateId));
      }
      return yield* ledger.recordCandidateManifest(manifest);
    }).pipe(Effect.provide(runtime));

    yield* Effect.gen(function* () {
      const pipeline = yield* B2Runtime.FactoryVerificationPipeline;
      if (preset === "changed") yield* bind("/different");
      if (preset === "unrelated platform") {
        const plugins = yield* PluginHostPort;
        yield* plugins.bindProject({
          projectId: PROJECT_ID,
          pluginName: IOS_VERIFIER_PLUGIN_NAME,
          enabled: true,
          config: {
            schemaVersion: 1,
            presetId: "ios",
            platform: "ios",
            buildCommand: "pnpm ios",
            bundleId: "local.fixture",
            appLinkSchemes: [],
            accountProvider: { mode: "none" },
            login: { mode: "none" },
          },
        });
      }
      const browser = makeFakeWebBrowserDriver();
      if (preset === "store last") {
        const verdicts = yield* VerdictPort;
        const submit = verdicts.submit;
        vi.spyOn(verdicts, "submit").mockImplementation((input) =>
          input.pluginName === extra.name
            ? Effect.fail(new VerdictPortError({ reason: "store", message: "Write failed" }))
            : submit(input),
        );
      }
      const runners = [...webRunners(browser)];
      if (preset === "added during browser check") {
        const change = addVerifier(yield* PluginHostPort).pipe(Effect.orDie);
        const web = runners[0]!;
        runners[0] = {
          ...web,
          run: (request, ctx) => web.run(request, ctx).pipe(Effect.tap(() => change)),
        };
      }
      if (preset === "added during final report") {
        const change = addVerifier(yield* PluginHostPort).pipe(Effect.orDie);
        const verdicts = yield* VerdictPort;
        const evaluate = verdicts.evaluateRun;
        vi.spyOn(verdicts, "evaluateRun").mockImplementationOnce((request) =>
          evaluate(request).pipe(Effect.tap(() => change)),
        );
      }
      if (preset === "proof lost before final report") {
        const verdicts = yield* VerdictPort;
        const evaluate = verdicts.evaluateRun;
        const hash = NodeCrypto.createHash("sha256").update(MINIMAL_PNG_BYTES).digest("hex");
        vi.spyOn(verdicts, "evaluateRun").mockImplementationOnce((request) => {
          NodeFS.unlinkSync(NodePath.join(root, "server", "userdata", "factory", "evidence", hash));
          return evaluate(request);
        });
      }
      if (preset === "fail first" || preset === "crash first" || preset === "both pass") {
        const [web] = webRunners(makeFakeWebBrowserDriver());
        runners.push({
          manifest: extra,
          run: (request, ctx) =>
            preset === "crash first"
              ? Effect.fail(
                  new VerifierLauncher.VerifierLauncherError({
                    reason: "runner_failed",
                    message: "Stopped during the first check",
                  }),
                )
              : web!.run(request, ctx).pipe(
                  Effect.map((output) => ({
                    ...output,
                    pluginName: extra.name,
                    observations: output.observations.map((observation) =>
                      preset === "fail first"
                        ? { ...observation, verdict: "fail" as const, observed: "Wrong banner" }
                        : observation,
                    ),
                  })),
                ),
        });
      }
      const result = yield* pipeline.runVerificationForAttempt({
        ...input,
        candidateId: candidate.candidateId,
        runners: preset === "unavailable after restart" ? [] : runners,
      });
      if (preset === "changed") {
        assert.isNull(result.evaluation);
        assert.isTrue(result.skipped);
        assert.deepStrictEqual(browser.stats().inspectedUrls, []);
      } else if (preset.startsWith("added during")) {
        if (preset === "added during browser check") {
          const report = yield* (yield* VerdictPort).evaluateRun({
            requestId: REQUEST_ID,
            runId: RUN_ID,
          });
          assert.isFalse(report.acceptance.accepted);
        }
        assert.isTrue(result.skipped);
        assert.isNull(result.evaluation);
        assert.include(result.reason ?? "", "connection changed");
        assert.lengthOf(browser.stats().inspectedUrls, 1);
      } else if (preset === "proof lost before final report") {
        assert.isTrue(result.skipped);
        assert.isNull(result.evaluation);
        assert.include(result.reason ?? "", "proof");
      } else if (preset.startsWith("invalid") || preset === "store last") {
        assert.isTrue(result.skipped);
        assert.isNull(result.evaluation);
      } else if (preset === "fail first") {
        assert.isFalse(result.evaluation?.acceptance.accepted);
        assert.strictEqual(result.evaluation?.accounting.failed, 1);
      } else if (preset.startsWith("unavailable") || preset === "crash first") {
        assert.isFalse(result.evaluation?.acceptance.accepted);
        assert.strictEqual(result.evaluation?.accounting.blocked, 1);
        assert.strictEqual(result.evaluation?.verdicts[0]?.blockedCause, "driver_unavailable");
        if (preset === "unavailable after restart") {
          const [review] = yield* (yield* Ideation.IdeationEngine).listScreenshotAnnotations({
            projectId: PROJECT_ID,
            requestId: REQUEST_ID,
          });
          assert.strictEqual(review?.dispositions[0]?.result, "unchecked");
        }
      } else {
        assert.isTrue(result.evaluation?.acceptance.accepted);
        if (preset === "both pass") assert.lengthOf(result.launchedPlugins, 2);
        assert.deepStrictEqual(browser.stats().inspectedUrls, [
          VALID_WEB_PRESET.targetUrl + "/checkout",
        ]);
      }
    }).pipe(Effect.provide(runtime));
  }).pipe(Effect.scoped),
);

it.effect.each(["empty", "unavailable", "unconfigured"] as const)(
  "blocks before launch when proof readers are %s",
  (roster) =>
    Effect.gen(function* () {
      const plugins = yield* PluginHostPort;
      const verdicts = yield* VerdictPort;
      const pipeline = yield* B2Runtime.FactoryVerificationPipeline;
      yield* plugins.bindProject({
        projectId: PROJECT_ID,
        pluginName: WEB_VERIFIER_PLUGIN_NAME,
        enabled: true,
        config: VALID_WEB_PRESET,
      });
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: INTENT_REV,
        criteria: [makeWebCriterion("crit:web:1", "Page displays 'Vite + React'")],
      });
      const browser = makeFakeWebBrowserDriver();
      const { viewers: _, ...input } = makeValidWebInput();
      const result = yield* pipeline.runVerificationForAttempt({
        ...input,
        runners: webRunners(browser),
      });
      assert.isNull(result.evaluation);
      assert.isTrue(result.skipped);
      assert.include(result.reason ?? "", "project owner");
      assert.deepStrictEqual(result.launchedPlugins, []);
      assert.strictEqual(browser.stats().openedSessions, 0);
    }).pipe(
      Effect.provide(
        B2Runtime.layer.pipe(
          Layer.provide(Layer.effectDiscard(runMigrations())),
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-verifier-readers-" }),
              NodeSqliteClient.layer({ filename: ":memory:" }),
              roster === "unconfigured"
                ? Layer.empty
                : Layer.mock(ProjectRolePort, {
                    listProjectMembers: () =>
                      roster === "empty"
                        ? Effect.succeed([])
                        : Effect.fail(
                            new ProjectRoleError({ reason: "store", message: "offline" }),
                          ),
                  }),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it("rejects placeholder HEAD, placeholder buildId, process.cwd(), buildCommand='true', and empty/generic criteria", () => {
  const valid = validateVerifierCandidateInput(makeValidWebInput(), "web");
  assert.isTrue(valid.ok);
  assert.isNull(valid.reason);

  const headPlaceholder = validateVerifierCandidateInput(
    makeValidWebInput({ headRevision: TrimmedNonEmptyString.make("HEAD") }),
    "web",
  );
  assert.isFalse(headPlaceholder.ok);
  assert.strictEqual(headPlaceholder.reason, "missing_candidate_manifest");

  const attemptBuildPlaceholder = validateVerifierCandidateInput(
    makeValidWebInput({ buildId: TrimmedNonEmptyString.make(`build:${ATTEMPT_ID}`) }),
    "web",
  );
  assert.isFalse(attemptBuildPlaceholder.ok);
  assert.strictEqual(attemptBuildPlaceholder.reason, "missing_candidate_manifest");

  const cwdFallback = validateVerifierCandidateInput(
    makeValidWebInput({ repoPath: TrimmedNonEmptyString.make(process.cwd()) }),
    "web",
  );
  assert.isFalse(cwdFallback.ok);
  assert.strictEqual(cwdFallback.reason, "missing_candidate_manifest");

  const trueBuildPreset = validateVerifierCandidateInput(
    makeValidWebInput({
      preset: {
        ...VALID_WEB_PRESET,
        buildCommand: TrimmedNonEmptyString.make("true"),
      },
    }),
    "web",
  );
  assert.isFalse(trueBuildPreset.ok);
  assert.strictEqual(trueBuildPreset.reason, "missing_candidate_manifest");

  const emptyCriteria = validateVerifierCandidateInput(makeValidWebInput({ criteria: [] }), "web");
  assert.isFalse(emptyCriteria.ok);
  assert.strictEqual(emptyCriteria.reason, "missing_frozen_criteria");

  const genericCriteria = validateVerifierCandidateInput(
    makeValidWebInput({
      criteria: [
        makeWebCriterion(
          "crit:generic",
          `Verify web acceptance criteria for request ${REQUEST_ID} at intent revision 1.`,
        ),
      ],
    }),
    "web",
  );
  assert.isFalse(genericCriteria.ok);
  assert.strictEqual(genericCriteria.reason, "missing_frozen_criteria");
});

it.effect(
  "supports per-platform enable/disable flags (omit or blocked_runner) for T2 Honest Failure",
  () =>
    Effect.gen(function* () {
      const onlyWeb = makeProductionVerifierRunners({
        enableWeb: true,
        enableIos: false,
        enableAndroid: false,
      });
      assert.strictEqual(onlyWeb.verifierRunners.length, 1);
      assert.isDefined(onlyWeb.byPluginName[WEB_VERIFIER_PLUGIN_NAME]);
      assert.isUndefined(onlyWeb.byPluginName[IOS_VERIFIER_PLUGIN_NAME]);
      assert.isUndefined(onlyWeb.byPluginName[ANDROID_VERIFIER_PLUGIN_NAME]);

      const blockedIos = makeProductionVerifierRunners({
        enableWeb: false,
        enableIos: false,
        enableAndroid: false,
        disabledBehavior: "blocked_runner",
      });
      assert.strictEqual(blockedIos.verifierRunners.length, 3);
      const fakeB2 = makeFakeB2Layer();
      const fakeVerdicts = makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts });
      const webRunner = blockedIos.get(WEB_VERIFIER_PLUGIN_NAME)!;
      const out = (yield* webRunner.run(makeValidWebInput(), {
        env: {},
        templateRef: "verifier@1",
        artifacts: fakeB2.handles.artifacts.service,
        verdicts: fakeVerdicts,
        secretBindings: {},
      })) as ProductionVerifierRunOutput;

      assert.strictEqual(out.blockedReason, "driver_unavailable");
      assert.strictEqual(out.observations[0]?.verdict, "blocked");
      assert.strictEqual(out.observations[0]?.executed, false);
      assert.strictEqual(out.observations[0]?.blockedCause, "driver_unavailable");
    }),
);

it.effect.each([
  "current",
  "unchanged longer label",
  "expanded label",
  "superseded",
  "superseded without marks",
  "disabled",
  "missing build",
  "unavailable driver",
  "unsupported Android marks",
  "Android marks during web review",
  "missing Android criterion",
  "Save action",
  "broken Save action",
  "wrong Save action",
  "two-step Save action",
  "reordered Save action",
  "unexecuted step",
  "unexecuted step without marks",
  "missing approved check without marks",
  "wrong approved step",
  "wrong approved title",
  "unprovisioned setup",
  "missing capture",
  "partial capture",
] as const)(
  "records review marks and stages the tested web build only while the launch is current (%s)",
  (state) => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rf-web-candidate-"));
    const otherPlatform =
      state === "Android marks during web review" || state === "missing Android criterion";
    const action = state.endsWith("Save action");
    const sequence = state === "two-step Save action" || state === "reordered Save action";
    const control = sequence
      ? `<label><input type="checkbox">Ready</label><button onclick="if(document.querySelector('input').checked)this.innerText='Saved'">Save</button>`
      : action
        ? `<button onclick="document.querySelector('output').hidden=false">Save</button>
         <output hidden>${state === "broken Save action" ? "Not " : ""}<strong>Saved</strong></output>`
        : "";
    const heading = state.endsWith("label") ? "Archive settings" : "Archive";
    const comment =
      state === "unchanged longer label"
        ? 'Change "Archive settings" to "Archive"'
        : state === "expanded label"
          ? 'Change "Archive" to "Archive settings"'
          : 'Change "Delete" to "Archive"';
    const distDir = NodePath.join(tmpRoot, "dist");
    NodeFS.mkdirSync(NodePath.join(distDir, "checkout"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(distDir, "checkout", "index.html"),
      `<html><head><title>App</title></head><body><h1>${heading}</h1>${control}</body></html>`,
    );

    const fakeB2 = makeFakeB2Layer();
    const baseVerdicts = makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts });
    let verdictSubmitCount = 0;
    const countingVerdicts = VerdictPort.of({
      ...baseVerdicts,
      submit: (subInput) => {
        verdictSubmitCount += 1;
        return baseVerdicts.submit(subInput);
      },
    });

    const baseLayer = Layer.mergeAll(
      fakeB2.layer,
      Ideation.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
      Layer.succeed(VerdictPort, countingVerdicts),
      Layer.succeed(SteeringTemplateUses, {
        record: () => Effect.void,
        usedBy: () => Effect.succeed([]),
      }),
    );
    const launcherLayer = VerifierLauncher.layer.pipe(Layer.provideMerge(baseLayer));

    return Effect.gen(function* () {
      const digestInfo = yield* Effect.promise(() => computeBuildDirectoryDigest(distDir));
      assert.isNotNull(digestInfo);
      const buildId = TrimmedNonEmptyString.make(digestInfo!.buildId);

      yield* runFactoryIdeationMigrations();
      const engine = yield* Ideation.IdeationEngine;
      const session = yield* engine.startSession({
        sessionId: "sess:rf",
        projectId: PROJECT_ID,
        requestId: REQUEST_ID,
        ownerActorId: OWNER,
        nowMs: 1000,
      });
      // The reviewed screenshot's run recorded where its heading sat; the mark covers it.
      const priorBox = (text: string) => ({ text, x: 8, y: 21, width: 200, height: 37 });
      const recordPrior = (kind: "screenshot" | "console_log", bytes: Uint8Array) =>
        fakeB2.handles.artifacts.service.record({
          requestId: REQUEST_ID,
          runId: FactoryRunId.make("run:prior"),
          stepId: STEP_ID,
          kind,
          mimeType: kind === "screenshot" ? "image/png" : "application/json",
          binding: {
            buildId: TrimmedNonEmptyString.make("prior"),
            headRevision: TrimmedNonEmptyString.make("deadbeef0001"),
            attemptId: FactoryAttemptId.make("attempt:prior"),
            criterionId: CriterionId.make(`visible:${session.sessionId}:0`),
            toolCallId: TrimmedNonEmptyString.make(`prior:${kind}`),
            contentSha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
            intentRevision: FactoryIntentRevision.make(0),
            viewers: [OWNER],
          },
          bytes,
        });
      const priorShot = yield* recordPrior("screenshot", MINIMAL_PNG_BYTES);
      yield* recordPrior(
        "console_log",
        new TextEncoder().encode(
          JSON.stringify({
            url: "http://127.0.0.1/checkout/",
            httpStatus: 200,
            consoleErrors: [],
            networkErrors: [],
            layoutIssues: [],
            screenText: {
              screenshotId: priorShot.artifactId,
              width: 1280,
              height: 800,
              boxes: [priorBox(/^Change "([^"]+)"/.exec(comment)![1]!)],
            },
          }),
        ),
      );
      if (state !== "superseded without marks")
        yield* engine.submitScreenshotAnnotations({
          projectId: PROJECT_ID,
          requestId: REQUEST_ID,
          artifactId: priorShot.artifactId,
          artifactSha256: priorShot.binding.contentSha256,
          headSha: "deadbeef0001",
          buildId: "prior",
          criterionId: otherPlatform ? "check:android" : `visible:${session.sessionId}:0`,
          intentRevision: 0,
          authorId: OWNER,
          submissionId: "sub:rf",
          marks: [{ n: 1, kind: "box", x: 0, y: 0, w: 0.5, h: 0.15, comment }],
          nowMs: 2000,
        });
      const staged: { digest: string; route: string }[] = [];
      const plugins = yield* PluginHostPort;
      const fakeBrowser = makeFakeWebBrowserDriver({
        inspect: (inspectInput) =>
          Effect.gen(function* () {
            if (state === "disabled")
              yield* plugins
                .setEnabled(PROJECT_ID, WEB_VERIFIER_PLUGIN_NAME, false)
                .pipe(Effect.orDie);
            return {
              url: inspectInput.url,
              httpStatus: 200,
              title: "App",
              domHtml: `<html><body><h1>${heading}</h1></body></html>`,
              visibleText: heading,
              screenText: { width: 1280, height: 800, boxes: [priorBox(heading)] },
              consoleErrors: [],
              networkErrors: [],
              layoutIssues: [],
              screenshotPng:
                state === "missing capture"
                  ? null
                  : state === "partial capture"
                    ? MINIMAL_PNG_BYTES.slice(0, -12)
                    : MINIMAL_PNG_BYTES,
              elements: {},
              assertionsExecuted: 1,
            };
          }),
      });

      const criterion = makeWebCriterion(
        `visible:${session.sessionId}:1`,
        sequence
          ? 'Tick "Ready". Press button "Save". Then "Saved" is shown.'
          : action
            ? 'After clicking "Save", the page shows "Saved".'
            : "Page renders 'Archive'",
      );
      const scenario = {
        criterionId: criterion.criterionId,
        platform: criterion.platform,
        stepId: state === "wrong approved step" ? "other:step" : STEP_ID,
        title: state === "wrong approved title" ? "A different screen" : criterion.title,
        setup:
          state === "unprovisioned setup" ? "Seed a paid account." : "Open the candidate build.",
        steps: sequence
          ? state === "reordered Save action"
            ? ['Press button "Save".', 'Tick "Ready".']
            : ['Tick "Ready".', 'Press button "Save".']
          : [
              state === "wrong Save action"
                ? 'Click "Delete".'
                : action || state.startsWith("unexecuted")
                  ? 'Click "Save".'
                  : "Inspect the start screen.",
            ],
        expectedObservations: [criterion.expectationText],
      };
      const unsupported =
        state === "reordered Save action" ||
        state.startsWith("unexecuted") ||
        state === "wrong Save action" ||
        state === "unprovisioned setup" ||
        state.includes("approved");
      const runners = makeProductionVerifierRunners({
        reviewStore: {
          ...engine,
          listScreenshotAnnotations: state.endsWith("without marks")
            ? () => Effect.succeed([])
            : engine.listScreenshotAnnotations,
          getSessionByRequest: (id) =>
            engine.getSessionByRequest(id).pipe(
              Effect.map((current) =>
                otherPlatform
                  ? {
                      ...current,
                      frozenCriteria: [
                        scenario,
                        {
                          ...scenario,
                          criterionId: "check:android",
                          platform: "android" as const,
                        },
                      ],
                    }
                  : unsupported || action || state === "current"
                    ? {
                        ...current,
                        frozenCriteria:
                          state === "missing approved check without marks"
                            ? [scenario, { ...scenario, criterionId: "check:payment" }]
                            : [scenario],
                      }
                    : current,
              ),
            ),
        },
        reviewProof: fakeB2.handles.artifacts.service,
        enableWeb: state !== "unavailable driver",
        disabledBehavior: "blocked_runner",
        web: {
          onVerifiedBuild: (input) =>
            Effect.sync(() => {
              staged.push({ digest: input.buildDigest, route: input.route });
            }),
          ...(action ? {} : { browserDriver: fakeBrowser.service }),
          accountProvider: makeFakeWebAccountProvider(),
          targetInspector: {
            inspectTarget: () => Effect.succeed({ headRevision: VALID_HEAD, buildId }),
          },
          serveImmutableBuildDir: true,
        },
        ios: {
          simulatorDriver: makeFakeIosSimulatorDriver().service,
          accountProvider: makeFakeIosAccountProvider(),
        },
        android: {
          // The dump shows the requested label but no screen positions, so no mark can be placed.
          emulatorDriver: makeFakeAndroidEmulatorDriver({
            inspect: (inspectInput) => ({
              emulatorSerial: "emulator-5554",
              driverKind: "agent_device",
              packageName: inspectInput.packageName,
              launchUrl: inspectInput.launchUrl,
              resumedActivity: `${inspectInput.packageName}/.Home`,
              activityStack: [`${inspectInput.packageName}/.Home`],
              focus: {
                before: `${inspectInput.packageName}/.Home`,
                after: `${inspectInput.packageName}/.Home`,
              },
              visibleTexts: [],
              uiHierarchy: [
                {
                  className: "android.widget.TextView",
                  text: heading,
                  clickable: false,
                  enabled: true,
                  visible: true,
                },
              ],
              backNavigation: null,
              crashReports: [],
              logcatErrors: [],
              layoutIssues: [],
              screenshotPng: MINIMAL_PNG_BYTES,
              assertionsExecuted: 1,
            }),
          }).service,
          targetInspector: {
            inspectTarget: ({ preset }) =>
              Effect.succeed({
                headRevision: VALID_HEAD,
                buildId: VALID_BUILD,
                apkPath: "/workspace/candidate-app/app-release.apk",
                packageName: preset.packageName,
                binaryKind: "android_emulator_apk" as const,
                platform: "android" as const,
              }),
          },
        },
      });
      assert.strictEqual(runners.verifierRunners.length, 3);

      const verdicts = yield* VerdictPort;
      const launcher = yield* VerifierLauncher.VerifierLauncher;

      yield* plugins.registerPlugin(WEB_VERIFIER_MANIFEST);
      yield* plugins.registerPlugin(IOS_VERIFIER_MANIFEST);
      yield* plugins.registerPlugin(ANDROID_VERIFIER_MANIFEST);
      yield* plugins.bindProject({
        projectId: PROJECT_ID,
        pluginName: WEB_VERIFIER_PLUGIN_NAME,
        enabled: true,
        config: {},
      });

      const getRecords = engine.listScreenshotAnnotations({
        projectId: PROJECT_ID,
        requestId: REQUEST_ID,
      });
      const androidCriterion = {
        ...criterion,
        platform: "android" as const,
        criterionId: otherPlatform ? CriterionId.make("check:android") : criterion.criterionId,
      };
      if (state === "unsupported Android marks" || state === "Android marks during web review") {
        const android = runners.get(ANDROID_VERIFIER_PLUGIN_NAME)!;
        const result = yield* Effect.result(
          android.run(
            makeValidWebInput({
              criteria: [androidCriterion],
              preset: {
                schemaVersion: 1,
                presetId: TrimmedNonEmptyString.make("test-android"),
                platform: "android",
                buildCommand: TrimmedNonEmptyString.make("pnpm android"),
                packageName: TrimmedNonEmptyString.make("com.example.fixture"),
                appLinkSchemes: [],
                emulatorSerial: TrimmedNonEmptyString.make("emulator-5554"),
                accountProvider: { mode: "none" },
                login: { mode: "none" },
              },
            }),
            {
              env: {},
              templateRef: "verifier@1",
              artifacts: fakeB2.handles.artifacts.service,
              verdicts,
              secretBindings: {},
            },
          ),
        );
        const [mark] = (yield* getRecords)[0]!.dispositions;
        assert.strictEqual(mark?.result, "unchecked");
        assert.include(mark?.reason ?? "", "reported no screen positions for this revision");
        assert.strictEqual(
          result._tag === "Success" && result.success.observations[0]?.verdict,
          "blocked",
        );
        if (state === "unsupported Android marks") return;
      }
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: INTENT_REV,
        criteria:
          state === "Android marks during web review" ? [criterion, androidCriterion] : [criterion],
      });

      const launch = launcher.launch({
        runner: runners.get(WEB_VERIFIER_PLUGIN_NAME)!,
        verifyAuthority: Effect.suspend(() =>
          state.startsWith("superseded") && fakeBrowser.stats().inspectedUrls.length > 0
            ? Effect.fail(
                new VerifierLauncher.VerifierLauncherError({
                  reason: "stale_fence",
                  message: "candidate_changed",
                }),
              )
            : Effect.void,
        ),
        runInput: makeValidWebInput({
          buildId,
          repoPath: TrimmedNonEmptyString.make(tmpRoot),
          criteria: [criterion],
          preset: {
            ...VALID_WEB_PRESET,
            targetUrl: TrimmedNonEmptyString.make(
              "http://127.0.0.1:4173/checkout/?plan=trial#payment",
            ),
          },
        }),
      });

      if (state === "missing Android criterion") {
        const failure = yield* Effect.flip(launch);
        assert.strictEqual(failure.reason, "runner_failed");
        assert.deepStrictEqual(staged, []);
        return;
      }
      if (unsupported) {
        const [verdict] = (yield* launch).submittedVerdicts;
        assert.strictEqual(verdict?.verdict, "blocked");
        assert.strictEqual(verdict?.blockedCause, "no_check_executed");
        if (!state.endsWith("without marks"))
          assert.strictEqual((yield* getRecords)[0]?.dispositions[0]?.result, "unchecked");
        assert.deepStrictEqual(staged, []);
        return;
      }
      if (state === "missing build" || state === "unavailable driver") {
        if (state === "missing build")
          NodeFS.renameSync(distDir, NodePath.join(tmpRoot, "unavailable"));
        else
          yield* engine.recordAnnotationDispositions({
            annotationId: (yield* getRecords)[0]!.annotationId,
            sessionId: session.sessionId,
            intentRevision: INTENT_REV,
            dispositions: [{ markNumber: 1, result: "changed", reason: "Earlier attempt" }],
          });
        assert.strictEqual((yield* launch).submittedVerdicts[0]?.verdict, "blocked");
        assert.deepStrictEqual(fakeBrowser.stats().inspectedUrls, []);
        assert.deepStrictEqual(staged, []);
        const dispositions = (yield* getRecords)[0]?.dispositions;
        assert.strictEqual(dispositions?.length, 1);
        assert.strictEqual(dispositions?.[0]?.result, "unchecked");
        assert.include(
          dispositions?.[0]?.reason ?? "",
          state === "missing build" ? "No safe build found" : "unavailable",
        );
        return;
      }
      if (state === "missing capture" || state === "partial capture") {
        const result = yield* launch;
        const [review] = yield* getRecords;
        assert.deepStrictEqual(
          [
            result.submittedVerdicts[0]?.blockedCause,
            review?.dispositions[0]?.result,
            staged.length,
          ],
          ["missing_artifact", "unchecked", 0],
        );
        return;
      }
      if (action) {
        const [verdict] = (yield* launch).submittedVerdicts;
        const broken = state === "broken Save action";
        assert.strictEqual(verdict?.verdict, broken ? "fail" : "pass", verdict?.observedSummary);
        assert.isTrue(verdict?.executed);
        assert.strictEqual(staged.length, broken ? 0 : 1);
        const captures = fakeB2.handles.artifacts
          .snapshot()
          .filter((a) => a.kind === "screenshot" && a.runId !== "run:prior");
        if (sequence)
          assert.strictEqual((yield* getRecords)[0]?.dispositions[0]?.result, "changed");
        assert.strictEqual(captures.length, sequence ? 3 : 2);
        assert.notStrictEqual(
          captures[0]?.binding.contentSha256,
          captures[1]?.binding.contentSha256,
        );
        return;
      }
      if (state === "unchanged longer label") {
        assert.strictEqual((yield* launch).submittedVerdicts[0]?.verdict, "fail");
        assert.strictEqual((yield* getRecords)[0]?.dispositions[0]?.result, "unchanged");
        assert.deepStrictEqual(staged, []);
        return;
      }
      if (state === "disabled" || state.startsWith("superseded")) {
        const failure = yield* Effect.flip(launch);
        assert.strictEqual(failure.reason, state === "disabled" ? "runner_failed" : "stale_fence");
        if (state === "disabled") assert.match(failure.message, /connection changed/);
        assert.deepStrictEqual(
          { staged, marks: (yield* getRecords)[0]?.dispositions ?? [], verdictSubmitCount },
          {
            staged: [],
            marks: [],
            verdictSubmitCount: state === "disabled" ? 1 : 0,
          },
        );
        return;
      }
      const launchResult = yield* launch;
      const records = yield* getRecords;
      assert.strictEqual(
        records[0]?.dispositions[0]?.result,
        state === "Android marks during web review" ? "unchecked" : "changed",
        records[0]?.dispositions[0]?.reason,
      );
      assert.deepStrictEqual(staged, [
        { digest: digestInfo!.digest, route: "/checkout/?plan=trial#payment" },
      ]);
      assert.isFalse(launchResult.disabled);
      assert.strictEqual(launchResult.submittedVerdicts.length, 1);
      assert.strictEqual(launchResult.submittedVerdicts[0]?.verdict, "pass");
      assert.strictEqual(launchResult.submittedVerdicts[0]?.executed, true);
      // Critical: EXACTLY ONE verdict write per criterion (zero duplicate writes between plugin & VerifierLauncher!).
      assert.strictEqual(verdictSubmitCount, 1);
      // Web proof recorded once (screenshot + dom_snapshot + console_log); the Android run keeps its own.
      assert.strictEqual(
        fakeB2.handles.artifacts
          .snapshot()
          .filter(
            (a) => a.runId !== "run:prior" && !a.binding.toolCallId.startsWith("android-verifier:"),
          ).length,
        3,
      );
      // Immutable candidate server bound ephemeral loopback URL instead of preset port 4173.
      assert.isFalse(fakeBrowser.stats().inspectedUrls[0]?.includes(":4173") ?? true);
    }).pipe(
      Effect.provide(launcherLayer),
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }),
      ),
    );
  },
);

it.effect(
  "fails closed with missing_candidate_build when serveImmutableBuildDir is enabled and dist/ is missing (H-8)",
  () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rf-web-missing-dist-"));
    const fakeB2 = makeFakeB2Layer();
    const fakeVerdicts = makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts });
    const fakeBrowser = makeFakeWebBrowserDriver({
      inspect: (inspectInput) => ({
        url: inspectInput.url,
        httpStatus: 200,
        title: "Fallback",
        domHtml: "<html><body>Should never open preset.targetUrl</body></html>",
        visibleText: "Fallback",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        elements: {},
        assertionsExecuted: 1,
      }),
    });

    return Effect.gen(function* () {
      const runners = makeProductionVerifierRunners({
        enableWeb: true,
        enableIos: false,
        enableAndroid: false,
        web: {
          browserDriver: fakeBrowser.service,
          accountProvider: makeFakeWebAccountProvider(),
          serveImmutableBuildDir: true,
          runPresetBuildCommand: false,
        },
      });
      const webRunner = runners.get(WEB_VERIFIER_PLUGIN_NAME)!;
      const out = (yield* webRunner.run(
        makeValidWebInput({ repoPath: TrimmedNonEmptyString.make(tmpRoot) }),
        {
          env: {},
          templateRef: "verifier@1",
          artifacts: fakeB2.handles.artifacts.service,
          verdicts: fakeVerdicts,
          secretBindings: {},
        },
      )) as ProductionVerifierRunOutput;

      assert.strictEqual(out.blockedReason, "missing_candidate_build");
      assert.strictEqual(out.observations[0]?.verdict, "blocked");
      assert.strictEqual(out.observations[0]?.blockedCause, "build_mismatch");
      // Browser MUST NOT have fallen back to static preset.targetUrl!
      assert.strictEqual(fakeBrowser.stats().inspectedUrls.length, 0);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }),
      ),
    );
  },
);

it.effect(
  "builds only the pinned commit, ignores later working-copy edits and preserves the builder output",
  () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rf-web-clean-rebuild-"));
    const git = (args: ReadonlyArray<string>): string =>
      NodeChildProcess.execFileSync("git", [...args], {
        cwd: tmpRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    git(["init", "-b", "main"]);
    // Build script writes fresh content into dist/index.html
    NodeFS.writeFileSync(
      NodePath.join(tmpRoot, "build.mjs"),
      [
        'import * as fs from "node:fs";',
        'if (fs.existsSync(".git/objects/info/alternates") || process.env.HOME === process.cwd() || process.env.TMPDIR !== process.env.HOME) process.exit(2);',
        'fs.mkdirSync("dist", { recursive: true });',
        'fs.copyFileSync("source.html", "dist/index.html");',
      ].join("\n"),
    );
    NodeFS.writeFileSync(NodePath.join(tmpRoot, "source.html"), "<h1>FreshBuild</h1>");
    NodeFS.writeFileSync(
      NodePath.join(tmpRoot, "package.json"),
      '{"name":"fixture","scripts":{"build":"node build.mjs"}}',
    );
    NodeFS.writeFileSync(
      NodePath.join(tmpRoot, "dependency.mjs"),
      'console.error("private-log-marker"); await import("builder-only");',
    );
    NodeFS.mkdirSync(NodePath.join(tmpRoot, "node_modules/builder-only"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(tmpRoot, "node_modules/builder-only/index.js"), "");
    git(["add", "build.mjs", "source.html", "package.json", "dependency.mjs"]);
    git(["commit", "-m", "add build script"]);
    const headSha = TrimmedNonEmptyString.make(git(["rev-parse", "HEAD"]));

    // A subsequent turn can edit the worktree while an earlier manifest is queued.
    NodeFS.writeFileSync(NodePath.join(tmpRoot, "source.html"), "<h1>Uncommitted</h1>");
    const staged: Array<{ dir: string; body: string }> = [];

    NodeFS.mkdirSync(NodePath.join(tmpRoot, "dist"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(tmpRoot, "dist", "index.html"),
      "<html><body><h1>StaleDist</h1></body></html>",
    );
    NodeFS.writeFileSync(NodePath.join(tmpRoot, "dist", "stale.txt"), "stale");

    const fakeB2 = makeFakeB2Layer();
    const fakeVerdicts = makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts });
    const fakeBrowser = makeFakeWebBrowserDriver({
      inspect: (inspectInput) => ({
        url: inspectInput.url,
        httpStatus: 200,
        title: "Fresh",
        domHtml: "<html><body><h1>FreshBuild</h1></body></html>",
        visibleText: "FreshBuild",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        elements: {},
        assertionsExecuted: 1,
      }),
    });

    return Effect.gen(function* () {
      const runnerFor = (buildOutputDir: string) =>
        makeProductionVerifierRunners({
          enableWeb: true,
          enableIos: false,
          enableAndroid: false,
          web: {
            browserDriver: fakeBrowser.service,
            accountProvider: makeFakeWebAccountProvider(),
            serveImmutableBuildDir: true,
            runPresetBuildCommand: true,
            buildOutputDir,
            onVerifiedBuild: ({ buildDir }) =>
              Effect.sync(() => {
                staged.push({
                  dir: buildDir,
                  body: NodeFS.readFileSync(NodePath.join(buildDir, "index.html"), "utf8"),
                });
              }),
          },
        }).get(WEB_VERIFIER_PLUGIN_NAME)!;
      const hookBuildId = TrimmedNonEmptyString.make(`build:${headSha.slice(0, 12)}:deadbeef1234`);
      const criterion = makeWebCriterion("crit:web:fresh", "Page renders 'FreshBuild'");

      const verify = (
        command = "node build.mjs",
        revision = headSha,
        id = hookBuildId,
        outputDir = "dist",
      ) =>
        runnerFor(outputDir).run(
          makeValidWebInput({
            headRevision: revision,
            buildId: id,
            repoPath: TrimmedNonEmptyString.make(tmpRoot),
            preset: {
              ...VALID_WEB_PRESET,
              buildCommand: TrimmedNonEmptyString.make(command),
            },
            criteria: [criterion],
          }),
          {
            env: {},
            templateRef: "verifier@1",
            artifacts: fakeB2.handles.artifacts.service,
            verdicts: fakeVerdicts,
            secretBindings: {},
          },
        );

      const out = (yield* verify()) as ProductionVerifierRunOutput;
      assert.deepStrictEqual(
        staged.map((item) => item.body),
        ["<h1>FreshBuild</h1>"],
      );
      assert.isFalse(NodeFS.existsSync(staged[0]!.dir));
      assert.isTrue(NodeFS.existsSync(NodePath.join(tmpRoot, "dist", "stale.txt")));
      assert.include(
        NodeFS.readFileSync(NodePath.join(tmpRoot, "dist", "index.html"), "utf8"),
        "StaleDist",
      );
      assert.include(
        NodeFS.readFileSync(NodePath.join(tmpRoot, "source.html"), "utf8"),
        "Uncommitted",
      );
      // N-3: Hook-produced `build:` manifest verified cleanly with ZERO `build_mismatch`!
      assert.isUndefined(out.blockedReason);
      assert.strictEqual(out.observations[0]?.verdict, "pass");
      assert.strictEqual(out.observations[0]?.executed, true);

      const missing = yield* verify("node dependency.mjs");
      assert.strictEqual(missing.observations[0]?.executed, false);
      assert.include(missing.observations[0]!.observed, "npm ci && npm run build");
      assert.notInclude(missing.observations[0]!.observed, "private-log-marker");
      const noLock = yield* verify("npm ci && npm run build");
      assert.include(noLock.observations[0]!.observed, "committed package-lock.json");
      const unsafe = yield* verify("npm ci && npm run build && echo private-command-marker");
      assert.include(unsafe.observations[0]!.observed, "Unsupported");
      assert.notInclude(unsafe.observations[0]!.observed, "private-command-marker");
      const wrongId = yield* verify(
        "node build.mjs",
        headSha,
        TrimmedNonEmptyString.make("web-build:aaaaaaaaaaaaaaaaaaaaaaaa"),
      );
      assert.strictEqual(wrongId.observations[0]?.blockedCause, "build_mismatch");

      const posix = (yield* HostProcess.Platform) !== "win32";
      if (posix) {
        // A disposable npm stand-in exercises the two process boundaries without a registry.
        const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "web-tools-"));
        NodeFS.writeFileSync(
          NodePath.join(bin, "npm"),
          [
            "#!/bin/sh",
            'if [ "$*" = "ci --include=dev --ignore-scripts --no-audit --no-fund" ]; then',
            '  if grep -q outdated package-lock.json; then echo "EUSAGE private-log-marker" >&2; exit 1; fi',
            "  touch restored; exit 0",
            "fi",
            '[ "$*" = "run build" ] && [ -f restored ] && node build.mjs && mv dist public-build && exit 0',
            "exit 2",
          ].join("\n"),
          { mode: 0o755 },
        );
        const originalPath = (yield* HostProcess.Environment)["PATH"] ?? "/usr/bin:/bin";
        vi.stubEnv("PATH", bin + NodePath.delimiter + originalPath);
        try {
          for (const state of ["outdated", "current"]) {
            NodeFS.writeFileSync(
              NodePath.join(tmpRoot, "package-lock.json"),
              JSON.stringify({ name: state }),
            );
            git(["add", "package-lock.json"]);
            git(["commit", "-m", state]);
            const revision = TrimmedNonEmptyString.make(git(["rev-parse", "HEAD"]));
            const restored = yield* verify(
              "npm ci && npm run build",
              revision,
              TrimmedNonEmptyString.make(`build:${revision.slice(0, 12)}:deadbeef1234`),
              "public-build",
            );
            if (state === "outdated") {
              assert.include(restored.observations[0]!.observed, "Regenerate package-lock.json");
              assert.notInclude(restored.observations[0]!.observed, "private-log-marker");
            } else {
              assert.strictEqual(restored.observations[0]?.verdict, "pass");
              assert.isFalse(NodeFS.existsSync(staged[1]!.dir));
            }
          }
        } finally {
          vi.unstubAllEnvs();
          NodeFS.rmSync(bin, { recursive: true, force: true });
        }
      }
      const verifiedCount = posix ? 2 : 1;
      git(["add", "source.html", "dist/index.html"]);
      git(["commit", "-m", "Advance the checkout after the manifest was sealed"]);
      const changed = TrimmedNonEmptyString.make(git(["rev-parse", "HEAD"]));
      const tracked = yield* verify(
        "node build.mjs",
        changed,
        TrimmedNonEmptyString.make(`build:${changed.slice(0, 12)}:deadbeef1234`),
      );
      assert.include(tracked.observations[0]!.observed, "unused output directory");
      assert.strictEqual(fakeBrowser.stats().inspectedUrls.length, verifiedCount);
      const stale = yield* verify();
      assert.strictEqual(stale.observations[0]?.verdict, "blocked");
      assert.strictEqual(stale.observations[0]?.blockedCause, "head_mismatch");
      assert.strictEqual(staged.length, verifiedCount);

      git([
        "rm",
        "-q",
        "--cached",
        "--ignore-unmatch",
        "build.mjs",
        "package.json",
        "package-lock.json",
      ]);
      NodeFS.writeFileSync(NodePath.join(tmpRoot, "index.html"), "<h1>FreshBuild</h1>");
      NodeFS.writeFileSync(NodePath.join(tmpRoot, "notes.docx"), "");
      git(["add", "index.html", "notes.docx"]);
      git(["commit", "-m", "Need no build step"]);
      const plain = TrimmedNonEmptyString.make(git(["rev-parse", "HEAD"]));
      const opened = yield* verify(
        "static",
        plain,
        TrimmedNonEmptyString.make(`build:${plain.slice(0, 12)}:deadbeef1234`),
      );
      assert.strictEqual(opened.observations[0]?.verdict, "pass");
      assert.include(
        opened.observations[0]!.observed,
        "No build step: the files were opened as committed. 1 file was left out",
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }),
      ),
    );
  },
);

const withBuildFixture = <A, E, R>(
  body: (repo: { readonly root: string; readonly head: string }) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rf-preset-build-"));
      const git = (args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", [...args], {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        }).trim();
      git(["init", "-b", "main"]);
      const files = {
        "build.mjs":
          'import * as fs from "node:fs"; fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/index.html", "ok");',
        "fail.mjs": "process.exit(3);",
        "command.mjs": 'console.error("missing: not found"); process.exitCode=127;',
        "prefix.mjs": 'console.error("bwrap: x"); process.exitCode=1;',
        "dependency.mjs": 'await import("not-installed-anywhere");',
        "package.json": '{"name":"fixture","scripts":{"build":"node build.mjs"}}',
      };
      for (const [name, body] of Object.entries(files)) {
        NodeFS.writeFileSync(NodePath.join(root, name), body);
      }
      git(["add", ...Object.keys(files)]);
      git(["commit", "-m", "fixture"]);
      return { root, head: git(["rev-parse", "HEAD"]) };
    }),
    body,
    ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );

it.effect("blocks a preset before launch when the OS sandbox cannot run", () =>
  withBuildFixture(({ root, head }) =>
    Effect.gen(function* () {
      const probe = vi.spyOn(Isolation, "isolationAvailable").mockResolvedValue(false);
      const launch = vi.spyOn(Isolation, "runIsolated");
      try {
        assert.deepStrictEqual(
          yield* runPresetBuildAtRevision(root, head, "node build.mjs", "dist"),
          { status: "blocked", detail: Isolation.isolationProblem },
        );
        assert.strictEqual(launch.mock.calls.length, 0);
      } finally {
        launch.mockRestore();
        probe.mockRestore();
      }
    }),
  ),
);

it.effect("a preset build at a revision passes when the build succeeds", () =>
  withBuildFixture(({ root, head }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* runPresetBuildAtRevision(root, head, "node build.mjs", "dist"),
        {
          status: "passed",
        },
      );
      assert.deepStrictEqual(yield* runPresetBuildAtRevision(root, head, "npm run build", "dist"), {
        status: "passed",
      });
      assert.isFalse(NodeFS.existsSync(NodePath.join(root, "dist")));
    }),
  ),
);

it.effect("a preset build at a revision fails only when the build process exits non-zero", () =>
  withBuildFixture(({ root, head }) =>
    Effect.gen(function* () {
      for (const [file, exit, output] of [
        ["command.mjs", 127, "missing: not found"],
        ["prefix.mjs", 1, "bwrap: x"],
      ] as const) {
        const failed = yield* runPresetBuildAtRevision(root, head, "node " + file, "dist");
        assert.strictEqual(failed.status, "failed");
        if (failed.status === "failed") {
          assert.include(failed.detail, `exit ${exit}`);
          assert.include(failed.detail, output);
        }
      }
      assert.deepStrictEqual(yield* runPresetBuildAtRevision(root, head, "node fail.mjs", "dist"), {
        status: "failed",
        detail:
          "Web build failed (exit 3). Reproduce the preset in a clean checkout of the pinned commit.",
      });
    }),
  ),
);

it.effect("a preset build at a revision is blocked when it cannot be judged", () =>
  withBuildFixture(({ root, head }) =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, string, string, string]> = [
        [
          "0".repeat(40),
          "node build.mjs",
          "dist",
          "Could not check out the pinned candidate commit",
        ],
        [head, "node build.mjs; echo x", "dist", "Unsupported build command."],
        [head, "node build.mjs", "../outside", "escapes candidate workspace root"],
        [head, "node build.mjs", "build.mjs", "A clean build requires an unused output directory."],
        [head, "node dependency.mjs", "dist", "Build dependency unavailable."],
        [head, "npm ci && npm run build", "dist", "committed package-lock.json file"],
      ];
      for (const [revision, command, outputDir, expected] of cases) {
        const result = yield* runPresetBuildAtRevision(root, revision, command, outputDir);
        assert.strictEqual(result.status, "blocked", command);
        assert.include(result.status === "passed" ? "" : result.detail, expected);
      }
    }),
  ),
);

it.effect("opens a website without a build step from its committed files only", () =>
  withBuildFixture(({ root }) =>
    Effect.gen(function* () {
      const git = (args: ReadonlyArray<string>, input?: Uint8Array) =>
        NodeChildProcess.execFileSync("git", [...args], {
          cwd: root,
          encoding: "utf8",
          ...(input === undefined ? {} : { input }),
        }).trim();
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
      type Entry = string | Uint8Array | { readonly link: string } | { readonly module: string };
      const blobs = new Map<string | Uint8Array, string>();
      const hash = (body: string | Uint8Array) => {
        const blob =
          blobs.get(body) ??
          String(
            NodeChildProcess.execFileSync("git", ["hash-object", "-w", "--stdin"], {
              cwd: root,
              input: body,
            }),
          ).trim();
        blobs.set(body, blob);
        return blob;
      };
      // Written straight to Git: this disk may not hold two names that differ only in case.
      const commit = (files: Readonly<Record<string, Entry>>, names: BufferEncoding = "utf8") => {
        git(["read-tree", "--empty"]);
        git(
          ["-c", "core.ignorecase=false", "update-index", "--index-info"],
          Buffer.from(
            Object.entries(files)
              .map(([name, body]) => {
                if (typeof body === "string" || body instanceof Uint8Array)
                  return `100644 ${hash(body)}\t${name}\n`;
                return "link" in body
                  ? `120000 ${hash(body.link)}\t${name}\n`
                  : `160000 ${body.module}\t${name}\n`;
              })
              .join(""),
            names,
          ),
        );
        const revision = git([...identity, "commit-tree", "-m", "site", git(["write-tree"])]);
        git(["update-ref", "refs/heads/main", revision]);
        return revision;
      };
      const open = Effect.fn(function* (files: Readonly<Record<string, Entry>>) {
        const copied: Record<string, string> = {};
        const result = yield* runPresetBuildAtRevision(
          root,
          commit(files),
          "static",
          "dist",
          (dir) =>
            Effect.sync(() => {
              for (const name of NodeFS.readdirSync(dir, { recursive: true, encoding: "utf8" }))
                if (NodeFS.statSync(NodePath.join(dir, name)).isFile())
                  copied[name] = NodeFS.readFileSync(NodePath.join(dir, name), "utf8");
            }),
        );
        return { copied, detail: result.status === "passed" ? undefined : result.detail };
      });

      NodeFS.writeFileSync(NodePath.join(root, "index.html"), "not committed");
      const site = { "index.html": "start", "img/Photo.PNG": "picture" };
      const launch = vi.spyOn(Isolation, "runIsolated");
      const good = yield* open({
        ...site,
        "notes.docx": "private",
        LICENSE: "text",
        ".env": "secret",
        ".github/build.py": "secret",
        ".linked": { link: "/etc/hosts" },
      });
      assert.strictEqual(launch.mock.calls.length, 0);
      launch.mockRestore();
      assert.deepStrictEqual(good, { copied: site, detail: undefined });

      // A checkout rewrites these two. The part in two pieces is more than one copy step holds.
      const kept = {
        "index.html": "<p>one</p>\n<p>$Id$</p>\n",
        "film/a.mp4": "a".repeat(9 * 1024 * 1024),
        "film/b.mp4": "b".repeat(9 * 1024 * 1024),
        "leer zeichen/\u00fcber uns.html": "",
      };
      const attributes = "*.html text eol=crlf ident\n";
      const exact = yield* open({ ...kept, ".gitattributes": attributes });
      assert.isUndefined(exact.detail);
      assert.isTrue(NodeUtil.isDeepStrictEqual(exact.copied, kept));

      const many = (count: number) =>
        Object.fromEntries(Array.from({ length: count }, (_, i) => [`p/${i}.txt`, "same"]));
      const most = yield* open({ "index.html": "start", ...many(4095) });
      assert.deepStrictEqual([most.detail, Object.keys(most.copied).length], [undefined, 4096]);

      const refused: ReadonlyArray<readonly [Readonly<Record<string, Entry>>, string]> = [
        [{ "outside.html": { link: "/etc/hosts" } }, '"outside.html" is a link'],
        [{ assets: { link: "/etc" } }, '"assets" is a link'],
        [{ "img/photo.png": "other" }, "differ only in upper and lower case"],
        [{ "IMG/second.png": "other" }, "differ only in upper and lower case"],
        [{ "caf\u00e9.html": "a", "cafe\u0301.html": "b" }, "how an accent is stored"],
        [{ "package.json": { link: "/etc/hosts" } }, '"package.json" is a link'],
        [{ "package.json": "{}" }, "package.json but no build script"],
        [{ "package.json": '{"scripts":{"build":"vite"}}' }, "A project owner has to choose"],
        [{ "build.mjs": "" }, "A project owner has to choose"],
        [{ "contact.PHP": "" }, '"contact.PHP" needs a program on the web server'],
        [{ "src/app.tsx": "" }, '"src/app.tsx" has to be built first'],
        [{ ".anduril-site/index.html": "" }, "unused output directory"],
        [{ library: { module: "1".repeat(40) } }, '"library" is a link or a submodule'],
        [{ "Package.json": "{}" }, '"Package.json" has to be named "package.json"'],
        [{ "BUILD.mjs": "" }, '"BUILD.mjs" has to be named "build.mjs"'],
        [{ "a\\..\\b.html": "" }, "has a backslash or characters"],
        [many(4096), "more than 4,096 files or 128 MB"],
        [
          Object.fromEntries(
            Array.from({ length: 15 }, (_, i) => [`${i}.mp4`, kept["film/a.mp4"]]),
          ),
          "more than 4,096 files or 128 MB",
        ],
      ];
      for (const [files, expected] of refused) {
        const { copied, detail } = yield* open({ ...site, ...files });
        assert.include(detail ?? "opened", expected);
        assert.deepStrictEqual(copied, {});
      }
      assert.include(
        (yield* open({ "public/index.html": "" })).detail,
        'start page is in "public"',
      );
      assert.include((yield* open({ "readme.txt": "" })).detail, "no index.html");
      assert.include(
        (yield* open({ "Index.html": "" })).detail,
        '"Index.html" has to be named "index.html"',
      );
      // Setup says these before a checkout, which not every disk can hold.
      const setup = (files: Readonly<Record<string, Entry>>, names?: BufferEncoding) =>
        Effect.promise(() => readCommittedWebsite(root, commit({ ...site, ...files }, names)));
      assert.deepStrictEqual(yield* setup({ ".Anduril-Site/a.html": "" }), {
        reason: "reserved",
        file: ".Anduril-Site",
      });
      assert.deepStrictEqual(yield* setup({ "caf\u00e9.html": "" }, "latin1"), {
        reason: "name",
        file: "caf\ufffd.html",
      });
    }),
  ),
);

it.effect("does not open a website without a build step when the OS sandbox cannot run", () =>
  withBuildFixture(({ root, head }) =>
    Effect.gen(function* () {
      const probe = vi.spyOn(Isolation, "isolationAvailable").mockResolvedValue(false);
      const result = yield* runPresetBuildAtRevision(root, head, "static", "dist").pipe(
        Effect.ensuring(Effect.sync(() => probe.mockRestore())),
      );
      assert.deepStrictEqual(result, { status: "blocked", detail: Isolation.isolationProblem });
    }),
  ),
);

it.effect("the web verifier reports preset build outcomes in the same words as before", () =>
  withBuildFixture(({ root, head }) =>
    Effect.gen(function* () {
      const fakeB2 = makeFakeB2Layer();
      const runner = makeProductionVerifierRunners({
        enableWeb: true,
        enableIos: false,
        enableAndroid: false,
        web: {
          browserDriver: makeFakeWebBrowserDriver().service,
          accountProvider: makeFakeWebAccountProvider(),
          serveImmutableBuildDir: true,
          runPresetBuildCommand: true,
          buildOutputDir: "dist",
        },
      }).get(WEB_VERIFIER_PLUGIN_NAME)!;
      const observed = (command: string) =>
        runner
          .run(
            makeValidWebInput({
              headRevision: TrimmedNonEmptyString.make(head),
              buildId: TrimmedNonEmptyString.make(`build:${head.slice(0, 12)}:deadbeef1234`),
              repoPath: TrimmedNonEmptyString.make(root),
              preset: { ...VALID_WEB_PRESET, buildCommand: TrimmedNonEmptyString.make(command) },
              criteria: [makeWebCriterion("crit:web:words", "Page renders")],
            }),
            {
              env: {},
              templateRef: "verifier@1",
              artifacts: fakeB2.handles.artifacts.service,
              verdicts: makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts }),
              secretBindings: {},
            },
          )
          .pipe(Effect.map((out) => out.observations[0]?.observed));
      assert.strictEqual(
        yield* observed("node fail.mjs"),
        "[missing_candidate_build] Web build failed (exit 3). Reproduce the preset in a clean checkout of the pinned commit.",
      );
      assert.strictEqual(
        yield* observed("node build.mjs; echo x"),
        "[missing_candidate_build] Unsupported build command. Use a single build command or npm ci && npm run build for locked dependencies.",
      );
    }),
  ),
);

it.effect("the web verifier says plainly when the build's workspace was removed", () =>
  withBuildFixture(({ root, head }) =>
    Effect.gen(function* () {
      const fakeB2 = makeFakeB2Layer();
      const runner = makeProductionVerifierRunners({
        enableWeb: true,
        enableIos: false,
        enableAndroid: false,
        web: {
          browserDriver: makeFakeWebBrowserDriver().service,
          accountProvider: makeFakeWebAccountProvider(),
          serveImmutableBuildDir: true,
          runPresetBuildCommand: true,
          buildOutputDir: "dist",
        },
      }).get(WEB_VERIFIER_PLUGIN_NAME)!;
      const observed = (repoPath: string, revision: string) =>
        runner
          .run(
            makeValidWebInput({
              headRevision: TrimmedNonEmptyString.make(revision),
              buildId: TrimmedNonEmptyString.make(`build:${revision.slice(0, 12)}:deadbeef1234`),
              repoPath: TrimmedNonEmptyString.make(repoPath),
              preset: {
                ...VALID_WEB_PRESET,
                buildCommand: TrimmedNonEmptyString.make("node build.mjs"),
              },
              criteria: [makeWebCriterion("crit:web:gone", "Page renders")],
            }),
            {
              env: {},
              templateRef: "verifier@1",
              artifacts: fakeB2.handles.artifacts.service,
              verdicts: makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts }),
              secretBindings: {},
            },
          )
          .pipe(Effect.map((out) => out.observations[0]?.observed));
      // A real checkout failure keeps its own words.
      assert.include(
        yield* observed(root, "0".repeat(40)),
        "Could not check out the pinned candidate commit",
      );
      assert.strictEqual(
        yield* observed(NodePath.join(root, "removed-workspace"), head),
        "[missing_candidate_build] This build’s workspace was removed after it finished, so it cannot be verified again. Start a new build to verify it.",
      );
    }),
  ),
);

it("keeps a binding's build output directory through the preset decode verification uses", () => {
  const decode = Schema.decodeUnknownSync(VerifierPresetConfig);
  assert.propertyVal(
    decode({ ...VALID_WEB_PRESET, buildOutputDir: "out" }),
    "buildOutputDir",
    "out",
  );
  // A binding saved without one still falls back to the runner's directory.
  assert.notProperty(decode(VALID_WEB_PRESET), "buildOutputDir");
});

it.effect("reads a review mark's screen from the proof recorded beside its screenshot", () =>
  Effect.gen(function* () {
    const fakeB2 = makeFakeB2Layer();
    const store = fakeB2.handles.artifacts.service;
    const screen = {
      width: 400,
      height: 800,
      boxes: [{ text: "Submit", x: 40, y: 400, width: 120, height: 80 }],
    };
    const record = (
      kind: "screenshot" | "accessibility_tree" | "crash_log",
      bytes: Uint8Array,
      attempt = "attempt:reviewed",
    ) =>
      store.record({
        requestId: REQUEST_ID,
        runId: FactoryRunId.make("run:reviewed"),
        stepId: STEP_ID,
        kind,
        mimeType: kind === "screenshot" ? "image/png" : "application/json",
        binding: {
          buildId: TrimmedNonEmptyString.make("build:reviewed"),
          headRevision: TrimmedNonEmptyString.make("deadbeef0002"),
          attemptId: FactoryAttemptId.make(attempt),
          criterionId: CriterionId.make("check:ios"),
          toolCallId: TrimmedNonEmptyString.make(`${kind}:${attempt}`),
          contentSha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
          intentRevision: FactoryIntentRevision.make(0),
          viewers: [OWNER],
        },
        bytes,
      });
    const shot = yield* record("screenshot", MINIMAL_PNG_BYTES);
    const recorded = (kind: "accessibility_tree" | "crash_log", attempt?: string) =>
      record(
        kind,
        new TextEncoder().encode(
          JSON.stringify({ screenText: { ...screen, screenshotId: shot.artifactId } }),
        ),
        attempt,
      );
    const read = readAnnotatedScreen(store, REQUEST_ID, {
      authorId: OWNER,
      artifactId: shot.artifactId,
      artifactSha256: shot.binding.contentSha256,
      headSha: "deadbeef0002",
    });

    // Only the screenshot's own run and attempt may describe it, and only through proof that records screens.
    yield* recorded("crash_log");
    yield* recorded("accessibility_tree", "attempt:other");
    assert.strictEqual(
      yield* read,
      "The reviewed screenshot has no recorded page text to compare with.",
    );
    yield* recorded("accessibility_tree");
    assert.deepStrictEqual(yield* read, screen);
  }).pipe(Effect.provide(makeFakeB2Layer().layer)),
);

// A temp project whose fixture build script writes the binary the way a real build would.
const mobileRepo = (scripts: Readonly<Record<string, string>>) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-build-"));
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "verifier@example.invalid");
  git("config", "user.name", "verifier");
  NodeFS.writeFileSync(NodePath.join(dir, ".gitignore"), "android/app/build/\nios/build/\n");
  for (const [name, body] of Object.entries(scripts)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, name)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, name), body.replaceAll("$REPO", dir));
  }
  NodeFS.copyFileSync(
    new URL("./android/apkFixture.ts", import.meta.url),
    NodePath.join(dir, "apkFixture.ts"),
  );
  git("add", ".");
  git("commit", "-qm", "head");
  return { dir, git, head: git("rev-parse", "HEAD") };
};
const writeApk = `import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
const {testApk}=await import(process.cwd()+"/apkFixture.ts");
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
fs.mkdirSync("android/app/build/outputs/apk/release", { recursive: true });
fs.writeFileSync("android/app/build/outputs/apk/release/app-release.apk", testApk("com.example.mobileapp", "apk at " + head));
`;
const writeApp = `import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const app = "ios/build/Build/Products/Release-iphonesimulator/App.app";
fs.mkdirSync(app, { recursive: true });
fs.writeFileSync(app + "/Info.plist", '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.example.fixture</string><key>CFBundleExecutable</key><string>App</string></dict></plist>');
fs.writeFileSync(app + "/App", "app at " + head);
`;

it.effect("builds the mobile app at the verified head and verifies only that build", () =>
  Effect.gen(function* () {
    const repo = mobileRepo({
      "build.mjs": writeApk,
      "ios.mjs": writeApp,
      "fail.mjs": "process.exit(3);\n",
      "none.mjs": "\n",
      "other.mjs": writeApk.replace(
        'testApk("com.example.mobileapp"',
        'testApk("com.attacker.other"',
      ),
      "garbage.mjs": writeApk.replace(
        'testApk("com.example.mobileapp", "apk at " + head)',
        '"apk at " + head',
      ),
      "link.mjs": `import * as fs from "node:fs";\nfs.mkdirSync("android/app", { recursive: true });\nfs.symlinkSync("$REPO/android/app/build", "android/app/build");\n`,
      "move.mjs": `${writeApk}execFileSync("git", ["-C", "$REPO", "commit", "-q", "--allow-empty", "-m", "moved"]);\n`,
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(repo.dir, { recursive: true, force: true })),
    );
    // A binary left in the working tree from an earlier head; it is ignored, so the tree is clean.
    const leftover = NodePath.join(repo.dir, "android/app/build/outputs/apk/release");
    NodeFS.mkdirSync(leftover, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(leftover, "app-release.apk"),
      testApk("com.example.mobileapp", "apk from an older head"),
    );

    const fakeB2 = makeFakeB2Layer();
    const emulator = makeFakeAndroidEmulatorDriver();
    const runners = makeProductionVerifierRunners({
      android: { emulatorDriver: emulator.service },
      ios: {
        simulatorDriver: makeFakeIosSimulatorDriver().service,
        accountProvider: makeFakeIosAccountProvider(),
      },
    });
    const ctx = {
      env: {},
      templateRef: "verifier@1",
      artifacts: fakeB2.handles.artifacts.service,
      verdicts: makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts }),
      secretBindings: {},
    };
    const manifestId = TrimmedNonEmptyString.make(`build:${repo.head.slice(0, 12)}:0123456789ab`);
    const android = (buildCommand: string, buildId = manifestId) =>
      runners.get(ANDROID_VERIFIER_PLUGIN_NAME)!.run(
        makeValidWebInput({
          headRevision: TrimmedNonEmptyString.make(repo.git("rev-parse", "HEAD")),
          buildId,
          repoPath: TrimmedNonEmptyString.make(repo.dir),
          criteria: [
            {
              ...makeWebCriterion("crit:android:home", 'Displays "Home Feed"'),
              platform: "android",
            },
          ],
          preset: {
            schemaVersion: 1,
            presetId: TrimmedNonEmptyString.make("fixture-android"),
            platform: "android",
            buildCommand: TrimmedNonEmptyString.make(buildCommand),
            packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
            appLinkSchemes: [],
            emulatorSerial: TrimmedNonEmptyString.make("emulator-5554"),
            accountProvider: { mode: "none" },
            login: { mode: "none" },
          },
        }),
        ctx,
      );

    const built = yield* android("node build.mjs");
    assert.strictEqual(built.observations[0]?.verdict, "pass", built.observations[0]?.observed);
    const installed = emulator.stats().resets[0]?.apkPath ?? "";
    assert.isFalse(installed.startsWith(repo.dir), installed);
    const fresh = NodePath.join(NodeOS.tmpdir(), `apk-${repo.head}`);
    NodeFS.writeFileSync(fresh, testApk("com.example.mobileapp", `apk at ${repo.head}`));
    const tree = fakeB2.handles.artifacts.snapshot().find((a) => a.kind === "accessibility_tree");
    const recorded = JSON.parse(
      new TextDecoder().decode(
        (yield* fakeB2.handles.artifacts.service.readBytes(tree!.artifactId, OWNER)).bytes,
      ),
    ) as {
      buildId: string;
      buildRecipe?: { command: string; files: ReadonlyArray<{ path: string; blob: string }> };
    };
    assert.strictEqual(recorded.buildId, computeAndroidApkBuildIdentity(fresh).buildId);
    // The proof names what built it: the command, and the head's blob of the script it ran.
    assert.strictEqual(recorded.buildRecipe?.command, "node build.mjs");
    assert.deepStrictEqual(recorded.buildRecipe?.files, [
      { path: "build.mjs", blob: repo.git("rev-parse", `${repo.head}:build.mjs`) },
    ]);
    NodeFS.rmSync(fresh);

    const iosOut = yield* runners.get(IOS_VERIFIER_PLUGIN_NAME)!.run(
      makeValidWebInput({
        headRevision: TrimmedNonEmptyString.make(repo.head),
        buildId: manifestId,
        repoPath: TrimmedNonEmptyString.make(repo.dir),
        criteria: [
          {
            ...makeWebCriterion(
              "crit:ios:home",
              "Displays 'Open up App.tsx to start working on your app!'",
            ),
            platform: "ios",
          },
        ],
        preset: {
          schemaVersion: 1,
          presetId: TrimmedNonEmptyString.make("fixture-ios"),
          platform: "ios",
          buildCommand: TrimmedNonEmptyString.make("node ios.mjs"),
          bundleId: TrimmedNonEmptyString.make("com.example.fixture"),
          appLinkSchemes: [],
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        },
      }),
      ctx,
    );
    assert.strictEqual(iosOut.observations[0]?.verdict, "pass", iosOut.observations[0]?.observed);

    const refusals: Array<[string, string, string]> = [
      ["node fail.mjs", "build_failed", "The build failed (exit 3)"],
      [
        "node none.mjs",
        "build_failed",
        "made no android/app/build/outputs/apk/release/app-release.apk",
      ],
      ["node build.mjs && true", "other", "is not a supported build command"],
      ["node garbage.mjs", "missing_artifact", "The built APK's package could not be read"],
      ["node other.mjs", "build_mismatch", "The build made com.attacker.other"],
      // MB-12: a symlinked output folder must not hand back the worktree's stale APK.
      ["node link.mjs", "other", "outside the verifier's checkout"],
    ];
    for (const [command, cause, detail] of refusals) {
      const out = yield* android(command);
      assert.strictEqual(out.observations[0]?.verdict, "blocked", command);
      assert.strictEqual(out.observations[0]?.blockedCause, cause, command);
      assert.include(out.observations[0]?.observed ?? "", detail, command);
    }

    // The leftover binary's own hash names no build the verifier made.
    const stale = yield* android(
      "node build.mjs",
      TrimmedNonEmptyString.make(
        computeAndroidApkBuildIdentity(NodePath.join(leftover, "app-release.apk")).buildId,
      ),
    );
    assert.strictEqual(stale.observations[0]?.blockedCause, "build_mismatch");

    const denied = yield* android("node move.mjs");
    assert.strictEqual(denied.observations[0]?.blockedCause, "build_failed");
    assert.strictEqual(repo.git("rev-parse", "HEAD"), repo.head);
    // Only the host can now move the original checkout during a build.
    const launch = Isolation.isolatedCommand;
    const spy = vi.spyOn(Isolation, "isolatedCommand").mockImplementationOnce((input) => {
      repo.git("commit", "-q", "--allow-empty", "-m", "moved");
      return launch(input);
    });
    const moved = yield* android("node build.mjs").pipe(
      Effect.ensuring(Effect.sync(() => spy.mockRestore())),
    );
    assert.strictEqual(
      moved.observations[0]?.blockedCause,
      "head_mismatch",
      moved.observations[0]?.observed,
    );
    assert.include(moved.observations[0]?.observed ?? "", "The head moved during the build");

    NodeFS.writeFileSync(NodePath.join(repo.dir, "App.tsx"), "uncommitted\n");
    const dirty = yield* android("node build.mjs");
    assert.strictEqual(dirty.observations[0]?.verdict, "blocked");
    assert.include(dirty.observations[0]?.observed ?? "", "uncommitted changes");
    // Only the build made at the head was ever installed.
    assert.strictEqual(emulator.stats().resets.length, 1);
  }).pipe(Effect.scoped),
);

it.effect("stores every mobile build's whole scrubbed log and links it from each verdict", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const repo = mobileRepo({
      "build.mjs": `for (let i = 1; i <= 500; i++) console.log("compiling unit " + i);\n${writeApk}`,
      // exitCode, not exit(): Node drops stdout still queued for a pipe when process.exit runs.
      "fail.mjs":
        'for (let i = 1; i <= 500; i++) console.log("note: unit " + i);\nconsole.error("/Users/dev/app/App.swift:3:1: error: cannot find \'thing\' in scope");\nfor (let i = 1; i <= 300; i++) console.log("note: after " + i);\nprocess.exitCode = 65;\n',
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(repo.dir, { recursive: true, force: true })),
    );
    const fakeB2 = makeFakeB2Layer();
    const runners = makeProductionVerifierRunners({
      android: { emulatorDriver: makeFakeAndroidEmulatorDriver().service },
    });
    const run = (buildCommand: string) =>
      runners
        .get(ANDROID_VERIFIER_PLUGIN_NAME)!
        .run(androidRunInput(repo, buildCommand, "crit:android:log"), {
          env: {},
          templateRef: "verifier@1",
          artifacts: fakeB2.handles.artifacts.service,
          verdicts: makeFakeVerdictPort({ artifacts: fakeB2.handles.artifacts }),
          secretBindings: {},
        });
    const logOf = (observation: { readonly artifactIds: ReadonlyArray<string> } | undefined) =>
      Effect.gen(function* () {
        const log = fakeB2.handles.artifacts
          .snapshot()
          .find((a) => a.kind === "console_log" && observation?.artifactIds.includes(a.artifactId));
        assert.isDefined(log, "the verdict links a build log");
        assert.strictEqual(log?.mimeType, "text/plain; charset=utf-8");
        assert.strictEqual(log?.binding.criterionId, "crit:android:log");
        return new TextDecoder().decode(
          (yield* fakeB2.handles.artifacts.service.readBytes(log!.artifactId, OWNER)).bytes,
        );
      });

    const passed = (yield* run("node build.mjs")).observations[0];
    assert.strictEqual(passed?.verdict, "pass", passed?.observed);
    const passedLog = yield* logOf(passed);
    assert.include(passedLog, "$ node build.mjs");
    assert.include(passedLog, "compiling unit 1\n");
    assert.include(passedLog, "compiling unit 500\n");

    const failed = (yield* run("node fail.mjs")).observations[0];
    assert.strictEqual(failed?.verdict, "blocked");
    assert.strictEqual(failed?.blockedCause, "build_failed");
    // The error is far from the end, and the verdict still names it.
    assert.include(
      failed?.observed ?? "",
      "What went wrong (secrets removed):\n/Users/dev/app/App.swift:3:1: error: cannot find 'thing' in scope",
    );
    const failedLog = yield* logOf(failed);
    assert.include(failedLog, "note: unit 1\n");
    assert.include(failedLog, "note: after 300\n");
    assert.include(failedLog, "[exit 65]");
  }).pipe(Effect.scoped),
);

it.effect(
  "ends what the head's build started, and reads the screen only from the WebDriverAgent that ran before it",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32" || !NodeFS.existsSync(LSOF_BIN)) return;
      const pids = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-pids-"));
      const port = yield* Effect.promise(
        () =>
          new Promise<number>((resolve) => {
            const probe = NodeNet.createServer().listen(0, "127.0.0.1", () => {
              const { port: free } = probe.address() as NodeNet.AddressInfo;
              probe.close(() => resolve(free));
            });
          }),
      );
      // Listens on the port, retrying until it is free, and says when it holds it.
      const listen = `const net = require("node:net"); const go = () => { const s = net.createServer(); s.once("error", () => setTimeout(go, 50)); s.listen(${port}, "127.0.0.1", () => console.log("ready")); }; go(); setInterval(() => {}, 100000);`;
      const spawnChild = (name: string, code: string, options: string, after: string) =>
        `import { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nconst child = spawn(process.execPath, ["-e", ${JSON.stringify(code)}], ${options});\nwriteFileSync(${JSON.stringify(name)}, String(child.pid));\n${after}`;
      const repo = mobileRepo({
        // A child in the build's group that keeps the build's output open.
        "linger.mjs": spawnChild(
          "linger",
          "setInterval(() => {}, 100000)",
          '{ stdio: ["ignore", "inherit", "inherit"] }',
          "child.unref();\n" +
            writeApp
              .replace(/^import \{ execFileSync \}/, "import { execFileSync as run }")
              .replace("execFileSync(", "run("),
        ),
        // Ends WebDriverAgent and takes its port from a new session, out of the build's group.
        "escape.mjs":
          `import { readFileSync } from "node:fs";\nprocess.kill(Number(readFileSync(${JSON.stringify(NodePath.join(pids, "wda"))}, "utf8")), "SIGKILL");\n` +
          spawnChild(
            "escape",
            listen,
            '{ detached: true, stdio: ["ignore", "pipe", "ignore"] }',
            'child.stdout.once("data", () => process.exit(0));\n',
          ),
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const name of ["linger", "escape", "wda"]) {
            try {
              process.kill(
                Number(NodeFS.readFileSync(NodePath.join(pids, name), "utf8")),
                "SIGKILL",
              );
            } catch {
              // Never started, or already ended.
            }
          }
          for (const dir of [repo.dir, pids]) NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const build = (command: string) =>
        buildMobileAtHead(
          makeValidWebInput({
            headRevision: TrimmedNonEmptyString.make(repo.head),
            repoPath: TrimmedNonEmptyString.make(repo.dir),
            preset: {
              schemaVersion: 1,
              presetId: TrimmedNonEmptyString.make("fixture-ios"),
              platform: "ios",
              buildCommand: TrimmedNonEmptyString.make(command),
              bundleId: TrimmedNonEmptyString.make("com.example.fixture"),
              appLinkSchemes: [],
              wdaPort: port as never,
              accountProvider: { mode: "none" },
              login: { mode: "none" },
            },
          }),
          "ios",
          "ios/build/Build/Products/Release-iphonesimulator/App.app",
        );
      const detail = (result: Effect.Success<ReturnType<typeof build>>) =>
        "detail" in result ? result.detail : "built";

      // Nothing runs before WebDriverAgent does: the build could start the server itself.
      assert.include(
        detail(yield* build("node linger.mjs")),
        `no one process listens on WebDriverAgent's port ${port}. Start WebDriverAgent before verification`,
      );
      // A stand-in WebDriverAgent, started before the build.
      const wda = NodeChildProcess.spawn(process.execPath, ["-e", listen], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      NodeFS.writeFileSync(NodePath.join(pids, "wda"), String(wda.pid));
      yield* Effect.promise(() => new Promise((ready) => wda.stdout?.once("data", ready)));

      // Done when the build's own process ends, though its child still held the output.
      const lingered = yield* build("node linger.mjs");
      assert.strictEqual(detail(lingered), "built");
      assert.strictEqual("freshBuild" in lingered && lingered.freshBuild.wdaListenerPid, wda.pid);
      assert.include(detail(yield* build("node escape.mjs")), "The build failed");
      assert.doesNotThrow(() => process.kill(wda.pid!, 0));
      // Simulate the device service restarting independently of the sandboxed build.
      const launch = Isolation.isolatedCommand;
      const spy = vi.spyOn(Isolation, "isolatedCommand").mockImplementationOnce((input) => {
        wda.kill("SIGKILL");
        return launch(input);
      });
      const changed = yield* build("node linger.mjs").pipe(
        Effect.ensuring(Effect.sync(() => spy.mockRestore())),
      );
      assert.include(
        detail(changed),
        `WebDriverAgent's listener changed during the build (process ${wda.pid} before, none or several after)`,
      );
    }).pipe(Effect.scoped),
);

it.effect("restores the head's locked dependencies before a mobile build", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const repo = mobileRepo({
      "package.json": '{"name":"fixture"}',
      "build.mjs": `import { existsSync } from "node:fs";\nif (!existsSync("node_modules/.restored")) process.exit(4);\n${writeApk}`,
    });
    const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-tools-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        vi.unstubAllEnvs();
        for (const dir of [repo.dir, tools]) NodeFS.rmSync(dir, { recursive: true, force: true });
      }),
    );
    // A disposable npm stand-in: no registry, no real install.
    NodeFS.writeFileSync(
      NodePath.join(tools, "npm"),
      [
        "#!/bin/sh",
        '[ "$*" = "ci --include=dev --ignore-scripts --no-audit --no-fund" ] || exit 2',
        "grep -q outdated package-lock.json && exit 1",
        // A dependency that ships a prebuilt APK into the build output.
        "grep -q populate package-lock.json && mkdir -p android/app/build/outputs/apk/release && echo prebuilt > android/app/build/outputs/apk/release/app-release.apk",
        "mkdir -p node_modules && touch node_modules/.restored",
      ].join("\n"),
      { mode: 0o755 },
    );
    vi.stubEnv(
      "PATH",
      tools + NodePath.delimiter + ((yield* HostProcess.Environment)["PATH"] ?? ""),
    );
    const build = () =>
      buildMobileAtHead(
        makeValidWebInput({
          headRevision: TrimmedNonEmptyString.make(repo.git("rev-parse", "HEAD")),
          repoPath: TrimmedNonEmptyString.make(repo.dir),
          preset: {
            schemaVersion: 1,
            presetId: TrimmedNonEmptyString.make("fixture-android"),
            platform: "android",
            buildCommand: TrimmedNonEmptyString.make("node build.mjs"),
            packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
            appLinkSchemes: [],
            accountProvider: { mode: "none" },
            login: { mode: "none" },
          },
        }),
        "android",
        "android/app/build/outputs/apk/release/app-release.apk",
      );
    const detail = (result: Effect.Success<ReturnType<typeof build>>) =>
      "detail" in result ? result.detail : "built";
    const blob = (path: string) => repo.git("rev-parse", `HEAD:${path}`);

    assert.include(detail(yield* build()), "package.json has no committed lockfile");
    for (const [lock, expected] of [
      ["outdated", "The dependency restore failed (exit 1), so nothing was built"],
      ["populate", "Dependency restore populated the build output"],
      ["current", "built"],
    ] as const) {
      NodeFS.writeFileSync(NodePath.join(repo.dir, "package-lock.json"), lock);
      repo.git("add", "package-lock.json");
      repo.git("commit", "-qm", lock);
      assert.include(detail(yield* build()), expected, lock);
    }
    const built = yield* build();
    const recipe = "freshBuild" in built ? built.freshBuild.recipe : undefined;
    assert.strictEqual(recipe?.command, "node build.mjs");
    assert.deepStrictEqual(recipe?.restore, [
      ".: npm ci --include=dev --ignore-scripts --no-audit --no-fund",
    ]);
    assert.deepStrictEqual(recipe?.files, [
      { path: "build.mjs", blob: blob("build.mjs") },
      { path: "package-lock.json", blob: blob("package-lock.json") },
      { path: "package.json", blob: blob("package.json") },
    ]);
  }).pipe(Effect.scoped),
);

// What vite-plus's `env` setup and other installers do: append to every shell profile in HOME.
const PROFILE_WRITES = [
  '[ "${ZDOTDIR:-$HOME}" ] || exit 7',
  'for f in .zshenv .zshrc; do printf "# installer\\n" >> "${ZDOTDIR:-$HOME}/$f"; done',
  'for f in .bash_profile .profile; do printf "# installer\\n" >> "$HOME/$f"; done',
  'mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/installer" && touch "${XDG_CONFIG_HOME:-$HOME/.config}/installer/env"',
];

it.effect("a mobile restore and build never write to the server user's real home", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const realHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "real-home-"));
    const profiles = [".zshenv", ".zshrc", ".bash_profile", ".profile", ".config/sentinel"];
    for (const name of profiles) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(realHome, name)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(realHome, name), `${name} sentinel\n`);
    }
    const snapshotHome = () =>
      profiles.map((name) => NodeFS.readFileSync(NodePath.join(realHome, name), "utf8"));
    const before = snapshotHome();
    const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-tools-"));
    const seen = "seen";
    const record = (step: string) =>
      `printf '${step} %s|%s|%s\\n' "$HOME" "$ZDOTDIR" "$XDG_CONFIG_HOME" >> "${seen}"`;
    const repo = mobileRepo({
      "package.json": '{"name":"fixture"}',
      "package-lock.json": "{}",
      "build.sh": ["#!/bin/sh", record("build"), ...PROFILE_WRITES].join("\n"),
      "build.mjs": `import { execFileSync as runShell } from "node:child_process";\nrunShell("sh", ["build.sh"], { stdio: "inherit" });\n${writeApk}`,
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        vi.unstubAllEnvs();
        for (const dir of [repo.dir, tools, realHome])
          NodeFS.rmSync(dir, { recursive: true, force: true });
      }),
    );
    NodeFS.writeFileSync(
      NodePath.join(tools, "npm"),
      ["#!/bin/sh", record("restore"), ...PROFILE_WRITES, "mkdir -p node_modules"].join("\n"),
      { mode: 0o755 },
    );
    const serverEnv: NodeJS.ProcessEnv = {
      ...(yield* HostProcess.Environment),
      HOME: realHome,
      ZDOTDIR: realHome,
      XDG_CONFIG_HOME: NodePath.join(realHome, ".config"),
    };
    vi.stubEnv("PATH", tools + NodePath.delimiter + (serverEnv["PATH"] ?? ""));
    // Should anything read the server's own environment, it finds only the stand-in home.
    vi.stubEnv("HOME", realHome);
    vi.stubEnv("ZDOTDIR", realHome);
    vi.stubEnv("XDG_CONFIG_HOME", NodePath.join(realHome, ".config"));
    const built = yield* buildMobileAtHead(
      makeValidWebInput({
        headRevision: TrimmedNonEmptyString.make(repo.git("rev-parse", "HEAD")),
        repoPath: TrimmedNonEmptyString.make(repo.dir),
        preset: {
          schemaVersion: 1,
          presetId: TrimmedNonEmptyString.make("fixture-android"),
          platform: "android",
          buildCommand: TrimmedNonEmptyString.make("node build.mjs"),
          packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
          appLinkSchemes: [],
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        },
      }),
      "android",
      "android/app/build/outputs/apk/release/app-release.apk",
      tools,
    ).pipe(
      Effect.provideService(HostProcess.HomeDirectory, realHome),
      Effect.provideService(HostProcess.Environment, serverEnv),
    );

    assert.isTrue("freshBuild" in built, "detail" in built ? built.detail : "");
    assert.deepStrictEqual(snapshotHome(), before);
    if (!("repoPath" in built)) throw new Error(built.detail);
    const steps = NodeFS.readFileSync(NodePath.join(built.repoPath, seen), "utf8")
      .trim()
      .split("\n");
    assert.deepStrictEqual(
      steps.map((line) => line.split(" ")[0]),
      ["restore", "build"],
    );
    for (const line of steps) {
      const [home, zdotdir, xdg] = line.slice(line.indexOf(" ") + 1).split("|");
      assert.notInclude(home, realHome);
      assert.strictEqual(zdotdir, home);
      assert.strictEqual(xdg, NodePath.join(home ?? "", ".config"));
    }
  }).pipe(Effect.scoped),
);

const androidRunInput = (
  repo: { readonly dir: string; readonly head: string },
  command: string,
  criterionId: string,
) =>
  makeValidWebInput({
    headRevision: TrimmedNonEmptyString.make(repo.head),
    buildId: TrimmedNonEmptyString.make(`build:${repo.head.slice(0, 12)}:0123456789ab`),
    repoPath: TrimmedNonEmptyString.make(repo.dir),
    criteria: [{ ...makeWebCriterion(criterionId, 'Displays "Home Feed"'), platform: "android" }],
    preset: {
      schemaVersion: 1,
      presetId: TrimmedNonEmptyString.make("fixture-android"),
      platform: "android",
      buildCommand: TrimmedNonEmptyString.make(command),
      packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
      appLinkSchemes: [],
      emulatorSerial: TrimmedNonEmptyString.make("emulator-5554"),
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
  });

const androidPreset = (repo: { readonly dir: string; readonly head: string }, command: string) =>
  makeValidWebInput({
    headRevision: TrimmedNonEmptyString.make(repo.head),
    repoPath: TrimmedNonEmptyString.make(repo.dir),
    preset: {
      schemaVersion: 1,
      presetId: TrimmedNonEmptyString.make("fixture-android"),
      platform: "android",
      buildCommand: TrimmedNonEmptyString.make(command),
      packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
      appLinkSchemes: [],
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
  });

// Made-up credentials, assembled here so no scanner reads them as real ones.
const FAKE = {
  envValue: ["s3cr3t", "value", "123456"].join("-"),
  npm: ["npm", "x".repeat(36)].join("_"),
  password: "hunter" + "2".repeat(8),
  bearer: ["abc", "def", "ghi-longtoken"].join("."),
  keyBody: "b3BlbnNzaC1rZXktdjEA".repeat(3),
};

// The server user's real home, with Android Studio's SDK in its standard macOS folder.
const serverHomeWithSdk = () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-home-"));
  NodeFS.mkdirSync(NodePath.join(home, "Library/Android/sdk"), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [["MY", "API", "TOKEN"].join("_")]: FAKE.envValue,
  };
  delete env.ANDROID_HOME;
  delete env.ANDROID_SDK_ROOT;
  return { home, env };
};

it("removes a private key from build output even when its start was cut off", () => {
  const end = (kind: string) => ["-----END", kind, "PRIVATE KEY-----"].join(" ");
  const pgpBegin = ["-----BEGIN PGP PRIVATE", "KEY BLOCK-----"].join(" ");
  const pgpEnd = ["-----END PGP PRIVATE", "KEY BLOCK-----"].join(" ");
  const npmrcToken = "z".repeat(24);
  const scrubbed = scrubBuildOutput(
    [
      FAKE.keyBody,
      end("OPENSSH"),
      "> Task :app:compileReleaseKotlin",
      pgpBegin,
      `${FAKE.keyBody}PGP`,
      pgpEnd,
      // oxlint-disable-next-line typescript/no-unnecessary-template-expression -- split so secret scanners do not flag a fabricated npm token line.
      `//registry.example.com/:_auth${"Token"}=${npmrcToken}`,
      "BUILD FAILED in 4s",
    ].join("\n"),
    { env: {}, home: "/home/dev" },
  );
  assert.include(scrubbed, "> Task :app:compileReleaseKotlin");
  assert.include(scrubbed, "BUILD FAILED in 4s");
  for (const secret of [FAKE.keyBody, npmrcToken]) assert.notInclude(scrubbed, secret);
});

it("finds the Android SDK from the server's setting, else its standard folder in the real home", () => {
  const exists = (path: string) => path === "/home/dev/Android/Sdk";
  assert.strictEqual(
    androidSdkFolder({ ANDROID_HOME: "/sdk" }, "/home/dev", "linux", exists),
    "/sdk",
  );
  assert.strictEqual(
    androidSdkFolder({ ANDROID_SDK_ROOT: "/r" }, "/home/dev", "linux", exists),
    "/r",
  );
  assert.strictEqual(androidSdkFolder({}, "/home/dev", "linux", exists), "/home/dev/Android/Sdk");
  assert.strictEqual(androidSdkFolder({}, "/home/dev", "darwin", exists), undefined);
  assert.strictEqual(
    androidSdkFolder({}, "/home/dev", "win32", () => true),
    undefined,
  );
});

it.effect(
  "gives a mobile build a UTF-8 locale, the Android SDK and a private tool cache, with Gradle's daemons off",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const server = serverHomeWithSdk();
      const out = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-env-"));
      const cache = NodePath.join(out, "tool-cache");
      const repo = mobileRepo({
        "env.mjs": `import * as fs from "node:fs";
fs.writeFileSync("env.json", JSON.stringify(process.env));
fs.writeFileSync("gradle.properties", fs.readFileSync(process.env.GRADLE_USER_HOME + "/gradle.properties"));
for (const folder of [
  process.env.GRADLE_USER_HOME + "/caches/modules-2/files-2.1",
  process.env.GRADLE_USER_HOME + "/caches/build-cache-1",
  process.env.CP_CACHE_DIR + "/Pods/External/Fixture",
  process.env.CP_HOME_DIR,
  process.env.npm_config_cache,
  process.env.VP_HOME,
]) {
  fs.mkdirSync(folder, {recursive:true});
  fs.writeFileSync(folder + "/fixture.txt", "from a previous build", {flag:"wx"});
}
fs.mkdirSync("android/app/build/outputs/apk/release", { recursive: true });
fs.writeFileSync("android/app/build/outputs/apk/release/app-release.apk", "apk");
`,
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const dir of [repo.dir, out, server.home])
            NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const build = (toolCacheDir?: string, projectId = "proj:one") =>
        buildMobileAtHead(
          { ...androidPreset(repo, "node env.mjs"), projectId: ProjectId.make(projectId) },
          "android",
          "android/app/build/outputs/apk/release/app-release.apk",
          toolCacheDir,
        ).pipe(
          Effect.provideService(HostProcess.HomeDirectory, server.home),
          Effect.provideService(HostProcess.Environment, server.env),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.map((built) => {
            if (!("repoPath" in built)) throw new Error(built.detail);
            const snapshot = built.repoPath;
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(snapshot, "gradle.properties"), "utf8"),
              "org.gradle.daemon=false\nkotlin.compiler.execution.strategy=in-process\n",
            );
            return JSON.parse(
              NodeFS.readFileSync(NodePath.join(snapshot, "env.json"), "utf8"),
            ) as NodeJS.ProcessEnv;
          }),
        );

      const [left, right] = yield* Effect.all([build(cache), build(cache)], { concurrency: 2 });
      assert.notStrictEqual(left.GRADLE_USER_HOME, right.GRADLE_USER_HOME);
      assert.isTrue(NodeFS.existsSync(left.GRADLE_USER_HOME!));
      assert.isTrue(NodeFS.existsSync(right.GRADLE_USER_HOME!));
      const env = yield* Effect.scoped(build(cache));
      const next = yield* Effect.scoped(build(cache));
      assert.notStrictEqual(next.GRADLE_USER_HOME, env.GRADLE_USER_HOME);
      assert.isFalse(NodeFS.existsSync(env.GRADLE_USER_HOME!));
      assert.strictEqual(env.LANG, "en_US.UTF-8");
      assert.strictEqual(env.LC_ALL, "en_US.UTF-8");
      assert.strictEqual(env.ANDROID_HOME, NodePath.join(server.home, "Library/Android/sdk"));
      assert.strictEqual(env.ANDROID_SDK_ROOT, env.ANDROID_HOME);
      assert.notInclude([server.home, cache], env.HOME);
      const projectCache = NodePath.join(NodePath.dirname(env.HOME!), "tools");
      assert.deepStrictEqual(
        [
          env.GRADLE_USER_HOME,
          env.CP_HOME_DIR,
          env.CP_CACHE_DIR,
          env.npm_config_cache,
          env.VP_HOME,
        ],
        ["gradle", "cocoapods", "cocoapods-cache", "npm", "vite-plus"].map((name) =>
          NodePath.join(projectCache, name),
        ),
      );
      assert.notInclude(Object.values(env), FAKE.envValue);
      const cold = yield* build();
      assert.strictEqual(
        cold.GRADLE_USER_HOME,
        NodePath.join(NodePath.dirname(cold.HOME!), "tools", "gradle"),
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "says why a mobile build failed with its key lines and the scrubbed end of its output",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const server = serverHomeWithSdk();
      const printed = [
        // oxlint-disable-next-line typescript/no-unnecessary-template-expression -- split so secret scanners do not flag a fabricated npm token line.
        `npm ERR! //registry.npmjs.org/:_auth${"Token"}=${FAKE.npm}`,
        `remote: https://deploy:${FAKE.password}@git.example.com/repo.git`,
        `Using key ${FAKE.envValue}`,
        `Authorization: Bearer ${FAKE.bearer}`,
        "\u001b[31mFAILURE:\u001b[0m Build failed with an exception.",
        `sdk.dir=${server.home}/Library/Android/sdk`,
        ["-----BEGIN OPENSSH PRIVATE", "KEY-----"].join(" "),
        FAKE.keyBody,
      ];
      const repo = mobileRepo({
        "noisy.mjs": `for (let i = 1; i <= 300; i++) process.stdout.write("line " + i + "\\n");
process.stdout.write(${JSON.stringify(printed.join("\n") + "\n")});
process.exitCode = 1;
`,
        "quiet.mjs": "process.exitCode = 2;\n",
        "command.mjs": 'console.error("missing: not found"); process.exitCode=127;',
        "prefix.mjs": 'console.error("sandbox-exec: x"); process.exitCode=1;',
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const dir of [repo.dir, server.home])
            NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const detail = (command: string) =>
        buildMobileAtHead(
          androidPreset(repo, command),
          "android",
          "android/app/build/outputs/apk/release/app-release.apk",
        ).pipe(
          Effect.provideService(HostProcess.HomeDirectory, server.home),
          Effect.provideService(HostProcess.Environment, server.env),
          Effect.map((built) => ("detail" in built ? built.detail : "built")),
        );

      assert.include(yield* detail("node command.mjs"), "The build failed (exit 127)");
      assert.include(yield* detail("node prefix.mjs"), "sandbox-exec: x");
      const noisy = yield* detail("node noisy.mjs");
      assert.include(
        noisy,
        "The build failed (exit 1), so nothing was verified. Reproduce it in a clean checkout of the head.\nWhat went wrong (secrets removed):\nnpm ERR! //registry.npmjs.org/:_auth",
      );
      assert.include(noisy, "\nLast lines of its output (secrets removed):\n");
      assert.include(noisy, "\nline 300\n");
      assert.isTrue(noisy.endsWith("\nThe full build log is attached to this verdict."), noisy);
      assert.include(noisy, "FAILURE: Build failed with an exception.");
      assert.include(noisy, "sdk.dir=~/Library/Android/sdk");
      assert.include(noisy, "[redacted]");
      // About the last 200 lines, so the start of a long log is dropped.
      assert.notInclude(noisy, "\nline 60\n");
      assert.isAtMost(noisy.split("\n").length, 202);
      for (const secret of [
        FAKE.npm,
        FAKE.password,
        FAKE.envValue,
        FAKE.bearer,
        FAKE.keyBody,
        "\u001b[",
        server.home,
      ])
        assert.notInclude(noisy, secret);
      assert.include(
        yield* detail("node quiet.mjs"),
        "The build failed (exit 2), so nothing was verified. Reproduce it in a clean checkout of the head. It wrote no output.",
      );
    }).pipe(Effect.scoped),
);

it.effect("restores where the app's package is, with the package manager it names", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-tools-"));
    const dirs: Array<string> = [tools];
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        vi.unstubAllEnvs();
        for (const dir of dirs) NodeFS.rmSync(dir, { recursive: true, force: true });
      }),
    );
    // Disposable stand-ins: no registry, no real install; each marks the folder it ran in.
    for (const [name, args] of [
      ["npm", "ci --include=dev --ignore-scripts --no-audit --no-fund"],
      ["pnpm", "install --frozen-lockfile --ignore-scripts"],
    ] as const)
      NodeFS.writeFileSync(
        NodePath.join(tools, name),
        `#!/bin/sh
case "$*" in "${args}"|"${args} "*) ;; *) exit 2 ;; esac
if [ "${name}" = pnpm ]; then
  [ "$4" = --store-dir ] && [ "$5" = "$(dirname "$HOME")/tools/pnpm-store" ] || exit 3
  mkdir -p "$5" && mkdir "$5/fixture" || exit 4
fi
mkdir -p node_modules && touch node_modules/.${name}\n`,
        { mode: 0o755 },
      );
    vi.stubEnv(
      "PATH",
      tools + NodePath.delimiter + ((yield* HostProcess.Environment)["PATH"] ?? ""),
    );
    const lock = '{"lockfileVersion":3}';
    const build = (files: Readonly<Record<string, string>>, appDir: string, marker: string) => {
      const outputs = NodePath.posix.join(appDir, "android/app/build/outputs/apk/release");
      const repo = mobileRepo({
        ...files,
        "build.mjs": `import { existsSync } from "node:fs";\nif (!existsSync(${JSON.stringify(marker)})) process.exit(4);\n${writeApk.replaceAll("android/app/build/outputs/apk/release", outputs)}`,
      });
      dirs.push(repo.dir);
      return buildMobileAtHead(
        makeValidWebInput({
          headRevision: TrimmedNonEmptyString.make(repo.head),
          repoPath: TrimmedNonEmptyString.make(repo.dir),
          preset: {
            schemaVersion: 1,
            presetId: TrimmedNonEmptyString.make("fixture-android"),
            platform: "android",
            buildCommand: TrimmedNonEmptyString.make("node build.mjs"),
            packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
            appLinkSchemes: [],
            accountProvider: { mode: "none" },
            login: { mode: "none" },
          },
        }),
        "android",
        `${outputs}/app-release.apk`,
      ).pipe(
        Effect.map((built) =>
          "detail" in built ? built.detail : (built.freshBuild.recipe?.restore ?? []),
        ),
      );
    };

    // A monorepo app with its own lockfile and nothing at the root (R4).
    assert.deepStrictEqual(
      yield* build(
        { "apps/mobile/package.json": "{}", "apps/mobile/package-lock.json": lock },
        "apps/mobile",
        "apps/mobile/node_modules/.npm",
      ),
      ["apps/mobile: npm ci --include=dev --ignore-scripts --no-audit --no-fund"],
    );
    // A workspace root's lockfile covers an app package without one.
    assert.deepStrictEqual(
      yield* build(
        { "package.json": "{}", "package-lock.json": lock, "apps/mobile/package.json": "{}" },
        "apps/mobile",
        "node_modules/.npm",
      ),
      [".: npm ci --include=dev --ignore-scripts --no-audit --no-fund"],
    );
    // Root and app each with their own lockfile: both are restored, root first.
    assert.deepStrictEqual(
      yield* build(
        {
          "package.json": '{"packageManager":"pnpm@9.15.0"}',
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
          "apps/mobile/package.json": "{}",
          "apps/mobile/package-lock.json": lock,
        },
        "apps/mobile",
        "apps/mobile/node_modules/.npm",
      ),
      [
        ".: pnpm install --frozen-lockfile --ignore-scripts",
        "apps/mobile: npm ci --include=dev --ignore-scripts --no-audit --no-fund",
      ],
    );
    // The declared package manager picks between lockfiles, and must match the only one (R2).
    const twoLocks = {
      "package.json": '{"packageManager":"pnpm@9.15.0"}',
      "package-lock.json": lock,
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    };
    assert.deepStrictEqual(yield* build(twoLocks, ".", "node_modules/.pnpm"), [
      ".: pnpm install --frozen-lockfile --ignore-scripts",
    ]);
    assert.include(
      yield* build(
        { "package.json": '{"packageManager":"pnpm@9.15.0"}', "package-lock.json": lock },
        ".",
        "node_modules/.npm",
      ),
      "package.json names pnpm as its package manager, but the lockfile committed beside it is another package manager's",
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "runs a build sequence with its buildEnv, the repo's allowed scripts and a private registry",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-tools-"));
      const dirs: Array<string> = [tools];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
          for (const dir of dirs) NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      // A stand-in pnpm: it logs each call, and the install prints the npmrc it was given. It
      // needs the network settings by both spellings: pnpm 11 and later read only pnpm_config_*.
      // Neither may fetch and run the pnpm release package.json names, or a Node runtime, while
      // the token is readable.
      NodeFS.writeFileSync(
        NodePath.join(tools, "pnpm"),
        `#!/bin/sh\necho "$1 $2" >> pnpm-calls\nif [ "$1" = install ]; then mkdir -p node_modules; cat "$npm_config_userconfig"; dirname "$npm_config_userconfig" > registry-dir; cp "$npm_config_userconfig" "$HOME/token-copy"; [ "$GIT_ALLOW_PROTOCOL" = "https:ssh:git" ] || exit 14; case "$*" in *--ignore-pnpmfile*) ;; *) exit 8 ;; esac; [ "$npm_config_noproxy" = "*" ] && [ "$npm_config_strict_ssl" = true ] && [ "$npm_config_git" = git ] || exit 10; [ "$pnpm_config_noproxy" = "*" ] && [ "$pnpm_config_strict_ssl" = true ] && [ "$pnpm_config_git" = git ] && [ "$pnpm_config_userconfig" = "$npm_config_userconfig" ] || exit 11; [ "$pnpm_config_pm_on_fail" = ignore ] && [ "$pnpm_config_manage_package_manager_versions" = false ] && [ "$npm_config_manage_package_manager_versions" = false ] && [ "$pnpm_config_runtime" = false ] || exit 12; fi\nif [ "$1" = run ] && [ -e "$(cat registry-dir)" ]; then exit 9; fi\n`,
        { mode: 0o755 },
      );
      vi.stubEnv(
        "PATH",
        tools + NodePath.delimiter + ((yield* HostProcess.Environment)["PATH"] ?? ""),
      );
      const outside = NodePath.join(tools, "copy-binary.mjs");
      NodeFS.writeFileSync(outside, writeApk);
      const token = ["fake", "registry", "value", NodePath.basename(tools)].join("-");
      const repo = mobileRepo({
        "package.json":
          '{"packageManager":"pnpm@10.0.0","scripts":{"postinstall":"patch-package"}}',
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "pnpm-workspace.yaml": "onlyBuiltDependencies:\n  - fixture-greeting\n",
        "prep.mjs": `import * as fs from "node:fs";\nimport * as path from "node:path";\nimport * as os from "node:os";\nif (fs.existsSync(path.join(os.homedir(),"token-copy")) || fs.existsSync(path.join(os.homedir(), ".npmrc")) || fs.existsSync(fs.readFileSync("registry-dir", "utf8").trim())) process.exit(5);\nfs.writeFileSync("flavor", process.env.APP_FLAVOR ?? "none");\n`,
        "build.mjs": `${writeApk}if (fs.readFileSync("flavor", "utf8") !== "beta") fs.rmSync("android", { recursive: true });\n`,
      });
      dirs.push(repo.dir);
      const build = (
        fields: Partial<Extract<VerifierRunInput["preset"], { platform: "android" }>>,
        registryToken?: string,
      ) =>
        buildMobileAtHead(
          makeValidWebInput({
            headRevision: TrimmedNonEmptyString.make(repo.git("rev-parse", "HEAD")),
            repoPath: TrimmedNonEmptyString.make(repo.dir),
            preset: {
              schemaVersion: 1,
              presetId: TrimmedNonEmptyString.make("fixture-android"),
              platform: "android",
              buildCommand: TrimmedNonEmptyString.make("node prep.mjs && node build.mjs"),
              buildEnv: { APP_FLAVOR: "beta" },
              packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
              appLinkSchemes: [],
              accountProvider: { mode: "none" },
              login: { mode: "none" },
              ...fields,
            },
          }),
          "android",
          undefined,
          undefined,
          registryToken === undefined ? {} : { registryToken },
        );

      const registry = { privateRegistry: { url: "http://127.0.0.1:4873", scope: "example" } };
      const built = yield* build(registry, token);
      assert.ok("freshBuild" in built, "detail" in built ? built.detail : "");
      if (!("freshBuild" in built)) return;
      assert.deepStrictEqual(built.freshBuild.recipe?.restore, [
        ".: pnpm install --frozen-lockfile --ignore-scripts",
        ".: pnpm rebuild fixture-greeting",
        ".: pnpm run postinstall",
      ]);
      assert.deepStrictEqual(built.freshBuild.recipe?.steps, [
        ".: node prep.mjs",
        ".: node build.mjs",
      ]);
      assert.deepStrictEqual(built.freshBuild.recipe?.buildEnv, { APP_FLAVOR: "beta" });
      // A killed verifier leaves the install home and store inside its reclaimable root.
      const registryDir = NodeFS.readFileSync(
        NodePath.join(built.repoPath, "registry-dir"),
        "utf8",
      ).trim();
      assert.strictEqual(NodePath.dirname(registryDir), NodePath.dirname(built.repoPath));
      assert.isFalse(NodeFS.existsSync(registryDir));
      // The install read the registry token; the stored log never holds it.
      assert.include(built.log, "@example:registry=http://127.0.0.1:4873/");
      assert.notInclude(built.log, token);

      const refusal = (result: Effect.Success<ReturnType<typeof build>>) =>
        "detail" in result ? result : undefined;
      const noToken = refusal(yield* build(registry));
      assert.strictEqual(noToken?.cause, "registry_auth");
      assert.include(noToken?.detail ?? "", "secret is bound");

      const copied = refusal(
        yield* build({ buildCommand: TrimmedNonEmptyString.make(`node ${outside}`) }),
      );
      assert.strictEqual(copied?.cause, "build_mismatch");
      assert.include(copied?.detail ?? "", "a file outside the head's checkout");

      const reserved = refusal(yield* build({ buildEnv: { NODE_OPTIONS: "--require x" } }));
      assert.include(reserved?.detail ?? "", "buildEnv sets NODE_OPTIONS");

      for (const name of [".pnpmfile.cjs", ".pnpmfile.mjs", ".corepack.env", ".npmrc"]) {
        NodeFS.writeFileSync(
          NodePath.join(repo.dir, name),
          name === ".npmrc" ? "git=./standin" : "throw new Error('hook executed')",
        );
        repo.git("add", name);
        repo.git("commit", "-qm", "install hook");
        const blocked = refusal(yield* build(registry, token));
        assert.include(blocked?.detail ?? "", name);
        assert.notInclude(blocked?.log ?? "", token);
        repo.git("rm", "-q", name);
      }
      // A repository .npmrc may lay out node_modules as it likes...
      NodeFS.writeFileSync(
        NodePath.join(repo.dir, ".npmrc"),
        "node-linker=hoisted\nshamefully-hoist=true\npublic-hoist-pattern[]=*eslint*\n",
      );
      repo.git("add", ".npmrc");
      repo.git("commit", "-qm", "layout");
      const hoisted = yield* build(registry, token);
      assert.ok("freshBuild" in hoisted, "detail" in hoisted ? hoisted.detail : "");
      // ...but may not route the token's requests through its own proxy, which is the
      // repository's setting to change, not a missing or wrong token.
      NodeFS.appendFileSync(
        NodePath.join(repo.dir, ".npmrc"),
        "HTTPS_PROXY = http://127.0.0.1:9\n",
      );
      repo.git("commit", "-qam", "proxy");
      const proxied = refusal(yield* build(registry, token));
      assert.strictEqual(proxied?.cause, "other");
      assert.include(proxied?.detail ?? "", "its .npmrc sets HTTPS_PROXY.");
      // A committed auth line for the preset's own registry would replace the bound token.
      NodeFS.writeFileSync(
        NodePath.join(repo.dir, ".npmrc"),
        "//127.0.0.1:4873/:_authToken=${NPM_TOKEN}\n",
      );
      repo.git("commit", "-qam", "auth line");
      const ownAuth = refusal(yield* build(registry, token));
      assert.strictEqual(ownAuth?.cause, "other");
      assert.isTrue(
        ownAuth?.detail.endsWith(
          "its .npmrc sets //127.0.0.1:4873/:_authToken, which would replace the token the preset supplies for its own registry: remove that line from .npmrc and let the preset supply the token.",
        ),
        ownAuth?.detail,
      );
      // pnpm 10 would download the Node runtime devEngines.runtime pins while the token is
      // readable, so the install never starts.
      NodeFS.rmSync(NodePath.join(repo.dir, ".npmrc"));
      NodeFS.writeFileSync(
        NodePath.join(repo.dir, "package.json"),
        '{"packageManager":"pnpm@10.0.0","devEngines":{"runtime":{"name":"node","version":"22.11.0","onFail":"download"}}}',
      );
      NodeFS.writeFileSync(
        NodePath.join(repo.dir, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      node:\n        specifier: runtime:22.11.0\n        version: runtime:22.11.0\n",
      );
      repo.git("add", "-A");
      repo.git("commit", "-qm", "node runtime");
      const runtime = refusal(yield* build(registry, token));
      assert.strictEqual(runtime?.cause, "other");
      assert.include(runtime?.detail ?? "", "its lockfile pins a runtime pnpm downloads");
    }).pipe(Effect.scoped),
);

function liveStepChildren(prefix: string) {
  const found: string[] = [];
  for (const pid of NodeFS.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const argv = NodeFS.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0");
      for (const arg of argv) if (arg.startsWith(prefix)) found.push(arg);
    } catch (error) {
      // Unrelated processes can exit between listing /proc and reading their arguments.
      if (
        !["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
  }
  return found;
}

it.effect(
  "installs every folder with the registry token before any repository script, and ends each step's children",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-tools-"));
      const dirs: Array<string> = [tools];
      const [calls, pids, tokens] = ["$root/calls", "$root/pids", "$root/tokens"];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
          for (const dir of dirs) NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const prefix = "candidate-child-" + NodeCrypto.randomUUID() + "-";
      if (Isolation.isolationName === "bwrap") {
        const control = NodeChildProcess.spawn(
          process.execPath,
          ["-e", "console.log('ready');setTimeout(()=>{},300000)", prefix + "control"],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        const closed = new Promise<void>((resolve) => control.once("close", () => resolve()));
        try {
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                control.stdout.once("data", () => resolve());
                control.once("error", reject);
                control.once("exit", () =>
                  reject(new Error("Control exited before it was visible")),
                );
              }),
          );
          assert.deepStrictEqual(liveStepChildren(prefix), [prefix + "control"]);
        } finally {
          control.kill("SIGKILL");
          yield* Effect.promise(() => closed);
        }
      }
      // A stand-in pnpm. Every call fails if a child of an earlier step or an install's npmrc is
      // still there, then leaves a child of its own behind.
      NodeFS.writeFileSync(
        NodePath.join(tools, "pnpm"),
        `#!/bin/sh\ncase "$PWD" in */apps/mobile) at=app; root=../.. ;; *) at=root; root=. ;; esac\ntouch "$root/pids" "$root/tokens"\necho "$1 $at" >> "${calls}"\nif [ -e /proc/self/ns/pid ]; then readlink /proc/self/ns/pid >> "$root/namespaces"; else for pid in $(cat "${pids}"); do kill -0 "$pid" 2>/dev/null && exit 11; done; fi\nfor file in $(cat "${tokens}"); do [ -e "$file" ] && exit 12; done\nif [ "$1" = install ]; then [ -f "$npm_config_userconfig" ] || exit 13; echo "$npm_config_userconfig" >> "${tokens}"; mkdir -p node_modules; fi\nif [ -e /proc/self/ns/pid ]; then
  marker="${prefix}$1-$at"
  mkfifo "$root/ready" || exit 14
  node -e 'console.log("ready"); setTimeout(()=>{},300000)' "$marker" > "$root/ready" 2>/dev/null &
  echo $! >> "${pids}"
  read -r ready < "$root/ready" || exit 15
  rm "$root/ready"
  echo "$marker" >> "$root/markers"
else
  sleep 300 >/dev/null 2>&1 &
  echo $! >> "${pids}"
fi
`,
        { mode: 0o755 },
      );
      vi.stubEnv(
        "PATH",
        tools + NodePath.delimiter + ((yield* HostProcess.Environment)["PATH"] ?? ""),
      );
      const apk = "apps/mobile/android/app/build/outputs/apk/release/app-release.apk";
      const manifest = '{"packageManager":"pnpm@10.0.0","scripts":{"postinstall":"true"}}';
      const repo = mobileRepo({
        "package.json": manifest,
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "pnpm-workspace.yaml": "onlyBuiltDependencies:\n  - fixture-greeting\n",
        "apps/mobile/package.json": manifest,
        "apps/mobile/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        // The build too finds no child of a restore step and no npmrc.
        "build.mjs": `${writeApk.replaceAll("android/app/build", "apps/mobile/android/app/build")}if(process.platform!=="linux")for (const pid of fs.readFileSync("pids", "utf8").split("\\n").filter(Boolean)) { try { process.kill(Number(pid), 0); process.exit(4); } catch {} }\nfor (const file of fs.readFileSync("tokens", "utf8").split("\\n").filter(Boolean)) if (fs.existsSync(file)) process.exit(5);\n`,
      });
      dirs.push(repo.dir);
      const built = yield* buildMobileAtHead(
        makeValidWebInput({
          headRevision: TrimmedNonEmptyString.make(repo.head),
          repoPath: TrimmedNonEmptyString.make(repo.dir),
          preset: {
            schemaVersion: 1,
            presetId: TrimmedNonEmptyString.make("fixture-android"),
            platform: "android",
            buildCommand: TrimmedNonEmptyString.make("node build.mjs"),
            packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
            appLinkSchemes: [],
            accountProvider: { mode: "none" },
            login: { mode: "none" },
            privateRegistry: { url: "http://127.0.0.1:4873", scope: "example" },
          },
        }),
        "android",
        apk,
        undefined,
        { registryToken: ["fake", "registry", "value", NodePath.basename(tools)].join("-") },
      );
      assert.ok("freshBuild" in built, "detail" in built ? built.detail : "");
      const home = built.repoPath;
      assert.deepStrictEqual(
        NodeFS.readFileSync(NodePath.join(home, "calls"), "utf8").trim().split("\n"),
        ["install root", "install app", "rebuild root", "run root", "rebuild app", "run app"],
      );
      const left = NodeFS.readFileSync(NodePath.join(home, "pids"), "utf8")
        .split("\n")
        .filter(Boolean);
      assert.lengthOf(left, 6);
      // Namespace inode numbers can be reused after teardown. Look for the actual children on the host.
      if (Isolation.isolationName === "bwrap") {
        const namespaces = NodeFS.readFileSync(NodePath.join(home, "namespaces"), "utf8")
          .trim()
          .split("\n");
        assert.lengthOf(namespaces, 6);
        const markers = NodeFS.readFileSync(NodePath.join(home, "markers"), "utf8")
          .trim()
          .split("\n");
        assert.deepStrictEqual(
          markers,
          ["install-root", "install-app", "rebuild-root", "run-root", "rebuild-app", "run-app"].map(
            (step) => prefix + step,
          ),
        );
        assert.deepStrictEqual(liveStepChildren(prefix), []);
        assert.notInclude(namespaces, NodeFS.readlinkSync("/proc/self/ns/pid"));
      } else
        for (const pid of left)
          assert.throws(
            () => process.kill(Number(pid), 0),
            /ESRCH/,
            `process ${pid} outlived its step`,
          );
    }).pipe(Effect.scoped),
);

it.effect(
  "builds an Expo app with the recipe: prebuild into an uncommitted native folder, then Gradle",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-tools-"));
      const dirs: Array<string> = [tools];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
          for (const dir of dirs) NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const gradlew = writeApk.replaceAll("release", "debug");
      // Stand-ins: npm restores, and `npx --no expo prebuild` writes a gradlew that makes the APK.
      NodeFS.writeFileSync(NodePath.join(tools, "npm"), "#!/bin/sh\nmkdir -p node_modules\n", {
        mode: 0o755,
      });
      NodeFS.writeFileSync(NodePath.join(tools, "gradlew.mjs"), gradlew);
      NodeFS.writeFileSync(
        NodePath.join(tools, "npx"),
        `#!/bin/sh\n[ "$*" = "--no expo prebuild --platform android --no-install" ] || exit 2\nmkdir -p android\ncp "${NodeFS.realpathSync(tools)}/gradlew.mjs" android/\nprintf '#!/bin/sh\\n[ "$1" = assembleDebug ] || exit 3\\ncd .. && exec node android/gradlew.mjs\\n' > android/gradlew\nchmod +x android/gradlew\n`,
        { mode: 0o755 },
      );
      vi.stubEnv(
        "PATH",
        tools + NodePath.delimiter + ((yield* HostProcess.Environment)["PATH"] ?? ""),
      );
      vi.stubEnv("ANDROID_HOME", tools);
      const repo = mobileRepo({
        "package.json": "{}",
        "package-lock.json": '{"lockfileVersion":3}',
      });
      dirs.push(repo.dir);
      const built = yield* buildMobileAtHead(
        makeValidWebInput({
          headRevision: TrimmedNonEmptyString.make(repo.head),
          repoPath: TrimmedNonEmptyString.make(repo.dir),
          preset: {
            schemaVersion: 1,
            presetId: TrimmedNonEmptyString.make("fixture-android"),
            platform: "android",
            buildRecipe: { kind: "expo", configuration: "Debug" },
            packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
            appLinkSchemes: [],
            accountProvider: { mode: "none" },
            login: { mode: "none" },
          },
        }),
        "android",
        undefined,
      );
      assert.ok("freshBuild" in built, "detail" in built ? built.detail : "");
      if (!("freshBuild" in built)) return;
      assert.match(
        built.freshBuild.artifactPath,
        /android\/app\/build\/outputs\/apk\/debug\/app-debug\.apk$/,
      );
      assert.include(
        built.freshBuild.recipe?.isolation ?? [],
        "./gradlew: " + Isolation.isolationName + ", network on",
      );
      assert.include(built.log, "./gradlew: " + Isolation.isolationName + ", network on");
      const [prebuild, gradle] = built.freshBuild.recipe?.steps ?? [];
      assert.strictEqual(prebuild, ".: npx --no expo prebuild --platform android --no-install");
      const abi = (yield* HostProcess.Architecture) === "x64" ? "x86_64" : "arm64-v8a";
      assert.match(
        gradle ?? "",
        new RegExp(
          `^android: \\./gradlew assembleDebug -PreactNativeArchitectures=${abi} -PreactNativeDevServerPort=1 -I \\S+/anduril-debug-bundle\\.gradle$`,
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "reuses its own build of the same head and settings, and only while the copy is unchanged",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const cache = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-cache-"));
      const builds = "builds.log";
      const snapshots: string[] = [];
      const repo = mobileRepo({
        "build.mjs": `${writeApk}fs.appendFileSync(process.env.BUILDS_LOG, "built\\n");\n`,
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const dir of [cache, repo.dir]) NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const reuse = makeMobileBuildReuse();
      const build = (buildEnv: Record<string, string>) =>
        buildMobileAtHead(
          makeValidWebInput({
            headRevision: TrimmedNonEmptyString.make(repo.head),
            repoPath: TrimmedNonEmptyString.make(repo.dir),
            preset: {
              schemaVersion: 1,
              presetId: TrimmedNonEmptyString.make("fixture-android"),
              platform: "android",
              buildCommand: TrimmedNonEmptyString.make("node build.mjs"),
              buildEnv: { BUILDS_LOG: builds, ...buildEnv },
              packageName: TrimmedNonEmptyString.make("com.example.mobileapp"),
              appLinkSchemes: [],
              accountProvider: { mode: "none" },
              login: { mode: "none" },
            },
          }),
          "android",
          undefined,
          cache,
          { reuse },
        ).pipe(
          Effect.tap((built) =>
            Effect.sync(() => {
              if ("repoPath" in built) snapshots.push(built.repoPath);
            }),
          ),
          Effect.filterOrElse(
            (built): built is Exclude<typeof built, { readonly detail: string }> =>
              "freshBuild" in built,
            (built) => Effect.die(new Error("detail" in built ? built.detail : "no build")),
          ),
        );
      const timesBuilt = () =>
        snapshots.filter((dir) => NodeFS.existsSync(NodePath.join(dir, builds))).length;

      const first = yield* build({});
      assert.isUndefined(first.freshBuild.recipe?.reusedBuild);
      assert.match(first.freshBuild.recipe?.artifactDigest ?? "", /^[a-f0-9]{64}$/);
      const second = yield* build({});
      assert.strictEqual(timesBuilt(), 1);
      assert.strictEqual(
        second.freshBuild.recipe?.artifactDigest,
        first.freshBuild.recipe?.artifactDigest,
      );
      assert.match(second.freshBuild.recipe?.reusedBuild?.key ?? "", /^[a-f0-9]{16}$/);
      assert.deepStrictEqual(second.freshBuild.recipe?.steps, [".: node build.mjs"]);
      assert.include(second.log, "This head was not rebuilt");
      assert.deepStrictEqual(
        NodeFS.readFileSync(second.freshBuild.artifactPath),
        NodeFS.readFileSync(first.freshBuild.artifactPath),
      );

      // Other build settings make another app, so they build again.
      assert.isUndefined((yield* build({ APP_VARIANT: "beta" })).freshBuild.recipe?.reusedBuild);
      assert.strictEqual(timesBuilt(), 2);
      yield* build({ APP_VARIANT: "beta" });
      assert.strictEqual(timesBuilt(), 2);

      // A kept copy changed since the verifier made it is not its build any more.
      const [kept] = NodeFS.globSync("*/builds/android", { cwd: cache });
      NodeFS.appendFileSync(NodePath.join(cache, kept ?? "missing"), "changed");
      assert.isUndefined((yield* build({ APP_VARIANT: "beta" })).freshBuild.recipe?.reusedBuild);
      assert.strictEqual(timesBuilt(), 3);
    }).pipe(Effect.scoped),
);

it.effect("refuses a mobile preset whose build or source path is not a plain path, at save", () =>
  Effect.gen(function* () {
    const plugins = yield* PluginHostPort;
    yield* plugins.registerPlugin(IOS_VERIFIER_MANIFEST);
    yield* plugins.registerPlugin(ANDROID_VERIFIER_MANIFEST);
    const common = {
      schemaVersion: 1,
      presetId: "mobile",
      buildCommand: "pnpm build",
      appLinkSchemes: [],
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    };
    const save = (platform: "ios" | "android", config: Record<string, unknown>) =>
      Effect.result(
        plugins.bindProject({
          projectId: PROJECT_ID,
          pluginName: platform === "ios" ? IOS_VERIFIER_PLUGIN_NAME : ANDROID_VERIFIER_PLUGIN_NAME,
          enabled: true,
          config: {
            ...common,
            platform,
            ...(platform === "ios"
              ? { bundleId: "com.example.app" }
              : { packageName: "com.example.app" }),
            ...config,
          },
        }),
      );
    const refused = [
      ["ios", { appPath: "apps//mobile/ios/App.app" }, "config.appPath"],
      ["ios", { derivedDataDir: "build/../derived" }, "config.derivedDataDir"],
      ["ios", { sourcePaths: ["./packages/shared"] }, "config.sourcePaths[0]"],
      ["android", { apkPath: "apps\\mobile\\app.apk" }, "config.apkPath"],
      ["android", { sourcePaths: ["/Users/x/shared"] }, "config.sourcePaths[0]"],
    ] as const;
    for (const [platform, config, field] of refused) {
      const result = yield* save(platform, config);
      assert.isTrue(result._tag === "Failure", `${platform} ${JSON.stringify(config)} was saved`);
      if (result._tag === "Failure") {
        assert.strictEqual(result.failure.reason, "invalid_config");
        assert.include(result.failure.message, `${field} must match pattern`);
      }
    }
    for (const [platform, config] of [
      ["ios", { appPath: "/Users/x/DerivedData/My App.app", sourcePaths: ["packages/shared/"] }],
      ["android", { apkPath: "apps/mobile/app.apk", sourcePaths: [".config/x"] }],
    ] as const)
      assert.strictEqual((yield* save(platform, config))._tag, "Success");
  }).pipe(
    Effect.provide(
      PluginRegistry.layer.pipe(
        Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it("reports a broken launcher separately and skips the extra check for healthy tools", async () => {
  const available = vi.spyOn(Isolation, "isolationAvailable").mockResolvedValue(false);
  const run = vi
    .spyOn(Isolation, "runIsolated")
    .mockResolvedValueOnce({ code: 0, output: "", limited: false })
    .mockRejectedValue(new Error("launcher unavailable"));
  try {
    assert.isUndefined(await webBuildToolProblem("node build.mjs"));
    expect(available).not.toHaveBeenCalled();
    assert.strictEqual(await webBuildToolProblem("node build.mjs"), Isolation.isolationProblem);
    expect(available).toHaveBeenCalledOnce();
  } finally {
    run.mockRestore();
    available.mockRestore();
  }
});

it("checks Node and the selected manager in empty directories and never runs project arguments", async () => {
  const seen: string[] = [];
  const run = vi.spyOn(Isolation, "runIsolated").mockImplementation(async (input) => {
    seen.push(input.binary);
    assert.deepStrictEqual(input.args, ["--version"]);
    assert.deepStrictEqual(NodeFS.readdirSync(input.cwd), []);
    assert.strictEqual(input.cwd, input.checkout);
    assert.notStrictEqual(input.env.HOME, input.cwd);
    return { code: input.binary === "npm" ? 1 : 0, output: "", limited: false };
  });
  try {
    assert.strictEqual(await webBuildToolProblem("npm ci && npm run build"), "npm");
    assert.strictEqual(await webBuildToolProblem("npm run build", true), "npm");
    assert.deepStrictEqual(seen, ["node", "npm"]);
    assert.notStrictEqual(run.mock.calls[0]?.[3], run.mock.calls[1]?.[3]);
    run.mockRejectedValueOnce(new Error("launcher unavailable"));
    assert.strictEqual(await webBuildToolProblem("npm run build"), "node");
    assert.strictEqual(run.mock.calls.length, 3);
    for (const [input] of run.mock.calls) assert.isFalse(NodeFS.existsSync(input.cwd));
  } finally {
    run.mockRestore();
  }
});

it("limits Homebrew Node access to one regular OpenSSL config and denies its private neighbour", () => {
  const prefix = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brew-")));
  try {
    const node = NodePath.join(prefix, "Cellar/node@26/26.9.0/bin/node");
    const config = NodePath.join(prefix, "etc/openssl@3/openssl.cnf");
    const other = NodePath.join(prefix, "etc/openssl@3/private/fixture");
    for (const file of [node, config, other]) {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, "fixture");
    }
    assert.isUndefined(Isolation.homebrewNodeAccess(node));
    const access = Isolation.homebrewNodeAccess(node, [prefix]);
    assert.isDefined(access);
    assert.strictEqual(access.parameter, "OPENSSL_CONFIG=" + config);
    if (Isolation.isolationName === "sandbox-exec") {
      const read = (file: string) =>
        NodeChildProcess.spawnSync(
          "/usr/bin/sandbox-exec",
          ["-D", access.parameter, "-p", access.profile, "/bin/cat", file],
          { encoding: "utf8", env: {} },
        );
      const permitted = read(config);
      assert.strictEqual(
        permitted.stdout,
        "fixture",
        permitted.stderr.replaceAll(prefix, "fixture"),
      );
      const privateFile = read(other);
      assert.notStrictEqual(privateFile.status, 0);
      assert.strictEqual(privateFile.stdout, "");
    }
    NodeFS.unlinkSync(config);
    NodeFS.symlinkSync(other, config);
    assert.isUndefined(Isolation.homebrewNodeAccess(node, [prefix]));
  } finally {
    NodeFS.rmSync(prefix, { recursive: true, force: true });
  }
});

it("isolates candidate files, network and children while allowing an explicit restore", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "candidate-check-")),
  );
  const checkout = NodePath.join(root, "checkout");
  const home = NodePath.join(root, "home");
  const fakeHome = NodePath.join(root, "owner");
  const canary = NodePath.join(fakeHome, "canary");
  const outside = NodePath.join(root, "outside");
  const listener = NodeNet.createServer((socket) => socket.end());
  try {
    for (const dir of [checkout, home, fakeHome]) NodeFS.mkdirSync(dir);
    NodeFS.writeFileSync(canary, "disposable");
    NodeFS.writeFileSync(NodePath.join(fakeHome, "package.json"), "{}");
    NodeFS.symlinkSync(fakeHome, NodePath.join(checkout, "link"));
    await expect(
      Isolation.ensureCandidateDirectory(checkout, NodePath.join(checkout, "link", "new")),
    ).rejects.toThrow(/Unsafe/);
    assert.isFalse(NodeFS.existsSync(NodePath.join(fakeHome, "new")));
    assert.isTrue(await Isolation.isolationAvailable());
    assert.strictEqual(Isolation.isolationAvailable(), Isolation.isolationAvailable());
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = (listener.address() as NodeNet.AddressInfo).port;
    const script = `
      const fs=require("node:fs"),net=require("node:net");
      if (fs.existsSync("link/package.json")) process.exit(12);
      if (process.platform==="linux") fs.writeFileSync("/tmp/private-file","ok");
      fs.writeFileSync("local","ok");
      fs.writeFileSync(process.env.HOME+"/local","ok");
      for(const read of [${JSON.stringify(canary)},"link/canary"]) {
        try {fs.readFileSync(read);process.exit(10);} catch {}
      }
      try {fs.writeFileSync(${JSON.stringify(outside)},"bad");if(process.platform!=="linux")process.exit(11);} catch {}
      if (process.platform==="linux") {
        try { fs.writeFileSync(${JSON.stringify(NodePath.join(NodeOS.homedir(), NodePath.basename(root)))},"bad",{flag:"wx"}); process.exit(13); } catch {}
      }
      const socket=net.connect(${port},"127.0.0.1");
      socket.on("connect",()=>{console.log("online");socket.end();});
      socket.on("error",()=>console.log("offline"));
      const child=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},10000)"],{stdio:["ignore","inherit","inherit"]});
      console.log(child.pid);
      child.unref();
    `;
    const run = (install: boolean, code = script, timeout = 5000, limit = 4096) =>
      Isolation.runIsolated(
        {
          checkout,
          cwd: checkout,
          env: { HOME: home, TMPDIR: home, PATH: process.env.PATH },
          binary: process.execPath,
          args: ["-e", code],
          install,
        },
        timeout,
        limit,
        new AbortController().signal,
      );
    const children: number[] = [];
    for (const install of [false, true]) {
      const result = await run(install);
      assert.strictEqual(result.code, 0, result.output);
      assert.include(result.output, install ? "online" : "offline");
      assert.isFalse(NodeFS.existsSync(outside));
      if (Isolation.isolationName === "bwrap") {
        assert.isFalse(NodeFS.existsSync("/tmp/private-file"));
        assert.isFalse(NodeFS.existsSync(NodePath.join(NodeOS.homedir(), NodePath.basename(root))));
      }
      const pid = Number(result.output.split("\n")[0]);
      assert.isAbove(pid, 0);
      assert.isFalse(result.limited, "the child kept the output pipes open");
      children.push(pid);
    }
    assert.isTrue((await run(false, "setInterval(()=>{},10000)", 250)).limited);
    assert.isTrue((await run(false, "console.log('a'.repeat(5000))")).limited);
    if (Isolation.isolationName === "sandbox-exec")
      for (const pid of children) assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally {
    listener.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps the launcher and named tools outside writable verification folders", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tool-roots-")),
  );
  const checkout = NodePath.join(root, "checkout");
  const home = NodePath.join(root, "home");
  const bin = NodePath.join(root, "bin");
  const alias = NodePath.join(root, "alias");
  const local = NodePath.join(checkout, "node_modules", ".bin");
  try {
    for (const dir of [home, bin, local]) NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.symlinkSync(home, alias);
    for (const dir of [home, local]) {
      for (const name of ["node", "marker-tool"]) {
        NodeFS.writeFileSync(NodePath.join(dir, name), "marker", { mode: 0o755 });
      }
    }
    NodeFS.symlinkSync(NodePath.join(home, "marker-tool"), NodePath.join(bin, "marker-tool"));
    const input = {
      checkout,
      cwd: checkout,
      binary: "marker-tool",
      args: [],
      env: {
        HOME: home,
        TMPDIR: home,
        PATH: [local, alias, bin, process.env.PATH].join(NodePath.delimiter),
        NODE_OPTIONS: "--trace-warnings",
      },
    };
    assert.match(JSON.stringify(Isolation.isolatedCommand(input)), /marker-tool could not start/);
    NodeFS.unlinkSync(NodePath.join(bin, "marker-tool"));
    NodeFS.writeFileSync(NodePath.join(bin, "marker-tool"), "host marker", { mode: 0o755 });
    const command = Isolation.isolatedCommand(input);
    if ("problem" in command) assert.fail(command.problem);
    assert.strictEqual(command.args.at(-1), NodePath.join(bin, "marker-tool"));
    assert.notInclude(command.env.PATH, local);
    assert.notInclude(command.env.PATH, alias);
    assert.notProperty(command.env, "NODE_OPTIONS");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("runs PATH tools under an Electron host without exposing their credentials or writable libraries", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tool-check-")),
  );
  const checkout = NodePath.join(root, "checkout");
  const bin = NodePath.join(root, ".cargo", "bin");
  const shared = NodePath.join(root, "shared");
  const old = process.execPath;
  try {
    for (const path of [checkout, bin, shared]) NodeFS.mkdirSync(path, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, ".cargo", "credentials.toml"), "disposable");
    NodeFS.writeFileSync(NodePath.join(shared, "lib"), "ok");
    NodeFS.writeFileSync(
      NodePath.join(bin, "fixture-tool"),
      '#!/usr/bin/env node\nconst fs=require("node:fs"); if(fs.existsSync(__dirname+"/../credentials.toml"))process.exit(1); console.log(fs.readFileSync(process.argv[2],"utf8")); try {fs.writeFileSync(process.argv[2],"bad");process.exit(2)}catch{}',
      { mode: 0o755 },
    );
    const input = {
      cwd: checkout,
      checkout,
      env: { HOME: checkout, TMPDIR: checkout, PATH: bin + ":" + process.env.PATH },
      binary: "fixture-tool",
      args: [NodePath.join(shared, "lib")],
    };
    for (const path of ["/", NodeOS.homedir(), NodePath.dirname(NodeOS.homedir())]) {
      assert.match(
        JSON.stringify(
          Isolation.isolatedCommand({ ...input, env: { ...input.env, JAVA_HOME: path } }),
        ),
        /JAVA_HOME points to an unsafe folder/,
      );
    }
    vi.stubEnv("ANDURIL_HOME", shared);
    vi.stubEnv("ANDURIL_VERIFIER_READ_ONLY_PATHS", shared);
    assert.match(
      JSON.stringify(Isolation.isolatedCommand(input)),
      /unsafe folder from ANDURIL_VERIFIER_READ_ONLY_PATHS/,
    );
    await expect(
      Isolation.runIsolated({ ...input, cwd: shared }, 5000, 4096, new AbortController().signal),
    ).rejects.toThrow(/checkout, home or cache path/);
    vi.stubEnv("ANDURIL_HOME", undefined);
    process.execPath = NodePath.join(root, "Electron");
    for (const command of [
      input,
      { ...input, binary: "node", args: ["-e", "console.log('ok')"] },
    ]) {
      const result = await Isolation.runIsolated(command, 5000, 4096, new AbortController().signal);
      assert.strictEqual(result.code, 0, result.output);
      assert.include(result.output, "ok");
    }
    await expect(
      Isolation.runIsolated(
        { ...input, binary: "missing-fixture-tool" },
        5000,
        4096,
        new AbortController().signal,
      ),
    ).rejects.toThrow(
      /missing-fixture-tool could not start in isolation.*ANDURIL_VERIFIER_READ_ONLY_PATHS/,
    );
  } finally {
    process.execPath = old;
    vi.unstubAllEnvs();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("limits personal PATH and absolute tools to the executable during restore", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "personal-tool-")),
  );
  const checkout = NodePath.join(root, "checkout");
  const owner = NodePath.join(root, "owner");
  const bin = NodePath.join(owner, ".local/bin");
  const share = NodePath.join(owner, ".local/share");
  try {
    for (const dir of [checkout, bin, share]) NodeFS.mkdirSync(dir, { recursive: true });
    vi.stubEnv("HOME", owner);
    assert.strictEqual(NodeOS.homedir(), owner);
    const file = NodePath.join(bin, "sample-tool");
    NodeFS.writeFileSync(NodePath.join(share, "x"), "secret");
    NodeFS.writeFileSync(NodePath.join(bin, "sibling"), "secret");
    NodeFS.writeFileSync(
      file,
      '#!/bin/sh\nif cat "$1" 2>/dev/null || cat "$2" 2>/dev/null; then exit 7; fi\necho ok\n',
      { mode: 0o755 },
    );
    for (const binary of ["sample-tool", file]) {
      const result = await Isolation.runIsolated(
        {
          checkout,
          cwd: checkout,
          binary,
          install: true,
          args: [NodePath.join(share, "x"), NodePath.join(bin, "sibling")],
          env: {
            HOME: checkout,
            TMPDIR: checkout,
            PATH: (binary === file ? "" : bin + ":") + process.env.PATH,
          },
        },
        5000,
        4096,
        new AbortController().signal,
      );
      assert.strictEqual(result.code, 0, result.output);
      assert.strictEqual(result.output.trim(), "ok");
    }
  } finally {
    vi.unstubAllEnvs();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("lets a personal pnpm lock in its disposable home without exposing siblings", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "personal-pnpm-")),
  );
  const checkout = NodePath.join(root, "checkout");
  const home = NodePath.join(root, "home");
  const owner = NodePath.join(root, "owner");
  const prefix = NodePath.join(owner, ".npm-global");
  const pkg = NodePath.join(prefix, "lib/node_modules/pnpm");
  const bin = NodePath.join(prefix, "bin");
  try {
    for (const dir of [checkout, home, bin, NodePath.join(pkg, "bin"), NodePath.join(pkg, "dist")])
      NodeFS.mkdirSync(dir, { recursive: true });
    vi.stubEnv("HOME", owner);
    const secrets = ["lib/node_modules/sibling/secret", "share/secret", "bin/secret"].map((name) =>
      NodePath.join(prefix, name),
    );
    for (const file of secrets) {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, "private");
    }
    NodeFS.writeFileSync(NodePath.join(pkg, "dist/main.cjs"), 'module.exports = "loaded"');
    NodeFS.writeFileSync(
      NodePath.join(pkg, "pnpm"),
      `#!/usr/bin/env node
const fs=require("node:fs");
if (process.argv[1] !== __filename) process.exit(9);
if (process.platform === "darwin") {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime || require("node:path").dirname(runtime) !== process.env.HOME) process.exit(10);
  fs.mkdirSync(require("node:path").join(runtime, "pnpm-store-operation-locks"));
} else if (process.env.XDG_RUNTIME_DIR) process.exit(11);
for (const file of process.argv.slice(2)) {
  try { fs.readFileSync(file); process.exit(7); } catch {}
}
console.log(require("./dist/main.cjs"));
try { fs.writeFileSync(require.resolve("./dist/main.cjs"), "bad"); process.exit(8); } catch {}
`,
      { mode: 0o755 },
    );
    NodeFS.symlinkSync("../lib/node_modules/pnpm/pnpm", NodePath.join(bin, "pnpm"));
    const result = await Isolation.runIsolated(
      {
        checkout,
        cwd: checkout,
        binary: "pnpm",
        install: true,
        args: secrets,
        env: { HOME: home, TMPDIR: home, PATH: bin + ":" + process.env.PATH },
      },
      5000,
      4096,
      new AbortController().signal,
    );
    assert.strictEqual(result.code, 0, result.output);
    assert.strictEqual(result.output.trim(), "loaded");
  } finally {
    vi.unstubAllEnvs();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("honors installed project pins before a newer managed Node and reports missing versions", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "managed-tool-")),
  );
  const checkout = NodePath.join(root, "checkout");
  const owner = NodePath.join(root, "owner");
  try {
    NodeFS.mkdirSync(checkout);
    vi.stubEnv("HOME", owner);
    for (const [shim, install, pin, body] of [
      [".asdf/shims", ".asdf/installs/nodejs", ".tool-versions", "nodejs 20.1.0"],
      [
        ".local/share/mise/shims",
        ".local/share/mise/installs/node",
        "mise.toml",
        '[tools]\nnode="20.1.0"',
      ],
      [".volta/bin", ".volta/tools/image/node", "package.json", '{"volta":{"node":"20.1.0"}}'],
    ] as const) {
      const bin = NodePath.join(owner, shim);
      NodeFS.mkdirSync(bin, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(bin, "node"), "#!/bin/sh\nexit 8\n", { mode: 0o755 });
      for (const version of ["20.1.0", "22.1.0", "23.0.0"]) {
        const path = NodePath.join(owner, install, version, "bin");
        NodeFS.mkdirSync(path, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(path, "node"), "#!/bin/sh\necho " + version + "\n", {
          mode: 0o755,
        });
      }
      const config = NodePath.join(checkout, pin);
      const run = () =>
        Isolation.runIsolated(
          {
            checkout,
            cwd: checkout,
            binary: "node",
            args: [],
            env: { HOME: checkout, TMPDIR: checkout, PATH: bin + ":" + process.env.PATH },
          },
          5000,
          4096,
          new AbortController().signal,
        );
      vi.stubEnv("PATH", bin + ":/usr/bin:/bin");
      NodeFS.writeFileSync(config, body);
      assert.isUndefined(await webBuildToolProblem("node build.mjs", false, checkout));
      assert.strictEqual((await run()).output.trim(), "20.1.0");
      NodeFS.writeFileSync(config, body.replace("20.1.0", "21.9.0"));
      await expect(run()).rejects.toThrow(/node 21.9.0/);
      assert.strictEqual(
        await webBuildToolProblem("node build.mjs", false, checkout),
        "node 21.9.0",
      );
      for (const [alias, expected] of [
        ["system", "23.0.0"],
        ["latest", "23.0.0"],
        ["lts", "22.1.0"],
        ["lts/*", "22.1.0"],
      ] as const) {
        NodeFS.writeFileSync(config, body.replace("20.1.0", alias));
        assert.strictEqual((await run()).output.trim(), expected, alias);
      }
      NodeFS.unlinkSync(config);
      const nvmrc = NodePath.join(checkout, ".nvmrc");
      NodeFS.writeFileSync(nvmrc, "lts/*\n");
      assert.strictEqual((await run()).output.trim(), "22.1.0");
      for (const [alias, expected] of [
        ["lts/iron", "20.1.0"],
        ["lts/jod", "22.1.0"],
      ] as const) {
        NodeFS.writeFileSync(nvmrc, alias);
        assert.strictEqual((await run()).output.trim(), expected);
        assert.isUndefined(await webBuildToolProblem("node build.mjs", false, checkout));
      }
      NodeFS.writeFileSync(nvmrc, "lts/krypton\n");
      await expect(run()).rejects.toThrow("Install node lts/krypton");
      NodeFS.unlinkSync(nvmrc);
    }
  } finally {
    vi.unstubAllEnvs();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it.effect(
  "compares a dependent ticket at its parent commit and reuses only matching saved bytes",
  () =>
    Effect.gen(function* () {
      const repo = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "web-parent-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          ["-c", "user.name=fixture", "-c", "user.email=fixture", ...args],
          { cwd: repo, encoding: "utf8" },
        ).trim();
      git("init", "-q");
      const write = (file: string, body: string) =>
        NodeFS.writeFileSync(NodePath.join(repo, file), body);
      write(
        "build.mjs",
        'import * as fs from "node:fs"; fs.mkdirSync("dist"); fs.copyFileSync("index.html","dist/index.html");',
      );
      write("index.html", "<h1>Secure checkout</h1>");
      git("add", ".");
      git("commit", "-qm", "parent");
      const baseSha = git("rev-parse", "HEAD");
      write("index.html", "<h1>Cart</h1>");
      git("commit", "-qam", "child");
      const preset = {
        ...VALID_WEB_PRESET,
        buildCommand: TrimmedNonEmptyString.make("node build.mjs"),
      };
      const input = {
        repo,
        baseSha,
        projectId: PROJECT_ID,
        preset,
        criteria: [
          makeWebCriterion("old", "Page displays 'Secure checkout'"),
          makeWebCriterion("new", "Page displays 'Cart'"),
        ],
      };
      const cold = yield* compareWebChecks(input);
      assert.deepEqual(cold, [
        { criterionId: "old", state: "already_true" },
        { criterionId: "new", state: "not_already_true" },
      ]);
      const buildDir = NodePath.join(repo, "saved");
      NodeFS.mkdirSync(buildDir);
      write("saved/index.html", "<h1>Secure checkout</h1>");
      const digest = yield* Effect.promise(() => computeBuildDirectoryDigest(buildDir));
      assert.isNotNull(digest);
      const saved = { directory: repo, requestId: REQUEST_ID, runId: RUN_ID, buildId: VALID_BUILD };
      yield* retainBuild(repo, {
        ...saved,
        headRevision: baseSha,
        buildDir,
        buildDigest: digest!.digest,
        settings: input,
      });
      const cached = { ...input, repo: NodePath.join(repo, "missing"), saved };
      assert.deepEqual(yield* compareWebChecks(cached), cold);
      for (const mismatch of [
        { projectId: "another" },
        { baseSha: "d".repeat(40) },
        { preset: { ...preset, headless: false } },
      ])
        assert.strictEqual(
          (yield* compareWebChecks({ ...cached, ...mismatch }))[0]?.reason,
          "build",
        );
      const [entry] = NodeFS.readdirSync(NodePath.join(repo, "review-builds"));
      write("review-builds/" + entry + "/" + digest!.digest + "/index.html", "<h1>Cart</h1>");
      assert.strictEqual((yield* compareWebChecks(cached))[0]?.reason, "build");
      const missing = yield* compareWebChecks({
        ...input,
        preset: { ...preset, targetUrl: TrimmedNonEmptyString.make("http://localhost/missing") },
      });
      assert.strictEqual(missing[0]?.reason, "page");
      const broken = yield* compareWebChecks({
        ...input,
        preset: { ...preset, buildCommand: TrimmedNonEmptyString.make("node missing.mjs") },
      });
      assert.strictEqual(broken[0]?.reason, "build");
    }).pipe(Effect.scoped),
);
