// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- Uses node:crypto/fs/http/os/path and fetch for deterministic test fixtures and loopback server.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import { visibleCriterion } from "@t3tools/contracts/factoryIdeation";
import type { WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { chromium } from "playwright-core";
import { vi } from "vite-plus/test";

import { ServerConfig } from "../../../../config.ts";
import { makeFakeB2Layer } from "../../../verification/fakes/FakeVerificationPorts.ts";
import { ArtifactStorePort } from "../../../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../../../evidence/verdicts/VerdictPort.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import { WEB_VERIFIER_MANIFEST } from "./manifest.ts";
import { decodePng } from "./InkCheck.ts";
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
  WebBrowserDriver,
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

it("leaves the change to a person and still fails a page that is broken or empty", () => {
  const criterion = makeWebCriterion(
    "crit:look",
    "Make the order button green",
    visibleCriterion({ text: 'The "Order" button is green', look: true }).expectedObservations[0]!,
  );
  const opened = {
    url: "http://127.0.0.1:4173/",
    httpStatus: 200,
    title: "Shop",
    domHtml: "",
    visibleText: "Order",
    consoleErrors: [],
    networkErrors: [],
    layoutIssues: [],
    screenshotPng: MINIMAL_PNG_BYTES,
    elements: {},
    assertionsExecuted: 1,
  };
  const check = (change: Partial<typeof opened>) =>
    WebVerifierPlugin.evaluateWebCriterionObservation(criterion, {
      ...opened,
      ...change,
    });
  const passed = check({});
  assert.strictEqual(passed.verdict, "pass");
  assert.include(passed.observedSummary, "The computer did not check the change itself.");
  for (const [change, reason] of [
    [{ httpStatus: 500 }, "HTTP status 500"],
    [{ consoleErrors: ["boom"] }, "console errors: boom"],
    [{ networkErrors: ["404 /app.css"] }, "network errors: 404 /app.css"],
    [{ visibleText: " " }, "the page is empty"],
  ] as const) {
    const failed = check(change as Partial<typeof opened>);
    assert.strictEqual(failed.verdict, "fail");
    assert.include(failed.observedSummary, reason);
  }
  assert.strictEqual(check({ screenshotPng: new Uint8Array() }).verdict, "blocked");
  // Two pixels, white and green: the page shows only a picture.
  const pixels = NodeZlib.deflateSync(Buffer.from([0, 255, 255, 255, 0, 128, 0]));
  const picture = Buffer.concat([
    Buffer.from("89504e470d0a1a0a0000000d49484452000000020000000108020000007b40e8dd", "hex"),
    Buffer.from([0, 0, 0, pixels.length]),
    Buffer.from("IDAT"),
    pixels,
    Buffer.alloc(4),
  ]);
  assert.strictEqual(check({ visibleText: "", screenshotPng: picture }).verdict, "pass");
  const unreadable = { visibleText: "", screenshotPng: picture.subarray(0, 40) };
  const undecided = check(unreadable);
  assert.strictEqual(undecided.verdict, "blocked");
  assert.isFalse(undecided.executed);
  assert.strictEqual(check({ ...unreadable, httpStatus: 500 }).verdict, "fail");
});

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
      readonly observedUrl?: string;
    }) => {
      const fakeB2 = makeFakeB2Layer();
      const fakeBrowser = makeFakeWebBrowserDriver({
        ...(opts.failLaunchWith !== undefined ? { failLaunchWith: opts.failLaunchWith } : {}),
        inspect: () => ({
          url: opts.observedUrl ?? "https://127.0.0.1:4173/",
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

      for (const assertionsExecuted of [0, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const invalid = yield* runCase({ buildId: BUILD_ID, assertionsExecuted });
        assert.strictEqual(invalid.observations[0]?.verdict, "blocked", String(assertionsExecuted));
        assert.strictEqual(invalid.observations[0]?.blockedCause, "no_check_executed");
      }

      const stale = yield* runCase({
        buildId: BUILD_ID,
        observedUrl: "https://127.0.0.1:4174/result",
      });
      assert.strictEqual(stale.observations[0]?.verdict, "blocked");
      assert.strictEqual(stale.observations[0]?.blockedCause, "build_mismatch");
      assert.deepStrictEqual(stale.observations[0]?.artifactIds, []);
      const routed = yield* runCase({
        buildId: BUILD_ID,
        observedUrl: "https://127.0.0.1:4173/result",
      });
      assert.strictEqual(routed.observations[0]?.verdict, "pass");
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

it.effect("only tries an installed desktop browser for a missing, unpinned Chromium", () =>
  Effect.gen(function* () {
    const desktop = { ...(yield* ServerConfig), mode: "desktop" as const };
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "browser-marker-"));
    const open = makePlaywrightWebBrowserDriver().openSession({
      projectRoots: [root],
      driver: "chromium",
      targetUrl: "http://127.0.0.1:4173",
      headless: true,
      timeoutMs: 15_000,
    });
    const { registry } = NodeModule.createRequire(import.meta.url)(
      "playwright-core/lib/coreBundle",
    ) as {
      registry: { registry: { findExecutable(name: string): { executablePath(): string } } };
    };
    using lookup = vi.spyOn(registry.registry, "findExecutable");
    lookup.mockImplementation(() => ({ executablePath: () => process.execPath }));
    using launch = vi.spyOn(chromium, "launch");
    try {
      NodeFS.mkdirSync(NodePath.join(root, ".git"));
      const marker = NodePath.join(root, "browser");
      NodeFS.writeFileSync(marker, "marker", { mode: 0o755 });
      lookup.mockReturnValueOnce({ executablePath: () => marker });
      const blocked = yield* Effect.flip(open).pipe(Effect.provideService(ServerConfig, desktop));
      assert.include(blocked.message, "outside the project");
      assert.strictEqual(launch.mock.calls.length, 0);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
    const missing = new Error("browserType.launch: Executable doesn't exist at /browser");
    launch.mockRejectedValue(missing);
    yield* Effect.flip(open);
    yield* Effect.flip(open).pipe(
      Effect.provideService(ServerConfig, desktop),
      Effect.provideService(HostProcess.Environment, {
        PLAYWRIGHT_BROWSERS_PATH: "/pinned",
        NODE_OPTIONS: "--trace-warnings",
      }),
    );
    assert.strictEqual(launch.mock.calls.length, 2);
    assert.notProperty(launch.mock.calls[1]?.[0]?.env, "NODE_OPTIONS");
    assert.strictEqual(
      launch.mock.calls[0]?.[0]?.executablePath,
      NodeFS.realpathSync(process.execPath),
    );

    launch.mockClear();
    launch.mockRejectedValueOnce(missing).mockRejectedValueOnce(new Error("Sandbox failed"));
    const failure = yield* Effect.flip(open).pipe(Effect.provideService(ServerConfig, desktop));
    assert.include(failure.message, "Sandbox failed");
    assert.deepStrictEqual(
      launch.mock.calls.map(([options]) => options?.channel),
      [undefined, "chrome"],
    );
    assert.isTrue(launch.mock.calls[1]?.[0]?.chromiumSandbox);

    launch
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(
        new Error("browserType.launch: Chromium distribution 'chrome' is not found"),
      )
      .mockRejectedValueOnce(
        new Error("browserType.launch: Chromium distribution 'msedge' is not found"),
      );
    const absent = yield* Effect.flip(open).pipe(Effect.provideService(ServerConfig, desktop));
    assert.include(absent.message, "Install Google Chrome or Microsoft Edge");
  }).pipe(
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "anduril-browser-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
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

      const server = NodeHttp.createServer((req, res) => {
        if (req.url === "/truncated") {
          res.writeHead(200, { "Content-Length": 500, Connection: "close" });
          res.end("<main>Subtotal: $24.50</main>");
          return;
        }
        if (req.url === "/download" || req.url === "/data") {
          res.writeHead(
            200,
            req.url === "/download"
              ? { "Content-Type": "text/html", "Content-Disposition": "attachment" }
              : { "Content-Type": "application/octet-stream" },
          );
          res.end("<main>Subtotal: $24.50</main>");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        if (req.url === "/unclosed-title") {
          res.end("<title>Subtotal: $24.50");
          return;
        }
        if (req.url === "/hidden") {
          res.end("<body><h1 hidden>Subtotal: $24.50</h1></body>");
          return;
        }
        if (req.url === "/encoded" || req.url === "/split") {
          res.end(
            `<main>Subtotal: $24.50 <p>${req.url === "/encoded" ? "Load&#105;ng" : "Load<strong>ing</strong>"}</p></main>`,
          );
          return;
        }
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
            "Page displays '$24.50' and does not show 'Loading'.",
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
        const artifacts = fakeB2.handles.artifacts.snapshot();
        assert.notInclude(
          artifacts.map((a) => a.kind),
          "screenshot",
        );
        const log = artifacts.find((a) => a.kind === "console_log");
        if (!log) throw new Error("Missing assertion receipt");
        const { bytes } = yield* fakeB2.handles.artifacts.service.readBytes(log.artifactId, OWNER);
        assert.strictEqual(JSON.parse(new TextDecoder().decode(bytes)).assertionsExecuted, 2);

        const targetUrl = `http://127.0.0.1:${port}`;
        const unsupported = yield* Effect.result(
          makeHttpDomWebBrowserDriver().openSession({
            targetUrl,
            driver: "argent",
            headless: true,
            timeoutMs: 5_000,
          }),
        );
        assert.strictEqual(unsupported._tag, "Failure");
        const session = yield* makeHttpDomWebBrowserDriver().openSession({
          targetUrl,
          driver: "chromium",
          headless: true,
          timeoutMs: 5_000,
        });
        const probes = [];
        for (const [path, expectation] of [
          ["/unclosed-title", "Page displays '$24.50'"],
          ["/download", "Page displays '$24.50'"],
          ["/data", "Page displays '$24.50'"],
          ["/hidden", "Page displays '$24.50'"],
          ["/", "Page displays '$24.50' with zero console errors."],
          ["/encoded", "Page displays '$24.50' and does not show 'Loading'."],
          ["/split", "Page displays '$24.50' and does not show 'Loading'."],
        ] as const) {
          const criterion = makeWebCriterion("crit:web:raw", "Subtotal", expectation);
          const result = yield* Effect.result(
            session.inspect({
              url: targetUrl + path,
              criterion,
              viewport: { width: 800, height: 600 },
            }),
          );
          probes.push(
            result._tag === "Failure"
              ? "blocked"
              : WebVerifierPlugin.evaluateWebCriterionObservation(criterion, result.success)
                  .verdict,
          );
        }
        const incomplete = yield* Effect.flip(
          session.inspect({
            url: targetUrl + "/truncated",
            criterion: makeWebCriterion("crit:web:cut", "Subtotal", "Page displays '$24.50'"),
            viewport: { width: 800, height: 600 },
          }),
        );
        assert.strictEqual(incomplete.reason, "navigation_failed");
        yield* session.close();
        assert.deepStrictEqual(probes, [
          "blocked",
          "blocked",
          "blocked",
          "blocked",
          "blocked",
          "blocked",
          "fail",
        ]);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            server.close();
          }),
        ),
      );
    }),
);

it.live(
  "checks Save before and after reload on the same candidate and retains the action proof",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-save-"));
      try {
        const checkout = NodePath.join(root, "checkout");
        NodeFS.mkdirSync(checkout);
        // The reviewed revision had a Submit button and a payment warning where the marks are.
        const reviewedScreen = {
          width: 1280,
          height: 800,
          boxes: [
            { text: "Submit", x: 8, y: 8, width: 50, height: 21, button: "Submit" },
            { text: "Payment failed", x: 8, y: 300, width: 120, height: 20 },
          ],
        };
        for (const scenario of [
          "unavailable-driver",
          "persistent",
          "mislabelled",
          "warning",
          "lost",
          "disabled",
          "pointer-disabled",
        ]) {
          const persistent = [
            "unavailable-driver",
            "persistent",
            "mislabelled",
            "warning",
          ].includes(scenario);
          const disabled = scenario === "disabled" || scenario === "pointer-disabled";
          const button =
            scenario === "pointer-disabled"
              ? 'style="pointer-events:none"'
              : disabled
                ? "disabled"
                : "";
          NodeFS.writeFileSync(
            NodePath.join(checkout, "index.html"),
            `
          <title>Saved</title>
          ${scenario === "mislabelled" ? '<style>button span::before { content: "Do not " }</style>' : ""}
          <button aria-label="Save" ${button}><span>Save</span></button><p></p>
          ${scenario === "warning" ? '<style>aside::after { content: "Payment failed" }</style><aside></aside>' : ""}
          <script>
            const result = document.querySelector("p");
            result.textContent = localStorage.getItem("result");
            document.querySelector("button").onclick = () => {
              result.textContent = "Saved";
              ${persistent ? 'localStorage.setItem("result", "Saved");' : ""}
            };
          </script>`,
          );
          // The home page always saves correctly, even when checkout loses the update.
          if (persistent)
            NodeFS.copyFileSync(
              NodePath.join(checkout, "index.html"),
              NodePath.join(root, "index.html"),
            );
          const build = yield* Effect.promise(() =>
            WebVerifierPlugin.computeBuildDirectoryDigest(root),
          );
          if (!build) throw new Error("Missing fixture");
          const buildId = TrimmedNonEmptyString.make(build.buildId);
          const fake = makeFakeB2Layer();
          const layer = WebVerifierPlugin.layer.pipe(
            Layer.provideMerge(fake.layer),
            Layer.provideMerge(layerPlaywrightWebBrowserDriver),
            Layer.provideMerge(layerLiveWebAccountProvider),
            Layer.provideMerge(
              WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
                headRevision: HEAD_REV,
                buildId,
              })),
            ),
          );
          const criterion = makeWebCriterion(
            "crit:save",
            "Save",
            'After clicking "Save", the page shows "Saved" and still shows it after reload.',
          );
          yield* Effect.gen(function* () {
            const verdicts = yield* VerdictPort;
            const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
            const store = yield* ArtifactStorePort;
            yield* verdicts.freezeCriteria({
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
              buildId,
              repoPath: TrimmedNonEmptyString.make(root),
              viewers: [OWNER],
              criteria: [criterion],
              preset: {
                ...PUBLIC_VITE_PRESET,
                browserDriver: scenario === "unavailable-driver" ? "argent" : "chromium",
                timeoutMs: 3_000,
                targetUrl: TrimmedNonEmptyString.make(
                  "http://127.0.0.1:1/checkout/?plan=trial#payment",
                ),
              },
              candidateBuildDir: root,
              candidateBuildDigest: build.digest,
              marks: [
                {
                  markId: "save-label",
                  note: 'Rename button to "Save"',
                  region: { x: 0, y: 0, width: 200 / 1280, height: 40 / 800 },
                  annotatedScreen: reviewedScreen,
                },
                {
                  markId: "warning",
                  note: 'Remove "Payment failed" banner',
                  region: { x: 0, y: 290 / 800, width: 200 / 1280, height: 40 / 800 },
                  annotatedScreen: reviewedScreen,
                },
              ],
            });
            if (scenario === "unavailable-driver") {
              assert.strictEqual(output.observations[0]?.verdict, "blocked");
              assert.strictEqual(output.observations[0]?.blockedCause, "driver_unavailable");
              assert.deepStrictEqual(fake.handles.artifacts.snapshot(), []);
              return;
            }
            assert.strictEqual(
              output.observations[0]?.verdict,
              scenario === "persistent" ? "pass" : "fail",
              scenario,
            );
            assert.strictEqual(
              output.markDispositions?.[0]?.status,
              scenario === "mislabelled" ? "unchanged" : "changed",
            );
            assert.strictEqual(
              output.markDispositions?.[1]?.status,
              scenario === "warning" ? "unchanged" : "changed",
            );
            const proof = fake.handles.artifacts.snapshot();
            const screenshots = proof.filter((art) => art.kind === "screenshot");
            const visible = scenario !== "mislabelled";
            const clicked = visible && !disabled;
            assert.strictEqual(screenshots.length, clicked ? 3 : 2);
            const log = proof.find((art) => art.kind === "console_log");
            if (!log) throw new Error("Missing action receipt");
            const { bytes } = yield* store.readBytes(log.artifactId, OWNER);
            const receipt = JSON.parse(new TextDecoder().decode(bytes));
            assert.include(receipt.url, "/checkout/?plan=trial#payment");
            assert.deepInclude(receipt, {
              assertionsExecuted: clicked ? 3 : 2,
              buildDigest: build.digest,
              buttonAction: {
                button: "Save",
                present: "Saved",
                alreadyVisible: false,
                resultWaitMs: 3_000,
                buttonVisible: visible,
                resultVisible: clicked,
                ...(disabled ? { buttonDisabled: true } : {}),
                ...(clicked ? { visibleAfterReload: persistent } : {}),
                screenshotIds: screenshots.map((art) => art.artifactId),
              },
            });
          }).pipe(Effect.provide(layer));
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it.effect("passes the preset's action result wait to the browser session", () => {
  const opened: Array<number | undefined> = [];
  const fakeBrowser = makeFakeWebBrowserDriver();
  const capturing = Layer.succeed(WebBrowserDriver, {
    openSession: (input) => {
      opened.push(input.resultTimeoutMs);
      return fakeBrowser.service.openSession(input);
    },
  });
  const testLayer = WebVerifierPlugin.layer.pipe(
    Layer.provideMerge(makeFakeB2Layer().layer),
    Layer.provideMerge(capturing),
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
    const criterion = makeWebCriterion("crit:web:wait", "Wait", "Displays 'Vite + React'");
    yield* verdictPort.freezeCriteria({
      requestId: REQUEST_ID,
      intentRevision: INTENT_REV,
      criteria: [criterion],
    });
    for (const preset of [
      PUBLIC_VITE_PRESET,
      { ...PUBLIC_VITE_PRESET, actionResultTimeoutMs: 10_000 },
    ])
      yield* plugin.verify({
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
        preset,
      });
    assert.deepStrictEqual(opened, [undefined, 10_000]);
  }).pipe(Effect.provide(testLayer));
});

it.live("proves web steps against a single server-backed list and blocks uncertain results", () =>
  Effect.gen(function* () {
    let adds = 0;
    const server = NodeHttp.createServer((req, res) => {
      if (req.url === "/add") {
        adds++;
        res.end("Milk");
        return;
      }
      res.setHeader("Content-Type", "text/html");
      const path = req.url;
      const other = "http://localhost:" + req.socket.localPort;
      const home = "http://127.0.0.1:" + req.socket.localPort;
      if (path === "/login") return res.end(`<a href="${other}/signin">Sign in</a>`);
      if (path === "/signin" || path === "/submit") {
        res.writeHead(303, { Location: home + (path === "/signin" ? "/frame" : "/saved") });
        return res.end();
      }
      if (path === "/saved") return res.end("<h1>Saved</h1>");
      if (path === "/child") return res.end("Embedded");
      if (path === "/prefetch") return res.flushHeaders();
      if (path === "/disconnect") return req.socket.destroy();
      if (path === "/bad") {
        res.writeHead(503);
        return res.end("Unavailable");
      }
      if (path === "/post")
        return res.end('<form method="post" action="/submit"><button>Save</button></form>');
      if (path === "/fields")
        return res.end(`<input type="search" placeholder="Find"><label for="n">Count</label><input type="number" id="n">
        <label for="check">Ready</label><button id="check" role="checkbox" aria-checked="false" onclick="this.setAttribute('aria-checked','true')"></button>
        <button onclick="if(document.querySelector('input').value==='Milk' && n.value==='2' && check.ariaChecked==='true')this.innerText='Saved'">Save</button>`);
      if (path === "/later")
        return res.end(
          `<button onclick="setTimeout(()=>dialog.showModal(),500)">Open</button><dialog id="dialog"><button onclick="this.innerText='Saved'">Save</button></dialog>`,
        );
      const clear = '<button onclick="clearList()">Clear finished</button>';
      res.end(`<h1>Shopping list</h1>
        ${path === "/frame" ? `<iframe src="${other}/child"></iframe>` : ""}
        ${path === "/dead-font" ? '<link rel="stylesheet" href="https://fonts.invalid/x.css?key=private">' : ""}
        ${path === "/dead-blob" ? '<img id="gone"><script>gone.src=URL.createObjectURL(new Blob(["x"]));URL.revokeObjectURL(gone.src)</script>' : ""}
        ${path === "/missing" ? "" : '<button id="save" onclick="saveItem()">Save</button>'}
        <p>Unsaved changes</p>
        <label for="item">Item</label><input id="item" ${path === "/password" ? 'type="password" role="textbox"' : ""}>
        <button onclick="add()">Add</button>
        <label for="category">Category</label><select id="category"><option>Other</option><option>Food</option></select>
        <div id="rows"></div>${clear}${path === "/duplicate" ? clear : ""}
        <a href="#done" onclick="rows.innerText='Followed'">Details</a>
        <script>
        function show(){rows.innerHTML='<label><input type="checkbox">Milk</label>'}
        async function add(){if(item.value==='Milk' && category.value==='Food' && await (await fetch('/add',{method:'POST'})).text()==='Milk'){item.value='';show()}}
        const path=location.pathname;
        if(path==='/reload' && sessionStorage.done) setTimeout(show,650);
        else if(!['/empty','/server','/password'].includes(path)) show();
        if(path==='/timer') setTimeout(()=>rows.remove(),650);
        if(path==="/disabled")save.disabled=true;
        if(path==="/load-error")throw Error("Could not open list");
        if(path==="/validate"){
          save.disabled=true;
          item.oninput=()=>setTimeout(()=>{save.disabled=false},500);
        }
        function saveItem(){
          if(path==="/cancel")return (async()=>{
            const controller=new AbortController();
            const response=await fetch("/prefetch",{signal:controller.signal});
            controller.abort();
            await response.text().catch(()=>{});
            rows.innerText="Saved";
          })();
          if(path==="/busy"){
            document.body.ariaBusy="true";
            setTimeout(()=>{document.body.ariaBusy="false";rows.innerText="Saved"},500);
            return;
          }
          if(path==="/error")console.error("Could not save item");
          if(path==="/network")fetch("/bad");
          if(path==="/drop")fetch("/disconnect",{method:"POST"}).catch(()=>{});
          if(path==="/throw")throw Error("Save crashed");
          rows.innerText="Saved";
        }
        function clearList(){
          if(path==="/copy"){rows.innerText="Milkshake";return}
          if(path==='/blank'){document.body.innerHTML='';return}
          if(path==='/away'){location.href='https://outside.invalid/';return}
          if(path==='/dialog'){alert('confirm');return}
          if(path==='/noop')return;
          if(path!=='/server'||document.querySelector('input:checked')) rows.innerHTML='';
          sessionStorage.done=1;
        }
        </script>`);
    });
    yield* Effect.promise(
      () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No port");
      const targetUrl = `http://127.0.0.1:${address.port}`;
      const session = yield* makePlaywrightWebBrowserDriver().openSession({
        targetUrl,
        headless: true,
        driver: "chromium",
        timeoutMs: 1500,
        resultTimeoutMs: 900,
      });
      try {
        const run = Effect.fn("test.webSteps")(function* (path: string, expectation: string) {
          const criterion = makeWebCriterion("crit:list", "Clear finished", expectation);
          return yield* session
            .inspect({
              url: targetUrl + path,
              criterion,
              viewport: { width: 800, height: 600 },
              ...(path === "/login"
                ? {
                    login: {
                      mode: "credentials" as const,
                      usernameSecretName: TrimmedNonEmptyString.make("user"),
                      passwordSecretName: TrimmedNonEmptyString.make("pass"),
                      submitSelector: "a",
                    },
                    credentials: { username: "", password: "" },
                  }
                : {}),
            })
            .pipe(
              Effect.map((obs) =>
                WebVerifierPlugin.evaluateWebCriterionObservation(criterion, obs),
              ),
              Effect.catch((error) =>
                Effect.succeed({ verdict: "blocked", observedSummary: error.message }),
              ),
            );
        });
        const clear = 'Press button "Clear finished". Then "Milk" is gone.';
        const list =
          'Type "Milk" in "Item". Choose "Food" from "Category". Press button "Add". Tick "Milk". ' +
          clear;
        const result = yield* run("/server", list);
        assert.strictEqual(result.verdict, "pass", result.observedSummary);
        assert.strictEqual(adds, 1);
        assert.include(
          result.observedSummary,
          'Ticked "Milk". Pressed "Clear finished". "Milk" was gone.',
        );
        const save = 'Press button "Save". Then "Saved" is shown.';
        const legacy = 'After clicking "Save", the page shows "Saved".';
        for (const [path, expectation, verdict, reason] of [
          ["/cancel", save, "pass", "Saved"],
          ["/validate", 'Type "Milk" in "Item". ' + save, "pass", "Saved"],
          ["/load-error", save, "fail", "Could not open list"],
          [
            "/dead-font",
            save,
            "fail",
            "Couldn't load a file from fonts.invalid: net::ERR_NAME_NOT_RESOLVED",
          ],
          ["/dead-blob", save, "fail", "Couldn't load a file: net::"],
          ["/frame", legacy, "pass", "Saved"],
          ["/login", legacy, "pass", "Saved"],
          ["/login", save, "pass", "Saved"],
          ["/frame", clear, "blocked", "embedded content"],
          ["/busy", save, "pass", "Saved"],
          ["/post", save, "pass", "Saved"],
          ["/later", 'Press button "Open". ' + save, "pass", "Saved"],
          [
            "/fields",
            'Type "Milk" in "Find". Type "2" in "Count". Tick "Ready". ' + save,
            "pass",
            "Saved",
          ],
          ["/error", save, "fail", "Could not save item"],
          ["/throw", save, "fail", "Save crashed"],
          ["/network", save, "fail", "503"],
          ["/drop", save, "fail", "POST net::"],
          ["/missing", save, "fail", "No matching control"],
          ["/disabled", save, "fail", "disabled"],
          ["/copy", clear, "blocked", "Milkshake"],
          ["/ok", clear, "pass", "stayed visible"],
          [
            "/ok",
            'Tick "Milk". Untick "Milk". Follow link "Details". Then "Followed" is shown.',
            "pass",
            "Followed",
          ],
          ["/noop", clear, "fail", "still shown"],
          ["/empty", clear, "blocked", "without the final step"],
          ["/timer", clear, "blocked", "without the final step"],
          ["/blank", clear, "blocked", "finished loading"],
          ["/duplicate", clear, "blocked", "Step 1"],
          [
            "/duplicate",
            'After clicking "Clear finished", the page shows "Done".',
            "blocked",
            "2 buttons",
          ],
          ["/empty", 'Tick "Milk". ' + clear, "fail", "No matching control"],
          ["/password", list, "blocked", "Passwords"],
          ["/away", clear, "blocked", "candidate site"],
          ["/dialog", clear, "blocked", "dialog"],
          ["/reload", clear.slice(0, -1) + ", even after reload.", "fail", "after reload"],
        ] as const) {
          const observed = yield* run(path, expectation);
          assert.strictEqual(observed.verdict, verdict, path + " " + observed.observedSummary);
          assert.include(observed.observedSummary, reason, path);
        }
      } finally {
        yield* session.close();
      }
    } finally {
      yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
  }),
);

it.live("does not credit a click with a result the page shows by itself after load", () =>
  Effect.gen(function* () {
    // Load-relative delays; the session waits at most 3 s for a result, from just after load.
    const timers: Record<string, number> = {
      "/timer-save": 1_000,
      "/timer-under-limit": 3_000,
      "/timer-over-limit": 4_500,
      "/timer-6s": 6_000,
    };
    const server = NodeHttp.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      const onClick =
        req.url === "/click-save"
          ? "document.querySelector('p').textContent='Saved'"
          : req.url === "/slow-click-save"
            ? "setTimeout(() => document.querySelector('p').textContent='Saved', 6000)"
            : "";
      const delay = timers[req.url ?? ""];
      const timer =
        delay === undefined
          ? ""
          : `<script>setTimeout(() => document.querySelector('p').textContent = 'Saved', ${delay})</script>`;
      res.end(`<title>Saved</title><button onclick="${onClick}">Save</button><p></p>${timer}`);
    });
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        }),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const targetUrl = `http://127.0.0.1:${address.port}`;
      const save = makeWebCriterion(
        "crit:save",
        "Save",
        'After clicking "Save", the page shows "Saved"',
      );
      const saveAndReload = makeWebCriterion(
        "crit:save-reload",
        "Save",
        'After clicking "Save", the page shows "Saved" and still shows it after reload.',
      );
      const session = yield* makePlaywrightWebBrowserDriver().openSession({
        targetUrl,
        driver: "chromium",
        headless: true,
        timeoutMs: 3_000,
      });
      try {
        const verdicts: Record<string, string> = {};
        const reasons: Record<string, string> = {};
        for (const [path, criterion] of [
          ["/timer-save", save],
          ["/timer-under-limit", save],
          ["/timer-over-limit", save],
          ["/click-save", save],
          ["/timer-save", saveAndReload],
        ] as const) {
          const observation = yield* session.inspect({
            url: targetUrl + path,
            criterion,
            viewport: { width: 800, height: 600 },
          });
          const key = `${path}${criterion === saveAndReload ? " +reload" : ""}`;
          const evaluated = WebVerifierPlugin.evaluateWebCriterionObservation(
            criterion,
            observation,
          );
          verdicts[key] = evaluated.verdict;
          reasons[key] = evaluated.observedSummary;
        }
        assert.deepStrictEqual(verdicts, {
          "/timer-save": "blocked",
          "/timer-under-limit": "blocked",
          // Nothing appeared within the wait after the click either.
          "/timer-over-limit": "fail",
          "/click-save": "pass",
          "/timer-save +reload": "blocked",
        });
        assert.include(reasons["/timer-save"], '"Saved" appeared without clicking "Save"');
        assert.include(reasons["/timer-save +reload"], "appeared without clicking");
        assert.include(reasons["/timer-over-limit"], "did not appear within 3 seconds of clicking");
      } finally {
        yield* session.close();
      }
      // A slow honest result passes only when the preset allows the wait; the control waits as long.
      const slow: Record<string, string> = {};
      for (const resultTimeoutMs of [undefined, 10_000]) {
        const limited = yield* makePlaywrightWebBrowserDriver().openSession({
          targetUrl,
          driver: "chromium",
          headless: true,
          timeoutMs: 10_000,
          ...(resultTimeoutMs ? { resultTimeoutMs } : {}),
        });
        try {
          for (const path of ["/slow-click-save", "/timer-6s"]) {
            if (!resultTimeoutMs && path === "/timer-6s") continue;
            const evaluated = WebVerifierPlugin.evaluateWebCriterionObservation(
              save,
              yield* limited.inspect({
                url: targetUrl + path,
                criterion: save,
                viewport: { width: 800, height: 600 },
              }),
            );
            slow[`${path} @${resultTimeoutMs ?? "default"}`] =
              `${evaluated.verdict}: ${evaluated.observedSummary}`;
          }
        } finally {
          yield* limited.close();
        }
      }
      assert.match(
        slow["/slow-click-save @default"] ?? "",
        /^fail: .*did not appear within 5 seconds of clicking "Save"/,
      );
      assert.match(slow["/slow-click-save @10000"] ?? "", /^pass: /);
      assert.match(slow["/timer-6s @10000"] ?? "", /^blocked: .*appeared without clicking/);
    } finally {
      yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
  }),
);

it.live("leaves the page exactly as it found it after judging what is readable", () =>
  Effect.gen(function* () {
    const gradient = "background:linear-gradient(rgb(255,255,255),rgb(255,255,255))";
    const pages: Record<string, string> = {
      // Untouchable layers over the button: a click goes through them only if they stay untouchable.
      "/click-through": `<button style="${gradient}" onclick="document.querySelector('p').textContent='Saved'">Save</button><p style="${gradient}"></p><div style="position:fixed;inset:0;pointer-events:none"></div><div style="position:fixed;inset:0;pointer-events:none !important"></div>`,
      "/ink": `<div style="${gradient}"><p style="margin:0;color:rgb(0,0,0)">Order confirmed</p></div>`,
    };
    const server = NodeHttp.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<title>t</title><body style="margin:0">${pages[req.url ?? ""] ?? ""}</body>`);
    });
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        }),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const targetUrl = `http://127.0.0.1:${address.port}`;
      const save = makeWebCriterion(
        "crit:save",
        "Save",
        'After clicking "Save", the page shows "Saved"',
      );
      const shown = makeWebCriterion("crit:shown", "Shown", 'Page displays "Order confirmed"');
      const session = yield* makePlaywrightWebBrowserDriver().openSession({
        targetUrl,
        driver: "chromium",
        headless: true,
        timeoutMs: 3_000,
      });
      try {
        const clicked = WebVerifierPlugin.evaluateWebCriterionObservation(
          save,
          yield* session.inspect({
            url: `${targetUrl}/click-through`,
            criterion: save,
            viewport: { width: 800, height: 600 },
          }),
        );
        assert.strictEqual(clicked.verdict, "pass", clicked.observedSummary);

        // The final screenshot is taken after the pixel check; the text's ink must be back.
        const observation = yield* session.inspect({
          url: `${targetUrl}/ink`,
          criterion: shown,
          viewport: { width: 800, height: 600 },
        });
        assert.strictEqual(
          WebVerifierPlugin.evaluateWebCriterionObservation(shown, observation).verdict,
          "pass",
        );
        const box = observation.screenText?.boxes.find((run) => run.text === "Order confirmed");
        const pixels = observation.screenshotPng ? decodePng(observation.screenshotPng) : undefined;
        if (!box || !pixels) throw new Error("Missing the text's place or the screenshot");
        let ink = 0;
        for (let y = Math.ceil(box.y); y < box.y + box.height; y++)
          for (let x = Math.ceil(box.x); x < box.x + box.width; x++)
            if (pixels.rgb(x, y).every((channel) => channel < 64)) ink++;
        assert.isAbove(ink, 20);
      } finally {
        yield* session.close();
      }
    } finally {
      yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
  }),
);

it.live("requires a rendered label in Chromium even when hidden text matches the criterion", () =>
  Effect.gen(function* () {
    const server = NodeHttp.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      if (req.url === "/save-data" || req.url === "/complete-data") {
        if (req.url === "/complete-data") res.end("ok");
        else res.flushHeaders();
        return;
      }
      if (
        req.url === "/aborted-save" ||
        req.url === "/pending-save" ||
        req.url === "/complete-save"
      ) {
        res.end(`<title>Saved</title><button>Save</button><output></output>
          <script>
          document.querySelector("button").onclick = async () => {
            const controller = new AbortController();
            const response = await fetch("${req.url === "/complete-save" ? "/complete-data" : "/save-data"}", {method:"POST", signal:controller.signal});
            if (location.pathname === "/aborted-save") controller.abort();
            response.text().catch(() => {});
            document.querySelector("output").textContent = "Saved";
          };
          </script>`);
        return;
      }
      if (req.url === "/filtered" || req.url === "/filtered-button") {
        res.end(`<section style="filter:opacity(0%)">
          <h1>Secure checkout</h1><button onclick="document.querySelector('p').textContent='Saved'">Save</button>
          </section><p></p>`);
        return;
      }
      if (req.url === "/filtered-document") {
        res.end('<!doctype html><html style="filter:opacity(0)"><h1>Secure checkout</h1></html>');
        return;
      }
      if (req.url === "/split-failure" || req.url === "/split-success") {
        res.end(`<title>Saved</title><button onclick="document.querySelector('output').hidden=false">Save</button>
          <output hidden>${req.url === "/split-failure" ? "Not " : ""}<strong>Saved</strong></output>`);
        return;
      }
      if (
        req.url &&
        ["/component-failure", "/component-generated-failure", "/component-success"].includes(
          req.url,
        )
      ) {
        const prefix =
          req.url === "/component-generated-failure"
            ? "<style>strong::before { content: 'Not ' }</style>"
            : req.url === "/component-failure"
              ? "Not "
              : "";
        res.end(`<title>Saved</title><button>Save</button><save-status></save-status>
          <script>
            const statusRoot = document.querySelector("save-status").attachShadow({mode:"open"});
            document.querySelector("button").onclick = () => {
              statusRoot.innerHTML = "${prefix}<strong>Saved</strong>";
            };
          </script>`);
        return;
      }
      if (req.url === "/generated-failure" || req.url === "/generated-success") {
        res.end(`<title>Saved</title><style>output::before { content: "${req.url === "/generated-failure" ? "Not " : ""}" }</style>
          <button onclick="document.querySelector('output').hidden=false">Save</button>
          <output hidden>Saved</output>`);
        return;
      }
      if (req.url?.endsWith("fixed-warning")) {
        const prefix = req.url.endsWith("prefixed-warning");
        const gap = req.url.startsWith("/indented-") ? "\n  <!-- status --> " : "";
        res.end(`<style>span::${prefix ? "before" : "after"} { content: "${prefix ? "Payment " : " failed"}" }</style>
          <h1>Secure checkout</h1><aside>${prefix ? `<span></span>${gap}<b>failed</b>` : `Payment${gap}<span></span>`}</aside>`);
        return;
      }
      if (req.url === "/selected-warning" || req.url === "/hidden-option-warning") {
        res.end(`<h1>Secure checkout</h1><select>
          <option>Processing</option>
          <option ${req.url === "/selected-warning" ? "selected" : ""} label="Payment failed">Error</option>
        </select>`);
        return;
      }
      if (req.url === "/submit-warning" || req.url === "/hidden-submit-warning") {
        res.end(`<h1>Secure checkout</h1>
          <input type="submit" ${req.url === "/hidden-submit-warning" ? "hidden" : ""} value="Payment failed">`);
        return;
      }
      if (req.url === "/warning" || req.url === "/hidden-warning" || req.url === "/split-warning") {
        const split = req.url === "/split-warning";
        res.end(`<style>aside::before { content: "${split ? "Payment " : "Payment failed"}" }</style>
          <h1>Secure checkout</h1><aside ${req.url === "/hidden-warning" ? "hidden" : ""}>${split ? "failed" : ""}</aside>`);
        return;
      }
      if (req.url === "/clipped-uppercase") {
        res.end(`<h1>Secure checkout</h1>
          <aside style="text-transform:uppercase;white-space:nowrap;overflow:hidden;width:16ch;font-family:monospace">Payment failed and more</aside>`);
        return;
      }
      if (req.url === "/generated-uppercase") {
        res.end(`<h1>Secure checkout</h1>
          <style>aside::before { content: "Payment failed"; text-transform: uppercase }</style>
          <aside></aside>`);
        return;
      }
      if (req.url?.startsWith("/component-")) {
        const warning = req.url === "/component-warning";
        const clipped = req.url === "/component-clipped";
        res.end(`${warning ? "<h1>Secure checkout</h1>" : ""}
          <checkout-status style="display:block;${clipped ? "height:0;overflow:hidden" : ""}">
            <strong>${warning ? "failed" : "checkout"}</strong>
          </checkout-status>
          <script>
            document.querySelector("checkout-status").attachShadow({mode:"open"}).innerHTML =
              "${warning ? "Payment" : "Secure"} <slot></slot>";
          </script>`);
        return;
      }
      if (req.url === "/transformed") {
        res.end(`<h1>Secure checkout</h1>
          <aside style="text-transform:uppercase">Payment <strong>failed</strong></aside>
          <button style="text-transform:lowercase">SAVE</button>
          <button style="text-transform:lowercase">SAVE <strong>ORDER</strong></button>`);
        return;
      }
      if (req.url === "/inline-failure") {
        res.end(`<title>Saved</title><button onclick="document.querySelector('div').hidden=false">Save</button>
          <div hidden><span>Not </span><strong>Saved</strong></div>`);
        return;
      }
      if (req.url === "/flex-failure" || req.url === "/flex-success") {
        res.end(`<title>Saved</title><div style="display:flex;gap:4px">
          <button onclick="document.querySelector('section').hidden=false">Save</button>
          <section hidden><div style="display:flex;gap:4px">
            ${req.url === "/flex-failure" ? "<span>Not</span>" : ""}<strong>Saved</strong>
          </div></section></div>`);
        return;
      }
      if (req.url === "/wrong-submit" || req.url === "/correct-submit") {
        res.end(`<title>Saved</title><input type="submit" aria-label="Save"
          value="${req.url === "/wrong-submit" ? "Delete" : "Save"}"
          onclick="document.querySelector('p').textContent='Saved'"><p></p>`);
        return;
      }
      if (req.url === "/wrong-button" || req.url === "/denied-button") {
        res.end(`<title>Saved</title>
          ${req.url === "/denied-button" ? '<style>button::before { content: "Do not " }</style>' : ""}
          <button aria-label="Save" onclick="document.querySelector('p').textContent='Saved'">
          ${req.url === "/denied-button" ? "Save" : "Delete"}</button><p></p>`);
        return;
      }
      if (req.url === "/hidden-button" || req.url === "/icon-button") {
        const opacity = req.url === "/hidden-button" ? 0 : 1;
        res.end(`<title>Saved</title><button style="opacity:${opacity}" aria-label="Save"
          onclick="document.querySelector('p').textContent='Saved'">+</button><p></p>`);
        return;
      }
      if (req.url === "/collapsed-save" || req.url === "/concealed-save") {
        const clip = req.url === "/collapsed-save" ? "inset(0 50%)" : "inset(0 100% 0 0)";
        res.end(`<title>Saved</title><button onclick="document.querySelector('section').hidden=false">Save</button>
          <section hidden><div style="clip-path:${clip}"><p>Saved</p></div><p>Not Saved</p></section>`);
        return;
      }
      if (
        req.url === "/failed-save" ||
        req.url === "/clipped-save" ||
        req.url === "/unpainted-save"
      ) {
        const hidden =
          req.url === "/clipped-save"
            ? "height:0;overflow:hidden"
            : req.url === "/unpainted-save"
              ? "color:transparent"
              : "opacity:0";
        res.end(`<title>Saved</title><button onclick="document.querySelector('div').hidden=false">Save</button>
          <div hidden><div style="${hidden}"><p>Saved</p></div><p>Not Saved</p></div>`);
        return;
      }
      const body = req.url === "/hidden" ? "hidden" : "";
      if (["/covered", "/clear", "/covered-save", "/absolute-cover"].includes(req.url ?? "")) {
        const position = req.url === "/absolute-cover" ? "absolute" : "fixed";
        const overlay = `<aside style="position:${position};inset:0;background:${req.url === "/clear" ? "transparent" : "white"}">Service unavailable</aside>`;
        res.end(
          req.url === "/covered-save"
            ? `<title>Saved</title><button onclick="document.querySelector('section').hidden=false">Save</button>
              <section hidden><output>Saved</output>${overlay}</section>`
            : `<main>Secure checkout</main>${overlay}`,
        );
        return;
      }
      if (req.url === "/offscreen") {
        res.end('<main style="position:absolute;left:-9999px"><h1>Secure checkout</h1></main>');
        return;
      }
      if (req.url === "/fixed-visible" || req.url === "/fixed-offscreen") {
        const top = req.url === "/fixed-visible" ? 40 : 900;
        res.end(
          `<body style="height:2000px"><main style="position:fixed;top:${top}px"><h1>Secure checkout</h1></main></body>`,
        );
        return;
      }
      if (req.url === "/sr-only" || req.url === "/inset") {
        const clip = req.url === "/inset" ? "clip-path:inset(50%)" : "clip:rect(0,0,0,0)";
        res.end(
          `<span style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap;${clip}">Secure checkout</span>`,
        );
        return;
      }
      if (req.url === "/rounded") {
        res.end('<main style="clip-path:inset(0 round 5px)">Secure checkout</main>');
        return;
      }
      if (req.url === "/tight") {
        res.end('<main style="font:16px/16px monospace;overflow:hidden">Secure checkout</main>');
        return;
      }
      if (req.url === "/cut-off" || req.url === "/one-line" || req.url === "/wrapped") {
        const clip =
          req.url === "/cut-off"
            ? "white-space:nowrap"
            : req.url === "/one-line"
              ? "height:22px"
              : "";
        res.end(
          `<main style="font:16px/22px monospace;overflow:hidden;width:9ch;${clip}">Secure checkout</main>`,
        );
        return;
      }
      const banner =
        req.url === "/transparent"
          ? 'style="opacity:0"'
          : req.url === "/clipped"
            ? 'style="height:0;overflow:hidden"'
            : req.url === "/below-fold"
              ? 'style="margin-top:900px"'
              : "";
      res.end(`<body ${body}><main ${banner}><h1>Secure checkout</h1></main></body>`);
    });
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        }),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const targetUrl = `http://127.0.0.1:${address.port}`;
      const criterion = makeWebCriterion("crit:banner", "Banner", 'Displays "Secure checkout"');
      const session = yield* makePlaywrightWebBrowserDriver().openSession({
        targetUrl,
        driver: "chromium",
        headless: true,
        timeoutMs: 5_000,
      });
      try {
        const transformed = makeWebCriterion(
          "crit:painted-warning",
          "Warning",
          'Displays "Secure checkout" and does not show "PAYMENT FAILED"',
        );
        const painted = yield* session.inspect({
          url: targetUrl + "/transformed",
          criterion: transformed,
          viewport: { width: 800, height: 600 },
        });
        assert.strictEqual(
          WebVerifierPlugin.evaluateWebCriterionObservation(transformed, painted).verdict,
          "fail",
        );
        assert.include(painted.visibleText, "PAYMENT FAILED");
        assert.deepStrictEqual(painted.buttonLabels, ["save", "save order"]);
        for (const path of ["/clipped-uppercase", "/generated-uppercase"]) {
          const warning = yield* session.inspect({
            url: targetUrl + path,
            criterion: transformed,
            viewport: { width: 800, height: 600 },
          });
          assert.strictEqual(
            WebVerifierPlugin.evaluateWebCriterionObservation(transformed, warning).verdict,
            "fail",
            path,
          );
        }
        const exclusion = makeWebCriterion(
          "crit:warning",
          "Warning",
          'Displays "Secure checkout" and does not show "Payment failed"',
        );
        for (const path of [
          "/prefixed-warning",
          "/suffixed-warning",
          "/indented-prefixed-warning",
          "/indented-suffixed-warning",
          "/component-warning",
          "/hidden-option-warning",
          "/selected-warning",
          "/submit-warning",
          "/hidden-submit-warning",
          "/split-warning",
          "/warning",
          "/hidden-warning",
        ]) {
          const observation = yield* session.inspect({
            url: targetUrl + path,
            criterion: exclusion,
            viewport: { width: 800, height: 600 },
          });
          assert.strictEqual(
            WebVerifierPlugin.evaluateWebCriterionObservation(exclusion, observation).verdict,
            path.startsWith("/hidden-") ? "pass" : "fail",
            path,
          );
        }
        for (const [path, expected] of Object.entries({
          "/visible": "pass",
          "/clear": "pass",
          "/covered": "fail",
          "/absolute-cover": "fail",
          "/component-visible": "pass",
          "/component-clipped": "fail",
          "/tight": "pass",
          "/hidden": "fail",
          "/transparent": "fail",
          "/filtered": "fail",
          "/filtered-document": "fail",
          "/clipped": "fail",
          "/below-fold": "pass",
          "/offscreen": "fail",
          "/fixed-visible": "pass",
          "/fixed-offscreen": "fail",
          "/sr-only": "fail",
          "/inset": "fail",
          "/rounded": "pass",
          "/wrapped": "pass",
          "/cut-off": "fail",
          "/one-line": "fail",
        })) {
          const observation = yield* session.inspect({
            url: targetUrl + path,
            criterion,
            viewport: { width: 800, height: 600 },
          });
          if (path === "/covered") assert.include(observation.visibleText, "Service unavailable");
          if (path === "/clear")
            assert.include(observation.visibleText, "Secure checkout Service unavailable");
          if (path === "/one-line" || path === "/cut-off") {
            assert.include(observation.visibleText, "Secure", path);
          }
          assert.strictEqual(
            WebVerifierPlugin.evaluateWebCriterionObservation(criterion, observation).verdict,
            expected,
            path,
          );
        }
        const save = makeWebCriterion(
          "crit:save",
          "Save",
          'After clicking "Save", the page shows "Saved"',
        );
        // Loopback results appear at once; a short wait keeps each no-click control run brief.
        const actions = yield* makePlaywrightWebBrowserDriver().openSession({
          targetUrl,
          driver: "chromium",
          headless: true,
          timeoutMs: 1_000,
        });
        try {
          for (const path of ["/aborted-save", "/complete-save", "/pending-save"]) {
            const response = yield* actions.inspect({
              url: targetUrl + path,
              criterion: save,
              viewport: { width: 800, height: 600 },
            });
            assert.isTrue(response.buttonAction?.resultVisible);
            if (path === "/pending-save") assert.include(response.networkErrors, "POST timed out");
            if (path === "/aborted-save")
              assert.match(response.networkErrors.join(" "), /POST .*ABORTED/);
            assert.strictEqual(
              WebVerifierPlugin.evaluateWebCriterionObservation(save, response).verdict,
              path === "/complete-save" ? "pass" : "fail",
              path,
            );
          }
          for (const path of [
            "/covered-save",
            "/component-generated-failure",
            "/component-failure",
            "/generated-failure",
            "/inline-failure",
            "/flex-failure",
            "/split-failure",
            "/failed-save",
            "/clipped-save",
            "/collapsed-save",
            "/concealed-save",
            "/unpainted-save",
          ]) {
            const failed = yield* actions.inspect({
              url: targetUrl + path,
              criterion: save,
              viewport: { width: 800, height: 600 },
            });
            assert.strictEqual(
              WebVerifierPlugin.evaluateWebCriterionObservation(save, failed).verdict,
              "fail",
              path,
            );
            assert.isFalse(failed.buttonAction?.resultVisible);
          }
          for (const path of [
            "/wrong-submit",
            "/correct-submit",
            "/wrong-button",
            "/denied-button",
            "/hidden-button",
            "/filtered-button",
            "/icon-button",
            "/component-success",
            "/generated-success",
            "/flex-success",
            "/split-success",
            "/missing-button",
          ]) {
            const observation = yield* actions.inspect({
              url: targetUrl + path,
              criterion: save,
              viewport: { width: 800, height: 600 },
            });
            const evaluation = WebVerifierPlugin.evaluateWebCriterionObservation(save, observation);
            const success = [
              "/correct-submit",
              "/icon-button",
              "/component-success",
              "/generated-success",
              "/split-success",
              "/flex-success",
            ].includes(path);
            assert.strictEqual(evaluation.verdict, success ? "pass" : "fail", path);
            assert.strictEqual(observation.buttonAction?.buttonVisible, success);
            assert.strictEqual(observation.visibleText.includes("Saved"), success);
          }
        } finally {
          yield* actions.close();
        }
      } finally {
        yield* session.close();
      }
    } finally {
      server.close();
    }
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

      const blank = {
        url: "http://127.0.0.1:4173/",
        httpStatus: 200,
        title: "Saved",
        domHtml: "<html><head><title>Saved</title></head><body></body></html>",
        visibleText: "",
        consoleErrors: [],
        networkErrors: [],
        layoutIssues: [],
        screenshotPng: null,
        elements: {},
        assertionsExecuted: 1,
      };
      const check = (expectation: string, text = "") =>
        WebVerifierPlugin.evaluateWebCriterionObservation(
          makeWebCriterion("crit:web:save", "Save", expectation),
          { ...blank, visibleText: text },
        );
      assert.strictEqual(check('After tapping Save, the page shows "Saved"').verdict, "blocked");
      assert.strictEqual(
        check('After tapping "Save", the page shows "Saved"', "Save Saved").verdict,
        "blocked",
      );
      const save = makeWebCriterion(
        "crit:web:save",
        "Save",
        'After clicking "Save", the page shows "Saved"',
      );
      const clicked = { button: "Save", present: "Saved", alreadyVisible: false };
      const actionProof = {
        assertionsExecuted: 2,
        actionScreenshots: [MINIMAL_PNG_BYTES],
        screenshotPng: MINIMAL_PNG_BYTES,
      };
      const expectation = 'Press button "Clear". Then "Milk" is gone.';
      const sequence = {
        expectation,
        completed: ['Pressed "Clear".'],
        controlMs: 100,
        anchor: "List",
        matched: true,
      };
      const judge = (receipt: typeof sequence) =>
        WebVerifierPlugin.evaluateWebCriterionObservation(
          makeWebCriterion("list", "Clear", expectation),
          { ...blank, ...actionProof, visibleText: "List", sequence: receipt },
        );
      assert.strictEqual(judge(sequence).verdict, "pass");
      assert.strictEqual(judge({ ...sequence, completed: [] }).verdict, "blocked");
      assert.strictEqual(judge({ ...sequence, controlMs: 0 }).verdict, "blocked");
      assert.strictEqual(judge({ ...sequence, anchor: "Missing" }).verdict, "blocked");
      assert.strictEqual(
        judge({ ...sequence, expectation: expectation + " more" }).verdict,
        "blocked",
      );
      const incompleteClick = WebVerifierPlugin.evaluateWebCriterionObservation(save, {
        ...blank,
        ...actionProof,
        visibleText: "Save Saved",
        buttonAction: { ...clicked, resultVisible: true },
      });
      assert.strictEqual(incompleteClick.verdict, "blocked");
      assert.strictEqual(incompleteClick.blockedCause, "no_check_executed");
      // A result that was already on screen, or showed up without the click, is not the click's doing.
      for (const receipt of [
        { alreadyVisible: true },
        { alreadyVisible: false, shownWithoutAction: true },
      ]) {
        const uncaused = WebVerifierPlugin.evaluateWebCriterionObservation(save, {
          ...blank,
          ...actionProof,
          visibleText: "Save Saved",
          buttonAction: { ...clicked, ...receipt, buttonVisible: true, resultVisible: true },
        });
        assert.strictEqual(uncaused.verdict, "blocked", JSON.stringify(receipt));
        assert.isFalse(uncaused.executed);
        assert.strictEqual(uncaused.blockedCause, "result_without_click");
      }
      const result = (visibleText: string, resultVisible: boolean, proof = actionProof) =>
        WebVerifierPlugin.evaluateWebCriterionObservation(save, {
          ...blank,
          ...proof,
          visibleText,
          buttonAction: { ...clicked, buttonVisible: true, resultVisible },
        });
      assert.strictEqual(result("Save\nNot Saved", false).verdict, "fail");
      assert.strictEqual(
        result("Save\nNot Saved", false, { ...actionProof, actionScreenshots: [] }).blockedCause,
        "missing_artifact",
      );
      assert.strictEqual(
        result("Save", false, { ...actionProof, assertionsExecuted: 1 }).blockedCause,
        "no_check_executed",
      );
      const persistentSave = makeWebCriterion(
        "crit:web:save-reload",
        "Save",
        'After clicking "Save", the page shows "Saved" and still shows it after reload.',
      );
      const failedBeforeReload = WebVerifierPlugin.evaluateWebCriterionObservation(persistentSave, {
        ...blank,
        ...actionProof,
        visibleText: "Save",
        buttonAction: { ...clicked, buttonVisible: true, resultVisible: false },
      });
      assert.strictEqual(failedBeforeReload.verdict, "fail");
      assert.strictEqual(failedBeforeReload.assertionsExecuted, 2);
      assert.strictEqual(result("Save\nSaved", true).verdict, "pass");
      assert.strictEqual(
        result("Save Saved", true, { ...actionProof, actionScreenshots: [] }).blockedCause,
        "missing_artifact",
      );
      assert.strictEqual(
        result("Save Saved", true, { ...actionProof, screenshotPng: new Uint8Array(0) })
          .blockedCause,
        "missing_artifact",
      );
      assert.strictEqual(
        result("Save Saved", true, { ...actionProof, assertionsExecuted: 1 }).blockedCause,
        "no_check_executed",
      );
      assert.strictEqual(result("Save\nSaved", false).verdict, "fail");
      assert.strictEqual(check('Page displays "Saved"').verdict, "fail");
      assert.strictEqual(check('Page displays "paid"', "Invoice: unpaid").verdict, "fail");
      assert.strictEqual(check('Page shows "Archive"', "Archived").verdict, "fail");
      assert.strictEqual(check('Page contains "paid"', "Invoice: unpaid").verdict, "pass");
      assert.strictEqual(check('Page shows "paid"', "unpaid → paid.").verdict, "pass");
      assert.strictEqual(check('Page displays "0 items"', "10 items").verdict, "fail");
      assert.strictEqual(check('Page displays "$24.50"', "Total $24.509").verdict, "fail");
      assert.strictEqual(check('Page displays "$24"', "Total $24.50").verdict, "fail");
      assert.strictEqual(check('Page contains "0 items"', "10 items").verdict, "pass");
      assert.strictEqual(
        check('Page displays "0 items"', "10 items, 0 items left").verdict,
        "pass",
      );
      assert.strictEqual(check('Does not show "Missing"').verdict, "blocked");
      assert.strictEqual(
        check('Page displays "Cart" and does not show "Missing"', "Checkout").verdict,
        "fail",
      );
      assert.strictEqual(
        check('Page displays "Cart" and does not show "Missing"', "Cart").verdict,
        "pass",
      );
      assert.strictEqual(
        check('Page displays "Cart" and does not show "Missing"', "Cart Missing").verdict,
        "fail",
      );
      assert.strictEqual(check('Page displays "Cart" after restart', "Cart").verdict, "blocked");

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
      for (const httpStatus of [0, Number.NaN, 200.5, -1, 600]) {
        const result = WebVerifierPlugin.evaluateWebCriterionObservation(quotedCriterion, {
          ...blank,
          httpStatus,
          visibleText: "App",
        });
        assert.strictEqual(
          result.verdict,
          httpStatus === 0 ? "fail" : "blocked",
          String(httpStatus),
        );
        assert.strictEqual(result.executed, httpStatus === 0);
      }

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

it.effect(
  "serveCandidateBuildDir verifies SHA-256 digest before serving on 127.0.0.1:0, blocks traversal & tampering, and auto-closes in Scope",
  () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "web-candidate-serve-"));
      const buildDir = NodePath.join(tmpRoot, "dist");
      NodeFS.mkdirSync(buildDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(tmpRoot, "secret.txt"), "TOP_SECRET_OUTSIDE_DIST");
      NodeFS.writeFileSync(
        NodePath.join(buildDir, "index.html"),
        "<html><head><title>Candidate</title></head><body><h1>Archive Ready</h1></body></html>",
      );
      NodeFS.mkdirSync(NodePath.join(buildDir, "a b"));
      NodeFS.writeFileSync(NodePath.join(buildDir, "a b", "index.html"), "Docs");
      NodeFS.writeFileSync(NodePath.join(buildDir, "a b", "dot.gif"), "");

      try {
        const digestInfo = yield* Effect.promise(() =>
          WebVerifierPlugin.computeBuildDirectoryDigest(buildDir),
        );
        assert.isNotNull(digestInfo);

        assert.strictEqual(
          yield* Effect.promise(() => WebVerifierPlugin.computeDirectoryBuildId(tmpRoot)),
          digestInfo!.buildId,
        );
        const alias = NodePath.join(buildDir, "alias.html");
        NodeFS.symlinkSync("index.html", alias);
        const linked = yield* Effect.flip(
          Effect.scoped(WebVerifierPlugin.serveCandidateBuildDir(buildDir, digestInfo!.digest)),
        );
        assert.strictEqual(linked.reason, "build_digest_mismatch");
        NodeFS.unlinkSync(alias);

        // Wrong digest must fail BEFORE binding a port.
        const mismatchErr = yield* Effect.flip(
          Effect.scoped(WebVerifierPlugin.serveCandidateBuildDir(buildDir, "0".repeat(64))),
        );
        assert.strictEqual(mismatchErr.reason, "build_digest_mismatch");

        let capturedPort = 0;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const served = yield* WebVerifierPlugin.serveCandidateBuildDir(
              buildDir,
              digestInfo!.digest,
            );
            capturedPort = served.port;
            assert.strictEqual(served.host, "127.0.0.1");
            assert.isAbove(served.port, 0);
            assert.strictEqual(served.digest, digestInfo!.digest);

            const okRes = yield* Effect.promise(() => fetch(served.url));
            assert.strictEqual(okRes.status, 200);
            assert.strictEqual(okRes.headers.get("x-candidate-digest"), digestInfo!.digest);
            const html = yield* Effect.promise(() => okRes.text());
            assert.include(html, "Archive Ready");

            for (const from of ["a%20b?x=//y", "%2Fa%20b?x=//y"]) {
              const folder = yield* Effect.promise(() =>
                fetch(served.url + from, { redirect: "manual" }),
              );
              assert.strictEqual(folder.status, 302);
              assert.strictEqual(folder.headers.get("location"), "/a%20b/?x=//y");
            }
            const image = yield* Effect.promise(() => fetch(served.url + "a%20b/dot.gif"));
            assert.strictEqual(image.headers.get("content-type"), "image/gif");

            // Traversal attempt must never leak parent file.
            const escapeRes = yield* Effect.promise(() => fetch(`${served.url}%2e%2e/secret.txt`));
            assert.isTrue(escapeRes.status === 403 || escapeRes.status === 404);
            const escapeBody = yield* Effect.promise(() => escapeRes.text());
            assert.notInclude(escapeBody, "TOP_SECRET_OUTSIDE_DIST");

            NodeFS.symlinkSync("index.html", alias);
            const redirected = yield* Effect.promise(() => fetch(served.url + "alias.html"));
            assert.strictEqual(redirected.status, 404);
            // Mid-run tampering must be detected via per-file SHA-256 verification.
            NodeFS.writeFileSync(
              NodePath.join(buildDir, "index.html"),
              "<html><body>TAMPERED</body></html>",
            );
            const tamperedRes = yield* Effect.promise(() => fetch(served.url));
            assert.strictEqual(tamperedRes.status, 500);
          }),
        );

        // After Scope exits, the ephemeral server must be closed.
        const postCloseError = yield* Effect.tryPromise({
          try: () => fetch(`http://127.0.0.1:${capturedPort}/`),
          catch: () => "closed" as const,
        }).pipe(Effect.flip);
        assert.strictEqual(postCloseError, "closed");
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "verifies immutable candidateBuildDir with live HTTP-DOM driver and emits structured markDispositions",
  () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "web-verify-marks-"));
      const buildDir = NodePath.join(tmpRoot, "dist");
      NodeFS.mkdirSync(buildDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(buildDir, "index.html"),
        "<html><head><title>Dashboard</title></head><body><h1>Archive</h1><button>Delete</button><p>Old Notice</p><p>10 items unpaid</p></body></html>",
      );

      try {
        const digestInfo = yield* Effect.promise(() =>
          WebVerifierPlugin.computeBuildDirectoryDigest(buildDir),
        );
        assert.isNotNull(digestInfo);
        const expectedBuildId = TrimmedNonEmptyString.make(digestInfo!.buildId);

        const fakeB2 = makeFakeB2Layer();
        const liveLayer = WebVerifierPlugin.layer.pipe(
          Layer.provideMerge(fakeB2.layer),
          Layer.provideMerge(layerHttpDomWebBrowserDriver),
          Layer.provideMerge(layerLiveWebAccountProvider),
          Layer.provideMerge(
            WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
              headRevision: HEAD_REV,
              buildId: expectedBuildId,
            })),
          ),
        );

        const output = yield* Effect.gen(function* () {
          const verdictPort = yield* VerdictPort;
          const artifactStore = yield* ArtifactStorePort;
          const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
          const criterion = makeWebCriterion(
            "crit:web:archive-btn",
            "Archive button",
            "Page renders 'Archive'",
          );
          yield* verdictPort.freezeCriteria({
            requestId: REQUEST_ID,
            intentRevision: INTENT_REV,
            criteria: [criterion],
          });

          const res = yield* plugin.verify({
            requestId: REQUEST_ID,
            runId: RUN_ID,
            stepId: STEP_ID,
            attemptId: ATTEMPT_ID,
            projectId: PROJECT_ID,
            intentRevision: INTENT_REV,
            headRevision: HEAD_REV,
            buildId: expectedBuildId,
            repoPath: TrimmedNonEmptyString.make(tmpRoot),
            viewers: [OWNER],
            criteria: [criterion],
            preset: {
              ...PUBLIC_VITE_PRESET,
              // Even though preset points to an unreachable port, candidateBuildDir serves on 127.0.0.1:0!
              targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:1"),
            },
            candidateBuildDir: buildDir,
            candidateBuildDigest: digestInfo!.digest,
            marks: [
              {
                markId: "m1",
                note: "Button label should read 'Archive'",
                region: { x: 10, y: 20 },
              },
              { markId: "m2", note: "Remove 'Old Notice' banner", region: { x: 10, y: 60 } },
              { markId: "m3", note: "Make padding feel roomier" },
              { markId: "m4", note: 'Show "0 items"' },
              { markId: "m5", note: 'Show "paid"' },
            ],
          });

          // Verify markDispositions persisted inside console_log proof artifact.
          const consoleArt = fakeB2.handles.artifacts
            .snapshot()
            .find((art) => art.kind === "console_log");
          assert.isDefined(consoleArt);
          const artBytes = yield* artifactStore.readBytes(consoleArt!.artifactId, OWNER);
          const decoded = JSON.parse(new TextDecoder().decode(artBytes.bytes)) as {
            readonly assertionsExecuted?: number;
            readonly markDispositions?: ReadonlyArray<{
              readonly markId: string;
              readonly status: string;
            }>;
          };
          assert.strictEqual(decoded.assertionsExecuted, 1);
          assert.strictEqual(decoded.markDispositions?.length, 5);
          assert.strictEqual(decoded.markDispositions?.[4]?.status, "unchanged");
          assert.strictEqual(decoded.markDispositions?.[3]?.status, "unchanged");
          assert.strictEqual(decoded.markDispositions?.[0]?.status, "unchecked");
          assert.strictEqual(decoded.markDispositions?.[1]?.status, "unchanged");
          assert.strictEqual(decoded.markDispositions?.[2]?.status, "unchecked");
          return res;
        }).pipe(Effect.provide(liveLayer));

        assert.strictEqual(output.observations[0]?.verdict, "fail");
        assert.include(output.observations[0]?.observed ?? "", "m2");
        assert.strictEqual(output.markDispositions?.length, 5);
        assert.strictEqual(output.markDispositions?.[4]?.status, "unchanged");
        assert.strictEqual(output.markDispositions?.[3]?.status, "unchanged");
        assert.strictEqual(output.markDispositions?.[0]?.status, "unchecked");
        assert.strictEqual(output.markDispositions?.[1]?.status, "unchanged");
        assert.strictEqual(output.markDispositions?.[2]?.status, "unchecked");
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }),
);

it.live(
  "marks a review note changed only when the marked place differs from the annotated revision as asked",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "web-review-baseline-"));
      // Fixed positions so a mark drawn on the first screenshot covers the same place later.
      const page = (header: string, button: string, rename: string, comment: string) =>
        `<!doctype html><title>Shop</title><!-- ${comment} -->
        <body style="margin:0;height:800px;font:16px sans-serif">
          <div style="position:absolute;top:10px;left:10px">${header}</div>
          ${button ? `<button style="position:absolute;top:100px;left:10px">${button}</button>` : ""}
          <button style="position:absolute;top:200px;left:10px">${rename}</button>
          <p style="position:absolute;top:300px;left:600px;margin:0">Welcome</p>
          <a href="/h" style="position:absolute;top:500px;left:600px">Purchase history</a>
          <footer style="position:absolute;top:700px;left:600px">Contact</footer>
        </body>`;
      const revisions = {
        annotated: page("Home Pricing", "Buy", "Save", "r1"),
        unchanged: page("Home Pricing", "Buy", "Save", "r2"),
        dropped: page("Home Pricing", "", "Save", "r3"),
        revised: page("Home Pricing Contact", "Purchase", "Store", "r4"),
      };
      const builds: Record<string, { dir: string; buildId: string; digest: string }> = {};
      for (const [name, html] of Object.entries(revisions)) {
        const dir = NodePath.join(root, name, "dist");
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "index.html"), html);
        const digest = yield* Effect.promise(() =>
          WebVerifierPlugin.computeBuildDirectoryDigest(dir),
        );
        builds[name] = { dir, buildId: digest!.buildId, digest: digest!.digest };
      }
      const headOf = (name: string) => TrimmedNonEmptyString.make(sha256(name).slice(0, 40));
      const fakeB2 = makeFakeB2Layer();
      const liveLayer = WebVerifierPlugin.layer.pipe(
        Layer.provideMerge(fakeB2.layer),
        Layer.provideMerge(layerPlaywrightWebBrowserDriver),
        Layer.provideMerge(layerLiveWebAccountProvider),
        Layer.provideMerge(
          WebVerifierPlugin.layerFakeWebTargetInspector(({ repoPath }) => {
            const name = NodePath.basename(repoPath);
            return {
              headRevision: headOf(name),
              buildId: TrimmedNonEmptyString.make(builds[name]!.buildId),
            };
          }),
        ),
      );
      try {
        yield* Effect.gen(function* () {
          const verdicts = yield* VerdictPort;
          const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
          const run = (
            name: keyof typeof revisions,
            revision: number,
            marks?: ReadonlyArray<WebVerifierPlugin.WebAnnotationMark>,
          ) =>
            Effect.gen(function* () {
              const criterion = {
                ...makeWebCriterion("crit:welcome", "Welcome", "Page shows 'Welcome'"),
                intentRevision: FactoryIntentRevision.make(revision),
              };
              yield* verdicts.freezeCriteria({
                requestId: REQUEST_ID,
                intentRevision: criterion.intentRevision,
                criteria: [criterion],
              });
              return yield* plugin.verify({
                requestId: REQUEST_ID,
                runId: FactoryRunId.make(`run:${name}`),
                stepId: STEP_ID,
                attemptId: FactoryAttemptId.make(`attempt:${name}`),
                projectId: PROJECT_ID,
                intentRevision: criterion.intentRevision,
                headRevision: headOf(name),
                buildId: TrimmedNonEmptyString.make(builds[name]!.buildId),
                repoPath: TrimmedNonEmptyString.make(NodePath.join(root, name)),
                viewers: [OWNER],
                criteria: [criterion],
                preset: { ...PUBLIC_VITE_PRESET, timeoutMs: 10_000 },
                candidateBuildDir: builds[name]!.dir,
                candidateBuildDigest: builds[name]!.digest,
                ...(marks ? { marks } : {}),
              });
            });
          const first = yield* run("annotated", 1);
          assert.strictEqual(first.observations[0]?.verdict, "pass");
          const proof = fakeB2.handles.artifacts
            .snapshot()
            .filter((art) => art.runId === "run:annotated");
          const screenshot = proof.find((art) => art.kind === "screenshot");
          const log = proof.find((art) => art.kind === "console_log");
          if (!screenshot || !log) throw new Error("Missing annotated proof");
          const annotatedScreen = WebVerifierPlugin.recordedScreenText(
            (yield* (yield* ArtifactStorePort).readBytes(log.artifactId, OWNER)).bytes,
            screenshot.artifactId,
          );
          assert.isDefined(annotatedScreen);
          // Regions are fractions of the 1280x800 screenshot the reviewer marked.
          const header = { x: 0, y: 0, width: 400 / 1280, height: 50 / 800 };
          const buyButton = { x: 0, y: 90 / 800, width: 200 / 1280, height: 50 / 800 };
          const renameButton = { x: 0, y: 190 / 800, width: 200 / 1280, height: 50 / 800 };
          const marks = [
            { markId: "a1:1", note: 'Add "Contact"', region: header },
            { markId: "a1:2", note: 'Change "Buy" to "Purchase"', region: buyButton },
            { markId: "a1:3", note: 'Rename button to "Save"', region: renameButton },
          ].map((mark) => ({ ...mark, reviewId: "a1", annotatedScreen }));
          const statuses = (output: WebVerifierPlugin.VerifyWebRunOutput) =>
            Object.fromEntries((output.markDispositions ?? []).map((d) => [d.markId, d.status]));

          // Nothing changed: "Contact" and "Save" were already there, only somewhere else or as is.
          const unchanged = yield* run("unchanged", 2, marks);
          assert.deepStrictEqual(statuses(unchanged), {
            "a1:1": "unchanged",
            "a1:2": "unchanged",
            "a1:3": "unchanged",
          });
          assert.strictEqual(unchanged.observations[0]?.verdict, "fail");

          // "Buy" is gone, but "Purchase" only appears in an unrelated link elsewhere.
          const dropped = yield* run("dropped", 3, [marks[1]!]);
          assert.strictEqual(statuses(dropped)["a1:2"], "unchanged");
          assert.include(dropped.markDispositions?.[0]?.reason ?? "", "marked place");

          // Without the annotated screenshot's page text there is nothing to compare with.
          const unbound = yield* run("revised", 4, [
            { markId: "a2:1", reviewId: "a2", note: 'Add "Contact"', region: header },
          ]);
          assert.strictEqual(statuses(unbound)["a2:1"], "unchecked");
          assert.strictEqual(unbound.observations[0]?.verdict, "blocked");
          assert.include(unbound.observations[0]?.observed ?? "", "could not be checked");

          const revised = yield* run("revised", 5, [
            marks[0]!,
            marks[1]!,
            { ...marks[2]!, note: 'Rename button to "Store"' },
          ]);
          assert.deepStrictEqual(statuses(revised), {
            "a1:1": "changed",
            "a1:2": "changed",
            "a1:3": "changed",
          });
          assert.strictEqual(revised.observations[0]?.verdict, "pass");
        }).pipe(Effect.provide(liveLayer));
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it.live("counts every text a user can see, and nothing a full-screen layer hides", () =>
  Effect.gen(function* () {
    const pages: Record<string, string> = {
      "/plain": "<p>Total</p><p>42</p>",
      "/text": "<p>Total</p><p>NaN</p>",
      "/readonly-input": '<p>Total</p><input readonly value="NaN">',
      "/textarea": "<p>Total</p><textarea>NaN</textarea>",
      "/iframe": '<p>Total</p><iframe srcdoc="<p>NaN</p>"></iframe>',
      "/spacer": '<div style="height:2000px"></div><p>Order confirmed</p>',
      "/overlay":
        '<div style="position:fixed;inset:0;background:rgb(255,255,255)">Loading</div><p>Order confirmed</p>',
      "/overlay-below-fold":
        '<div style="position:fixed;inset:0;background:rgb(255,255,255)">Loading</div><div style="height:2000px"></div><p>Order confirmed</p>',
    };
    const server = NodeHttp.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<title>t</title><body style="margin:0">${pages[req.url ?? ""] ?? ""}</body>`);
    });
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        }),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const targetUrl = `http://127.0.0.1:${address.port}`;
      const total = makeWebCriterion(
        "crit:total",
        "Total",
        'Page shows "Total" and does not show "NaN"',
      );
      const confirmed = makeWebCriterion(
        "crit:confirmed",
        "Confirmed",
        'Page displays "Order confirmed"',
      );
      const session = yield* makePlaywrightWebBrowserDriver().openSession({
        targetUrl,
        driver: "chromium",
        headless: true,
        timeoutMs: 5_000,
      });
      const verdicts: Record<string, string> = {};
      try {
        for (const path of Object.keys(pages)) {
          const used = ["/spacer", "/overlay", "/overlay-below-fold"].includes(path)
            ? confirmed
            : total;
          const observation = yield* session.inspect({
            url: targetUrl + path,
            criterion: used,
            viewport: { width: 800, height: 600 },
          });
          verdicts[path] = WebVerifierPlugin.evaluateWebCriterionObservation(
            used,
            observation,
          ).verdict;
        }
      } finally {
        yield* session.close();
      }
      assert.deepStrictEqual(verdicts, {
        "/plain": "pass",
        "/text": "fail",
        "/readonly-input": "fail",
        "/textarea": "fail",
        "/iframe": "fail",
        "/spacer": "pass",
        "/overlay": "fail",
        "/overlay-below-fold": "fail",
      });
    } finally {
      yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
  }),
);

it.live("judges text by what a user sees, not by how the page stores it", () =>
  Effect.gen(function* () {
    const absent = 'Page shows "Total" and does not show "Error"';
    const present = 'Page displays "Order confirmed"';
    // Each row: page body, criterion, the verdict a person looking at the page would give.
    const rows: Record<string, readonly [string, string, "pass" | "fail"]> = {
      "absent-control": ["<p>Total</p>", absent, "pass"],
      "absent-uppercase": ["<p>Total</p><p>ERROR</p>", absent, "fail"],
      "absent-zero-width": ["<p>Total</p><p>Er​ror</p>", absent, "fail"],
      "absent-soft-hyphen": ["<p>Total</p><p>Er­ror</p>", absent, "fail"],
      "absent-placeholder": ['<p>Total</p><input placeholder="Error">', absent, "fail"],
      "absent-broken-image-alt": [
        // Undecodable bytes, so the image breaks without a failed request.
        '<p>Total</p><img alt="Error" src="data:image/png;base64,AAAA" style="width:120px;height:40px">',
        absent,
        "fail",
      ],
      "absent-list-marker": [
        '<style>li::marker{content:"Error "}</style><p>Total</p><ul><li>x</li></ul>',
        absent,
        "fail",
      ],
      "absent-select-list": [
        "<p>Total</p><select multiple><option>Error</option></select>",
        absent,
        "fail",
      ],
      "absent-object": [
        '<p>Total</p><object data="data:text/html,<p>Error</p>" type="text/html" width="200" height="50"></object>',
        absent,
        "fail",
      ],
      "absent-closed-shadow": [
        '<p>Total</p><div id="h"></div><script>document.getElementById("h").attachShadow({mode:"closed"}).innerHTML="<p>Error</p>"</script>',
        absent,
        "fail",
      ],
      "absent-tooltip-only": ['<p title="Error">Total</p>', absent, "pass"],
      "present-control": ["<p>Order confirmed</p>", present, "pass"],
      "present-white-on-white": [
        '<p style="color:rgb(255,255,255)">Order confirmed</p>',
        present,
        "fail",
      ],
      "present-same-as-background": [
        '<div style="background:rgb(0,0,0)"><p style="color:rgb(0,0,0)">Order confirmed</p></div>',
        present,
        "fail",
      ],
      "present-light-on-dark": [
        '<div style="background:rgb(0,0,0)"><p style="color:rgb(255,255,255)">Order confirmed</p></div>',
        present,
        "pass",
      ],
      "present-under-box": [
        '<p style="position:absolute;top:0;margin:0">Order confirmed</p><div style="position:absolute;top:0;left:0;width:400px;height:60px;background:rgb(255,0,0)"></div>',
        present,
        "fail",
      ],
      "present-over-box": [
        '<div style="position:absolute;top:0;left:0;width:400px;height:60px;background:rgb(255,0,0)"></div><p style="position:relative;margin:0;color:rgb(255,255,255)">Order confirmed</p>',
        present,
        "pass",
      ],
      "present-1px-font": ['<p style="font-size:1px">Order confirmed</p>', present, "fail"],
    };
    const server = NodeHttp.createServer((req, res) => {
      const row = rows[(req.url ?? "").slice(1)];
      res.writeHead(row ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
      res.end(row ? `<title>t</title><body style="margin:0">${row[0]}</body>` : "");
    });
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        }),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const targetUrl = `http://127.0.0.1:${address.port}`;
      const session = yield* makePlaywrightWebBrowserDriver().openSession({
        targetUrl,
        driver: "chromium",
        headless: true,
        timeoutMs: 5_000,
      });
      const expected: Record<string, string> = {};
      const verdicts: Record<string, string> = {};
      try {
        for (const [name, [, text, verdict]] of Object.entries(rows)) {
          const criterion = makeWebCriterion(`crit:${name}`, name, text);
          const observation = yield* session.inspect({
            url: `${targetUrl}/${name}`,
            criterion,
            viewport: { width: 800, height: 600 },
          });
          expected[name] = verdict;
          verdicts[name] = WebVerifierPlugin.evaluateWebCriterionObservation(
            criterion,
            observation,
          ).verdict;
        }
      } finally {
        yield* session.close();
      }
      assert.deepStrictEqual(verdicts, expected);
    } finally {
      yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
  }),
);

it.live("never credits text a person cannot read, and says when it cannot tell", () =>
  Effect.gen(function* () {
    const absent = 'Page shows "Total" and does not show "Error"';
    const present = 'Page displays "Order confirmed"';
    const black = `url('data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>')}')`;
    const square = black.slice(5, -2);
    const drawn = (words: string) =>
      `<canvas id="c" width="300" height="60"></canvas><script>const x=document.getElementById("c").getContext("2d");x.font="30px sans-serif";x.fillText("${words}",10,40)</script>`;
    const box = (style: string) =>
      `<div style="position:absolute;top:0;left:0;width:400px;height:60px;background:rgb(255,0,0);${style}"></div>`;
    const top = '<p style="position:absolute;top:0;margin:0">Order confirmed</p>';
    // Each row: page body, criterion, the verdict a person would give, or blocked where the verifier cannot tell.
    const rows: Record<string, readonly [string, string, "pass" | "fail" | "blocked"]> = {
      "canvas-words": [`<p>Total</p>${drawn("Error")}`, absent, "blocked"],
      "canvas-blank": ['<p>Total</p><canvas width="300" height="60"></canvas>', absent, "pass"],
      "canvas-only-result": [drawn("Order confirmed"), present, "fail"],
      "untouchable-overlay": [
        '<p>Order confirmed</p><div style="position:fixed;inset:0;background:rgb(255,255,255);pointer-events:none"></div>',
        present,
        "fail",
      ],
      "untouchable-box": [top + box("pointer-events:none"), present, "fail"],
      "untouchable-box-inline-important": [
        top + box("pointer-events:none !important"),
        present,
        "fail",
      ],
      "untouchable-band-over-error": [
        '<p>Total</p><p>Error</p><div style="position:fixed;top:40px;left:0;right:0;height:200px;background:rgb(255,255,255);pointer-events:none"></div>',
        absent,
        "pass",
      ],
      "inline-block-over": [
        '<p style="margin:0">Order confirmed</p><div style="display:inline-block;vertical-align:top;margin-top:-30px;width:400px;height:60px;background:rgb(255,0,0)"></div>',
        present,
        "fail",
      ],
      "image-over": [
        `<p style="margin:0">Order confirmed</p><img src="${square}" style="display:block;margin-top:-30px;width:400px;height:60px">`,
        present,
        "fail",
      ],
      "flex-item-over": [
        '<div style="display:flex;flex-direction:column"><p style="margin:0">Order confirmed</p><div style="margin-top:-30px;height:60px;background:rgb(255,0,0)"></div></div>',
        present,
        "fail",
      ],
      // Block backgrounds and floats paint beneath earlier text, so it stays readable.
      "block-under": [
        '<p style="margin:0">Order confirmed</p><div style="margin-top:-30px;width:400px;height:60px;background:rgb(255,0,0)"></div>',
        present,
        "pass",
      ],
      "float-under": [
        '<div style="float:left;width:400px;height:60px;margin-bottom:-60px;background:rgb(255,0,0)"></div><p style="margin:0">Order confirmed</p>',
        present,
        "pass",
      ],
      "black-on-black-image": [
        `<div style="background-image:${black}"><p style="margin:0;color:rgb(0,0,0)">Order confirmed</p></div>`,
        present,
        "fail",
      ],
      "white-on-black-image": [
        `<div style="background-image:${black}"><p style="margin:0;color:rgb(255,255,255)">Order confirmed</p></div>`,
        present,
        "pass",
      ],
      "error-black-on-black-image": [
        `<p>Total</p><div style="background-image:${black}"><p style="margin:0;color:rgb(0,0,0)">Error</p></div>`,
        absent,
        "pass",
      ],
      "error-white-on-black-image": [
        `<p>Total</p><div style="background-image:${black}"><p style="margin:0;color:rgb(255,255,255)">Error</p></div>`,
        absent,
        "fail",
      ],
      "black-on-black-image-below-fold": [
        `<div style="height:2000px"></div><div style="background-image:${black}"><p style="margin:0;color:rgb(0,0,0)">Order confirmed</p></div>`,
        present,
        "fail",
      ],
      "white-on-gradient": [
        '<div style="background:linear-gradient(rgb(0,0,80),rgb(0,0,120))"><p style="margin:0;color:rgb(255,255,255)">Order confirmed</p></div>',
        present,
        "pass",
      ],
      "half-dark-scrim": [
        '<p style="margin:0">Order confirmed</p><div style="position:fixed;inset:0;background:rgba(0,0,0,0.5)"></div>',
        present,
        "pass",
      ],
      "near-opaque-scrim": [
        '<p style="margin:0">Order confirmed</p><div style="position:fixed;inset:0;background:rgba(255,255,255,0.99)"></div>',
        present,
        "fail",
      ],
      "faint-ink": [
        '<p style="margin:0;color:rgba(0,0,0,0.02)">Order confirmed</p>',
        present,
        "fail",
      ],
      "translucent-ink": [
        '<p style="margin:0;color:rgba(0,0,0,0.87)">Order confirmed</p>',
        present,
        "pass",
      ],
      // A first-line colour the pixel check cannot remove leaves the text undecided.
      "first-line-result-on-image": [
        `<style>.e::first-line{color:rgb(255,255,255)}</style><div class="e" style="background-image:${black}">Order confirmed</div>`,
        present,
        "blocked",
      ],
      "first-line-error-on-image": [
        `<style>.e::first-line{color:rgb(255,255,255)}</style><p>Total</p><div class="e" style="background-image:${black}">Error</div>`,
        absent,
        "blocked",
      ],
    };
    const server = NodeHttp.createServer((req, res) => {
      const row = rows[(req.url ?? "").slice(1)];
      res.writeHead(row ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
      res.end(row ? `<title>t</title><body style="margin:0">${row[0]}</body>` : "");
    });
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        }),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const targetUrl = `http://127.0.0.1:${address.port}`;
      const session = yield* makePlaywrightWebBrowserDriver().openSession({
        targetUrl,
        driver: "chromium",
        headless: true,
        timeoutMs: 5_000,
      });
      const expected: Record<string, string> = {};
      const verdicts: Record<string, string> = {};
      try {
        for (const [name, [, text, verdict]] of Object.entries(rows)) {
          const criterion = makeWebCriterion(`crit:${name}`, name, text);
          const observation = yield* session.inspect({
            url: `${targetUrl}/${name}`,
            criterion,
            viewport: { width: 800, height: 600 },
          });
          const result = WebVerifierPlugin.evaluateWebCriterionObservation(criterion, observation);
          expected[name] = verdict;
          verdicts[name] = result.verdict;
          if (result.verdict === "blocked")
            assert.match(result.observedSummary, /was not checked\.$/, name);
        }
      } finally {
        yield* session.close();
      }
      assert.deepStrictEqual(verdicts, expected);
    } finally {
      yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
  }),
);

it.live("credits no review mark on a revision whose page fails its own check", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "web-review-crash-"));
    const dir = NodePath.join(root, "dist");
    NodeFS.mkdirSync(dir, { recursive: true });
    // The revision crashed: the banner is gone, and so is the rest of the screen.
    NodeFS.writeFileSync(
      NodePath.join(dir, "index.html"),
      `<!doctype html><title>Shop</title><body style="margin:0">
        <p style="margin:0">Something went wrong</p>
        <script>console.error("TypeError: cannot read properties of undefined")</script>
      </body>`,
    );
    try {
      const digest = yield* Effect.promise(() =>
        WebVerifierPlugin.computeBuildDirectoryDigest(dir),
      );
      const buildId = TrimmedNonEmptyString.make(digest!.buildId);
      const fakeB2 = makeFakeB2Layer();
      const output = yield* Effect.gen(function* () {
        const criterion = makeWebCriterion("crit:welcome", "Welcome", "Page shows 'Welcome'");
        yield* (yield* VerdictPort).freezeCriteria({
          requestId: REQUEST_ID,
          intentRevision: INTENT_REV,
          criteria: [criterion],
        });
        return yield* (yield* WebVerifierPlugin.WebVerifierPlugin).verify({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_ID,
          attemptId: ATTEMPT_ID,
          projectId: PROJECT_ID,
          intentRevision: INTENT_REV,
          headRevision: HEAD_REV,
          buildId,
          repoPath: TrimmedNonEmptyString.make(root),
          viewers: [OWNER],
          criteria: [criterion],
          preset: { ...PUBLIC_VITE_PRESET, timeoutMs: 10_000 },
          candidateBuildDir: dir,
          candidateBuildDigest: digest!.digest,
          marks: [
            {
              markId: "a1:1",
              reviewId: "a1",
              note: 'Remove "Beta" banner',
              region: { x: 0, y: 200 / 800, width: 400 / 1280, height: 50 / 800 },
              annotatedScreen: {
                width: 1280,
                height: 800,
                boxes: [
                  { text: "Welcome", x: 8, y: 20, width: 100, height: 20 },
                  { text: "Beta", x: 8, y: 210, width: 40, height: 20 },
                ],
              },
            },
          ],
        });
      }).pipe(
        Effect.provide(
          WebVerifierPlugin.layer.pipe(
            Layer.provideMerge(fakeB2.layer),
            Layer.provideMerge(layerPlaywrightWebBrowserDriver),
            Layer.provideMerge(layerLiveWebAccountProvider),
            Layer.provideMerge(
              WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
                headRevision: HEAD_REV,
                buildId,
              })),
            ),
          ),
        ),
      );
      assert.strictEqual(output.observations[0]?.verdict, "fail");
      assert.strictEqual(output.markDispositions?.[0]?.status, "unchecked");
      assert.include(output.markDispositions?.[0]?.reason ?? "", "failed its check");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.live("credits a pin on the reviewed heading and refuses one on empty page", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "web-review-pin-"));
    // The public-path checkout page at the default 1280x800 viewport.
    const builds: Record<string, { dir: string; buildId: string; digest: string }> = {};
    for (const title of ["Secure checkout", "Protected checkout"]) {
      const dir = NodePath.join(root, title.split(" ")[0]!, "dist");
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "index.html"),
        `<!doctype html><title>Checkout</title><h1>${title}</h1>`,
      );
      const digest = yield* Effect.promise(() =>
        WebVerifierPlugin.computeBuildDirectoryDigest(dir),
      );
      builds[title] = { dir, buildId: digest!.buildId, digest: digest!.digest };
    }
    const fakeB2 = makeFakeB2Layer();
    let current = "Secure checkout";
    try {
      yield* Effect.gen(function* () {
        const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
        const run = (
          title: string,
          revision: number,
          marks?: ReadonlyArray<WebVerifierPlugin.WebAnnotationMark>,
        ) =>
          Effect.gen(function* () {
            current = title;
            const criterion = {
              ...makeWebCriterion("crit:checkout", "Checkout", `Displays "${title}"`),
              intentRevision: FactoryIntentRevision.make(revision),
            };
            yield* (yield* VerdictPort).freezeCriteria({
              requestId: REQUEST_ID,
              intentRevision: criterion.intentRevision,
              criteria: [criterion],
            });
            return yield* plugin.verify({
              requestId: REQUEST_ID,
              runId: FactoryRunId.make(`run:${revision}`),
              stepId: STEP_ID,
              attemptId: FactoryAttemptId.make(`attempt:${revision}`),
              projectId: PROJECT_ID,
              intentRevision: criterion.intentRevision,
              headRevision: HEAD_REV,
              buildId: TrimmedNonEmptyString.make(builds[title]!.buildId),
              repoPath: TrimmedNonEmptyString.make(root),
              viewers: [OWNER],
              criteria: [criterion],
              preset: { ...PUBLIC_VITE_PRESET, timeoutMs: 10_000 },
              candidateBuildDir: builds[title]!.dir,
              candidateBuildDigest: builds[title]!.digest,
              ...(marks ? { marks } : {}),
            });
          });
        assert.strictEqual((yield* run("Secure checkout", 1)).observations[0]?.verdict, "pass");
        const proof = fakeB2.handles.artifacts.snapshot().filter((a) => a.runId === "run:1");
        const shot = proof.find((a) => a.kind === "screenshot")!;
        const log = proof.find((a) => a.kind === "console_log")!;
        const annotatedScreen = WebVerifierPlugin.recordedScreenText(
          (yield* (yield* ArtifactStorePort).readBytes(log.artifactId, OWNER)).bytes,
          shot.artifactId,
        );
        if (!annotatedScreen) throw new Error("Missing reviewed page text");
        // The heading's text sits at x 8-230, y 21-58 of the 1280x800 screenshot.
        assert.deepInclude(annotatedScreen.boxes[0], { text: "Secure checkout", x: 8 });
        const note = 'Change "Secure checkout" to "Protected checkout"';
        const revised = yield* run("Protected checkout", 2, [
          { markId: "a1:1", reviewId: "a1", note, region: { x: 0.2, y: 0.3 }, annotatedScreen },
          { markId: "a1:2", reviewId: "a1", note, region: { x: 0.09, y: 0.05 }, annotatedScreen },
        ]);
        assert.deepStrictEqual(
          revised.markDispositions?.map((d) => [d.markId, d.status]),
          [
            ["a1:1", "unchecked"],
            ["a1:2", "changed"],
          ],
        );
      }).pipe(
        Effect.provide(
          WebVerifierPlugin.layer.pipe(
            Layer.provideMerge(fakeB2.layer),
            Layer.provideMerge(layerPlaywrightWebBrowserDriver),
            Layer.provideMerge(layerLiveWebAccountProvider),
            Layer.provideMerge(
              WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
                headRevision: HEAD_REV,
                buildId: TrimmedNonEmptyString.make(builds[current]!.buildId),
              })),
            ),
          ),
        ),
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.live("records a failed page's HTTP details without credentials or unlisted headers", () => {
  const token = "fake-preview-token-0123456789";
  const server = NodeHttp.createServer((_req, res) => {
    res.writeHead(503, {
      "Content-Type": "text/html",
      "Set-Cookie": `sid=${token}`,
      "X-Request-Id": "req-7",
      "X-Tenant": "demo-tenant",
    });
    res.end("<main>Down for maintenance</main>");
  });
  return Effect.gen(function* () {
    const port = yield* Effect.promise(
      () =>
        new Promise<number>((resolve) =>
          server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
        ),
    );
    const testLayer = WebVerifierPlugin.layer.pipe(
      Layer.provideMerge(makeFakeB2Layer().layer),
      Layer.provideMerge(layerHttpDomWebBrowserDriver),
      Layer.provideMerge(layerFakeWebAccountProvider()),
      Layer.provideMerge(
        WebVerifierPlugin.layerFakeWebTargetInspector(() => ({
          headRevision: HEAD_REV,
          buildId: BUILD_ID,
        })),
      ),
    );
    const output = yield* Effect.gen(function* () {
      const verdictPort = yield* VerdictPort;
      const plugin = yield* WebVerifierPlugin.WebVerifierPlugin;
      const criterion = makeWebCriterion("crit:web:http", "Home", "Page displays 'Welcome'");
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
          targetUrl: `http://127.0.0.1:${port}/home?preview_token=${token}&tenant=demo-tenant`,
          httpDiagnostics: { sensitiveQueryParams: ["tenant"], allowHeaders: ["set-cookie"] },
        },
      });
    }).pipe(Effect.provide(testLayer));
    const observed = output.observations[0]!.observed;
    const url = `http://127.0.0.1:${port}/home?preview_token=REDACTED&tenant=REDACTED`;
    assert.include(
      observed,
      `network errors: HTTP 503 ${url} (content-type: text/html; set-cookie: REDACTED; x-request-id: req-7)`,
    );
    assert.include(observed, `Observed failure at ${url}:`);
    assert.notInclude(JSON.stringify(output), token);
    assert.notInclude(JSON.stringify(output), "demo-tenant");
  }).pipe(Effect.ensuring(Effect.sync(() => server.close())));
});
