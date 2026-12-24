import { assert, it } from "@effect/vitest";
import { FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeFakeOutboundSenderRegistry } from "../verification/fakes/FakeVerificationPorts.ts";
import { OutboundSenderRegistryPort } from "../steering/OutboundSenderRegistryPort.ts";
import {
  computeWebPreviewReadbackKey,
  DEFAULT_WEB_PREVIEW_TTL_MS,
  makeLoopbackWebPreviewTransport,
  makeWebPreviewHandler,
  registerWebPreviewSender,
  sanitizeWebPreviewUrl,
  WEB_PREVIEW_EFFECT_TYPE,
  WebPreviewRemoteRefPayload,
} from "./WebPreviewSender.ts";

const decodeRemoteRef = Schema.decodeSync(Schema.fromJsonString(WebPreviewRemoteRefPayload));

it.effect(
  "registers preview.web with idempotent+readback capabilities and revision-pinned URL",
  () =>
    Effect.gen(function* () {
      const registry = yield* OutboundSenderRegistryPort;
      const loopback = makeLoopbackWebPreviewTransport({
        baseUrl: "http://127.0.0.1:4173",
        defaultTtlMs: 60_000,
        nowMs: () => 1_700_000_000_000,
      });

      yield* registerWebPreviewSender(loopback.transport);

      const caps = registry.sender.capabilities(WEB_PREVIEW_EFFECT_TYPE);
      assert.deepStrictEqual(caps, { idempotent: true, readback: true });

      const effect = {
        effectKey: SteeringEffectKey.make("preview.web:req:1:deadbeef123456:build-1"),
        effectType: WEB_PREVIEW_EFFECT_TYPE,
        requestId: FactoryRequestId.make("req:1"),
        stepId: FactoryStepId.make("step:preview"),
        payload: JSON.stringify({
          requestId: "req:1",
          runId: "run:1",
          stepId: "step:preview",
          testedHead: "deadbeef1234567890",
          buildId: "build-1",
        }),
      };

      // Before send, readback reports NotSent.
      const before = yield* registry.sender.readback(effect);
      assert.deepStrictEqual(before, { _tag: "NotSent" });

      // Send produces revision-pinned URL and explicit expiry.
      const sent = yield* registry.sender.send(effect);
      assert.strictEqual(sent._tag, "Confirmed");
      if (sent._tag !== "Confirmed") return;

      const decoded = decodeRemoteRef(sent.remoteRef);
      assert.strictEqual(decoded.kind, "web_preview");
      assert.include(decoded.previewUrl, "http://127.0.0.1:4173/previews/req%3A1/deadbeef1234/");
      assert.strictEqual(decoded.expiresAtMs, 1_700_000_060_000);

      // Idempotent second send returns the exact same deployment.
      const sentAgain = yield* registry.sender.send(effect);
      assert.deepStrictEqual(sentAgain, sent);

      // Readback confirms the sent deployment.
      const after = yield* registry.sender.readback(effect);
      assert.deepStrictEqual(after, { _tag: "Sent", remoteRef: sent.remoteRef });

      for (const mismatch of [
        { ...effect, requestId: FactoryRequestId.make("req:other") },
        { ...effect, stepId: FactoryStepId.make("step:other") },
      ]) {
        const stale = yield* Effect.flip(registry.sender.readback(mismatch));
        assert.strictEqual(stale.operation, "preview.web.decode_payload");
        const rejected = yield* Effect.flip(registry.sender.send(mismatch));
        assert.strictEqual(rejected.operation, "preview.web.decode_payload");
      }
      assert.strictEqual(loopback.deployCount(), 2);

      assert.isAbove(DEFAULT_WEB_PREVIEW_TTL_MS, 0);
      assert.strictEqual(
        makeWebPreviewHandler(loopback.transport).effectType,
        WEB_PREVIEW_EFFECT_TYPE,
      );
    }).pipe(Effect.provideService(OutboundSenderRegistryPort, makeFakeOutboundSenderRegistry())),
);

it.effect(
  "sanitizes web preview URLs by stripping credentials and rejecting non-http(s) schemes",
  () =>
    Effect.gen(function* () {
      const clean = yield* sanitizeWebPreviewUrl(
        "https://alice:hunter2@preview.example.test/app?x=1",
      );
      assert.strictEqual(clean, "https://preview.example.test/app?x=1");
      assert.notInclude(clean, "hunter2");

      const unsafe = yield* Effect.flip(
        sanitizeWebPreviewUrl("http://preview.example.test/?token=private"),
      );
      assert.strictEqual(unsafe.operation, "preview.web.invalid_url");
      assert.notInclude(String(unsafe.cause), "private");
      assert.strictEqual(
        yield* sanitizeWebPreviewUrl("http://127.0.0.1:4200"),
        "http://127.0.0.1:4200/",
      );

      const fileErr = yield* Effect.flip(sanitizeWebPreviewUrl("file:///etc/passwd"));
      assert.strictEqual(fileErr.operation, "preview.web.invalid_url");

      const jsErr = yield* Effect.flip(sanitizeWebPreviewUrl("javascript:alert(1)"));
      assert.strictEqual(jsErr.operation, "preview.web.invalid_url");

      const rk1 = computeWebPreviewReadbackKey("effect-1");
      const rk2 = computeWebPreviewReadbackKey("effect-1");
      assert.strictEqual(rk1, rk2);
      assert.match(rk1, /^web-preview-[a-f0-9]{24}$/);
    }),
);
