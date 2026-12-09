// @effect-diagnostics nodeBuiltinImport:off -- Deterministic SHA-256 deployment identifiers.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  OutboundSenderRegistryPort,
  type RegisteredOutboundEffectHandler,
} from "../b2/ports/OutboundSenderRegistryPort.ts";
import { type OutboundEffect, OutboundSendError } from "../steering/OutboundEffectSender.ts";

export const WEB_PREVIEW_EFFECT_TYPE = "preview.web" as const;
export const DEFAULT_WEB_PREVIEW_TTL_MS = 24 * 60 * 60 * 1_000;

export const WebPreviewEffectPayload = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  runId: TrimmedNonEmptyString,
  stepId: TrimmedNonEmptyString,
  testedHead: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  ttlMs: Schema.optional(NonNegativeInt),
});
export type WebPreviewEffectPayload = typeof WebPreviewEffectPayload.Type;

export const WebPreviewRemoteRefPayload = Schema.Struct({
  kind: Schema.Literal("web_preview"),
  deploymentId: TrimmedNonEmptyString,
  previewUrl: TrimmedNonEmptyString,
  expiresAtMs: NonNegativeInt,
});
export type WebPreviewRemoteRefPayload = typeof WebPreviewRemoteRefPayload.Type;

const decodeWebPayload = Schema.decodeSync(Schema.fromJsonString(WebPreviewEffectPayload));
const encodeWebRemoteRef = Schema.encodeSync(Schema.fromJsonString(WebPreviewRemoteRefPayload));

export interface WebPreviewDeployment {
  readonly deploymentId: string;
  readonly previewUrl: string;
  readonly expiresAtMs: number;
}

export interface WebPreviewTransport {
  readonly deploy: (input: {
    readonly effectKey: string;
    readonly payload: WebPreviewEffectPayload;
  }) => Effect.Effect<
    | { readonly _tag: "Confirmed"; readonly deployment: WebPreviewDeployment }
    | { readonly _tag: "Rejected" },
    OutboundSendError
  >;
  readonly lookup: (input: {
    readonly effectKey: string;
    readonly payload: WebPreviewEffectPayload;
  }) => Effect.Effect<
    | { readonly _tag: "Found"; readonly deployment: WebPreviewDeployment }
    | { readonly _tag: "NotFound" }
    | { readonly _tag: "Unknown" },
    OutboundSendError
  >;
}

export interface LoopbackWebPreviewTransportHandle {
  readonly transport: WebPreviewTransport;
  readonly deployments: () => ReadonlyMap<string, WebPreviewDeployment>;
  readonly deployCount: () => number;
}

const shortHash = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 16);

/**
 * Deterministic loopback web-preview deploy transport for local previews and automated tests.
 * Revision-pins URLs to `(requestId, testedHead, buildId)` and computes an explicit `expiresAtMs`.
 */
export function makeLoopbackWebPreviewTransport(options?: {
  readonly baseUrl?: string;
  readonly defaultTtlMs?: number;
  readonly nowMs?: () => number;
}): LoopbackWebPreviewTransportHandle {
  const baseUrl = (options?.baseUrl ?? "http://127.0.0.1:4173").replace(/\/+$/, "");
  const defaultTtlMs = options?.defaultTtlMs ?? DEFAULT_WEB_PREVIEW_TTL_MS;
  const deployments = new Map<string, WebPreviewDeployment>();
  let count = 0;

  const transport: WebPreviewTransport = {
    deploy: Effect.fn("LoopbackWebPreviewTransport.deploy")(function* ({ effectKey, payload }) {
      count += 1;
      const existing = deployments.get(effectKey);
      if (existing !== undefined) {
        return { _tag: "Confirmed", deployment: existing } as const;
      }
      const now = options?.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis;
      const ttlMs = payload.ttlMs ?? defaultTtlMs;
      const deploymentId = `web-${shortHash(`${effectKey}:${payload.testedHead}:${payload.buildId}`)}`;
      const headShort = payload.testedHead.slice(0, 12);
      const previewUrl = `${baseUrl}/previews/${encodeURIComponent(payload.requestId)}/${encodeURIComponent(headShort)}/${encodeURIComponent(deploymentId)}`;
      const deployment: WebPreviewDeployment = {
        deploymentId,
        previewUrl,
        expiresAtMs: now + ttlMs,
      };
      deployments.set(effectKey, deployment);
      return { _tag: "Confirmed", deployment } as const;
    }),

    lookup: ({ effectKey }) =>
      Effect.sync(() => {
        const found = deployments.get(effectKey);
        return found === undefined
          ? ({ _tag: "NotFound" } as const)
          : ({ _tag: "Found", deployment: found } as const);
      }),
  };

  return {
    transport,
    deployments: () => deployments,
    deployCount: () => count,
  };
}

function parseEffectPayload(
  effect: OutboundEffect,
): Effect.Effect<WebPreviewEffectPayload, OutboundSendError> {
  return Effect.try({
    try: () => decodeWebPayload(effect.payload),
    catch: (cause) =>
      new OutboundSendError({
        operation: "preview.web.decode_payload",
        cause,
      }),
  });
}

function serializeDeploymentRef(deployment: WebPreviewDeployment): string {
  return encodeWebRemoteRef({
    kind: "web_preview",
    deploymentId: TrimmedNonEmptyString.make(deployment.deploymentId),
    previewUrl: TrimmedNonEmptyString.make(deployment.previewUrl),
    expiresAtMs: deployment.expiresAtMs,
  });
}

/**
 * Builds the `preview.web` handler (`idempotent: true, readback: true`) for
 * `OutboundSenderRegistryPort`.
 */
export function makeWebPreviewHandler(
  transport: WebPreviewTransport,
): RegisteredOutboundEffectHandler {
  return {
    effectType: WEB_PREVIEW_EFFECT_TYPE,
    capabilities: { idempotent: true, readback: true },
    send: Effect.fn("WebPreviewSender.send")(function* (effect) {
      const payload = yield* parseEffectPayload(effect);
      const result = yield* transport.deploy({ effectKey: effect.effectKey, payload });
      if (result._tag === "Rejected") return { _tag: "Rejected" } as const;
      return {
        _tag: "Confirmed",
        remoteRef: serializeDeploymentRef(result.deployment),
      } as const;
    }),
    readback: Effect.fn("WebPreviewSender.readback")(function* (effect) {
      const payload = yield* parseEffectPayload(effect);
      const result = yield* transport.lookup({ effectKey: effect.effectKey, payload });
      switch (result._tag) {
        case "Found":
          return {
            _tag: "Sent",
            remoteRef: serializeDeploymentRef(result.deployment),
          } as const;
        case "NotFound":
          return { _tag: "NotSent" } as const;
        case "Unknown":
          return { _tag: "Unknown" } as const;
      }
    }),
  };
}

/** Registers `preview.web` on the ambient `OutboundSenderRegistryPort`. */
export const registerWebPreviewSender = Effect.fn("WebPreviewSender.register")(function* (
  transport: WebPreviewTransport,
) {
  const registry = yield* OutboundSenderRegistryPort;
  const handler = makeWebPreviewHandler(transport);
  yield* registry.register(handler);
  return handler;
});
