// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 hashing of raw webhook delivery bytes for audit receipts.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString, formatIntakeIdempotencyKey } from "@t3tools/contracts";
import type { IntakeWebhookRequest } from "@t3tools/factory-intake-sdk";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import {
  C2WebhookGateway,
  type C2WebhookHttpInput,
  type C2WebhookHttpResult,
} from "../../c2/ports/C2Gateways.ts";
import { IntakePluginRegistryPort } from "../../c2/ports/IntakePluginRegistryPort.ts";
import { IntakeStorePort, type IntakeBatchItemInput } from "../../c2/ports/IntakeStorePort.ts";
import {
  ALLOWED_INTAKE_SECRET_ENV_PREFIX,
  isAllowedIntakeSecretEnvRef,
  type ResolveIntakeSecretsInput,
} from "../core/IntakePollerScheduler.ts";
import { PayloadRedactor } from "../redaction/PayloadRedactor.ts";
import { SignatureVerifier, lookupHeaderCaseInsensitive } from "./SignatureVerifier.ts";

export interface WebhookHttpHandlerOptions {
  readonly installationId?: string;
  readonly defaultWorkflowName?: string;
  readonly defaultWorkflowVersion?: number;
  readonly resolveSecrets?: (
    input: ResolveIntakeSecretsInput,
  ) => Effect.Effect<Readonly<Record<string, string>>>;
}

const defaultResolveSecrets = Effect.fn("WebhookHttpHandler.defaultResolveSecrets")(function* (
  input: ResolveIntakeSecretsInput,
): Effect.fn.Return<Readonly<Record<string, string>>> {
  const resolved: Record<string, string> = {};
  for (const [secretName, envRef] of Object.entries(input.secretBindings)) {
    const trimmedRef = envRef.trim();
    if (!isAllowedIntakeSecretEnvRef(trimmedRef)) {
      continue;
    }
    const valueOpt = yield* Config.String(trimmedRef).pipe(
      Config.option,
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isSome(valueOpt) && valueOpt.value.length > 0) {
      resolved[secretName] = valueOpt.value;
    }
  }
  return resolved;
});

const sha256BytesHex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/**
 * C2-6 signed webhook HTTP handler implementing `C2WebhookGateway`.
 * Rejects unsigned, missing-header, stale-timestamp, or bad-signature deliveries with `401`/`403`
 * BEFORE JSON parsing or database writes, then normalizes verified deliveries through the plugin's
 * exact key derivation, `PayloadRedactor`, and `IntakeStorePort.ingestBatchAtomic`.
 */
export class WebhookHttpHandler extends Context.Service<
  WebhookHttpHandler,
  {
    readonly handleWebhook: (input: C2WebhookHttpInput) => Effect.Effect<C2WebhookHttpResult>;
  }
>()("t3/factory/intake/webhooks/WebhookHttpHandler") {}

const make = Effect.fn("WebhookHttpHandler.make")(function* (
  options: WebhookHttpHandlerOptions = {},
) {
  const registry = yield* IntakePluginRegistryPort;
  const store = yield* IntakeStorePort;
  const redactor = yield* PayloadRedactor;
  const verifier = yield* SignatureVerifier;
  const constructedPluginHost = yield* Effect.serviceOption(PluginHostPort);

  const installationId = options.installationId?.trim() || "inst-local";
  const resolveSecrets = options.resolveSecrets ?? defaultResolveSecrets;

  const resolvePluginHost = () =>
    Effect.serviceOption(PluginHostPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedPluginHost)),
    );

  const handleWebhook: WebhookHttpHandler["Service"]["handleWebhook"] = Effect.fn(
    "WebhookHttpHandler.handleWebhook",
  )(function* (input: C2WebhookHttpInput): Effect.fn.Return<C2WebhookHttpResult> {
    const pluginName = input.pluginName.trim();
    const adapterOpt = yield* registry
      .getAdapter(pluginName)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(adapterOpt)) {
      return {
        _tag: "Error",
        status: 404,
        code: "plugin_not_found",
        message: `Intake plugin "${pluginName}" is not registered.`,
      };
    }
    const adapter = adapterOpt.value;

    let pluginConfig: Readonly<Record<string, unknown>> = {};
    let secretBindings: Readonly<Record<string, string>> = {};
    let isDisabledInHost = false;

    const pluginHostOpt = yield* resolvePluginHost();
    if (Option.isSome(pluginHostOpt)) {
      const bindingOpt = yield* pluginHostOpt.value
        .getBinding(input.projectId, pluginName)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(bindingOpt)) {
        pluginConfig = bindingOpt.value.config;
        secretBindings = bindingOpt.value.secretBindings;
        isDisabledInHost = !bindingOpt.value.enabled;
      }
    }

    // S2-14: When using default env secret resolution, reject bindings referencing env vars outside FACTORY_INTAKE_*.
    if (options.resolveSecrets === undefined) {
      for (const [secretName, envRef] of Object.entries(secretBindings)) {
        if (!isAllowedIntakeSecretEnvRef(envRef)) {
          return {
            _tag: "Error",
            status: 403,
            code: "disallowed_secret_ref",
            message: `Secret binding "${secretName}" references disallowed env var "${envRef}"; references must match ${ALLOWED_INTAKE_SECRET_ENV_PREFIX}*.`,
          };
        }
      }
    }

    const secrets = yield* resolveSecrets({
      projectId: input.projectId,
      pluginName,
      secretBindings,
      declaredSecretNames: adapter.manifest.secretNames,
    });

    const webhookRequest: IntakeWebhookRequest = {
      projectId: input.projectId,
      installationId,
      headers: input.headers,
      rawBody: input.rawBody,
      receivedAtMs: input.receivedAtMs,
      config: pluginConfig,
      secrets,
    };

    // Mandatory raw-byte signature & replay-window verification BEFORE JSON parsing or DB writes.
    const verifyResult = yield* verifier.verify({
      adapter,
      request: webhookRequest,
    });
    if (!verifyResult.verified) {
      return {
        _tag: "Error",
        status: verifyResult.status,
        code: verifyResult.code,
        message: verifyResult.message,
      };
    }

    if (isDisabledInHost) {
      return {
        _tag: "Error",
        status: 403,
        code: "plugin_disabled",
        message: `Intake plugin "${pluginName}" is disabled for project "${input.projectId}".`,
      };
    }

    if (adapter.parseWebhook === undefined) {
      return {
        _tag: "Error",
        status: 400,
        code: "webhook_not_supported",
        message: `Intake plugin "${pluginName}" does not implement parseWebhook().`,
      };
    }

    // S2-23: Deduplicate verified deliveries by real delivery ID BEFORE ingesting so replayed
    // deliveries leave work-item occurrence_count unchanged.
    const deliveryId =
      lookupHeaderCaseInsensitive(input.headers, "x-webhook-delivery-id") ??
      lookupHeaderCaseInsensitive(input.headers, "x-github-delivery") ??
      lookupHeaderCaseInsensitive(input.headers, "request-id") ??
      lookupHeaderCaseInsensitive(input.headers, "x-request-id") ??
      null;

    if (
      deliveryId !== null &&
      deliveryId.trim().length > 0 &&
      store.findWebhookReceiptByDeliveryId !== undefined
    ) {
      const existingReceiptOpt = yield* store
        .findWebhookReceiptByDeliveryId(input.projectId, pluginName, deliveryId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(existingReceiptOpt)) {
        return {
          _tag: "Json",
          status: 202,
          body: {
            accepted: true,
            replayedDelivery: true,
            createdCount: 0,
            deduplicatedCount: existingReceiptOpt.value.workItemIds.length,
            workItemIds: [...existingReceiptOpt.value.workItemIds],
          },
        };
      }
    }

    const parsedEvents = yield* Effect.tryPromise({
      try: () => Promise.resolve(adapter.parseWebhook!(webhookRequest)),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    }).pipe(
      Effect.map((events) => ({ ok: true as const, events })),
      Effect.catch((message) => Effect.succeed({ ok: false as const, message })),
    );
    if (!parsedEvents.ok) {
      return {
        _tag: "Error",
        status: 400,
        code: "invalid_webhook_payload",
        message: parsedEvents.message,
      };
    }

    const batchItems: Array<IntakeBatchItemInput> = parsedEvents.events.map((event) => {
      const redacted = redactor.redactEvent(event);
      const idempotencyKey = formatIntakeIdempotencyKey({
        installationId: TrimmedNonEmptyString.make(installationId),
        projectId: input.projectId,
        source: TrimmedNonEmptyString.make(event.source),
        incidentKey: TrimmedNonEmptyString.make(event.incidentKey),
        occurrenceKey: TrimmedNonEmptyString.make(event.occurrenceKey),
        trigger: event.trigger,
      });
      return {
        projectId: input.projectId,
        source: event.source,
        incidentKey: event.incidentKey,
        occurrenceKey: event.occurrenceKey,
        trigger: event.trigger,
        idempotencyKey,
        redactedSummary: redacted.redactedSummary,
        sourceRecordUrl: redacted.sourceRecordUrl,
        externalPayloadRef: redacted.externalPayloadRef,
        severity: event.severity,
        observedAtMs: event.observedAtMs,
        ...(event.firstSeenAtMs === undefined ? {} : { firstSeenAtMs: event.firstSeenAtMs }),
        ...(options.defaultWorkflowName === undefined
          ? {}
          : { workflowName: options.defaultWorkflowName }),
        ...(options.defaultWorkflowVersion === undefined
          ? {}
          : { workflowVersion: options.defaultWorkflowVersion }),
      };
    });

    const ingested = yield* store
      .ingestBatchAtomic({
        projectId: input.projectId,
        pluginName,
        items: batchItems,
        advanceCursor: false,
        nowMs: input.receivedAtMs,
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
      );
    if (!ingested.ok) {
      return {
        _tag: "Error",
        status: 500,
        code: "store_error",
        message: ingested.message,
      };
    }

    yield* store
      .recordWebhookReceipt({
        projectId: input.projectId,
        pluginName,
        deliveryId,
        payloadSha256: sha256BytesHex(input.rawBody),
        verified: true,
        workItemIds: ingested.result.workItems.map((item) => item.workItemId),
        receivedAtMs: input.receivedAtMs,
      })
      .pipe(Effect.ignore);

    return {
      _tag: "Json",
      status: 202,
      body: {
        accepted: true,
        createdCount: ingested.result.createdCount,
        deduplicatedCount: ingested.result.deduplicatedCount,
        workItemIds: ingested.result.workItems.map((item) => item.workItemId),
      },
    };
  });

  return WebhookHttpHandler.of({
    handleWebhook,
  });
});

export const layerWith = (
  options?: WebhookHttpHandlerOptions,
): Layer.Layer<
  WebhookHttpHandler,
  never,
  IntakePluginRegistryPort | IntakeStorePort | PayloadRedactor | SignatureVerifier
> => Layer.effect(WebhookHttpHandler, make(options));

export const layer: Layer.Layer<
  WebhookHttpHandler,
  never,
  IntakePluginRegistryPort | IntakeStorePort | PayloadRedactor | SignatureVerifier
> = layerWith();

export const gatewayLayer: Layer.Layer<C2WebhookGateway, never, WebhookHttpHandler> = Layer.effect(
  C2WebhookGateway,
  Effect.gen(function* () {
    const handler = yield* WebhookHttpHandler;
    return C2WebhookGateway.of({
      handleWebhook: handler.handleWebhook,
    });
  }),
);
