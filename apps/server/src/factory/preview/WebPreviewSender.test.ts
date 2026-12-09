import { assert, it } from "@effect/vitest";
import { FactoryRequestId, FactoryStepId, SteeringEffectKey } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeFakeOutboundSenderRegistry } from "../b2/fakes/FakeB2Ports.ts";
import { OutboundSenderRegistryPort } from "../b2/ports/OutboundSenderRegistryPort.ts";
import {
  DEFAULT_WEB_PREVIEW_TTL_MS,
  makeLoopbackWebPreviewTransport,
  makeWebPreviewHandler,
  registerWebPreviewSender,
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

      assert.isAbove(DEFAULT_WEB_PREVIEW_TTL_MS, 0);
      assert.strictEqual(
        makeWebPreviewHandler(loopback.transport).effectType,
        WEB_PREVIEW_EFFECT_TYPE,
      );
    }).pipe(Effect.provideService(OutboundSenderRegistryPort, makeFakeOutboundSenderRegistry())),
);
