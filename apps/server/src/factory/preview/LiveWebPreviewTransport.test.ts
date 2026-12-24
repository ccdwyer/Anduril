// oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs/os/path for temp candidate build and staging preview dirs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Scope from "effect/Scope";
import { chromium } from "playwright-core";
import { makeAppReviews, mobileProofDigest, revealCommand } from "./AppReview.ts";
import { mobileArtifactDigest } from "../plugins/verifiers/MobileBuild.ts";
import { showBuild } from "./BuildWindow.ts";
import { vi } from "vite-plus/test";

import { loadBuild, pruneBuilds, retainBuild } from "./BuildFiles.ts";
import * as ServerConfig from "../../config.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as B2Runtime from "../verification/VerificationRuntime.ts";
import { makeFakeOutboundSenderRegistry } from "../verification/fakes/FakeVerificationPorts.ts";
import { OutboundSenderRegistryPort } from "../steering/OutboundSenderRegistryPort.ts";
import { computeBuildDirectoryDigest } from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import {
  makeLiveWebPreviewTransport,
  makeConfiguredWebPreviewTransport,
  stageVerifiedWebBuild,
  verifyStagedPreviewIntegrity,
} from "./LiveWebPreviewTransport.ts";
import {
  computeWebPreviewEffectKey,
  computeWebPreviewReadbackKey,
  registerWebPreviewSender,
  WEB_PREVIEW_EFFECT_TYPE,
  WebPreviewRemoteRefPayload,
  type WebPreviewEffectPayload,
} from "./WebPreviewSender.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFSP>();
  return { ...fs, readFile: vi.fn(fs.readFile), writeFile: vi.fn(fs.writeFile) };
});

const decodeRemoteRef = Schema.decodeSync(Schema.fromJsonString(WebPreviewRemoteRefPayload));

const makePayload = (buildDir: string, buildDigest?: string): WebPreviewEffectPayload => ({
  requestId: FactoryRequestId.make("req:live-web-1"),
  runId: FactoryRunId.make("run:live-web-1"),
  stepId: FactoryStepId.make("step:web-preview"),
  testedHead: TrimmedNonEmptyString.make("abcdef1234567890abcdef1234567890abcdef12"),
  buildId: TrimmedNonEmptyString.make("web-build:11223344556677889900aabb"),
  buildDir: TrimmedNonEmptyString.make(buildDir),
  ...(buildDigest !== undefined ? { buildDigest: TrimmedNonEmptyString.make(buildDigest) } : {}),
});

it.effect(
  "stages immutable candidate build to <previewsDir>/<buildDigest>, strips URL credentials, and survives restart idempotently via lookupByReadbackKey",
  () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "live-web-preview-"));
      const sourceBuildDir = NodePath.join(tmpRoot, "dist");
      const previewsDir = NodePath.join(tmpRoot, "previews");
      NodeFS.mkdirSync(sourceBuildDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(sourceBuildDir, "index.html"),
        "<html><body><h1>Verified Candidate</h1></body></html>",
      );

      try {
        const digestInfo = yield* Effect.promise(() => computeBuildDirectoryDigest(sourceBuildDir));
        assert.isNotNull(digestInfo);
        const buildDigest = digestInfo!.digest;

        let adapterCalls = 0;
        const transport1 = makeLiveWebPreviewTransport({
          previewsDir,
          baseUrl: "https://user:supersecret@previews.example.test/static",
          defaultTtlMs: 3_600_000,
          nowMs: () => 1_700_000_000_000,
          deployAdapter: ({ buildDigest: d }) => {
            adapterCalls += 1;
            return Effect.succeed({
              previewUrl: `https://deploy-user:secret-pass@cdn.example.test/p/${d}/`,
            });
          },
        });

        const effectKey = "preview.web:req:live-web-1:abcdef123456:build-1";
        const readbackKey = computeWebPreviewReadbackKey(effectKey);
        const payload = makePayload(sourceBuildDir, buildDigest);

        const before = yield* transport1.lookupByReadbackKey({ readbackKey });
        assert.deepStrictEqual(before, { _tag: "NotFound" });

        const first = yield* transport1.deploy({ effectKey, payload });
        assert.strictEqual(first._tag, "Confirmed");
        if (first._tag !== "Confirmed") return;
        assert.strictEqual(adapterCalls, 1);
        assert.strictEqual(
          first.deployment.previewUrl,
          `https://cdn.example.test/p/${buildDigest}/`,
        );
        assert.notInclude(first.deployment.previewUrl, "secret-pass");
        assert.strictEqual(first.deployment.expiresAtMs, 1_700_003_600_000);

        // Staged directory integrity passes under <previewsDir>/<buildDigest>.
        const intact = yield* Effect.promise(() =>
          verifyStagedPreviewIntegrity(previewsDir, buildDigest),
        );
        assert.isTrue(intact);

        // Simulate server restart with a brand new LiveWebPreviewTransport instance pointing at the same previewsDir.
        let restartAdapterCalls = 0;
        const transport2 = makeLiveWebPreviewTransport({
          previewsDir,
          baseUrl: "https://previews.example.test/static",
          defaultTtlMs: 3_600_000,
          nowMs: () => 1_700_000_123_000,
          deployAdapter: () => {
            restartAdapterCalls += 1;
            return Effect.succeed({ previewUrl: "https://cdn.example.test/should-not-run/" });
          },
        });

        const foundAfterRestart = yield* transport2.lookupByReadbackKey({ readbackKey });
        assert.strictEqual(foundAfterRestart._tag, "Found");
        if (foundAfterRestart._tag !== "Found") return;
        assert.deepStrictEqual(foundAfterRestart.deployment, first.deployment);
        const wrongRun = yield* transport2.lookup({
          effectKey,
          payload: { ...payload, runId: FactoryRunId.make("wrong-run") },
        });
        assert.strictEqual(wrongRun._tag, "Unknown");
        const wrongStep = yield* transport2.lookup({
          effectKey,
          payload: { ...payload, stepId: FactoryStepId.make("step:previous-candidate") },
        });
        assert.strictEqual(wrongStep._tag, "Unknown");
        const wrongDigest = yield* transport2.lookup({
          effectKey,
          payload: { ...payload, buildDigest: TrimmedNonEmptyString.make("0".repeat(64)) },
        });
        assert.strictEqual(wrongDigest._tag, "Unknown");
        const expired = makeLiveWebPreviewTransport({
          previewsDir,
          baseUrl: "https://previews.example.test",
          nowMs: () => first.deployment.expiresAtMs,
        });
        assert.strictEqual((yield* expired.lookup({ effectKey, payload }))._tag, "Unknown");
        let clock = first.deployment.expiresAtMs - 1;
        const expiring = makeLiveWebPreviewTransport({
          previewsDir,
          baseUrl: "https://previews.example.test",
          nowMs: () => clock,
          isServing: () => {
            clock = first.deployment.expiresAtMs;
            return true;
          },
          deployAdapter: () => Effect.die("Readback must not deploy"),
        });
        assert.strictEqual((yield* expiring.lookup({ effectKey, payload }))._tag, "Unknown");

        // Re-deploying after restart returns existing deployment without invoking deployAdapter again.
        const second = yield* transport2.deploy({ effectKey, payload });
        assert.deepStrictEqual(second, first);
        assert.strictEqual(restartAdapterCalls, 0);

        // End-to-end via WebPreviewSender + OutboundSenderRegistryPort.
        const registry = makeFakeOutboundSenderRegistry();
        yield* Effect.gen(function* () {
          yield* registerWebPreviewSender(transport2);
          const effect = {
            effectKey: SteeringEffectKey.make(effectKey),
            effectType: WEB_PREVIEW_EFFECT_TYPE,
            requestId: FactoryRequestId.make(payload.requestId),
            stepId: FactoryStepId.make(payload.stepId),
            payload: JSON.stringify(payload),
          };
          const rb = yield* registry.sender.readback(effect);
          assert.strictEqual(rb._tag, "Sent");
          if (rb._tag !== "Sent") return;
          const decoded = decodeRemoteRef(rb.remoteRef);
          assert.strictEqual(decoded.previewUrl, first.deployment.previewUrl);
        }).pipe(Effect.provideService(OutboundSenderRegistryPort, registry));

        const indexPath = NodePath.join(previewsDir, ".preview-index", readbackKey + ".json");
        const stored = JSON.parse(NodeFS.readFileSync(indexPath, "utf8"));
        const legacyKey = `${computeWebPreviewEffectKey(payload)}:renew:preview-card:old`;
        const legacyReadback = computeWebPreviewReadbackKey(legacyKey);
        NodeFS.writeFileSync(
          NodePath.join(previewsDir, ".preview-index", legacyReadback + ".json"),
          JSON.stringify({
            ...stored,
            effectKey: legacyKey,
            readbackKey: legacyReadback,
            candidate: { ...stored.candidate, stepId: undefined },
          }),
        );
        assert.strictEqual(
          (yield* transport2.lookup({ effectKey: legacyKey, payload }))._tag,
          "Found",
        );
        const staleLegacy = yield* transport2.lookup({
          effectKey: legacyKey,
          payload: { ...payload, stepId: FactoryStepId.make("step:other") },
        });
        assert.strictEqual(staleLegacy._tag, "Unknown");
        NodeFS.writeFileSync(
          indexPath,
          JSON.stringify({ ...stored, expiresAtMs: stored.expiresAtMs + 0.5 }),
        );
        assert.strictEqual((yield* transport2.lookup({ effectKey, payload }))._tag, "Unknown");
        NodeFS.writeFileSync(indexPath, JSON.stringify({ ...stored, candidate: undefined }));
        assert.strictEqual((yield* transport2.lookup({ effectKey, payload }))._tag, "Unknown");
        assert.strictEqual(
          (yield* transport2.lookupByReadbackKey({ readbackKey }))._tag,
          "Unknown",
        );
        const retry = yield* Effect.flip(transport2.deploy({ effectKey, payload }));
        assert.strictEqual(retry.operation, "preview.web.readback_inconclusive");
        assert.strictEqual(restartAdapterCalls, 0);
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }),
);

it.effect("rejects digest mismatch and disallowed previewUrl schemes (javascript:, file:)", () =>
  Effect.gen(function* () {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "live-web-reject-"));
    const sourceBuildDir = NodePath.join(tmpRoot, "dist");
    const previewsDir = NodePath.join(tmpRoot, "previews");
    NodeFS.mkdirSync(sourceBuildDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(sourceBuildDir, "index.html"),
      "<html><body>v1</body></html>",
    );

    try {
      const transport = makeLiveWebPreviewTransport({
        previewsDir,
        baseUrl: "https://previews.example.test",
      });

      const digestErr = yield* Effect.flip(
        transport.deploy({
          effectKey: "preview.web:mismatch",
          payload: makePayload(sourceBuildDir, "f".repeat(64)),
        }),
      );
      assert.strictEqual(digestErr.operation, "preview.web.digest_mismatch");

      const badUrlTransport = makeLiveWebPreviewTransport({
        previewsDir,
        baseUrl: "https://previews.example.test",
        deployAdapter: () => Effect.succeed({ previewUrl: "javascript:alert(1)" }),
      });
      const urlErr = yield* Effect.flip(
        badUrlTransport.deploy({
          effectKey: "preview.web:bad-scheme",
          payload: makePayload(sourceBuildDir),
        }),
      );
      assert.strictEqual(urlErr.operation, "preview.web.invalid_url");
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }),
);

it.live(
  "checks the hosted route against the verified page before publication and on readback",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join("/tmp", "factory-static-"));
      const previewsDir = NodePath.join(root, "previews");
      const dist = NodePath.join(root, "dist");
      const page =
        '<base href="/checkout/"><h1></h1><script type="module" src="/checkout/banner.js"></script><script type="module" data-label="Checkout > label" src="label.cjs?version=1&amp;mode=checkout now"></script>' +
        '<picture><source media="(min-width: 800px)" srcset="badge.svg?wide 1x, badge.svg?wide2 2x">' +
        '<img src="badge.svg" srcset="badge.svg 1x, badge.svg?small2 2x"></picture>' +
        '<video poster="badge.svg?poster"></video>' +
        '<iframe src="badge.svg?embedded"></iframe>';
      const script = 'document.querySelector("h1").textContent = "Accepted banner"';
      const badge = '<svg xmlns="http://www.w3.org/2000/svg"><text>Accepted</text></svg>';
      let mode = "other";
      let withdraw: string | undefined;
      let clock = 1_700_000_000_000;
      const server = NodeHttp.createServer((req, res) => {
        if (req.url?.includes("/checkout/badge.svg")) {
          res.writeHead(200, {
            "Content-Type": mode === "image-source" ? "text/plain" : "image/svg+xml",
          });
          const stale =
            (mode === "stale-picture" && req.url === "/checkout/badge.svg?wide2") ||
            (mode === "stale-image" && req.url === "/checkout/badge.svg?small2") ||
            (mode === "stale-poster" && req.url === "/checkout/badge.svg?poster") ||
            (mode === "stale-frame" && req.url === "/checkout/badge.svg?embedded");
          res.end(stale ? badge.replace("Accepted", "Rejected") : badge);
          return;
        }
        if (req.url?.includes("/checkout/label.cjs")) {
          res.writeHead(200, {
            "Content-Type": mode === "relative-script-source" ? "text/plain" : "text/javascript",
          });
          const stale =
            mode === "stale-relative-script" &&
            req.url === "/checkout/label.cjs?version=1&mode=checkout%20now";
          res.end(stale ? script.replace("Accepted", "Rejected") : script);
          return;
        }
        if (req.url?.endsWith("/checkout/banner.js")) {
          if (withdraw) NodeFS.rmSync(withdraw, { force: true });
          res.writeHead(200, {
            "Content-Type": mode === "script-source" ? "text/plain" : "text/javascript",
          });
          const stale =
            mode === "stale-script" ||
            (mode === "stale-root-script" && req.url === "/checkout/banner.js");
          res.end(stale ? script.replace("Accepted", "Rejected") : script);
          return;
        }
        if (mode === "slow") clock += 1_000;
        if (mode === "download") res.setHeader("Content-Disposition", "attachment");
        if (mode === "wrong-digest") res.setHeader("x-candidate-digest", "0".repeat(64));
        if (mode === "redirect" && req.url !== "/login") {
          res.writeHead(302, { location: "/login" });
        } else if (
          mode === "missing" ||
          (req.url !== "/login" && !req.url?.endsWith("/checkout/?plan=trial"))
        ) {
          res.writeHead(404);
        } else {
          res.writeHead(200, {
            "Content-Type":
              mode === "source"
                ? "text/plain"
                : mode === "wrong-encoding"
                  ? 'text/html; charset="utf-16le"'
                  : 'text/html; charset="UTF-8"',
          });
        }
        res.end(
          mode === "other" ? "<h1>Rejected banner</h1>" : mode === "oversized" ? page + page : page,
        );
      });
      try {
        NodeFS.mkdirSync(NodePath.join(dist, "checkout"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dist, "checkout", "index.html"), page);
        NodeFS.writeFileSync(NodePath.join(dist, "checkout", "banner.js"), script);
        NodeFS.writeFileSync(NodePath.join(dist, "checkout", "label.cjs"), script);
        NodeFS.writeFileSync(NodePath.join(dist, "checkout", "badge.svg"), badge);
        const digest = (yield* Effect.promise(() => computeBuildDirectoryDigest(dist)))!.digest;
        const { requestId, runId, stepId, testedHead, buildId } = makePayload(dist);
        const payload = { requestId, runId, stepId, testedHead, buildId };
        const build = {
          requestId,
          runId,
          headRevision: testedHead,
          buildId,
          buildDir: dist,
          buildDigest: digest,
          route: "/checkout/?plan=trial#payment",
        };
        yield* stageVerifiedWebBuild(previewsDir, build);
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(0, "127.0.0.1", resolve);
            }),
        );
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing loopback port");
        const base = `http://127.0.0.1:${address.port}/static`;
        const hosted = yield* Effect.scoped(makeConfiguredWebPreviewTransport(previewsDir, base));
        const hostedInput = { effectKey: "preview.web:hosted", payload };
        assert.strictEqual((yield* hosted.deploy(hostedInput))._tag, "Rejected");
        mode = "stale-script";
        assert.strictEqual((yield* hosted.deploy(hostedInput))._tag, "Rejected");
        mode = "correct";
        const published = yield* hosted.deploy(hostedInput);
        if (published._tag !== "Confirmed") throw new Error("Missing static deployment");
        assert.strictEqual(published.deployment.previewUrl, `${base}/${digest}${build.route}`);
        const restored = yield* Effect.scoped(makeConfiguredWebPreviewTransport(previewsDir, base));
        assert.strictEqual((yield* restored.lookup(hostedInput))._tag, "Found");
        for (const wrong of [
          "missing",
          "other",
          "stale-script",
          "stale-root-script",
          "stale-relative-script",
          "stale-picture",
          "stale-image",
          "stale-poster",
          "stale-frame",
          "image-source",
          "script-source",
          "relative-script-source",
          "wrong-digest",
          "oversized",
          "redirect",
          "source",
          "wrong-encoding",
          "download",
        ]) {
          mode = wrong;
          assert.strictEqual((yield* restored.lookup(hostedInput))._tag, "Unknown", wrong);
        }
        mode = "correct";
        assert.strictEqual((yield* restored.lookup(hostedInput))._tag, "Found");
        const hostedIndex = NodePath.join(
          previewsDir,
          ".preview-index",
          computeWebPreviewReadbackKey(hostedInput.effectKey) + ".json",
        );
        const receiptDir = NodePath.join(previewsDir, ".verified");
        const receipt = NodePath.join(receiptDir, NodeFS.readdirSync(receiptDir)[0]!);
        const outcomes: string[] = [];
        for (const file of [hostedIndex, receipt]) {
          const original = NodeFS.readFileSync(file);
          withdraw = file;
          outcomes.push((yield* restored.lookup(hostedInput))._tag);
          withdraw = undefined;
          NodeFS.writeFileSync(file, original);
        }
        const withdrawn = { effectKey: "preview.web:withdrawn", payload };
        const original = NodeFS.readFileSync(receipt);
        withdraw = receipt;
        outcomes.push((yield* hosted.deploy(withdrawn))._tag);
        withdraw = undefined;
        NodeFS.writeFileSync(receipt, original);
        outcomes.push((yield* restored.lookup(withdrawn))._tag);
        assert.deepStrictEqual(outcomes, ["Unknown", "Unknown", "Rejected", "NotFound"]);
        assert.strictEqual((yield* restored.lookup(hostedInput))._tag, "Found");
        const hostedRecord = JSON.parse(NodeFS.readFileSync(hostedIndex, "utf8"));
        NodeFS.writeFileSync(
          hostedIndex,
          JSON.stringify({ ...hostedRecord, previewUrl: `${base}/${digest}/` }),
        );
        assert.strictEqual((yield* restored.lookup(hostedInput))._tag, "Unknown");
        mode = "slow";
        const slow = makeLiveWebPreviewTransport({
          previewsDir,
          baseUrl: base,
          requireVerifiedBuild: true,
          defaultTtlMs: 1_000,
          nowMs: () => clock,
        });
        const late = { effectKey: "preview.web:late", payload };
        assert.strictEqual((yield* slow.deploy(late))._tag, "Rejected");
        assert.strictEqual((yield* slow.lookup(late))._tag, "NotFound");
      } finally {
        server.close();
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it.live("checks hosted assets that scripts and stylesheets load after the page markup", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join("/tmp", "factory-runtime-assets-"));
    const previewsDir = NodePath.join(root, "previews");
    const dist = NodePath.join(root, "dist");
    const files: Record<string, readonly [string, string]> = {
      "index.html": [
        '<h1></h1><script type="module" src="app.js"></script><link rel="stylesheet" href="site.css">',
        "text/html",
      ],
      "app.js": [
        'import("./lazy/late.js"); fetch("/banner.txt").then((r) => r.text()).then((t) => { document.querySelector("h1").textContent = t; });',
        "text/javascript",
      ],
      "lazy/late.js": ['import("/lazy/chunk.js");', "text/javascript"],
      "lazy/chunk.js": ['document.body.dataset.state = "Accepted";', "text/javascript"],
      "banner.txt": ["Accepted banner", "text/plain"],
      "site.css": ['@import "/theme.css"; body { background: url(/hero.svg); }', "text/css"],
      "theme.css": ["h1 { color: green; }", "text/css"],
      "hero.svg": [
        '<svg xmlns="http://www.w3.org/2000/svg"><text>Accepted</text></svg>',
        "image/svg+xml",
      ],
    };
    let stale: string | undefined;
    const server = NodeHttp.createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0]!.replace(/^\/static\/[0-9a-f]{64}\//, "/");
      const file = files[path === "/" ? "index.html" : path.slice(1)];
      if (!file) {
        res.writeHead(404);
        res.end();
        return;
      }
      // Only the host's origin root can differ. The digest folder always holds the tested bytes.
      const fromRoot = !req.url?.startsWith("/static/");
      res.writeHead(200, { "Content-Type": file[1] });
      res.end(fromRoot && stale === path ? file[0].replace(/Accepted|green/, "Rejected") : file[0]);
    });
    try {
      for (const [relPath, [body]] of Object.entries(files)) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dist, relPath)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dist, relPath), body);
      }
      const digest = (yield* Effect.promise(() => computeBuildDirectoryDigest(dist)))!.digest;
      const { requestId, runId, stepId, testedHead, buildId } = makePayload(dist);
      const payload = { requestId, runId, stepId, testedHead, buildId };
      yield* stageVerifiedWebBuild(previewsDir, {
        requestId,
        runId,
        headRevision: testedHead,
        buildId,
        buildDir: dist,
        buildDigest: digest,
        route: "/",
      });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const base = `http://127.0.0.1:${address.port}/static`;
      const hosted = yield* Effect.scoped(makeConfiguredWebPreviewTransport(previewsDir, base));
      const input = { effectKey: "preview.web:runtime-assets", payload };
      stale = "/banner.txt";
      assert.strictEqual((yield* hosted.deploy(input))._tag, "Rejected");
      stale = undefined;
      const published = yield* hosted.deploy(input);
      assert.strictEqual(published._tag, "Confirmed");
      for (const path of ["/banner.txt", "/hero.svg", "/theme.css", "/lazy/chunk.js"]) {
        stale = path;
        assert.strictEqual((yield* hosted.lookup(input))._tag, "Unknown", path);
      }
      stale = undefined;
      assert.strictEqual((yield* hosted.lookup(input))._tag, "Found");
    } finally {
      server.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.live("closes a local preview once its candidate is no longer current", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-superseded-web-"));
    try {
      const previewsDir = NodePath.join(root, "previews");
      const dist = NodePath.join(root, "dist");
      NodeFS.mkdirSync(dist, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dist, "index.html"), "<h1>Accepted banner</h1>");
      const digest = (yield* Effect.promise(() => computeBuildDirectoryDigest(dist)))!.digest;
      const { requestId, runId, stepId, testedHead, buildId } = makePayload(dist);
      const payload = { requestId, runId, stepId, testedHead, buildId };
      yield* stageVerifiedWebBuild(previewsDir, {
        requestId,
        runId,
        headRevision: testedHead,
        buildId,
        buildDir: dist,
        buildDigest: digest,
        route: "/",
      });
      let current = true;
      const checked: string[] = [];
      const status = (url: string) =>
        HttpClient.get(url, { headers: { connection: "close" } }).pipe(
          Effect.map((res) => res.status),
          Effect.orElseSucceed(() => 0),
          Effect.provide(FetchHttpClient.layer),
        );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const transport = yield* makeConfiguredWebPreviewTransport(
            previewsDir,
            undefined,
            (candidate) =>
              Effect.sync(() => {
                checked.push(candidate.runId);
                return current;
              }),
          );
          const input = { effectKey: "preview.web:superseded", payload };
          const published = yield* transport.deploy(input);
          if (published._tag !== "Confirmed") throw new Error("Missing local deployment");
          const url = published.deployment.previewUrl;
          assert.strictEqual(yield* status(url), 200);
          current = false;
          assert.strictEqual(yield* status(url), 410);
          assert.strictEqual((yield* transport.lookup(input))._tag, "Unknown");
          // The listener closes, so the port stops answering even if the candidate looks current again.
          current = true;
          assert.strictEqual(yield* status(url), 0);
          assert.include(checked, runId);
        }),
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.live(
  "publishes only verifier-pinned bytes without a client path, validates identity and resumes the same local URL",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-verified-web-"));
      try {
        const previewsDir = NodePath.join(root, "previews");
        const dist = NodePath.join(root, "dist");
        NodeFS.mkdirSync(NodePath.join(dist, "checkout"), { recursive: true });
        const page = NodePath.join(dist, "checkout", "index.html");
        NodeFS.writeFileSync(page, "<h1>Accepted banner</h1>");
        const digest = (yield* Effect.promise(() => computeBuildDirectoryDigest(dist)))!.digest;
        const { requestId, runId, stepId, testedHead, buildId } = makePayload(dist);
        const payload = { requestId, runId, stepId, testedHead, buildId };
        const effectKey = "preview.web:verified";
        const build = {
          requestId,
          runId,
          headRevision: testedHead,
          buildId,
          buildDir: dist,
          buildDigest: digest,
          route: "/checkout/?plan=trial#payment",
        };
        yield* retainBuild(root, build);
        const local = yield* loadBuild(root, build);
        assert(local && local !== "too_large");
        assert.strictEqual(local.route, build.route);
        assert.strictEqual(
          local.files.get("checkout/index.html")?.toString(),
          "<h1>Accepted banner</h1>",
        );
        assert.isUndefined(yield* loadBuild(root, { ...build, requestId: "another-request" }));
        const next = { ...build, headRevision: "replacement" };
        yield* retainBuild(root, next);
        assert.isUndefined(yield* loadBuild(root, build));
        assert.isDefined(yield* loadBuild(root, next));
        yield* Effect.promise(() => pruneBuilds(root, Number.MAX_SAFE_INTEGER));
        assert.isUndefined(yield* loadBuild(root, next));
        const interrupted = vi
          .mocked(NodeFSP.writeFile)
          .mockImplementationOnce(async (path, _, options) => {
            await NodeFS.promises.writeFile(path, "partial", options);
            throw new Error("Interrupted receipt write");
          });
        try {
          const failure = yield* Effect.flip(stageVerifiedWebBuild(previewsDir, build));
          assert.include(failure.message, "Interrupted receipt write");
        } finally {
          interrupted.mockRestore();
        }
        const retry = stageVerifiedWebBuild(previewsDir, build);
        yield* Effect.all([retry, retry], { concurrency: 2 });
        yield* Effect.flip(stageVerifiedWebBuild(previewsDir, { ...build, route: "/" }));
        assert.strictEqual(NodeFS.readdirSync(NodePath.join(previewsDir, ".verified")).length, 1);
        NodeFS.writeFileSync(page, "<h1>Wrong candidate</h1>");
        const changed = (yield* Effect.promise(() => computeBuildDirectoryDigest(dist)))!.digest;
        yield* Effect.flip(stageVerifiedWebBuild(previewsDir, { ...build, buildDigest: changed }));

        const get = (url: string) =>
          HttpClient.get(url, { headers: { connection: "close" } }).pipe(
            Effect.provide(FetchHttpClient.layer),
          );
        const fetchPreview = Effect.fn("Preview.fetch")(function* (url: string) {
          const res = yield* get(url);
          assert.strictEqual(res.status, 200);
          assert.strictEqual(url, new URL(url).origin + build.route);
          assert.strictEqual(res.headers["x-candidate-digest"], digest);
          assert.strictEqual(yield* res.text, "<h1>Accepted banner</h1>");
        });
        const url = yield* Effect.scoped(
          Effect.gen(function* () {
            const transport = yield* makeConfiguredWebPreviewTransport(previewsDir);
            const unknown = yield* Effect.flip(
              transport.deploy({
                effectKey,
                payload: {
                  ...payload,
                  runId: FactoryRunId.make("other"),
                  buildDir: TrimmedNonEmptyString.make(dist),
                },
              }),
            );
            assert.strictEqual(unknown.operation, "preview.web.missing_verified_build");
            const sibling = yield* makeConfiguredWebPreviewTransport(previewsDir);
            const attempts = yield* Effect.forEach(
              [transport, sibling],
              (runtime) => runtime.deploy({ effectKey, payload }).pipe(Effect.result),
              { concurrency: 2 },
            );
            const confirmed = attempts.flatMap((attempt) =>
              attempt._tag === "Success" && attempt.success._tag === "Confirmed"
                ? [attempt.success]
                : [],
            );
            assert.strictEqual(confirmed.length, 1);
            const result = confirmed[0]!;
            yield* fetchPreview(result.deployment.previewUrl);
            return result.deployment.previewUrl;
          }),
        );
        const registry = makeFakeOutboundSenderRegistry();
        const registrations = vi.spyOn(registry, "register");
        const runtime = B2Runtime.layer.pipe(
          Layer.provide(Layer.effectDiscard(runMigrations())),
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(root, NodePath.join(root, "server")),
              NodeSqliteClient.layer({ filename: ":memory:" }),
              Layer.succeed(OutboundSenderRegistryPort, registry),
              Layer.succeed(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromUnknown({
                  T3CODE_FACTORY_WEB_PREVIEW_DIR: previewsDir,
                }),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );
        yield* Effect.gen(function* () {
          const reply = yield* registry.sender.readback({
            effectKey: SteeringEffectKey.make(effectKey),
            effectType: WEB_PREVIEW_EFFECT_TYPE,
            requestId: FactoryRequestId.make(requestId),
            stepId: FactoryStepId.make(stepId),
            payload: JSON.stringify(payload),
          });
          yield* fetchPreview(url);
          assert.strictEqual(reply._tag, "Sent");
          if (reply._tag === "Sent")
            assert.strictEqual(decodeRemoteRef(reply.remoteRef).previewUrl, url);
          assert.strictEqual(
            registrations.mock.calls.filter(
              ([handler]) => handler.effectType === WEB_PREVIEW_EFFECT_TYPE,
            ).length,
            1,
          );
        }).pipe(Effect.provide(runtime));
        const nextUrl = yield* Effect.scoped(
          Effect.gen(function* () {
            const previousRuntime = yield* Scope.fork(yield* Effect.scope);
            yield* makeConfiguredWebPreviewTransport(previewsDir).pipe(
              Scope.provide(previousRuntime),
            );
            const restarted = yield* makeConfiguredWebPreviewTransport(previewsDir);
            assert.strictEqual((yield* restarted.lookup({ effectKey, payload }))._tag, "Unknown");
            yield* Scope.close(previousRuntime, Exit.void);
            // A failing publication can overlap a refresh that reopens the original port.
            const started = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            vi.mocked(NodeFSP.readFile).mockImplementationOnce(async () => {
              started.resolve();
              await resume.promise;
              throw new Error("Index unavailable");
            });
            const failing = yield* restarted
              .deploy({
                effectKey: "preview.web:unreadable",
                payload,
              })
              .pipe(Effect.flip, Effect.forkChild);
            yield* Effect.promise(() => started.promise);
            const readback = yield* restarted.lookup({ effectKey, payload });
            resume.resolve();
            assert.strictEqual(
              (yield* Fiber.join(failing)).operation,
              "preview.web.readback_inconclusive",
            );
            assert.strictEqual(readback._tag, "Found");
            yield* fetchPreview(url);
            // A second runtime cannot claim another process's occupied loopback port.
            const duplicate = yield* makeConfiguredWebPreviewTransport(previewsDir);
            assert.strictEqual((yield* duplicate.lookup({ effectKey, payload }))._tag, "Unknown");
            yield* fetchPreview(url);
            const change = {
              effectKey: "preview.web:concurrent",
              payload,
            };
            const interruptedActivation = vi
              .mocked(NodeFSP.writeFile)
              .mockImplementation(async (path, content, options) => {
                if (content === computeWebPreviewReadbackKey(change.effectKey))
                  throw new Error("Interrupted preview activation");
                await NodeFS.promises.writeFile(path, content, options);
              });
            try {
              const failure = yield* Effect.flip(duplicate.deploy(change));
              assert.strictEqual(failure.operation, "preview.web.activation_failed");
            } finally {
              interruptedActivation.mockRestore();
            }
            yield* fetchPreview(url);
            assert.strictEqual((yield* duplicate.lookup(change))._tag, "NotFound");
            const concurrent = yield* duplicate.deploy(change);
            if (concurrent._tag !== "Confirmed") throw new Error("Missing concurrent deployment");
            yield* fetchPreview(concurrent.deployment.previewUrl);
            assert.strictEqual((yield* get(url)).status, 410);
            assert.strictEqual((yield* restarted.lookup({ effectKey, payload }))._tag, "Unknown");
            const replacement = yield* restarted.deploy({
              effectKey: "preview.web:replacement",
              payload,
            });
            if (replacement._tag !== "Confirmed") throw new Error("Missing replacement");
            const nextUrl = replacement.deployment.previewUrl;
            assert.notStrictEqual(nextUrl, url);
            yield* fetchPreview(nextUrl);
            assert.strictEqual((yield* get(concurrent.deployment.previewUrl)).status, 410);
            assert.strictEqual((yield* restarted.lookup({ effectKey, payload }))._tag, "Unknown");
            yield* Effect.flip(get(url));
            return nextUrl;
          }),
        );
        const replacementKey = "preview.web:replacement";
        const indexFile = NodePath.join(
          previewsDir,
          ".preview-index",
          computeWebPreviewReadbackKey(replacementKey) + ".json",
        );
        const intact = NodeFS.readFileSync(indexFile, "utf8");
        NodeFS.writeFileSync(
          indexFile,
          JSON.stringify({ ...JSON.parse(intact), deploymentId: "wrong" }),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const restarted = yield* makeConfiguredWebPreviewTransport(previewsDir);
            const receipt = yield* restarted.lookup({ effectKey: replacementKey, payload });
            assert.strictEqual(receipt._tag, "Unknown");
            const response = yield* Effect.result(get(nextUrl));
            assert.strictEqual(response._tag, "Failure");
          }),
        );
        NodeFS.writeFileSync(indexFile, intact);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const restarted = yield* makeConfiguredWebPreviewTransport(previewsDir);
            yield* Effect.flip(get(url));
            yield* fetchPreview(nextUrl);
            vi.mocked(NodeFSP.readFile).mockImplementationOnce(async (path) => {
              assert.strictEqual(path, indexFile);
              const snapshot = NodeFS.readFileSync(indexFile, "utf8");
              NodeFS.unlinkSync(indexFile);
              return snapshot;
            });
            const withdrawn = yield* restarted.lookup({ effectKey: replacementKey, payload });
            assert.strictEqual(withdrawn._tag, "Unknown");
            assert.strictEqual((yield* get(nextUrl)).status, 410);
            NodeFS.writeFileSync(
              indexFile,
              JSON.stringify({ ...JSON.parse(intact), deploymentId: "wrong" }),
            );
            assert.strictEqual((yield* get(nextUrl)).status, 410);
            NodeFS.writeFileSync(indexFile, intact);
            yield* fetchPreview(nextUrl);
            const receipts = NodePath.join(previewsDir, ".verified");
            const receipt = NodePath.join(receipts, NodeFS.readdirSync(receipts)[0]!);
            const verified = NodeFS.readFileSync(receipt);
            NodeFS.unlinkSync(receipt);
            assert.strictEqual((yield* get(nextUrl)).status, 410);
            NodeFS.writeFileSync(receipt, changed);
            assert.strictEqual((yield* get(nextUrl)).status, 410);
            NodeFS.writeFileSync(receipt, digest);
            assert.strictEqual((yield* get(nextUrl)).status, 410);
            NodeFS.writeFileSync(receipt, verified);
            yield* fetchPreview(nextUrl);
            NodeFS.writeFileSync(
              NodePath.join(previewsDir, digest, "checkout", "index.html"),
              "tampered",
            );
            const bad = yield* restarted.lookup({ effectKey: "preview.web:replacement", payload });
            assert.strictEqual(bad._tag, "Unknown");
            assert.strictEqual((yield* get(nextUrl)).status, 500);
          }),
        );
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it.live("remembers oversized builds and evicts the oldest files above 512 MiB", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-review-limit-"));
    try {
      const dist = NodePath.join(root, "dist");
      NodeFS.mkdirSync(dist);
      for (let i = 0; i < 4097; i++) NodeFS.writeFileSync(NodePath.join(dist, String(i)), "");
      const info = yield* Effect.promise(() => computeBuildDirectoryDigest(dist));
      assert(info);
      const { requestId, runId, buildId, testedHead } = makePayload(dist);
      const build = {
        requestId,
        runId,
        headRevision: testedHead,
        buildId,
        buildDir: dist,
        buildDigest: info.digest,
        route: "/",
      };
      yield* retainBuild(root, build);
      assert.strictEqual(yield* loadBuild(root, build), "too_large");
      const cache = NodePath.join(root, "review-builds");
      assert.deepStrictEqual(
        NodeFS.readdirSync(NodePath.join(cache, NodeFS.readdirSync(cache)[0]!)),
        [".size"],
      );
      const entries = [32, 128, 96, 128, 128, 128].map((size, i) => {
        const dir = NodePath.join(cache, String(i).repeat(64) + "-" + "a".repeat(64));
        NodeFS.mkdirSync(dir);
        NodeFS.writeFileSync(NodePath.join(dir, ".size"), String(size * 1024 * 1024));
        NodeFS.utimesSync(dir, i + 1, i + 1);
        return dir;
      });
      yield* Effect.promise(() => pruneBuilds(root, 6000));
      assert.deepStrictEqual(
        entries.map((dir) => NodeFS.existsSync(dir)),
        [true, false, true, true, true, true],
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.live("opens only the verified site's files and withdraws a replaced build", () =>
  Effect.promise(async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({
        offline: true,
        serviceWorkers: "block",
        acceptDownloads: false,
      });
      const page = await context.newPage();
      let current = true;
      const body = Buffer.from(`<button onclick="localStorage.setItem('ok','yes')">Save</button>
        <script>document.title=localStorage.getItem("ok") || "empty";</script>`);
      assert.isTrue(
        await showBuild(
          context,
          {
            route: "/checkout/?one#total",
            files: new Map([
              ["checkout/index.html", body],
              ["frame.html", Buffer.from("<p>Inside frame</p>")],
              ["docs/index.html", Buffer.from('<img src="dot.gif"><p>Docs</p>')],
              ["docs/dot.gif", Buffer.from("R0lGODlhAQABAAAAACwAAAAAAQABAAA=", "base64")],
              [
                "worker.js",
                Buffer.from(`
              onmessage = async () => {
                const outside = "https://outside.invalid/";
                const blocked = async (action) => {
                  const violation = new Promise(resolve => {
                    self.addEventListener("securitypolicyviolation", event =>
                      resolve(event.effectiveDirective === "connect-src"), { once: true });
                  });
                  try { await action(); return false; } catch { return violation; }
                };
                postMessage([
                  await blocked(() => fetch(outside)),
                  typeof WebTransport === "function" && await blocked(() => new WebTransport(outside).ready)
                ]);
              };`),
              ],
            ]),
          },
          async () => current,
        ),
      );
      assert.match(page.url(), /^https:\/\/[a-f0-9-]+\.invalid\/checkout\/\?one#total$/);
      assert.strictEqual(await page.title(), "empty");
      await page.getByRole("button", { name: "Save" }).click();
      await page.reload();
      assert.strictEqual(await page.title(), "yes");
      assert.deepStrictEqual(await context.cookies(), []);
      assert.deepStrictEqual(
        await page.evaluate(`(async()=>[
        typeof RTCPeerConnection,typeof showOpenFilePicker,window.open("about:blank")===null,
        await fetch("/other").then(r=>r.status),
        await fetch("https://outside.invalid/").then(()=>false,()=>true)
      ])()`),
        ["undefined", "undefined", true, 404, true],
      );
      assert.deepStrictEqual(
        await page.evaluate(`(async () => {
        const frame = document.createElement("iframe");
        frame.src = "/frame.html";
        await new Promise(resolve => { frame.onload = resolve; document.body.append(frame); });
        const worker = new Worker("/worker.js");
        const result = await new Promise((resolve, reject) => {
          worker.onmessage = e => resolve(e.data);
          worker.onerror = () => reject(new Error("Worker did not load"));
          worker.postMessage("check");
        });
        worker.terminate();
        return [frame.contentDocument.body.textContent,
          await frame.contentWindow.fetch("https://outside.invalid/").then(()=>false,()=>true), result];
      })()`),
        ["Inside frame", true, [true, true]],
      );
      const site = new URL(page.url()).origin;
      for (const from of ["/docs?two#part", "//docs?two#part"]) {
        await page.goto(site + from).catch(() => undefined);
        await page.waitForURL(/\/docs\/\?two#part$/);
        assert.strictEqual(new URL(page.url()).origin, site);
        await page.getByText("Docs").waitFor();
        assert.strictEqual(await page.evaluate("document.images[0].naturalWidth"), 1);
      }
      current = false;
      await page
        .getByText("This build is no longer current. Refresh the board.")
        .waitFor({ timeout: 12000 });
      assert.strictEqual(page.url(), "about:blank");
    } finally {
      await browser.close();
    }
  }),
);

it.effect(
  "reveals only matching phone proof, discards stale copies and never launches the app",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review phone's files-")),
      );
      try {
        const key = NodeCrypto.createHash("sha256").update("project").digest("hex").slice(0, 16);
        const cache = NodePath.join(root, "verifier-mobile-builds", key, "builds");
        NodeFS.mkdirSync(cache, { recursive: true });
        const shown: string[] = [];
        const show = async (file: string) => {
          shown.push(file);
          return true;
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const windows = yield* makeAppReviews.pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
            );
            const { open, prune } = yield* makeAppReviews.pipe(
              Effect.provideService(HostProcess.Platform, "linux"),
            );
            for (const platform of ["android", "ios"] as const) {
              const path = NodePath.join(cache, platform);
              if (platform === "ios") NodeFS.mkdirSync(path);
              const data = platform === "ios" ? NodePath.join(path, "Info.plist") : path;
              NodeFS.writeFileSync(data, "checked");
              const digest = yield* Effect.promise(() => mobileArtifactDigest(path));
              const proof = (artifactDigest?: string) =>
                Buffer.from(
                  JSON.stringify({
                    binaryKind: platform === "ios" ? "ios_simulator_build" : "android_emulator_apk",
                    headRevision: "head",
                    buildRecipe: { artifactDigest },
                  }),
                );
              assert.isUndefined(mobileProofDigest(proof(), platform, "head"));
              assert.isUndefined(mobileProofDigest(proof(digest), platform, "other"));
              assert.isUndefined(
                mobileProofDigest(proof(digest), platform === "ios" ? "android" : "ios", "head"),
              );
              assert.strictEqual(mobileProofDigest(proof(digest), platform, "head"), digest);
              const review = (current = true) =>
                open(root, "project", "reviewer", platform, digest, async () => current, show);
              assert.strictEqual(yield* review(false), "stale");
              assert.strictEqual(yield* review(), "revealed");
              const file = shown.at(-1)!;
              assert.notEqual(file, path);
              assert.deepStrictEqual(revealCommand(file, "darwin"), [
                "/usr/bin/open",
                ["-R", file],
              ]);
              assert.deepStrictEqual(revealCommand(file, "linux"), [
                "/usr/bin/xdg-open",
                [NodePath.dirname(file)],
              ]);
              assert.strictEqual(yield* Effect.promise(() => mobileArtifactDigest(file)), digest);
              NodeFS.writeFileSync(data, "replacement");
              assert.strictEqual(yield* review(), "app_missing");
              assert.isFalse(NodeFS.existsSync(file));
            }
            assert.strictEqual(shown.length, 2);
            const digest = yield* Effect.promise(() =>
              mobileArtifactDigest(NodePath.join(cache, "android")),
            );
            assert.isUndefined(revealCommand("Review.apk", "win32"));
            assert.strictEqual(
              yield* windows.open(
                root,
                "project",
                "windows",
                "android",
                digest,
                async () => true,
                show,
              ),
              "file_manager",
            );
            assert.strictEqual(shown.length, 2);
            const copy = (actor: string) =>
              open(root, "project", actor, "android", digest, async () => true, show);
            for (const actor of ["one", "two", "three"])
              assert.strictEqual(yield* copy(actor), "revealed");
            assert.strictEqual(yield* copy("four"), "busy");
            const previous = shown.at(-3)!;
            const removal = vi.spyOn(NodeFSP, "rm").mockRejectedValueOnce(new Error("in use"));
            try {
              assert.strictEqual(yield* copy("one"), "busy");
              assert.isTrue(NodeFS.existsSync(previous));
              assert.strictEqual(yield* copy("four"), "busy");
              yield* prune;
              assert.isFalse(NodeFS.existsSync(previous));
              assert.strictEqual(yield* copy("four"), "revealed");
            } finally {
              removal.mockRestore();
            }
            yield* TestClock.adjust("15 minutes");
            yield* prune;
            assert.isTrue(shown.every((path) => !NodeFS.existsSync(path)));
            assert.strictEqual(yield* copy("four"), "revealed");
          }),
        );
        assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(root, "review-profiles")), []);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);
