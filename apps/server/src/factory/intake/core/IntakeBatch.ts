import { TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import type { IntakeNormalizedEvent } from "@t3tools/factory-intake-sdk";

import type { IntakeBatchItemInput } from "./IntakeStorePort.ts";
import type { PayloadRedactor } from "../redaction/PayloadRedactor.ts";

export function prepareIntakeBatch(
  events: readonly IntakeNormalizedEvent[],
  projectId: ProjectId,
  installationId: string,
  redactor: PayloadRedactor["Service"],
  options: { readonly defaultWorkflowName?: string; readonly defaultWorkflowVersion?: number },
): IntakeBatchItemInput[] | null {
  try {
    return events.map((event) => {
      const redacted = redactor.redactEvent(event);
      const idempotencyKey = formatIntakeIdempotencyKey({
        installationId: TrimmedNonEmptyString.make(installationId),
        projectId,
        source: TrimmedNonEmptyString.make(event.source),
        incidentKey: TrimmedNonEmptyString.make(event.incidentKey),
        occurrenceKey: TrimmedNonEmptyString.make(event.occurrenceKey),
        trigger: event.trigger,
      });
      return {
        projectId,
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
  } catch {
    // Adapter values can fail schema checks or URL encoding. Never echo the raw event.
    return null;
  }
}
