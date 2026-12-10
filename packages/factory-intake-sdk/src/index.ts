/** Zero-internal-dependency SDK for C2 intake plugins (`C2-1`). */

export type IntakeSdkTriggerKind = "first_seen" | "reopened" | "manual";

export type IntakeSdkSeverity = "critical" | "high" | "medium" | "low" | "info";

export type IntakeSdkJsonValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<IntakeSdkJsonValue>
  | { readonly [key: string]: IntakeSdkJsonValue };

/** Structurally compatible with `@t3tools/contracts` `PluginManifest` for `kind: "intake"`. */
export interface IntakeSdkPluginManifest {
  readonly name: string;
  readonly version: string;
  readonly kind: "intake";
  readonly capabilities: ReadonlyArray<string>;
  readonly secretNames: ReadonlyArray<string>;
  readonly configSchema: Readonly<Record<string, IntakeSdkJsonValue>>;
}

/**
 * Vendor-sovereign key derivation documentation (`C2-1`, `C2-4`, `C2-5`).
 * Core assumes no shared recurrence field across vendors; each plugin documents how it derives
 * `incidentKey`, `occurrenceKey`, and `trigger` from its vendor's payload.
 */
export interface IntakeKeyDerivationDoc {
  readonly incidentKeyField: string;
  readonly incidentKeyRule: string;
  readonly occurrenceKeyRule: string;
  readonly triggerRules: Readonly<Record<IntakeSdkTriggerKind, string>>;
  readonly outOfOrderNotes?: string;
}

/** Declared webhook authentication mechanism verified on raw request bytes before JSON parsing. */
export type IntakeSignatureScheme =
  | {
      readonly kind: "hmac_sha256_header";
      readonly headerName: string;
      readonly secretName: string;
      readonly prefix?: string;
      readonly encoding?: "hex" | "base64";
      readonly timestampHeaderName?: string;
      readonly maxAgeSeconds?: number;
    }
  | {
      readonly kind: "custom_verifier";
      readonly secretName: string;
      readonly description: string;
    }
  | {
      readonly kind: "none";
      readonly reason: string;
    };

export interface IntakeRateLimitHint {
  readonly retryAfterMs: number;
  readonly remaining?: number;
}

/** Normalized vendor event prior to core payload redaction and transactional outbox persistence. */
export interface IntakeNormalizedEvent {
  readonly source: string;
  readonly incidentKey: string;
  readonly occurrenceKey: string;
  readonly trigger: IntakeSdkTriggerKind;
  readonly summary: string;
  readonly sourceRecordUrl: string | null;
  readonly severity: IntakeSdkSeverity;
  readonly observedAtMs: number;
  readonly firstSeenAtMs?: number;
  readonly vendorEventId: string | null;
  readonly rawPayload: Readonly<Record<string, unknown>>;
}

export interface IntakePollContext {
  readonly projectId: string;
  readonly installationId: string;
  readonly cursorToken: string | null;
  readonly maxItems: number;
  readonly config: Readonly<Record<string, unknown>>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly nowMs: number;
  readonly fetch?: typeof globalThis.fetch;
}

export interface IntakePollPage {
  readonly events: ReadonlyArray<IntakeNormalizedEvent>;
  readonly nextCursorToken: string | null;
  readonly hasMore: boolean;
  readonly rateLimit?: IntakeRateLimitHint;
}

/**
 * Raw webhook delivery passed straight from the HTTP layer to signature verification before
 * any JSON parsing or database writes (`C2-6`).
 */
export interface IntakeWebhookRequest {
  readonly projectId: string;
  readonly installationId: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly rawBody: Uint8Array;
  readonly receivedAtMs: number;
  readonly config: Readonly<Record<string, unknown>>;
  readonly secrets: Readonly<Record<string, string>>;
}

export type IntakeWebhookVerifyResult =
  | { readonly verified: true }
  | { readonly verified: false; readonly status: 401 | 403; readonly reason: string };

export interface IntakePluginDefinition {
  readonly manifest: IntakeSdkPluginManifest;
  readonly keyDerivation: IntakeKeyDerivationDoc;
  readonly signatureScheme: IntakeSignatureScheme;
  readonly poll?: (context: IntakePollContext) => Promise<IntakePollPage> | IntakePollPage;
  readonly verifyWebhook?: (
    request: IntakeWebhookRequest,
  ) => Promise<IntakeWebhookVerifyResult> | IntakeWebhookVerifyResult;
  readonly parseWebhook?: (
    request: IntakeWebhookRequest,
  ) => Promise<ReadonlyArray<IntakeNormalizedEvent>> | ReadonlyArray<IntakeNormalizedEvent>;
}

export interface IntakeConformanceIssue {
  readonly code: string;
  readonly message: string;
}

export interface IntakeConformanceResult {
  readonly passed: boolean;
  readonly issues: ReadonlyArray<IntakeConformanceIssue>;
}

/**
 * Declares an intake plugin conforming to `@t3tools/factory-intake-sdk`.
 * Returns a shallowly frozen plugin definition so registrations stay immutable.
 */
export const defineIntakePlugin = <T extends IntakePluginDefinition>(definition: T): Readonly<T> =>
  Object.freeze({
    ...definition,
    manifest: Object.freeze({
      ...definition.manifest,
      capabilities: Object.freeze([...definition.manifest.capabilities]),
      secretNames: Object.freeze([...definition.manifest.secretNames]),
    }),
    keyDerivation: Object.freeze({
      ...definition.keyDerivation,
      triggerRules: Object.freeze({ ...definition.keyDerivation.triggerRules }),
    }),
    signatureScheme: Object.freeze({ ...definition.signatureScheme }),
  });

const isBlank = (value: string | undefined): boolean =>
  typeof value !== "string" || value.trim().length === 0;

/**
 * Runs deterministic static conformance checks against an `IntakePluginDefinition`.
 * Ensures manifest completeness, vendor key-derivation documentation, and mandatory webhook
 * signature enforcement when `parseWebhook` is declared.
 */
export const runIntakeConformanceChecks = (
  plugin: IntakePluginDefinition,
): IntakeConformanceResult => {
  const issues: Array<IntakeConformanceIssue> = [];

  if (plugin.manifest.kind !== "intake") {
    issues.push({
      code: "invalid_manifest_kind",
      message: `Intake plugin manifest.kind must be "intake".`,
    });
  }
  if (isBlank(plugin.manifest.name)) {
    issues.push({
      code: "missing_manifest_name",
      message: "Intake plugin manifest.name must be a non-empty string.",
    });
  }
  if (isBlank(plugin.manifest.version)) {
    issues.push({
      code: "missing_manifest_version",
      message: "Intake plugin manifest.version must be a non-empty string.",
    });
  }
  if (plugin.manifest.secretNames.some((name) => isBlank(name))) {
    issues.push({
      code: "invalid_secret_name",
      message: "Every declared manifest.secretNames entry must be non-empty.",
    });
  }

  if (isBlank(plugin.keyDerivation.incidentKeyField)) {
    issues.push({
      code: "missing_incident_key_field",
      message: "keyDerivation.incidentKeyField must document the vendor incident identifier field.",
    });
  }
  if (isBlank(plugin.keyDerivation.incidentKeyRule)) {
    issues.push({
      code: "missing_incident_key_rule",
      message: "keyDerivation.incidentKeyRule must explain how incidentKey is derived.",
    });
  }
  if (isBlank(plugin.keyDerivation.occurrenceKeyRule)) {
    issues.push({
      code: "missing_occurrence_key_rule",
      message: "keyDerivation.occurrenceKeyRule must explain how occurrenceKey is derived.",
    });
  }
  for (const trigger of ["first_seen", "reopened", "manual"] as const) {
    if (isBlank(plugin.keyDerivation.triggerRules[trigger])) {
      issues.push({
        code: `missing_trigger_rule_${trigger}`,
        message: `keyDerivation.triggerRules.${trigger} must be documented.`,
      });
    }
  }

  const hasPoll = typeof plugin.poll === "function";
  const hasWebhook = typeof plugin.parseWebhook === "function";
  if (!hasPoll && !hasWebhook) {
    issues.push({
      code: "missing_ingestion_handler",
      message: "Intake plugin must implement at least one of poll() or parseWebhook().",
    });
  }

  if (hasWebhook) {
    if (plugin.signatureScheme.kind === "none") {
      issues.push({
        code: "unsigned_webhook_forbidden",
        message:
          "Webhook-capable intake plugins must declare an hmac_sha256_header or custom_verifier signatureScheme.",
      });
    } else if (plugin.signatureScheme.kind === "hmac_sha256_header") {
      if (isBlank(plugin.signatureScheme.headerName)) {
        issues.push({
          code: "missing_signature_header",
          message: "hmac_sha256_header signatureScheme requires a non-empty headerName.",
        });
      }
      if (isBlank(plugin.signatureScheme.secretName)) {
        issues.push({
          code: "missing_signature_secret",
          message: "hmac_sha256_header signatureScheme requires a non-empty secretName.",
        });
      } else if (!plugin.manifest.secretNames.includes(plugin.signatureScheme.secretName)) {
        issues.push({
          code: "undeclared_signature_secret",
          message: `signatureScheme.secretName "${plugin.signatureScheme.secretName}" must appear in manifest.secretNames.`,
        });
      }
    } else if (plugin.signatureScheme.kind === "custom_verifier") {
      if (typeof plugin.verifyWebhook !== "function") {
        issues.push({
          code: "missing_custom_verifier",
          message: "custom_verifier signatureScheme requires a verifyWebhook() implementation.",
        });
      }
      if (isBlank(plugin.signatureScheme.secretName)) {
        issues.push({
          code: "missing_signature_secret",
          message: "custom_verifier signatureScheme requires a non-empty secretName.",
        });
      } else if (!plugin.manifest.secretNames.includes(plugin.signatureScheme.secretName)) {
        issues.push({
          code: "undeclared_signature_secret",
          message: `signatureScheme.secretName "${plugin.signatureScheme.secretName}" must appear in manifest.secretNames.`,
        });
      }
    }
  }

  return {
    passed: issues.length === 0,
    issues,
  };
};
