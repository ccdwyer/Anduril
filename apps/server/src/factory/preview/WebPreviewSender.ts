// oxlint-disable effecttsgo/node-builtin-import -- Deterministic SHA-256 deployment identifiers.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  OutboundSenderRegistryPort,
  type RegisteredOutboundEffectHandler,
} from "../steering/OutboundSenderRegistryPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { type OutboundEffect, OutboundSendError } from "../steering/OutboundEffectSender.ts";

import { currentVerifiedPreview } from "./CandidatePreviewTurn.ts";

export const WEB_PREVIEW_EFFECT_TYPE = "preview.web" as const;
export const DEFAULT_WEB_PREVIEW_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * Deterministic client-embedded readback key for web preview deployments
 * (`web-preview-<sha256(effectKey).slice(0,24)>`).
 */
export function computeWebPreviewReadbackKey(effectKey: string): string {
  const digest = NodeCrypto.createHash("sha256").update(effectKey).digest("hex").slice(0, 24);
  return `web-preview-${digest}`;
}

/**
 * Requires HTTPS outside loopback and strips embedded
 * username/password credentials before persisting or returning it.
 */
export function sanitizeWebPreviewUrl(rawUrl: string): Effect.Effect<string, OutboundSendError> {
  return Effect.try({
    try: () => {
      const parsed = new URL(rawUrl.trim());
      if (
        isWildcardHost(parsed.hostname) ||
        (parsed.protocol !== "https:" &&
          !(parsed.protocol === "http:" && isLocalLoopbackHost(parsed.hostname)))
      ) {
        throw new Error("Invalid web preview URL.");
      }
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    },
    catch: () =>
      new OutboundSendError({
        operation: "preview.web.invalid_url",
        cause: new Error("Invalid web preview URL."),
      }),
  });
}

export const WebPreviewEffectPayload = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  runId: TrimmedNonEmptyString,
  stepId: TrimmedNonEmptyString,
  testedHead: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  buildDir: Schema.optional(TrimmedNonEmptyString),
  buildDigest: Schema.optional(TrimmedNonEmptyString),
  ttlMs: Schema.optional(NonNegativeInt),
});
export type WebPreviewEffectPayload = typeof WebPreviewEffectPayload.Type;

export function computeWebPreviewEffectKey(
  input: WebPreviewEffectPayload,
  candidateId?: string,
): string {
  const identity: string[] = [
    input.requestId,
    input.runId,
    input.stepId,
    input.testedHead,
    input.buildId,
  ];
  // Candidate turns already carry the candidate ID in the step. Worker steps can span rebuilds.
  if (candidateId && !input.stepId.startsWith("preview:")) identity.push(candidateId);
  const digest = NodeCrypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return `${WEB_PREVIEW_EFFECT_TYPE}:${digest}`;
}

export const matchesCandidate = (
  preview: WebPreviewEffectPayload & ({ attemptId: string } | { effectKey: string }),
  current: Effect.Success<ReturnType<typeof currentVerifiedPreview>>,
  revision = current?.revision,
) => {
  const candidateStep = preview.stepId.startsWith("preview:");
  // Losing the execution record cannot turn a candidate-bound receipt into a legacy one.
  if (current === null)
    return (
      !candidateStep &&
      ("attemptId" in preview ||
        preview.effectKey.split(":renew:", 1)[0] === computeWebPreviewEffectKey(preview))
    );
  return (
    current !== undefined &&
    preview.stepId ===
      (candidateStep ? `preview:${current.manifest.candidateId}` : current.manifest.stepId) &&
    (candidateStep ||
      ("attemptId" in preview
        ? preview.attemptId === current.manifest.attemptId
        : preview.effectKey.split(":renew:", 1)[0] ===
          computeWebPreviewEffectKey(preview, current.manifest.candidateId))) &&
    revision === current.revision &&
    preview.runId === current.manifest.runId &&
    preview.testedHead === current.manifest.headSha &&
    preview.buildId === current.manifest.buildId
  );
};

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
  readonly lookupByReadbackKey?: (input: {
    readonly readbackKey: string;
    readonly effectKey?: string;
    readonly payload?: WebPreviewEffectPayload;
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
  const deploymentsByReadbackKey = new Map<string, WebPreviewDeployment>();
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
      const rawUrl = `${baseUrl}/previews/${encodeURIComponent(payload.requestId)}/${encodeURIComponent(headShort)}/${encodeURIComponent(deploymentId)}`;
      const previewUrl = yield* sanitizeWebPreviewUrl(rawUrl);
      const deployment: WebPreviewDeployment = {
        deploymentId,
        previewUrl,
        expiresAtMs: now + ttlMs,
      };
      deployments.set(effectKey, deployment);
      deploymentsByReadbackKey.set(computeWebPreviewReadbackKey(effectKey), deployment);
      return { _tag: "Confirmed", deployment } as const;
    }),

    lookup: ({ effectKey }) =>
      Effect.sync(() => {
        const found = deployments.get(effectKey);
        return found === undefined
          ? ({ _tag: "NotFound" } as const)
          : ({ _tag: "Found", deployment: found } as const);
      }),

    lookupByReadbackKey: ({ readbackKey }) =>
      Effect.sync(() => {
        const found = deploymentsByReadbackKey.get(readbackKey);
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
    try: () => {
      const payload = decodeWebPayload(effect.payload);
      if (payload.requestId !== effect.requestId || payload.stepId !== effect.stepId) {
        throw new Error("Preview payload does not belong to this request and step.");
      }
      return payload;
    },
    catch: (cause) =>
      new OutboundSendError({
        operation: "preview.web.decode_payload",
        cause,
      }),
  });
}

const serializeDeploymentRef = Effect.fn("WebPreviewSender.serializeDeploymentRef")(function* (
  deployment: WebPreviewDeployment,
) {
  const sanitizedUrl = yield* sanitizeWebPreviewUrl(deployment.previewUrl);
  return encodeWebRemoteRef({
    kind: "web_preview",
    deploymentId: TrimmedNonEmptyString.make(deployment.deploymentId),
    previewUrl: TrimmedNonEmptyString.make(sanitizedUrl),
    expiresAtMs: deployment.expiresAtMs,
  });
});

/**
 * Builds the `preview.web` handler (`idempotent: true, readback: true`) for
 * `OutboundSenderRegistryPort`.
 */
export function makeWebPreviewHandler(
  transport: WebPreviewTransport,
  ledger?: ExecutionLedgerStore["Service"],
): RegisteredOutboundEffectHandler {
  return {
    effectType: WEB_PREVIEW_EFFECT_TYPE,
    capabilities: { idempotent: true, readback: true },
    send: Effect.fn("WebPreviewSender.send")(function* (effect) {
      const payload = yield* parseEffectPayload(effect);
      if (ledger || effect.stepId.startsWith("preview:")) {
        const current = ledger
          ? yield* currentVerifiedPreview(ledger, effect.requestId, payload.runId, "web").pipe(
              Effect.mapError(
                (cause) => new OutboundSendError({ operation: "preview.web.verify", cause }),
              ),
            )
          : undefined;
        if (!matchesCandidate({ ...payload, effectKey: effect.effectKey }, current))
          return { _tag: "Rejected" } as const;
      }
      const result = yield* transport.deploy({ effectKey: effect.effectKey, payload });
      if (result._tag === "Rejected") return { _tag: "Rejected" } as const;
      return {
        _tag: "Confirmed",
        remoteRef: yield* serializeDeploymentRef(result.deployment),
      } as const;
    }),
    readback: Effect.fn("WebPreviewSender.readback")(function* (effect) {
      const payload = yield* parseEffectPayload(effect);
      const result =
        transport.lookupByReadbackKey !== undefined
          ? yield* transport.lookupByReadbackKey({
              readbackKey: computeWebPreviewReadbackKey(effect.effectKey),
              effectKey: effect.effectKey,
              payload,
            })
          : yield* transport.lookup({ effectKey: effect.effectKey, payload });
      switch (result._tag) {
        case "Found":
          return {
            _tag: "Sent",
            remoteRef: yield* serializeDeploymentRef(result.deployment),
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
  const ledger = Option.getOrUndefined(yield* Effect.serviceOption(ExecutionLedgerStore));
  const handler = makeWebPreviewHandler(transport, ledger);
  yield* registry.register(handler);
  return handler;
});
