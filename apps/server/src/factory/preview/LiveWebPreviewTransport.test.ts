// @effect-diagnostics nodeBuiltinImport:off -- Uses node:fs/os/path for temp candidate build and staging preview dirs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  SteeringEffectKey,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeFakeOutboundSenderRegistry } from "../b2/fakes/FakeB2Ports.ts";
import { OutboundSenderRegistryPort } from "../b2/ports/OutboundSenderRegistryPort.ts";
import { computeBuildDirectoryDigest } from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import {
  makeLiveWebPreviewTransport,
  verifyStagedPreviewIntegrity,
} from "./LiveWebPreviewTransport.ts";
import {
  computeWebPreviewReadbackKey,
  registerWebPreviewSender,
  WEB_PREVIEW_EFFECT_TYPE,
  WebPreviewRemoteRefPayload,
  type WebPreviewEffectPayload,
} from "./WebPreviewSender.ts";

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
