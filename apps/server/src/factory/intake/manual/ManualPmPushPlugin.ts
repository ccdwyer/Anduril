import {
  FactoryIntakeError,
  ManualPmPushInput,
  TrimmedNonEmptyString,
  formatIntakeIdempotencyKey,
  type FactoryIntakeSubmitManualPushResult,
} from "@t3tools/contracts";
import { defineIntakePlugin, type IntakeNormalizedEvent } from "@t3tools/factory-intake-sdk";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { IntakeStorePort } from "../../c2/ports/IntakeStorePort.ts";
import { PayloadRedactor } from "../redaction/PayloadRedactor.ts";

export const MANUAL_PM_PUSH_PLUGIN_NAME = "factory.intake.manual" as const;
export const MANUAL_PM_PUSH_SOURCE = "manual" as const;
export const MANUAL_PM_PUSH_OCCURRENCE_KEY = "v1" as const;

const decodeManualPmPushInput = Schema.decodeUnknownEffect(ManualPmPushInput);

/**
 * Built-in C2-2 manual PM push intake plugin conforming to `@t3tools/factory-intake-sdk`.
 * Converts authenticated PM submissions into the exact unified `FactoryWorkItem` contract
 * (`source: "manual"`, `incidentKey: clientSubmissionId`, `occurrenceKey: "v1"`, `trigger: "manual"`).
 */
export const manualPmPushPlugin = defineIntakePlugin({
  manifest: {
    name: MANUAL_PM_PUSH_PLUGIN_NAME,
    version: "1.0.0",
    kind: "intake",
    capabilities: ["intake.manual_push"],
    secretNames: [],
    configSchema: {},
  },
  keyDerivation: {
    incidentKeyField: "clientSubmissionId",
    incidentKeyRule:
      "Uses the PM client's stable clientSubmissionId so retried manual submissions deduplicate cleanly.",
    occurrenceKeyRule: 'Fixed literal "v1" for manual PM push submissions.',
    triggerRules: {
      first_seen: "Not emitted by manual PM push.",
      reopened: "Not emitted by manual PM push.",
      manual: "Always emitted for PM manual push submissions.",
    },
  },
  signatureScheme: {
    kind: "none",
    reason:
      "Manual PM push accepts authenticated WS RPC submissions rather than external webhooks.",
  },
  poll: (ctx) => ({
    events: [],
    nextCursorToken: ctx.cursorToken,
    hasMore: false,
  }),
});

/** Normalizes a `ManualPmPushInput` into the SDK `IntakeNormalizedEvent` shape before redaction. */
export const normalizeManualPmPush = (
  input: ManualPmPushInput,
  observedAtMs: number,
): IntakeNormalizedEvent => {
  const platformTag =
    input.targetPlatforms.length > 0 ? `[${input.targetPlatforms.join(", ")}] ` : "";
  const trimmedSummary = input.summary.trim();
  const formattedSummary =
    trimmedSummary.length > 0
      ? `${platformTag}${input.title}: ${trimmedSummary}`
      : `${platformTag}${input.title}`;

  return {
    source: MANUAL_PM_PUSH_SOURCE,
    incidentKey: input.clientSubmissionId,
    occurrenceKey: MANUAL_PM_PUSH_OCCURRENCE_KEY,
    trigger: "manual",
    summary: formattedSummary,
    sourceRecordUrl: null,
    severity: input.severity,
    observedAtMs,
    vendorEventId: input.clientSubmissionId,
    rawPayload: {
      projectId: input.projectId,
      title: input.title,
      summary: input.summary,
      severity: input.severity,
      targetPlatforms: [...input.targetPlatforms],
      clientSubmissionId: input.clientSubmissionId,
    },
  };
};

export interface ManualPmPushOptions {
  readonly installationId?: string;
  readonly defaultWorkflowName?: string;
  readonly defaultWorkflowVersion?: number;
  readonly now?: () => number;
}

/**
 * C2-2 service routing PM manual push submissions through `PayloadRedactor` and
 * `IntakeStorePort.ingestBatchAtomic` using the identical N11 transactional outbox pipeline.
 */
export class ManualPmPushService extends Context.Service<
  ManualPmPushService,
  {
    readonly submit: (
      input: ManualPmPushInput,
      options?: { readonly nowMs?: number },
    ) => Effect.Effect<FactoryIntakeSubmitManualPushResult, FactoryIntakeError>;
  }
>()("t3/factory/intake/manual/ManualPmPushPlugin/ManualPmPushService") {}

const make = Effect.fn("ManualPmPushService.make")(function* (options: ManualPmPushOptions = {}) {
  const store = yield* IntakeStorePort;
  const redactor = yield* PayloadRedactor;
  const installationId = options.installationId?.trim() || "inst-local";

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(Math.trunc(override))
      : options.now !== undefined
        ? Effect.sync(() => Math.trunc(options.now!()))
        : Clock.currentTimeMillis;

  const submit: ManualPmPushService["Service"]["submit"] = Effect.fn("ManualPmPushService.submit")(
    function* (rawInput, submitOptions) {
      const input = yield* decodeManualPmPushInput(rawInput).pipe(
        Effect.mapError(
          (cause) =>
            new FactoryIntakeError({
              reason: "invalid_input",
              message: `Invalid ManualPmPushInput: ${String(cause)}`,
            }),
        ),
      );
      const nowMs = yield* currentTimeMs(submitOptions?.nowMs);
      const normalized = normalizeManualPmPush(input, nowMs);
      const redacted = redactor.redactEvent(normalized);
      const idempotencyKey = formatIntakeIdempotencyKey({
        installationId: TrimmedNonEmptyString.make(installationId),
        projectId: input.projectId,
        source: TrimmedNonEmptyString.make(MANUAL_PM_PUSH_SOURCE),
        incidentKey: input.clientSubmissionId,
        occurrenceKey: TrimmedNonEmptyString.make(MANUAL_PM_PUSH_OCCURRENCE_KEY),
        trigger: "manual",
      });

      const ingested = yield* store
        .ingestBatchAtomic({
          projectId: input.projectId,
          pluginName: MANUAL_PM_PUSH_PLUGIN_NAME,
          items: [
            {
              projectId: input.projectId,
              source: normalized.source,
              incidentKey: normalized.incidentKey,
              occurrenceKey: normalized.occurrenceKey,
              trigger: normalized.trigger,
              idempotencyKey,
              redactedSummary: redacted.redactedSummary,
              sourceRecordUrl: redacted.sourceRecordUrl,
              externalPayloadRef: redacted.externalPayloadRef,
              severity: normalized.severity,
              observedAtMs: normalized.observedAtMs,
              ...(options.defaultWorkflowName === undefined
                ? {}
                : { workflowName: options.defaultWorkflowName }),
              ...(options.defaultWorkflowVersion === undefined
                ? {}
                : { workflowVersion: options.defaultWorkflowVersion }),
              outboxPayload: {
                source: MANUAL_PM_PUSH_SOURCE,
                projectId: input.projectId,
                incidentKey: input.clientSubmissionId,
                occurrenceKey: MANUAL_PM_PUSH_OCCURRENCE_KEY,
                trigger: "manual",
                severity: input.severity,
                targetPlatforms: [...input.targetPlatforms],
                redactedSummary: redacted.redactedSummary,
                externalPayloadRef: redacted.externalPayloadRef,
              },
            },
          ],
          advanceCursor: false,
          nowMs,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new FactoryIntakeError({
                reason: error.reason === "invalid_input" ? "invalid_input" : "store",
                message: error.message,
              }),
          ),
        );

      const workItem = ingested.workItems[0];
      if (workItem === undefined) {
        return yield* new FactoryIntakeError({
          reason: "store",
          message: "Manual PM push ingestion produced no work item.",
        });
      }

      return {
        workItem,
        deduplicated: ingested.deduplicatedCount > 0,
      } satisfies FactoryIntakeSubmitManualPushResult;
    },
  );

  return ManualPmPushService.of({
    submit,
  });
});

export const layerWith = (
  options?: ManualPmPushOptions,
): Layer.Layer<ManualPmPushService, never, IntakeStorePort | PayloadRedactor> =>
  Layer.effect(ManualPmPushService, make(options));

export const layer: Layer.Layer<ManualPmPushService, never, IntakeStorePort | PayloadRedactor> =
  layerWith();
