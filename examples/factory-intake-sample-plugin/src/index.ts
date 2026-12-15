import {
  defineIntakePlugin,
  type IntakeNormalizedEvent,
  type IntakePluginDefinition,
  type IntakePollContext,
  type IntakePollPage,
  type IntakeSdkSeverity,
  type IntakeWebhookRequest,
} from "@t3tools/factory-intake-sdk";

export const SAMPLE_PAGER_PLUGIN_NAME = "factory.intake.sample-pager";
export const SAMPLE_PAGER_SOURCE_NAME = "sample-pager";
const DEFAULT_API_BASE_URL = "https://pager.example.test/v1";

export interface SamplePagerAlert {
  readonly id: string;
  readonly title: string;
  readonly severity: "critical" | "high" | "medium" | "low" | "info";
  readonly status: "triggered" | "reopened" | "resolved";
  readonly url: string | null;
  readonly triggeredAt: string;
  readonly reopenedAt?: string | null;
  readonly updatedAt: string;
}

export interface SamplePagerPollResponse {
  readonly alerts: ReadonlyArray<SamplePagerAlert>;
  readonly nextCursor: string | null;
}

export interface SamplePagerPluginOptions {
  readonly apiBaseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
}

const normalizeIso = (
  value: string,
  fallbackMs: number,
): { readonly iso: string; readonly ms: number } => {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    // oxlint-disable-next-line effecttsgo/global-date -- this plugin may import only @t3tools/factory-intake-sdk, so Effect's DateTime is unavailable
    return { iso: new Date(fallbackMs).toISOString(), ms: fallbackMs };
  }
  // oxlint-disable-next-line effecttsgo/global-date -- this plugin may import only @t3tools/factory-intake-sdk, so Effect's DateTime is unavailable
  return { iso: new Date(parsed).toISOString(), ms: parsed };
};

const toSeverity = (raw: string): IntakeSdkSeverity => {
  switch (raw.toLowerCase()) {
    case "critical":
    case "high":
    case "medium":
    case "low":
    case "info":
      return raw.toLowerCase() as IntakeSdkSeverity;
    default:
      return "medium";
  }
};

const normalizeAlert = (
  alert: SamplePagerAlert,
  fallbackNowMs: number,
  vendorEventId: string | null,
): IntakeNormalizedEvent | null => {
  if (alert.status === "resolved") {
    return null;
  }
  const firstSeen = normalizeIso(alert.triggeredAt, fallbackNowMs);
  const updated = normalizeIso(alert.updatedAt, firstSeen.ms);
  const hasReopen =
    alert.status === "reopened" ||
    (typeof alert.reopenedAt === "string" && alert.reopenedAt.trim().length > 0);

  if (hasReopen) {
    const reopenTs = normalizeIso(alert.reopenedAt ?? alert.updatedAt, updated.ms);
    return {
      source: SAMPLE_PAGER_SOURCE_NAME,
      incidentKey: alert.id.trim(),
      occurrenceKey: `reopen:${reopenTs.iso}`,
      trigger: "reopened",
      summary: alert.title.slice(0, 2_048),
      sourceRecordUrl: alert.url,
      severity: toSeverity(alert.severity),
      observedAtMs: Math.max(reopenTs.ms, updated.ms),
      firstSeenAtMs: firstSeen.ms,
      vendorEventId,
      rawPayload: {
        id: alert.id,
        status: alert.status,
        triggeredAt: alert.triggeredAt,
        reopenedAt: alert.reopenedAt ?? null,
        updatedAt: alert.updatedAt,
      },
    };
  }

  return {
    source: SAMPLE_PAGER_SOURCE_NAME,
    incidentKey: alert.id.trim(),
    occurrenceKey: `initial:${firstSeen.iso}`,
    trigger: "first_seen",
    summary: alert.title.slice(0, 2_048),
    sourceRecordUrl: alert.url,
    severity: toSeverity(alert.severity),
    observedAtMs: Math.max(firstSeen.ms, updated.ms),
    firstSeenAtMs: firstSeen.ms,
    vendorEventId,
    rawPayload: {
      id: alert.id,
      status: alert.status,
      triggeredAt: alert.triggeredAt,
      updatedAt: alert.updatedAt,
    },
  };
};

/**
 * Standalone external intake plugin built strictly against `@t3tools/factory-intake-sdk`
 * with zero core server or internal contract imports (`C2-1`).
 */
export const createSamplePagerPlugin = (
  options?: SamplePagerPluginOptions,
): IntakePluginDefinition => {
  const defaultApiBaseUrl = options?.apiBaseUrl ?? DEFAULT_API_BASE_URL;
  const defaultFetch = options?.fetch;

  return defineIntakePlugin({
    manifest: {
      name: SAMPLE_PAGER_PLUGIN_NAME,
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll", "intake.webhook"],
      secretNames: ["SAMPLE_PAGER_API_TOKEN", "SAMPLE_PAGER_WEBHOOK_SECRET"],
      configSchema: {
        serviceId: "string",
        apiBaseUrl: "string",
      },
    },
    keyDerivation: {
      incidentKeyField: "alert.id",
      incidentKeyRule: "Stable alert ID emitted by the Sample Pager service.",
      occurrenceKeyRule:
        "Uses 'reopen:<reopenedAtIso>' when status === 'reopened' or reopenedAt is present; otherwise 'initial:<triggeredAtIso>'.",
      triggerRules: {
        first_seen: "Emitted when an alert is initially triggered.",
        reopened: "Emitted when a previously resolved alert reopens.",
        manual: "Not emitted by automated Sample Pager deliveries.",
      },
      outOfOrderNotes:
        "Resolved alert notifications return no events so delayed close notifications never create phantom work items.",
    },
    signatureScheme: {
      kind: "hmac_sha256_header",
      headerName: "x-sample-pager-signature",
      secretName: "SAMPLE_PAGER_WEBHOOK_SECRET",
      prefix: "sha256=",
      encoding: "hex",
    },

    poll: async (context: IntakePollContext): Promise<IntakePollPage> => {
      const token = context.secrets.SAMPLE_PAGER_API_TOKEN;
      if (token === undefined || token.trim().length === 0) {
        throw new Error("Missing SAMPLE_PAGER_API_TOKEN secret.");
      }
      const fetchImpl = context.fetch ?? defaultFetch ?? globalThis.fetch;
      const base =
        typeof context.config.apiBaseUrl === "string" && context.config.apiBaseUrl.trim().length > 0
          ? context.config.apiBaseUrl.trim()
          : defaultApiBaseUrl;
      const serviceId =
        typeof context.config.serviceId === "string" && context.config.serviceId.trim().length > 0
          ? context.config.serviceId.trim()
          : context.projectId;

      const url = new URL(
        `${base.replace(/\/+$/, "")}/services/${encodeURIComponent(serviceId)}/alerts`,
      );
      url.searchParams.set("limit", String(Math.max(1, Math.min(100, context.maxItems))));
      if (context.cursorToken !== null && context.cursorToken.length > 0) {
        url.searchParams.set("cursor", context.cursorToken);
      }

      const response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      });

      if (response.status === 429) {
        const retryHeader = response.headers.get("retry-after");
        const retrySeconds = retryHeader !== null ? Number(retryHeader) : NaN;
        const retryAfterMs =
          Number.isFinite(retrySeconds) && retrySeconds > 0
            ? Math.ceil(retrySeconds * 1_000)
            : 30_000;
        return {
          events: [],
          nextCursorToken: context.cursorToken,
          hasMore: true,
          rateLimit: { retryAfterMs, remaining: 0 },
        };
      }

      if (!response.ok) {
        throw new Error(`Sample Pager API returned HTTP ${response.status}.`);
      }

      const payload = (await response.json()) as SamplePagerPollResponse;
      const events: Array<IntakeNormalizedEvent> = [];
      for (const alert of payload.alerts) {
        const normalized = normalizeAlert(alert, context.nowMs, alert.id);
        if (normalized !== null) {
          events.push(normalized);
        }
      }

      return {
        events,
        nextCursorToken: payload.nextCursor,
        hasMore: payload.nextCursor !== null,
      };
    },

    parseWebhook: (request: IntakeWebhookRequest): ReadonlyArray<IntakeNormalizedEvent> => {
      const payload = JSON.parse(new TextDecoder().decode(request.rawBody)) as {
        readonly deliveryId?: string;
        readonly alert?: SamplePagerAlert;
      };
      if (payload.alert === undefined) return [];
      const normalized = normalizeAlert(
        payload.alert,
        request.receivedAtMs,
        payload.deliveryId ?? payload.alert.id,
      );
      return normalized === null ? [] : [normalized];
    },
  });
};

export const SamplePagerIntakePlugin: IntakePluginDefinition = createSamplePagerPlugin();
