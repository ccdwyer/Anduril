// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 hashing of raw webhook delivery bytes for audit receipts.
import * as NodeCrypto from "node:crypto";

import type { IntakeWebhookRequest } from "@t3tools/factory-intake-sdk";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import {
  C2WebhookGateway,
  type C2WebhookHttpInput,
  type C2WebhookHttpResult,
} from "../../c2/ports/C2Gateways.ts";
import { IntakePluginRegistryPort } from "../../c2/ports/IntakePluginRegistryPort.ts";
import { IntakeStorePort } from "../../c2/ports/IntakeStorePort.ts";
import { prepareIntakeBatch } from "../core/IntakeBatch.ts";
import {
  GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY,
  isProjectScopedIntakeSecretEnvRef,
  isAllowedIntakeSecretEnvRef,
  type ResolveIntakeSecretsInput,
} from "../core/IntakePollerScheduler.ts";
import { PayloadRedactor } from "../redaction/PayloadRedactor.ts";
import { SignatureVerifier, lookupHeaderCaseInsensitive } from "./SignatureVerifier.ts";
import {
  VerifiedDeliveryObservers,
  type VerifiedDeliveryReply,
} from "./VerifiedDeliveryObservers.ts";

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

// Observers run under the payload lock, so one that hangs must not hold other deliveries.
const OBSERVER_TIMEOUT = "5 seconds";

// Observers are code, but only a 200 with string values may leave the entrance.
const isObserverReply = Schema.is(
  Schema.Struct({
    reply: Schema.Struct({
      status: Schema.Literal(200),
      body: Schema.Record(Schema.String, Schema.String),
    }),
  }),
);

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
  const observers = yield* Effect.serviceOption(VerifiedDeliveryObservers);

  const installationId = options.installationId?.trim() || "inst-local";
  const resolveSecrets = options.resolveSecrets ?? defaultResolveSecrets;

  const resolvePluginHost = () =>
    Effect.serviceOption(PluginHostPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedPluginHost)),
    );

  // Serialize receipt checks and writes for the same payload within this handler.
  const locks = Array.from({ length: 32 }, () => Semaphore.makeUnsafe(1));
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

    const pluginHostOpt = yield* resolvePluginHost();
    const readBinding = Option.isSome(pluginHostOpt)
      ? pluginHostOpt.value.getBinding(input.projectId, pluginName).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.undefined;
    const binding = yield* readBinding;
    const bindingUnavailable = {
      _tag: "Error",
      status: 403,
      code: "binding_unavailable",
      message: "Webhook binding unavailable.",
    } as const;
    if (Option.isSome(pluginHostOpt) && !binding) return bindingUnavailable;
    const pluginConfig = binding?.config ?? {};
    const secretBindings = binding?.secretBindings ?? {};
    const isDisabledInHost = binding?.enabled === false;

    // S2-14: When using default env secret resolution, reject bindings referencing env vars outside FACTORY_INTAKE_*.
    if (options.resolveSecrets === undefined) {
      for (const envRef of Object.values(secretBindings)) {
        if (
          !isAllowedIntakeSecretEnvRef(envRef) ||
          (pluginConfig[GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY] !== true &&
            !isProjectScopedIntakeSecretEnvRef(input.projectId, envRef))
        ) {
          return {
            _tag: "Error",
            status: 403,
            code: "disallowed_secret_ref",
            message: "Webhook secret reference is outside the approved scope.",
          };
        }
      }
    }

    const scheme = adapter.signatureScheme;
    const signingKey = scheme.kind === "none" ? undefined : scheme.secretName;
    const signingRef = signingKey && secretBindings[signingKey];
    const secrets = yield* resolveSecrets({
      projectId: input.projectId,
      pluginName,
      secretBindings: signingKey && signingRef ? { [signingKey]: signingRef } : {},
      declaredSecretNames: signingKey ? [signingKey] : [],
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

    const testHeaders = Object.entries(input.headers).filter(
      ([key]) => key.toLowerCase() === "x-factory-intake-test",
    );
    const testing = testHeaders.length > 0;
    if (
      testing &&
      (testHeaders.length !== 1 || testHeaders[0]?.[1]?.trim() !== "1" || !isDisabledInHost)
    ) {
      return {
        _tag: "Error",
        status: 400,
        code: "invalid_test",
        message: "Pause intake and set X-Factory-Intake-Test to 1.",
      };
    }
    if (isDisabledInHost && !testing) {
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

    // Delivery headers are unsigned and can change on retry. Bind replay identity to verified bytes.
    const payloadSha256 = sha256BytesHex(input.rawBody);
    const deliveryId = `sha256:${payloadSha256}`;
    const lock = locks[Number.parseInt(payloadSha256.slice(0, 2), 16) % locks.length]!;
    return yield* lock.withPermits(1)(
      Effect.gen(function* (): Effect.fn.Return<C2WebhookHttpResult> {
        if (!testing && store.findWebhookReceiptByDeliveryId !== undefined) {
          // Older receipts used a transport ID. Trust a match only when the signed bytes agree.
          const legacyId = [
            "x-webhook-delivery-id",
            "x-github-delivery",
            "request-id",
            "x-request-id",
          ]
            .map((name) => lookupHeaderCaseInsensitive(input.headers, name))
            .find(Boolean);
          for (const id of legacyId && legacyId.length <= 256
            ? [deliveryId, legacyId]
            : [deliveryId]) {
            const receipt = yield* store
              .findWebhookReceiptByDeliveryId(input.projectId, pluginName, id)
              .pipe(Effect.orElseSucceed(() => null));
            if (receipt === null)
              return {
                _tag: "Error",
                status: 503,
                code: "receipt_unavailable",
                message: "Could not check previous deliveries. Retry later.",
              };
            if (
              Option.isNone(receipt) ||
              !receipt.value.verified ||
              receipt.value.payloadSha256 !== payloadSha256
            )
              continue;
            return {
              _tag: "Json",
              status: 202,
              body: {
                accepted: true,
                replayedDelivery: true,
                createdCount: 0,
                deduplicatedCount: receipt.value.workItemIds.length,
                workItemIds: [...receipt.value.workItemIds],
              },
            };
          }
        }

        const parsedEvents = yield* Effect.tryPromise({
          try: () => Promise.resolve(adapter.parseWebhook!(webhookRequest)),
          catch: () => null,
        }).pipe(
          Effect.orElseSucceed(() => null),
          Effect.timeoutOption("15 seconds"),
        );
        if (Option.isNone(parsedEvents)) {
          return {
            _tag: "Error",
            status: 503,
            code: "parser_timeout",
            message: "Could not parse the signed webhook payload.",
          };
        }
        const batchItems =
          parsedEvents.value === null
            ? null
            : prepareIntakeBatch(
                parsedEvents.value,
                input.projectId,
                installationId,
                redactor,
                options,
              );
        if (!batchItems) {
          return {
            _tag: "Error",
            status: 400,
            code: "invalid_webhook_payload",
            message: "Could not parse the signed webhook payload.",
          };
        }

        if (testing) {
          return {
            _tag: "Json",
            status: 200,
            body: { test: true, verified: true, matchedCount: batchItems.length, createdCount: 0 },
          };
        }

        if (binding && !Equal.equals(binding, yield* readBinding)) return bindingUnavailable;
        // Observers run before the receipt is written, so a refused delivery is redelivered whole.
        let reply: VerifiedDeliveryReply | undefined;
        for (const observer of Option.isSome(observers) ? observers.value.observers : []) {
          const outcome = yield* observer
            .observe({
              projectId: input.projectId,
              pluginName,
              rawBody: input.rawBody,
              payloadSha256,
              receivedAtMs: input.receivedAtMs,
              events: parsedEvents.value ?? [],
              config: pluginConfig,
            })
            .pipe(Effect.timeoutOption(OBSERVER_TIMEOUT), Effect.exit);
          const reason = Exit.isFailure(outcome)
            ? Cause.pretty(outcome.cause)
            : Option.isNone(outcome.value)
              ? `No answer within ${OBSERVER_TIMEOUT}.`
              : null;
          if (reason !== null) {
            yield* Effect.logWarning("A delivery observer refused a webhook delivery", {
              observer: observer.name,
              projectId: input.projectId,
              pluginName,
              reason,
            });
            return {
              _tag: "Error",
              status: 503,
              code: "observer_unavailable",
              message: "Could not record the delivery. Retry later.",
            };
          }
          if (reply === undefined && Exit.isSuccess(outcome) && Option.isSome(outcome.value)) {
            const answer = outcome.value.value;
            if (isObserverReply(answer)) reply = answer.reply;
          }
        }
        const ingested = yield* store
          .ingestBatchAtomic({
            projectId: input.projectId,
            pluginName,
            items: batchItems,
            webhookReceipt: { deliveryId, payloadSha256 },
            advanceCursor: false,
            nowMs: input.receivedAtMs,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (ingested === null) {
          return {
            _tag: "Error",
            status: 503,
            code: "store_error",
            message: "Could not store the delivery.",
          };
        }

        if (reply !== undefined)
          return { _tag: "Json", status: reply.status, body: { ...reply.body } };
        return {
          _tag: "Json",
          status: 202,
          body: {
            accepted: true,
            createdCount: ingested.createdCount,
            deduplicatedCount: ingested.deduplicatedCount,
            workItemIds: ingested.workItems.map((item) => item.workItemId),
          },
        };
      }),
    );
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
