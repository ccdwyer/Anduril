// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto/fs/http/os/path for deterministic test fixtures and loopback server.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  CriterionId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type CriterionSpec,
  type WebVerifierPresetConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeFakeB2Layer } from "../../../b2/fakes/FakeB2Ports.ts";
import { VerdictPort } from "../../../b2/ports/VerdictPort.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import { WEB_VERIFIER_MANIFEST } from "./manifest.ts";
import {
  WebAccountProvider,
  layerFakeWebAccountProvider,
  layerLiveWebAccountProvider,
  makeFakeWebAccountProvider,
  makeLiveWebAccountProvider,
} from "./WebAccountProvider.ts";
import {
  layerHttpDomWebBrowserDriver,
  layerPlaywrightWebBrowserDriver,
  makeFakeWebBrowserDriver,
  makeHttpDomWebBrowserDriver,
  makePlaywrightWebBrowserDriver,
  MINIMAL_PNG_BYTES,
  validateWebTargetUrl,
} from "./WebBrowserDriver.ts";
import * as WebVerifierPlugin from "./WebVerifierPlugin.ts";

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:web-1");
const RUN_ID = FactoryRunId.make("run:web-1");
const STEP_ID = FactoryStepId.make("step:web-verify");
const ATTEMPT_ID = FactoryAttemptId.make("attempt:web-1");
const PROJECT_ID = ProjectId.make("proj:vite-public");
const INTENT_REV = FactoryIntentRevision.make(1);
const OWNER = SteeringAuthorId.make("environment-owner");
const HEAD_REV = TrimmedNonEmptyString.make("abcdef1234567890abcdef1234567890abcdef12");
const BUILD_ID = TrimmedNonEmptyString.make("web-build:11223344556677889900aabb");

const PUBLIC_VITE_PRESET: WebVerifierPresetConfig = {
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("react-web-vite"),
  platform: "web",
  buildCommand: TrimmedNonEmptyString.make("npm ci && npm run build"),
  previewCommand: TrimmedNonEmptyString.make("npx vite preview --host 127.0.0.1 --port 4173"),
  targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173"),
  browserDriver: "chromium",
  headless: true,
  viewport: { width: 1280, height: 800 },
  accountProvider: { mode: "none" },
  login: { mode: "none" },
  timeoutMs: 15_000,
};

const makeWebCriterion = (id: string, title: string, expectationText: string): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: INTENT_REV,
  platform: "web",
  title: TrimmedNonEmptyString.make(title),
  expectationText: TrimmedNonEmptyString.make(expectationText),
  textSha256: sha256(expectationText),
  scopeStepIds: [STEP_ID],
  createdAtMs: 1_700_000_000_000,
});

it("exposes the B2-5 plugin manifest without publication credentials or employer secrets", () => {
  assert.strictEqual(WEB_VERIFIER_MANIFEST.name, "factory.verifier.web");
  assert.strictEqual(WEB_VERIFIER_MANIFEST.version, "1.0.0");
  assert.strictEqual(WEB_VERIFIER_MANIFEST.kind, "verifier");
  assert.deepStrictEqual(
    [...WEB_VERIFIER_MANIFEST.capabilities],
    ["browser.chromium", "evidence.write"],
  );
  assert.deepStrictEqual([...WEB_VERIFIER_MANIFEST.secretNames], []);
});

it.effect(
  "verifies rendered web output, binds all 8 artifact fields, and accepts the run via VerdictPort",
  () => {
    const fakeB2 = makeFakeB2Layer();
    const fakeBrowser = makeFakeWebBrowserDriver({
      inspect: () => ({
        url: "http://127.0.0.1:4173/",
        httpStatus: 200,
        title: "Vite + React",
        domHtml: "<html><body><h1>Vite + React</h1><p>Subtotal: $24.50</p></body></html>",
        visibleText: "Vite + React Subtotal: $24.50",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        elements: {},
        assertionsExecuted: 2,
      }),
    });
    const testLayer = WebVerifierPlugin.layer.pipe(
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

    return Effect.gen(function* () {
      const verdictPort = yield* VerdictPort;
      const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
      const criterion = makeWebCriterion(
        "crit:web:subtotal",
        "Subtotal renders $24.50",
        "Cart summary displays '$24.50' with zero console errors.",
      );
      yield* verdictPort.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: INTENT_REV,
        criteria: [criterion],
      });

      const output = yield* plugin.verify({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_ID,
        attemptId: ATTEMPT_ID,
        projectId: PROJECT_ID,
        intentRevision: INTENT_REV,
        headRevision: HEAD_REV,
        buildId: BUILD_ID,
        repoPath: TrimmedNonEmptyString.make("/workspace/vite-fixture"),
        viewers: [OWNER],
        criteria: [criterion],
        preset: PUBLIC_VITE_PRESET,
      });

      assert.strictEqual(output.pluginName, "factory.verifier.web");
      assert.strictEqual(output.templateRef, B2_TEMPLATE_REFS.verifier);
      assert.strictEqual(output.observations.length, 1);
      assert.strictEqual(output.observations[0]?.verdict, "pass");
      assert.strictEqual(output.observations[0]?.executed, true);
      assert.strictEqual(output.observations[0]?.artifactIds.length, 3);

      // Verify all 8 ArtifactBinding fields on every recorded proof artifact.
      const recordedArtifacts = fakeB2.handles.artifacts.snapshot();
      assert.strictEqual(recordedArtifacts.length, 3);
      for (const art of recordedArtifacts) {
        assert.strictEqual(art.store, "verification");
        assert.strictEqual(art.binding.buildId, BUILD_ID);
        assert.strictEqual(art.binding.headRevision, HEAD_REV);
        assert.strictEqual(art.binding.attemptId, ATTEMPT_ID);
        assert.strictEqual(art.binding.criterionId, criterion.criterionId);
        assert.isTrue(art.binding.toolCallId.length > 0);
        assert.match(art.binding.contentSha256, /^[a-f0-9]{64}$/);
        assert.strictEqual(art.binding.intentRevision, INTENT_REV);
        assert.deepStrictEqual([...art.binding.viewers], [OWNER]);
      }

      const evaluation = yield* verdictPort.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
      });
      assert.strictEqual(evaluation.acceptance.accepted, true);
      assert.strictEqual(evaluation.accounting.passed, 1);
      assert.strictEqual(fakeBrowser.stats().openedSessions, 1);
      assert.strictEqual(fakeBrowser.stats().closedSessions, 1);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect("returns blocked (never pass) when target git headRevision mismatches", () => {
  const fakeB2 = makeFakeB2Layer();
  const fakeBrowser = makeFakeWebBrowserDriver();
  const testLayer = WebVerifierPlugin.layer.pipe(
    Layer.provideMerge(fakeB2.layer),
    Layer.provideMerge(fakeBrowser.layer),
    Layer.provideMerge(layerFakeWebAccountProvider()),
    Layer.provideMerge(
      WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
        headRevision: "0000000000000000000000000000000000000000",
        buildId: BUILD_ID,
      })),
    ),
  );

  return Effect.gen(function* () {
    const verdictPort = yield* VerdictPort;
    const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
    const criterion = makeWebCriterion("crit:web:1", "Title", "Displays 'Vite + React'");
    yield* verdictPort.freezeCriteria({
      requestId: REQUEST_ID,
      intentRevision: INTENT_REV,
      criteria: [criterion],
    });

    const output = yield* plugin.verify({
      requestId: REQUEST_ID,
      runId: RUN_ID,
      stepId: STEP_ID,
      attemptId: ATTEMPT_ID,
      projectId: PROJECT_ID,
      intentRevision: INTENT_REV,
      headRevision: HEAD_REV,
      buildId: BUILD_ID,
      repoPath: TrimmedNonEmptyString.make("/workspace/vite-fixture"),
      viewers: [OWNER],
      criteria: [criterion],
      preset: PUBLIC_VITE_PRESET,
    });

    assert.strictEqual(output.observations[0]?.verdict, "blocked");
    assert.strictEqual(output.observations[0]?.blockedCause, "head_mismatch");
    assert.strictEqual(fakeBrowser.stats().openedSessions, 0);

    const evaluation = yield* verdictPort.evaluateRun({ requestId: REQUEST_ID, runId: RUN_ID });
    assert.strictEqual(evaluation.acceptance.accepted, false);
    assert.strictEqual(evaluation.accounting.blocked, 1);
  }).pipe(Effect.provide(testLayer));
});

it.effect(
  "returns blocked when buildId mismatches, browser fails to launch, or 0 assertions run",
  () => {
    const runCase = (opts: {
      readonly buildId: string;
      readonly failLaunchWith?: string;
      readonly assertionsExecuted?: number;
    }) => {
      const fakeB2 = makeFakeB2Layer();
      const fakeBrowser = makeFakeWebBrowserDriver({
        ...(opts.failLaunchWith !== undefined ? { failLaunchWith: opts.failLaunchWith } : {}),
        inspect: () => ({
          url: "https://127.0.0.1:4173/",
          httpStatus: 200,
          title: "Vite + React",
          domHtml: "<html><body>Vite + React</body></html>",
          visibleText: "Vite + React",
          consoleErrors: [],
          networkErrors: [],
          layoutIssues: [],
          screenshotPng: MINIMAL_PNG_BYTES,
          elements: {},
          assertionsExecuted: opts.assertionsExecuted ?? 1,
        }),
      });
      const testLayer = WebVerifierPlugin.layer.pipe(
        Layer.provideMerge(fakeB2.layer),
        Layer.provideMerge(fakeBrowser.layer),
        Layer.provideMerge(layerFakeWebAccountProvider()),
        Layer.provideMerge(
          WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
            headRevision: HEAD_REV,
            buildId: opts.buildId,
          })),
        ),
      );
      return Effect.gen(function* () {
        const verdictPort = yield* VerdictPort;
        const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
        const criterion = makeWebCriterion("crit:web:1", "Title", "Displays 'Vite + React'");
        yield* verdictPort.freezeCriteria({
          requestId: REQUEST_ID,
          intentRevision: INTENT_REV,
          criteria: [criterion],
        });
        return yield* plugin.verify({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_ID,
          attemptId: ATTEMPT_ID,
          projectId: PROJECT_ID,
          intentRevision: INTENT_REV,
          headRevision: HEAD_REV,
          buildId: BUILD_ID,
          repoPath: TrimmedNonEmptyString.make("/workspace/vite-fixture"),
          viewers: [OWNER],
          criteria: [criterion],
          preset: {
            ...PUBLIC_VITE_PRESET,
            targetUrl: TrimmedNonEmptyString.make("https://127.0.0.1:4173"),
          },
        });
      }).pipe(Effect.provide(testLayer));
    };

    return Effect.gen(function* () {
      const mismatch = yield* runCase({ buildId: "web-build:stale" });
      assert.strictEqual(mismatch.observations[0]?.verdict, "blocked");
      assert.strictEqual(mismatch.observations[0]?.blockedCause, "build_mismatch");

      const launchFail = yield* runCase({ buildId: BUILD_ID, failLaunchWith: "Chromium missing" });
      assert.strictEqual(launchFail.observations[0]?.verdict, "blocked");
      assert.strictEqual(launchFail.observations[0]?.blockedCause, "driver_unavailable");

      const zeroAssertions = yield* runCase({ buildId: BUILD_ID, assertionsExecuted: 0 });
      assert.strictEqual(zeroAssertions.observations[0]?.verdict, "blocked");
      assert.strictEqual(zeroAssertions.observations[0]?.blockedCause, "no_check_executed");
    });
  },
);

it.effect(
  "marks criterion fail when rendered UI contradicts expectation or logs console errors",
  () => {
    const fakeB2 = makeFakeB2Layer();
    const fakeBrowser = makeFakeWebBrowserDriver({
      inspect: () => ({
        url: "http://127.0.0.1:4173/",
        httpStatus: 200,
        title: "Cart",
        domHtml: "<html><body><p>Subtotal: $24.00</p></body></html>",
        visibleText: "Subtotal: $24.00",
        consoleErrors: ["TypeError: Cannot read properties of undefined"],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: MINIMAL_PNG_BYTES,
        elements: {},
        assertionsExecuted: 1,
      }),
    });
    const testLayer = WebVerifierPlugin.layer.pipe(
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

    return Effect.gen(function* () {
      const verdictPort = yield* VerdictPort;
      const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
      const criterion = makeWebCriterion("crit:web:subtotal", "Subtotal", "Shows '$24.50'");
      yield* verdictPort.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: INTENT_REV,
        criteria: [criterion],
      });
      const output = yield* plugin.verify({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_ID,
        attemptId: ATTEMPT_ID,
        projectId: PROJECT_ID,
        intentRevision: INTENT_REV,
        headRevision: HEAD_REV,
        buildId: BUILD_ID,
        repoPath: TrimmedNonEmptyString.make("/workspace/vite-fixture"),
        viewers: [OWNER],
        criteria: [criterion],
        preset: PUBLIC_VITE_PRESET,
      });

      assert.strictEqual(output.observations[0]?.verdict, "fail");
      assert.include(output.observations[0]?.observed ?? "", "$24.50");
      assert.include(output.observations[0]?.observed ?? "", "console errors");
      const evaluation = yield* verdictPort.evaluateRun({ requestId: REQUEST_ID, runId: RUN_ID });
      assert.strictEqual(evaluation.acceptance.accepted, false);
      assert.strictEqual(evaluation.accounting.failed, 1);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect(
  "verifies a live loopback http:// server with live HTTP-DOM driver and live account provider (mode: none)",
  () =>
    Effect.gen(function* () {
      const httpUrl = yield* validateWebTargetUrl("http://127.0.0.1:4173");
      const httpsUrl = yield* validateWebTargetUrl("https://example.com");
      assert.strictEqual(httpUrl.protocol, "http:");
      assert.strictEqual(httpsUrl.protocol, "https:");
      const invalidErr = yield* Effect.flip(validateWebTargetUrl("file:///etc/passwd"));
      assert.strictEqual(invalidErr.reason, "invalid_url");

      assert.isDefined(layerPlaywrightWebBrowserDriver);
      assert.isDefined(WebVerifierPlugin.layerLiveWebTargetInspector);
      assert.isDefined(makePlaywrightWebBrowserDriver());
      assert.isDefined(makeHttpDomWebBrowserDriver());
      assert.isDefined(makeLiveWebAccountProvider());
      assert.isDefined(makeFakeWebAccountProvider());

      const server = NodeHttp.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><head><title>Vite Live</title></head><body><h1>Subtotal: $24.50</h1></body></html>",
        );
      });
      const port = yield* Effect.tryPromise({
        try: () =>
          new Promise<number>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const addr = server.address();
              if (addr !== null && typeof addr === "object") {
                resolve(addr.port);
              } else {
                reject(new Error("Failed to bind ephemeral loopback port"));
              }
            });
          }),
        catch: (cause) =>
          new WebVerifierPlugin.WebVerifierError({
            reason: "target_inspection_failed",
            message: String(cause),
          }),
      });

      return yield* Effect.gen(function* () {
        const fakeB2 = makeFakeB2Layer();
        const liveLayer = WebVerifierPlugin.layer.pipe(
          Layer.provideMerge(fakeB2.layer),
          Layer.provideMerge(layerHttpDomWebBrowserDriver),
          Layer.provideMerge(layerLiveWebAccountProvider),
          Layer.provideMerge(
            WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
              headRevision: HEAD_REV,
              buildId: BUILD_ID,
            })),
          ),
        );

        const output = yield* Effect.gen(function* () {
          const verdictPort = yield* VerdictPort;
          const account = yield* WebAccountProvider;
          const ctx = yield* account.prepare({
            config: { mode: "none" },
            login: { mode: "none" },
            repoPath: "/workspace/vite-fixture",
          });
          assert.strictEqual(ctx.mode, "none");

          const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
          const criterion = makeWebCriterion(
            "crit:web:live-http",
            "Live HTTP renders subtotal",
            "Page displays '$24.50'",
          );
          yield* verdictPort.freezeCriteria({
            requestId: REQUEST_ID,
            intentRevision: INTENT_REV,
            criteria: [criterion],
          });
          return yield* plugin.verify({
            requestId: REQUEST_ID,
            runId: RUN_ID,
            stepId: STEP_ID,
            attemptId: ATTEMPT_ID,
            projectId: PROJECT_ID,
            intentRevision: INTENT_REV,
            headRevision: HEAD_REV,
            buildId: BUILD_ID,
            repoPath: TrimmedNonEmptyString.make("/workspace/vite-fixture"),
            viewers: [OWNER],
            criteria: [criterion],
            preset: {
              ...PUBLIC_VITE_PRESET,
              targetUrl: TrimmedNonEmptyString.make(`http://127.0.0.1:${port}/`),
            },
            evaluator: WebVerifierPlugin.evaluateWebCriterionObservation,
          });
        }).pipe(Effect.provide(liveLayer));

        assert.strictEqual(output.observations[0]?.verdict, "pass");
        // S1-05: HTTP-DOM records real dom_snapshot + console_log (no fake 1x1 MINIMAL_PNG_BYTES screenshot).
        assert.strictEqual(output.observations[0]?.artifactIds.length, 2);
        const kinds = fakeB2.handles.artifacts.snapshot().map((a) => a.kind);
        assert.notInclude(kinds, "screenshot");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            server.close();
          }),
        ),
      );
    }),
);

it.effect(
  "S1-05 / S1-14: blocks vacuous criteria without verifiable assertions, fails 3xx/0 HTTP, and returns null buildId when dist/ is missing",
  () =>
    Effect.gen(function* () {
      // Criterion with no quoted assertion must yield blocked (no_check_executed), never vacuous pass.
      const vacuousCriterion = makeWebCriterion(
        "crit:web:vacuous",
        "Looks good",
        "The application looks clean and responsive",
      );
      const vacuousEval = WebVerifierPlugin.evaluateWebCriterionObservation(vacuousCriterion, {
        url: "http://127.0.0.1:4173/",
        httpStatus: 200,
        title: "App",
        domHtml: "<html><body>App</body></html>",
        visibleText: "App",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: null,
        elements: {},
      });
      assert.strictEqual(vacuousEval.verdict, "blocked");
      assert.strictEqual(vacuousEval.blockedCause, "no_check_executed");
      assert.isFalse(vacuousEval.executed);

      // 3xx redirect and 0 (null response) are treated as failures.
      const quotedCriterion = makeWebCriterion("crit:web:quoted", "Title", "Displays 'App'");
      const redirectEval = WebVerifierPlugin.evaluateWebCriterionObservation(quotedCriterion, {
        url: "http://127.0.0.1:4173/",
        httpStatus: 302,
        title: "App",
        domHtml: "<html><body>App</body></html>",
        visibleText: "App",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: null,
        elements: {},
      });
      assert.strictEqual(redirectEval.verdict, "fail");

      // S1-14: computeDirectoryBuildId returns null when dist/ is missing (no package.json fallback).
      const tmpRepo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "web-nodist-"));
      try {
        NodeFS.writeFileSync(NodePath.join(tmpRepo, "package.json"), '{"name":"no-dist"}');
        const buildId = yield* Effect.promise(() =>
          WebVerifierPlugin.computeDirectoryBuildId(tmpRepo),
        );
        assert.isNull(buildId);
      } finally {
        NodeFS.rmSync(tmpRepo, { recursive: true, force: true });
      }
    }),
);
