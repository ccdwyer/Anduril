// oxlint-disable-next-line effecttsgo/node-builtin-import -- Constant-time HMAC/SHA-256 verification and digest computation for R20 replay harness.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves direct CLI execution path without hardcoding local filesystem paths.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  IntakeOutboxId,
  WorkItemId,
  formatIntakeIdempotencyKey,
  type FactoryWorkItem,
  type IntakeCursorState,
  type IntakeSeverity,
  type IntakeTriggerKind,
} from "@t3tools/contracts/factoryIntake";
import {
  defineIntakePlugin,
  runIntakeConformanceChecks,
  type IntakeNormalizedEvent,
  type IntakePluginDefinition,
  type IntakeWebhookRequest,
  type IntakeWebhookVerifyResult,
} from "@t3tools/factory-intake-sdk";
import * as DateTime from "effect/DateTime";

export type R20ConnectorId = "bugsnag" | "sentry" | "manual";

export interface R20ConnectorFaultBreakdown {
  readonly doubleDeliveryReplays: number;
  readonly pollWebhookConvergences: number;
  readonly badSignaturesRejected: number;
  readonly crashBeforeCursorCommitRecovered: boolean;
  readonly crashBeforeWorkflowStartRecovered: boolean;
  readonly crashBeforeOutboxAckRecovered: boolean;
}

export interface R20ConnectorResult {
  readonly connector: R20ConnectorId;
  readonly pluginName: string;
  readonly conformancePassed: boolean;
  readonly expectedOccurrences: number;
  readonly actualWorkItems: number;
  readonly actualWorkflowRuns: number;
  readonly duplicateWorkItems: number;
  readonly duplicateWorkflowRuns: number;
  readonly droppedOccurrences: number;
  readonly exactOneToOne: boolean;
  readonly faults: R20ConnectorFaultBreakdown;
  readonly passed: boolean;
}

export interface R20QualificationReport {
  readonly mode: "autonomous_loopback";
  readonly executedAtIso: string;
  readonly installationId: string;
  readonly totalExpectedOccurrences: number;
  readonly totalWorkItems: number;
  readonly totalWorkflowRuns: number;
  readonly totalDuplicateWorkItems: number;
  readonly totalDuplicateWorkflowRuns: number;
  readonly totalDroppedOccurrences: number;
  readonly allOneToOne: boolean;
  readonly passed: boolean;
  readonly connectors: ReadonlyArray<R20ConnectorResult>;
}

export interface R20HarnessOptions {
  readonly installationId?: string;
  readonly executedAtIso?: string;
  readonly baseNowMs?: number;
  readonly plugins?: {
    readonly bugsnag?: IntakePluginDefinition;
    readonly sentry?: IntakePluginDefinition;
    readonly manual?: IntakePluginDefinition;
  };
}

interface OutboxRecord {
  readonly outboxId: IntakeOutboxId;
  readonly workItemId: WorkItemId;
  readonly projectId: ProjectId;
  readonly idempotencyKey: string;
  readonly workflowName: string;
  readonly workflowVersion: number;
  readonly status: "pending" | "claimed" | "dispatched";
  readonly attempts: number;
  readonly dispatchedRunId: FactoryRunId | null;
}

interface WorkflowRunRecord {
  readonly runId: FactoryRunId;
  readonly workflowName: string;
  readonly idempotencyKey: string;
  readonly startedAtMs: number;
}

interface AtomicBatchItem {
  readonly projectId: ProjectId;
  readonly source: string;
  readonly incidentKey: string;
  readonly occurrenceKey: string;
  readonly trigger: IntakeTriggerKind;
  readonly idempotencyKey: string;
  readonly redactedSummary: string;
  readonly sourceRecordUrl: string | null;
  readonly severity: IntakeSeverity;
  readonly observedAtMs: number;
  readonly firstSeenAtMs: number;
  readonly vendorEventId: string | null;
  readonly payloadDigest: string;
}

const DEFAULT_BASE_NOW_MS = 1_765_260_000_000;
const DEFAULT_EXECUTED_AT_ISO = "2026-12-08T22:00:00.000Z";
const DEFAULT_WORKFLOW_NAME = "factory.intake.triage";
const BUGSNAG_SECRET = "bugsnag_r20_whsec_sanitized";
const BUGSNAG_TOKEN = "bugsnag_r20_token_sanitized";
const SENTRY_SECRET = "sentry_r20_client_secret_sanitized";
const SENTRY_TOKEN = "sentry_r20_token_sanitized";

const sha256Hex = (input: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(input).digest("hex");

const hmacHex = (algorithm: "sha256" | "sha1", secret: string, body: Uint8Array): string =>
  NodeCrypto.createHmac(algorithm, secret).update(body).digest("hex");

const constantTimeEqual = (left: string, right: string): boolean => {
  const leftBuf = Buffer.from(left.toLowerCase(), "utf8");
  const rightBuf = Buffer.from(right.toLowerCase(), "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
};

const lookupHeader = (
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined => {
  const needle = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === needle) return v;
  }
  return undefined;
};

const normalizeIso = (
  value: unknown,
  fallbackMs: number,
): { readonly iso: string; readonly ms: number } => {
  if (typeof value === "string" && value.trim().length > 0) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms >= 0) {
      return { iso: DateTime.formatIso(DateTime.makeUnsafe(ms)), ms };
    }
  }
  return { iso: DateTime.formatIso(DateTime.makeUnsafe(fallbackMs)), ms: fallbackMs };
};

/**
 * Fault-injectable transactional intake store + outbox + deduplicating workflow starter modeling
 * Wave 0 `IntakeStorePort` and `WorkflowStarterPort` for R20 crash-restart qualification.
 */
class R20TransactionalHarnessStore {
  private seq = 0;
  readonly workItemsById = new Map<WorkItemId, FactoryWorkItem>();
  readonly workItemByComposite = new Map<string, WorkItemId>();
  readonly workItemByIdempotencyKey = new Map<string, WorkItemId>();
  readonly outboxById = new Map<IntakeOutboxId, OutboxRecord>();
  readonly outboxByIdempotencyKey = new Map<string, IntakeOutboxId>();
  readonly cursors = new Map<string, IntakeCursorState>();
  readonly workflowRunsById = new Map<FactoryRunId, WorkflowRunRecord>();
  readonly workflowRunByKey = new Map<string, FactoryRunId>();

  private compositeKey(
    projectId: ProjectId,
    source: string,
    incidentKey: string,
    occurrenceKey: string,
  ): string {
    return `${projectId}\0${source}\0${incidentKey}\0${occurrenceKey}`;
  }

  private cursorKey(projectId: ProjectId, pluginName: string): string {
    return `${projectId}\0${pluginName}`;
  }

  getCursor(projectId: ProjectId, pluginName: string): IntakeCursorState | null {
    return this.cursors.get(this.cursorKey(projectId, pluginName)) ?? null;
  }

  /**
   * Commits work items + cursor + outbox in a single atomic transaction.
   * When `injectCrashBeforeCommit` is true, stages work and aborts before commit so the store
   * rolls back cleanly to its pre-transaction state.
   */
  ingestBatchAtomic(input: {
    readonly projectId: ProjectId;
    readonly pluginName: string;
    readonly items: ReadonlyArray<AtomicBatchItem>;
    readonly nextCursorToken?: string | null;
    readonly advanceCursor: boolean;
    readonly nowMs: number;
    readonly injectCrashBeforeCommit?: boolean;
  }): {
    readonly createdCount: number;
    readonly deduplicatedCount: number;
    readonly outboxCreatedCount: number;
    readonly cursor: IntakeCursorState;
  } {
    // Snapshot state for atomic rollback if a crash fires between ingest and cursor commit.
    const snapWorkItems = new Map(this.workItemsById);
    const snapComposite = new Map(this.workItemByComposite);
    const snapIdem = new Map(this.workItemByIdempotencyKey);
    const snapOutbox = new Map(this.outboxById);
    const snapOutboxIdem = new Map(this.outboxByIdempotencyKey);
    const snapCursors = new Map(this.cursors);
    const snapSeq = this.seq;

    try {
      let createdCount = 0;
      let deduplicatedCount = 0;
      let outboxCreatedCount = 0;

      for (const item of input.items) {
        const compKey = this.compositeKey(
          item.projectId,
          item.source,
          item.incidentKey,
          item.occurrenceKey,
        );
        const existingId =
          this.workItemByComposite.get(compKey) ??
          this.workItemByIdempotencyKey.get(item.idempotencyKey);

        if (existingId !== undefined) {
          const existing = this.workItemsById.get(existingId)!;
          this.workItemsById.set(existingId, {
            ...existing,
            lastSeenAtMs: Math.max(existing.lastSeenAtMs, item.observedAtMs),
            occurrenceCount: existing.occurrenceCount + 1,
            updatedAtMs: input.nowMs,
          });
          deduplicatedCount += 1;
          continue;
        }

        const workItemId = WorkItemId.make(`wi-r20-${++this.seq}`);
        const created: FactoryWorkItem = {
          workItemId,
          projectId: item.projectId,
          source: TrimmedNonEmptyString.make(item.source),
          incidentKey: TrimmedNonEmptyString.make(item.incidentKey),
          occurrenceKey: TrimmedNonEmptyString.make(item.occurrenceKey),
          trigger: item.trigger,
          idempotencyKey: TrimmedNonEmptyString.make(item.idempotencyKey),
          redactedSummary: item.redactedSummary.slice(0, 2_048),
          sourceRecordUrl:
            item.sourceRecordUrl === null ? null : TrimmedNonEmptyString.make(item.sourceRecordUrl),
          externalPayloadRef: {
            digestSha256: item.payloadDigest,
            redactedFieldCount: 0,
            vendorEventId:
              item.vendorEventId === null ? null : TrimmedNonEmptyString.make(item.vendorEventId),
          },
          severity: item.severity,
          firstSeenAtMs: item.firstSeenAtMs,
          lastSeenAtMs: Math.max(item.firstSeenAtMs, item.observedAtMs),
          occurrenceCount: 1,
          workflowRunId: null,
          requestId: null,
          createdAtMs: input.nowMs,
          updatedAtMs: input.nowMs,
        };

        this.workItemsById.set(workItemId, created);
        this.workItemByComposite.set(compKey, workItemId);
        this.workItemByIdempotencyKey.set(item.idempotencyKey, workItemId);
        createdCount += 1;

        if (!this.outboxByIdempotencyKey.has(item.idempotencyKey)) {
          const outboxId = IntakeOutboxId.make(`outbox-r20-${++this.seq}`);
          this.outboxById.set(outboxId, {
            outboxId,
            workItemId,
            projectId: item.projectId,
            idempotencyKey: item.idempotencyKey,
            workflowName: DEFAULT_WORKFLOW_NAME,
            workflowVersion: 1,
            status: "pending",
            attempts: 0,
            dispatchedRunId: null,
          });
          this.outboxByIdempotencyKey.set(item.idempotencyKey, outboxId);
          outboxCreatedCount += 1;
        }
      }

      if (input.injectCrashBeforeCommit === true) {
        throw new Error("INJECTED_CRASH_BETWEEN_INGEST_AND_CURSOR_COMMIT");
      }

      const cKey = this.cursorKey(input.projectId, input.pluginName);
      const prevCursor = this.cursors.get(cKey);
      const cursor: IntakeCursorState = {
        projectId: input.projectId,
        pluginName: TrimmedNonEmptyString.make(input.pluginName),
        cursorToken: input.advanceCursor
          ? (input.nextCursorToken ?? null)
          : (prevCursor?.cursorToken ?? null),
        lastPolledAtMs: input.advanceCursor ? input.nowMs : (prevCursor?.lastPolledAtMs ?? null),
        rateLimitResetAtMs: prevCursor?.rateLimitResetAtMs ?? null,
        backoffAttempt: prevCursor?.backoffAttempt ?? 0,
        enabled: prevCursor?.enabled ?? true,
      };
      this.cursors.set(cKey, cursor);

      return { createdCount, deduplicatedCount, outboxCreatedCount, cursor };
    } catch (error) {
      // Full atomic rollback restores exact pre-batch state.
      this.workItemsById.clear();
      for (const [k, v] of snapWorkItems) this.workItemsById.set(k, v);
      this.workItemByComposite.clear();
      for (const [k, v] of snapComposite) this.workItemByComposite.set(k, v);
      this.workItemByIdempotencyKey.clear();
      for (const [k, v] of snapIdem) this.workItemByIdempotencyKey.set(k, v);
      this.outboxById.clear();
      for (const [k, v] of snapOutbox) this.outboxById.set(k, v);
      this.outboxByIdempotencyKey.clear();
      for (const [k, v] of snapOutboxIdem) this.outboxByIdempotencyKey.set(k, v);
      this.cursors.clear();
      for (const [k, v] of snapCursors) this.cursors.set(k, v);
      this.seq = snapSeq;
      throw error;
    }
  }

  /**
   * Claims pending or crash-abandoned claimed outbox rows and dispatches them to the deduplicating
   * workflow starter. Supports crash injection before workflow start and after workflow start
   * before outbox ack.
   */
  drainOutbox(options: {
    readonly projectId: ProjectId;
    readonly nowMs: number;
    readonly includeStaleClaimed?: boolean;
    readonly injectCrashBeforeWorkflowStart?: boolean;
    readonly injectCrashBeforeOutboxAck?: boolean;
  }): { readonly startedNewRuns: number; readonly deduplicatedRuns: number } {
    let startedNewRuns = 0;
    let deduplicatedRuns = 0;

    for (const row of this.outboxById.values()) {
      if (row.projectId !== options.projectId) continue;
      const claimable =
        row.status === "pending" ||
        (options.includeStaleClaimed === true && row.status === "claimed");
      if (!claimable) continue;

      const claimed: OutboxRecord = {
        ...row,
        status: "claimed",
        attempts: row.attempts + 1,
      };
      this.outboxById.set(row.outboxId, claimed);

      if (options.injectCrashBeforeWorkflowStart === true) {
        throw new Error("INJECTED_CRASH_BETWEEN_CURSOR_COMMIT_AND_WORKFLOW_START");
      }

      const startResult = this.startWorkflowIdempotent(
        claimed.workflowName,
        claimed.idempotencyKey,
        options.nowMs,
      );
      if (startResult.deduplicated) {
        deduplicatedRuns += 1;
      } else {
        startedNewRuns += 1;
      }

      if (options.injectCrashBeforeOutboxAck === true) {
        throw new Error("INJECTED_CRASH_AFTER_WORKFLOW_START_BEFORE_OUTBOX_ACK");
      }

      this.outboxById.set(claimed.outboxId, {
        ...claimed,
        status: "dispatched",
        dispatchedRunId: startResult.runId,
      });

      const workItem = this.workItemsById.get(claimed.workItemId);
      if (workItem !== undefined) {
        this.workItemsById.set(workItem.workItemId, {
          ...workItem,
          workflowRunId: startResult.runId,
          updatedAtMs: options.nowMs,
        });
      }
    }

    return { startedNewRuns, deduplicatedRuns };
  }

  private startWorkflowIdempotent(
    workflowName: string,
    idempotencyKey: string,
    nowMs: number,
  ): { readonly runId: FactoryRunId; readonly deduplicated: boolean } {
    const dedupKey = `${workflowName}\0${idempotencyKey}`;
    const existing = this.workflowRunByKey.get(dedupKey);
    if (existing !== undefined) {
      return { runId: existing, deduplicated: true };
    }
    const runId = FactoryRunId.make(`run-r20-${++this.seq}`);
    this.workflowRunsById.set(runId, {
      runId,
      workflowName,
      idempotencyKey,
      startedAtMs: nowMs,
    });
    this.workflowRunByKey.set(dedupKey, runId);
    return { runId, deduplicated: false };
  }

  listProjectWorkItems(projectId: ProjectId): ReadonlyArray<FactoryWorkItem> {
    return [...this.workItemsById.values()].filter((w) => w.projectId === projectId);
  }

  listProjectWorkflowRuns(projectId: ProjectId): ReadonlyArray<WorkflowRunRecord> {
    const projectKeys = new Set(
      this.listProjectWorkItems(projectId).map((item) => item.idempotencyKey as string),
    );
    return [...this.workflowRunsById.values()].filter((run) => projectKeys.has(run.idempotencyKey));
  }
}

const verifyWebhook = async (
  plugin: IntakePluginDefinition,
  request: IntakeWebhookRequest,
): Promise<IntakeWebhookVerifyResult> => {
  const scheme = plugin.signatureScheme;
  if (scheme.kind === "none") {
    return { verified: false, status: 403, reason: "unsigned_webhook_forbidden" };
  }
  if (scheme.kind === "custom_verifier") {
    if (plugin.verifyWebhook === undefined) {
      return { verified: false, status: 403, reason: "missing_custom_verifier" };
    }
    return await plugin.verifyWebhook(request);
  }
  const secret = request.secrets[scheme.secretName];
  if (secret === undefined || secret.trim().length === 0) {
    return { verified: false, status: 403, reason: "missing_webhook_secret" };
  }
  const header = lookupHeader(request.headers, scheme.headerName);
  if (header === undefined || header.trim().length === 0) {
    return { verified: false, status: 401, reason: "missing_signature" };
  }
  const expected = `${scheme.prefix ?? ""}${hmacHex("sha256", secret, request.rawBody)}`;
  return constantTimeEqual(header.trim(), expected)
    ? { verified: true }
    : { verified: false, status: 403, reason: "invalid_signature" };
};

const toAtomicBatchItems = (
  events: ReadonlyArray<IntakeNormalizedEvent>,
  projectId: ProjectId,
  installationId: string,
): ReadonlyArray<AtomicBatchItem> =>
  events.map((event) => ({
    projectId,
    source: event.source,
    incidentKey: event.incidentKey,
    occurrenceKey: event.occurrenceKey,
    trigger: event.trigger,
    idempotencyKey: formatIntakeIdempotencyKey({
      installationId: TrimmedNonEmptyString.make(installationId),
      projectId,
      source: TrimmedNonEmptyString.make(event.source),
      incidentKey: TrimmedNonEmptyString.make(event.incidentKey),
      occurrenceKey: TrimmedNonEmptyString.make(event.occurrenceKey),
      trigger: event.trigger,
    }),
    redactedSummary: event.summary,
    sourceRecordUrl: event.sourceRecordUrl,
    severity: event.severity,
    observedAtMs: event.observedAtMs,
    firstSeenAtMs: event.firstSeenAtMs ?? event.observedAtMs,
    vendorEventId: event.vendorEventId,
    payloadDigest: sha256Hex(JSON.stringify(event.rawPayload)),
  }));

/** Protocol-faithful Bugsnag SDK adapter for standalone `@t3tools/scripts` R20 execution. */
const createDefaultR20BugsnagPlugin = (): IntakePluginDefinition =>
  defineIntakePlugin({
    manifest: {
      name: "factory.intake.bugsnag",
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll", "intake.webhook"],
      secretNames: ["BUGSNAG_AUTH_TOKEN", "BUGSNAG_WEBHOOK_SECRET"],
      configSchema: { bugsnagProjectId: "string" },
    },
    keyDerivation: {
      incidentKeyField: "error.id",
      incidentKeyRule: "Stable Bugsnag Error ID (error.id).",
      occurrenceKeyRule:
        "reopen:<reopened_at_iso> when reopened_at is set, else initial:<first_seen_iso>.",
      triggerRules: {
        first_seen: "Initial Bugsnag error occurrence.",
        reopened: "Reopened Bugsnag error occurrence.",
        manual: "Not emitted by Bugsnag.",
      },
    },
    signatureScheme: {
      kind: "custom_verifier",
      secretName: "BUGSNAG_WEBHOOK_SECRET",
      description: "Bugsnag-Integrity sha256=<hex> or sha1=<hex> HMAC over raw bytes.",
    },
    poll: async (ctx) => {
      const fetchImpl = ctx.fetch ?? globalThis.fetch;
      const url = `https://bugsnag.r20.test/projects/${ctx.projectId}/errors?cursor=${encodeURIComponent(ctx.cursorToken ?? "start")}`;
      const res = await fetchImpl(url, {
        headers: { Authorization: `token ${ctx.secrets.BUGSNAG_AUTH_TOKEN ?? ""}` },
      });
      const rows = (await res.json()) as ReadonlyArray<Record<string, unknown>>;
      const events: Array<IntakeNormalizedEvent> = [];
      for (const row of rows) {
        if (row.status === "fixed" || row.status === "resolved") continue;
        const firstSeen = normalizeIso(row.first_seen, ctx.nowMs);
        const lastSeen = normalizeIso(row.last_seen ?? row.updated_at, firstSeen.ms);
        const hasReopen = typeof row.reopened_at === "string" && row.reopened_at.trim().length > 0;
        const reopenTs = hasReopen ? normalizeIso(row.reopened_at, lastSeen.ms) : null;
        events.push({
          source: "bugsnag",
          incidentKey: String(row.id),
          occurrenceKey: reopenTs !== null ? `reopen:${reopenTs.iso}` : `initial:${firstSeen.iso}`,
          trigger: reopenTs !== null ? "reopened" : "first_seen",
          summary: String(row.message ?? row.id),
          sourceRecordUrl: typeof row.html_url === "string" ? row.html_url : null,
          severity: "high",
          observedAtMs: Math.max(lastSeen.ms, reopenTs?.ms ?? firstSeen.ms),
          firstSeenAtMs: firstSeen.ms,
          vendorEventId: String(row.id),
          rawPayload: row,
        });
      }
      return {
        events,
        nextCursorToken: res.headers.get("x-next-cursor") ?? ctx.cursorToken,
        hasMore: false,
      };
    },
    verifyWebhook: (req) => {
      const secret = req.secrets.BUGSNAG_WEBHOOK_SECRET;
      if (secret === undefined || secret.length === 0) {
        return { verified: false, status: 403, reason: "missing_webhook_secret" };
      }
      const header = lookupHeader(req.headers, "bugsnag-integrity");
      if (header === undefined || header.trim().length === 0) {
        return { verified: false, status: 401, reason: "missing_signature" };
      }
      const match = /^(sha256|sha1)=([0-9a-f]+)$/i.exec(header.trim());
      if (match === null) {
        return { verified: false, status: 403, reason: "invalid_signature_format" };
      }
      const algo = match[1]!.toLowerCase() as "sha256" | "sha1";
      const expected = hmacHex(algo, secret, req.rawBody);
      return constantTimeEqual(match[2]!, expected)
        ? { verified: true }
        : { verified: false, status: 403, reason: "invalid_signature" };
    },
    parseWebhook: (req) => {
      const payload = JSON.parse(new TextDecoder().decode(req.rawBody)) as {
        readonly trigger?: { readonly type?: string };
        readonly error?: Record<string, unknown>;
      };
      const error = payload.error;
      if (error === undefined || error.status === "fixed" || payload.trigger?.type === "fixed") {
        return [];
      }
      const firstSeen = normalizeIso(error.firstSeen ?? error.first_seen, req.receivedAtMs);
      const lastSeen = normalizeIso(error.lastSeen ?? error.last_seen, firstSeen.ms);
      const reopenRaw = error.reopenedAt ?? error.reopened_at;
      const isReopen =
        payload.trigger?.type === "reopened" ||
        (typeof reopenRaw === "string" && reopenRaw.trim().length > 0);
      const reopenTs = isReopen ? normalizeIso(reopenRaw ?? lastSeen.iso, lastSeen.ms) : null;
      return [
        {
          source: "bugsnag",
          incidentKey: String(error.id),
          occurrenceKey: reopenTs !== null ? `reopen:${reopenTs.iso}` : `initial:${firstSeen.iso}`,
          trigger: reopenTs !== null ? "reopened" : "first_seen",
          summary: String(error.message ?? error.id),
          sourceRecordUrl: typeof error.url === "string" ? error.url : null,
          severity: "high",
          observedAtMs: Math.max(lastSeen.ms, reopenTs?.ms ?? firstSeen.ms),
          firstSeenAtMs: firstSeen.ms,
          vendorEventId: String(error.id),
          rawPayload: payload as Record<string, unknown>,
        },
      ];
    },
  });

/** Protocol-faithful Sentry SDK adapter for standalone `@t3tools/scripts` R20 execution. */
const createDefaultR20SentryPlugin = (): IntakePluginDefinition =>
  defineIntakePlugin({
    manifest: {
      name: "factory.intake.sentry",
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll", "intake.webhook"],
      secretNames: ["SENTRY_AUTH_TOKEN", "SENTRY_CLIENT_SECRET"],
      configSchema: { organizationSlug: "string", projectSlug: "string" },
    },
    keyDerivation: {
      incidentKeyField: "issue.id",
      incidentKeyRule: "Stable Sentry Issue ID (String(issue.id)).",
      occurrenceKeyRule:
        "regressed:<regressedAtIso|substatus_epoch> when regressed, else initial:<firstSeenIso>.",
      triggerRules: {
        first_seen: "Initial unresolved Sentry issue.",
        reopened: "Regressed or reopened Sentry issue.",
        manual: "Not emitted by Sentry.",
      },
    },
    signatureScheme: {
      kind: "hmac_sha256_header",
      headerName: "sentry-hook-signature",
      secretName: "SENTRY_CLIENT_SECRET",
      encoding: "hex",
    },
    poll: async (ctx) => {
      const fetchImpl = ctx.fetch ?? globalThis.fetch;
      const url = `https://sentry.r20.test/api/0/projects/acme-demo/${ctx.projectId}/issues/?cursor=${encodeURIComponent(ctx.cursorToken ?? "0:0:0")}`;
      const res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${ctx.secrets.SENTRY_AUTH_TOKEN ?? ""}` },
      });
      const rows = (await res.json()) as ReadonlyArray<Record<string, unknown>>;
      const events: Array<IntakeNormalizedEvent> = [];
      for (const row of rows) {
        if (row.status === "resolved" || row.status === "ignored") continue;
        const firstSeen = normalizeIso(row.firstSeen, ctx.nowMs);
        const lastSeen = normalizeIso(row.lastSeen, firstSeen.ms);
        const regressedRaw = row.regressedAt;
        const isRegressed =
          row.substatus === "regressed" ||
          (typeof regressedRaw === "string" && regressedRaw.trim().length > 0);
        const regressedTs = isRegressed
          ? normalizeIso(regressedRaw ?? lastSeen.iso, lastSeen.ms)
          : null;
        events.push({
          source: "sentry",
          incidentKey: String(row.id),
          occurrenceKey:
            regressedTs !== null ? `regressed:${regressedTs.iso}` : `initial:${firstSeen.iso}`,
          trigger: regressedTs !== null ? "reopened" : "first_seen",
          summary: String(row.title ?? row.id),
          sourceRecordUrl: typeof row.permalink === "string" ? row.permalink : null,
          severity: "high",
          observedAtMs: Math.max(lastSeen.ms, regressedTs?.ms ?? firstSeen.ms),
          firstSeenAtMs: firstSeen.ms,
          vendorEventId: String(row.id),
          rawPayload: row,
        });
      }
      return {
        events,
        nextCursorToken: res.headers.get("x-next-cursor") ?? ctx.cursorToken,
        hasMore: false,
      };
    },
    parseWebhook: (req) => {
      const payload = JSON.parse(new TextDecoder().decode(req.rawBody)) as {
        readonly action?: string;
        readonly data?: { readonly issue?: Record<string, unknown> };
      };
      const issue = payload.data?.issue;
      if (issue === undefined || issue.status === "resolved" || payload.action === "resolved") {
        return [];
      }
      const firstSeen = normalizeIso(issue.firstSeen, req.receivedAtMs);
      const lastSeen = normalizeIso(issue.lastSeen, firstSeen.ms);
      const regressedRaw = issue.regressedAt;
      const isRegressed =
        payload.action === "regressed" ||
        issue.substatus === "regressed" ||
        (typeof regressedRaw === "string" && regressedRaw.trim().length > 0);
      const regressedTs = isRegressed
        ? normalizeIso(regressedRaw ?? lastSeen.iso, lastSeen.ms)
        : null;
      return [
        {
          source: "sentry",
          incidentKey: String(issue.id),
          occurrenceKey:
            regressedTs !== null ? `regressed:${regressedTs.iso}` : `initial:${firstSeen.iso}`,
          trigger: regressedTs !== null ? "reopened" : "first_seen",
          summary: String(issue.title ?? issue.id),
          sourceRecordUrl: typeof issue.permalink === "string" ? issue.permalink : null,
          severity: "high",
          observedAtMs: Math.max(lastSeen.ms, regressedTs?.ms ?? firstSeen.ms),
          firstSeenAtMs: firstSeen.ms,
          vendorEventId: String(issue.id),
          rawPayload: payload as Record<string, unknown>,
        },
      ];
    },
  });

/** Manual PM Push SDK adapter matching C2-2 (`source: "manual"`, `occurrenceKey: "v1"`). */
const createDefaultR20ManualPlugin = (): IntakePluginDefinition =>
  defineIntakePlugin({
    manifest: {
      name: "factory.intake.manual",
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll"],
      secretNames: [],
      configSchema: {},
    },
    keyDerivation: {
      incidentKeyField: "clientSubmissionId",
      incidentKeyRule: "Client-generated idempotent submission identifier.",
      occurrenceKeyRule: "Constant 'v1' per manual PM push submission.",
      triggerRules: {
        first_seen: "Not emitted by manual PM push.",
        reopened: "Not emitted by manual PM push.",
        manual: "Emitted for every PM manual work-item submission.",
      },
    },
    signatureScheme: {
      kind: "none",
      reason: "Authenticated via interactive PM RPC session rather than inbound vendor webhook.",
    },
    poll: (ctx) => {
      const submissions = (ctx.config.submissions ?? []) as ReadonlyArray<{
        readonly clientSubmissionId: string;
        readonly title: string;
        readonly summary: string;
        readonly severity: IntakeSeverity;
      }>;
      return {
        events: submissions.map((sub) => ({
          source: "manual",
          incidentKey: sub.clientSubmissionId,
          occurrenceKey: "v1",
          trigger: "manual" as const,
          summary: `${sub.title}: ${sub.summary}`,
          sourceRecordUrl: null,
          severity: sub.severity,
          observedAtMs: ctx.nowMs,
          firstSeenAtMs: ctx.nowMs,
          vendorEventId: sub.clientSubmissionId,
          rawPayload: sub as unknown as Record<string, unknown>,
        })),
        nextCursorToken: ctx.cursorToken ?? "manual-v1",
        hasMore: false,
      };
    },
  });

const qualifyBugsnagConnector = async (
  plugin: IntakePluginDefinition,
  store: R20TransactionalHarnessStore,
  installationId: string,
  baseNowMs: number,
): Promise<R20ConnectorResult> => {
  const projectId = ProjectId.make("proj-r20-bugsnag");
  const conformance = runIntakeConformanceChecks(plugin);
  const secrets = {
    BUGSNAG_AUTH_TOKEN: BUGSNAG_TOKEN,
    BUGSNAG_WEBHOOK_SECRET: BUGSNAG_SECRET,
  };

  let nowMs = baseNowMs;
  let badSignaturesRejected = 0;
  let doubleDeliveryReplays = 0;
  let pollWebhookConvergences = 0;

  // Scenario A: 2 distinct occurrences (initial + reopened), delivered via poll + signed webhook,
  // then replayed TWICE. Also verifies bad/missing signatures are refused before DB writes.
  const scenarioAPollPayload = [
    {
      id: "bs-r20-100",
      message: "Checkout crash initial",
      status: "open",
      html_url: "https://app.bugsnag.com/demo/web/errors/bs-r20-100",
      first_seen: "2026-12-08T10:00:00Z",
      last_seen: "2026-12-08T10:05:00Z",
      updated_at: "2026-12-08T10:05:00Z",
    },
    {
      id: "bs-r20-100",
      message: "Checkout crash reopened",
      status: "open",
      html_url: "https://app.bugsnag.com/demo/web/errors/bs-r20-100",
      first_seen: "2026-12-08T10:00:00Z",
      reopened_at: "2026-12-08T10:30:00Z",
      last_seen: "2026-12-08T10:31:00Z",
      updated_at: "2026-12-08T10:31:00Z",
    },
  ];
  const scenarioAWebhookBody = new TextEncoder().encode(
    JSON.stringify({
      trigger: { type: "firstException" },
      error: {
        id: "bs-r20-100",
        message: "Checkout crash initial",
        status: "open",
        url: "https://app.bugsnag.com/demo/web/errors/bs-r20-100",
        firstSeen: "2026-12-08T10:00:00.000Z",
        lastSeen: "2026-12-08T10:06:00.000Z",
      },
    }),
  );

  // Reject unsigned and forged webhooks before parsing or store writes.
  const unsignedCheck = await verifyWebhook(plugin, {
    projectId,
    installationId,
    headers: {},
    rawBody: new TextEncoder().encode("<<<not-json>>>"),
    receivedAtMs: nowMs,
    config: {},
    secrets,
  });
  if (!unsignedCheck.verified) badSignaturesRejected += 1;

  const badSigCheck = await verifyWebhook(plugin, {
    projectId,
    installationId,
    headers: { "Bugsnag-Integrity": `sha256=${"0".repeat(64)}` },
    rawBody: scenarioAWebhookBody,
    receivedAtMs: nowMs,
    config: {},
    secrets,
  });
  if (!badSigCheck.verified) badSignaturesRejected += 1;

  for (let pass = 0; pass < 2; pass += 1) {
    nowMs += 1_000;
    const pollPage = await plugin.poll!({
      projectId,
      installationId,
      cursorToken: store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null,
      maxItems: 50,
      config: { bugsnagProjectId: projectId },
      secrets,
      nowMs,
      fetch: async () =>
        new Response(JSON.stringify(scenarioAPollPayload), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-next-cursor": "bugsnag-cur-a",
          },
        }),
    });
    store.ingestBatchAtomic({
      projectId,
      pluginName: plugin.manifest.name,
      items: toAtomicBatchItems(pollPage.events, projectId, installationId),
      nextCursorToken: pollPage.nextCursorToken,
      advanceCursor: true,
      nowMs,
    });

    // Deliver signed webhook (sha256 on pass 0, sha1 on pass 1) and verify poll/webhook convergence.
    const algo = pass === 0 ? "sha256" : "sha1";
    const whReq: IntakeWebhookRequest = {
      projectId,
      installationId,
      headers: {
        "Bugsnag-Integrity": `${algo}=${hmacHex(algo, BUGSNAG_SECRET, scenarioAWebhookBody)}`,
      },
      rawBody: scenarioAWebhookBody,
      receivedAtMs: nowMs + 100,
      config: {},
      secrets,
    };
    const verified = await verifyWebhook(plugin, whReq);
    if (!verified.verified) {
      throw new Error(`Expected valid Bugsnag ${algo} webhook signature to pass.`);
    }
    const whEvents = await plugin.parseWebhook!(whReq);
    const whIngested = store.ingestBatchAtomic({
      projectId,
      pluginName: plugin.manifest.name,
      items: toAtomicBatchItems(whEvents, projectId, installationId),
      advanceCursor: false,
      nowMs: nowMs + 100,
    });
    if (whIngested.deduplicatedCount === whEvents.length && whEvents.length > 0) {
      pollWebhookConvergences += 1;
    }
    store.drainOutbox({ projectId, nowMs: nowMs + 200 });
    doubleDeliveryReplays += 1;
  }

  // Scenario B: Injected crash/abort between ingest and cursor commit -> rollback -> full replay.
  nowMs += 5_000;
  const cursorBeforeCrashB = store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null;
  const countBeforeCrashB = store.listProjectWorkItems(projectId).length;
  const scenarioBPayload = [
    {
      id: "bs-r20-200",
      message: "Crash-before-cursor-commit error",
      status: "open",
      html_url: "https://app.bugsnag.com/demo/web/errors/bs-r20-200",
      first_seen: "2026-12-08T11:00:00Z",
      last_seen: "2026-12-08T11:01:00Z",
      updated_at: "2026-12-08T11:01:00Z",
    },
  ];
  const pollCrashB = async () =>
    await plugin.poll!({
      projectId,
      installationId,
      cursorToken: store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null,
      maxItems: 50,
      config: { bugsnagProjectId: projectId },
      secrets,
      nowMs,
      fetch: async () =>
        new Response(JSON.stringify(scenarioBPayload), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-next-cursor": "bugsnag-cur-b",
          },
        }),
    });

  let crashBThrown = false;
  const pageB1 = await pollCrashB();
  try {
    store.ingestBatchAtomic({
      projectId,
      pluginName: plugin.manifest.name,
      items: toAtomicBatchItems(pageB1.events, projectId, installationId),
      nextCursorToken: pageB1.nextCursorToken,
      advanceCursor: true,
      nowMs,
      injectCrashBeforeCommit: true,
    });
  } catch {
    crashBThrown = true;
  }
  const rolledBackCleanly =
    crashBThrown &&
    store.listProjectWorkItems(projectId).length === countBeforeCrashB &&
    (store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null) === cursorBeforeCrashB;

  // Replay Scenario B after restart -> commits cleanly and drains outbox.
  nowMs += 1_000;
  const pageB2 = await pollCrashB();
  store.ingestBatchAtomic({
    projectId,
    pluginName: plugin.manifest.name,
    items: toAtomicBatchItems(pageB2.events, projectId, installationId),
    nextCursorToken: pageB2.nextCursorToken,
    advanceCursor: true,
    nowMs,
  });
  store.drainOutbox({ projectId, nowMs: nowMs + 100 });

  // Scenario C: Injected crash between cursor/outbox commit and workflow start + crash before outbox ack.
  nowMs += 5_000;
  const scenarioCPayload = [
    {
      id: "bs-r20-300",
      message: "Crash-before-workflow-start error",
      status: "open",
      html_url: "https://app.bugsnag.com/demo/web/errors/bs-r20-300",
      first_seen: "2026-12-08T12:00:00Z",
      last_seen: "2026-12-08T12:01:00Z",
      updated_at: "2026-12-08T12:01:00Z",
    },
  ];
  const pageC = await plugin.poll!({
    projectId,
    installationId,
    cursorToken: store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null,
    maxItems: 50,
    config: { bugsnagProjectId: projectId },
    secrets,
    nowMs,
    fetch: async () =>
      new Response(JSON.stringify(scenarioCPayload), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-next-cursor": "bugsnag-cur-c",
        },
      }),
  });
  store.ingestBatchAtomic({
    projectId,
    pluginName: plugin.manifest.name,
    items: toAtomicBatchItems(pageC.events, projectId, installationId),
    nextCursorToken: pageC.nextCursorToken,
    advanceCursor: true,
    nowMs,
  });

  // Crash 1: between cursor/outbox commit and workflow start.
  let crashBeforeStartThrown = false;
  try {
    store.drainOutbox({
      projectId,
      nowMs: nowMs + 100,
      injectCrashBeforeWorkflowStart: true,
    });
  } catch {
    crashBeforeStartThrown = true;
  }

  // Crash 2: workflow starts, then crash BEFORE outbox ack.
  let crashBeforeAckThrown = false;
  try {
    store.drainOutbox({
      projectId,
      nowMs: nowMs + 200,
      includeStaleClaimed: true,
      injectCrashBeforeOutboxAck: true,
    });
  } catch {
    crashBeforeAckThrown = true;
  }

  // Recovery pass 3: re-claims stale outbox row, deduplicates against started workflow, marks dispatched.
  const recovered = store.drainOutbox({
    projectId,
    nowMs: nowMs + 300,
    includeStaleClaimed: true,
  });

  const expectedOccurrences = 4;
  const actualWorkItems = store.listProjectWorkItems(projectId).length;
  const actualWorkflowRuns = store.listProjectWorkflowRuns(projectId).length;
  const duplicateWorkItems = Math.max(0, actualWorkItems - expectedOccurrences);
  const duplicateWorkflowRuns = Math.max(0, actualWorkflowRuns - expectedOccurrences);
  const droppedOccurrences = Math.max(
    0,
    expectedOccurrences - Math.min(actualWorkItems, actualWorkflowRuns),
  );
  const exactOneToOne =
    actualWorkItems === expectedOccurrences &&
    actualWorkflowRuns === expectedOccurrences &&
    duplicateWorkItems === 0 &&
    duplicateWorkflowRuns === 0 &&
    droppedOccurrences === 0;

  const faults: R20ConnectorFaultBreakdown = {
    doubleDeliveryReplays,
    pollWebhookConvergences,
    badSignaturesRejected,
    crashBeforeCursorCommitRecovered: rolledBackCleanly,
    crashBeforeWorkflowStartRecovered: crashBeforeStartThrown,
    crashBeforeOutboxAckRecovered: crashBeforeAckThrown && recovered.deduplicatedRuns === 1,
  };

  return {
    connector: "bugsnag",
    pluginName: plugin.manifest.name,
    conformancePassed: conformance.passed,
    expectedOccurrences,
    actualWorkItems,
    actualWorkflowRuns,
    duplicateWorkItems,
    duplicateWorkflowRuns,
    droppedOccurrences,
    exactOneToOne,
    faults,
    passed:
      conformance.passed &&
      exactOneToOne &&
      badSignaturesRejected === 2 &&
      faults.crashBeforeCursorCommitRecovered &&
      faults.crashBeforeWorkflowStartRecovered &&
      faults.crashBeforeOutboxAckRecovered,
  };
};

const qualifySentryConnector = async (
  plugin: IntakePluginDefinition,
  store: R20TransactionalHarnessStore,
  installationId: string,
  baseNowMs: number,
): Promise<R20ConnectorResult> => {
  const projectId = ProjectId.make("proj-r20-sentry");
  const conformance = runIntakeConformanceChecks(plugin);
  const secrets = {
    SENTRY_AUTH_TOKEN: SENTRY_TOKEN,
    SENTRY_CLIENT_SECRET: SENTRY_SECRET,
  };

  let nowMs = baseNowMs;
  let badSignaturesRejected = 0;
  let doubleDeliveryReplays = 0;
  let pollWebhookConvergences = 0;

  const scenarioAPollPayload = [
    {
      id: "8800100",
      title: "Sentry checkout crash initial",
      status: "unresolved",
      substatus: "new",
      permalink: "https://sentry.io/organizations/acme-demo/issues/8800100/",
      firstSeen: "2026-12-08T14:00:00Z",
      lastSeen: "2026-12-08T14:05:00Z",
    },
    {
      id: "8800100",
      title: "Sentry checkout crash regressed",
      status: "unresolved",
      substatus: "regressed",
      regressedAt: "2026-12-08T14:30:00Z",
      permalink: "https://sentry.io/organizations/acme-demo/issues/8800100/",
      firstSeen: "2026-12-08T14:00:00Z",
      lastSeen: "2026-12-08T14:31:00Z",
    },
  ];
  const scenarioAWebhookBody = new TextEncoder().encode(
    JSON.stringify({
      action: "created",
      data: {
        issue: {
          id: "8800100",
          title: "Sentry checkout crash initial",
          status: "unresolved",
          substatus: "new",
          permalink: "https://sentry.io/organizations/acme-demo/issues/8800100/",
          firstSeen: "2026-12-08T14:00:00.000Z",
          lastSeen: "2026-12-08T14:06:00.000Z",
        },
      },
    }),
  );

  const unsignedCheck = await verifyWebhook(plugin, {
    projectId,
    installationId,
    headers: {},
    rawBody: new TextEncoder().encode("<<<not-json>>>"),
    receivedAtMs: nowMs,
    config: {},
    secrets,
  });
  if (!unsignedCheck.verified) badSignaturesRejected += 1;

  const badSigCheck = await verifyWebhook(plugin, {
    projectId,
    installationId,
    headers: { "Sentry-Hook-Signature": "f".repeat(64) },
    rawBody: scenarioAWebhookBody,
    receivedAtMs: nowMs,
    config: {},
    secrets,
  });
  if (!badSigCheck.verified) badSignaturesRejected += 1;

  for (let pass = 0; pass < 2; pass += 1) {
    nowMs += 1_000;
    const pollPage = await plugin.poll!({
      projectId,
      installationId,
      cursorToken: store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null,
      maxItems: 50,
      config: { organizationSlug: "acme-demo", projectSlug: projectId },
      secrets,
      nowMs,
      fetch: async () =>
        new Response(JSON.stringify(scenarioAPollPayload), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-next-cursor": "0:2:0",
          },
        }),
    });
    store.ingestBatchAtomic({
      projectId,
      pluginName: plugin.manifest.name,
      items: toAtomicBatchItems(pollPage.events, projectId, installationId),
      nextCursorToken: pollPage.nextCursorToken,
      advanceCursor: true,
      nowMs,
    });

    const whReq: IntakeWebhookRequest = {
      projectId,
      installationId,
      headers: {
        "Sentry-Hook-Signature": hmacHex("sha256", SENTRY_SECRET, scenarioAWebhookBody),
      },
      rawBody: scenarioAWebhookBody,
      receivedAtMs: nowMs + 100,
      config: {},
      secrets,
    };
    const verified = await verifyWebhook(plugin, whReq);
    if (!verified.verified) {
      throw new Error("Expected valid Sentry-Hook-Signature to pass.");
    }
    const whEvents = await plugin.parseWebhook!(whReq);
    const whIngested = store.ingestBatchAtomic({
      projectId,
      pluginName: plugin.manifest.name,
      items: toAtomicBatchItems(whEvents, projectId, installationId),
      advanceCursor: false,
      nowMs: nowMs + 100,
    });
    if (whIngested.deduplicatedCount === whEvents.length && whEvents.length > 0) {
      pollWebhookConvergences += 1;
    }
    store.drainOutbox({ projectId, nowMs: nowMs + 200 });
    doubleDeliveryReplays += 1;
  }

  // Scenario B: Crash between ingest and cursor commit -> atomic rollback -> replay.
  nowMs += 5_000;
  const cursorBeforeCrashB = store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null;
  const countBeforeCrashB = store.listProjectWorkItems(projectId).length;
  const scenarioBPayload = [
    {
      id: "8800200",
      title: "Sentry crash-before-cursor-commit issue",
      status: "unresolved",
      permalink: "https://sentry.io/organizations/acme-demo/issues/8800200/",
      firstSeen: "2026-12-08T15:00:00Z",
      lastSeen: "2026-12-08T15:01:00Z",
    },
  ];
  const pollCrashB = async () =>
    await plugin.poll!({
      projectId,
      installationId,
      cursorToken: store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null,
      maxItems: 50,
      config: { organizationSlug: "acme-demo", projectSlug: projectId },
      secrets,
      nowMs,
      fetch: async () =>
        new Response(JSON.stringify(scenarioBPayload), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-next-cursor": "0:3:0",
          },
        }),
    });

  let crashBThrown = false;
  const pageB1 = await pollCrashB();
  try {
    store.ingestBatchAtomic({
      projectId,
      pluginName: plugin.manifest.name,
      items: toAtomicBatchItems(pageB1.events, projectId, installationId),
      nextCursorToken: pageB1.nextCursorToken,
      advanceCursor: true,
      nowMs,
      injectCrashBeforeCommit: true,
    });
  } catch {
    crashBThrown = true;
  }
  const rolledBackCleanly =
    crashBThrown &&
    store.listProjectWorkItems(projectId).length === countBeforeCrashB &&
    (store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null) === cursorBeforeCrashB;

  nowMs += 1_000;
  const pageB2 = await pollCrashB();
  store.ingestBatchAtomic({
    projectId,
    pluginName: plugin.manifest.name,
    items: toAtomicBatchItems(pageB2.events, projectId, installationId),
    nextCursorToken: pageB2.nextCursorToken,
    advanceCursor: true,
    nowMs,
  });
  store.drainOutbox({ projectId, nowMs: nowMs + 100 });

  // Scenario C: Crash between cursor/outbox commit and workflow start + crash before outbox ack.
  nowMs += 5_000;
  const scenarioCPayload = [
    {
      id: "8800300",
      title: "Sentry crash-before-workflow-start issue",
      status: "unresolved",
      permalink: "https://sentry.io/organizations/acme-demo/issues/8800300/",
      firstSeen: "2026-12-08T16:00:00Z",
      lastSeen: "2026-12-08T16:01:00Z",
    },
  ];
  const pageC = await plugin.poll!({
    projectId,
    installationId,
    cursorToken: store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null,
    maxItems: 50,
    config: { organizationSlug: "acme-demo", projectSlug: projectId },
    secrets,
    nowMs,
    fetch: async () =>
      new Response(JSON.stringify(scenarioCPayload), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-next-cursor": "0:4:0",
        },
      }),
  });
  store.ingestBatchAtomic({
    projectId,
    pluginName: plugin.manifest.name,
    items: toAtomicBatchItems(pageC.events, projectId, installationId),
    nextCursorToken: pageC.nextCursorToken,
    advanceCursor: true,
    nowMs,
  });

  let crashBeforeStartThrown = false;
  try {
    store.drainOutbox({
      projectId,
      nowMs: nowMs + 100,
      injectCrashBeforeWorkflowStart: true,
    });
  } catch {
    crashBeforeStartThrown = true;
  }

  let crashBeforeAckThrown = false;
  try {
    store.drainOutbox({
      projectId,
      nowMs: nowMs + 200,
      includeStaleClaimed: true,
      injectCrashBeforeOutboxAck: true,
    });
  } catch {
    crashBeforeAckThrown = true;
  }

  const recovered = store.drainOutbox({
    projectId,
    nowMs: nowMs + 300,
    includeStaleClaimed: true,
  });

  const expectedOccurrences = 4;
  const actualWorkItems = store.listProjectWorkItems(projectId).length;
  const actualWorkflowRuns = store.listProjectWorkflowRuns(projectId).length;
  const duplicateWorkItems = Math.max(0, actualWorkItems - expectedOccurrences);
  const duplicateWorkflowRuns = Math.max(0, actualWorkflowRuns - expectedOccurrences);
  const droppedOccurrences = Math.max(
    0,
    expectedOccurrences - Math.min(actualWorkItems, actualWorkflowRuns),
  );
  const exactOneToOne =
    actualWorkItems === expectedOccurrences &&
    actualWorkflowRuns === expectedOccurrences &&
    duplicateWorkItems === 0 &&
    duplicateWorkflowRuns === 0 &&
    droppedOccurrences === 0;

  const faults: R20ConnectorFaultBreakdown = {
    doubleDeliveryReplays,
    pollWebhookConvergences,
    badSignaturesRejected,
    crashBeforeCursorCommitRecovered: rolledBackCleanly,
    crashBeforeWorkflowStartRecovered: crashBeforeStartThrown,
    crashBeforeOutboxAckRecovered: crashBeforeAckThrown && recovered.deduplicatedRuns === 1,
  };

  return {
    connector: "sentry",
    pluginName: plugin.manifest.name,
    conformancePassed: conformance.passed,
    expectedOccurrences,
    actualWorkItems,
    actualWorkflowRuns,
    duplicateWorkItems,
    duplicateWorkflowRuns,
    droppedOccurrences,
    exactOneToOne,
    faults,
    passed:
      conformance.passed &&
      exactOneToOne &&
      badSignaturesRejected === 2 &&
      faults.crashBeforeCursorCommitRecovered &&
      faults.crashBeforeWorkflowStartRecovered &&
      faults.crashBeforeOutboxAckRecovered,
  };
};

const qualifyManualConnector = async (
  plugin: IntakePluginDefinition,
  store: R20TransactionalHarnessStore,
  installationId: string,
  baseNowMs: number,
): Promise<R20ConnectorResult> => {
  const projectId = ProjectId.make("proj-r20-manual");
  const conformance = runIntakeConformanceChecks(plugin);
  let nowMs = baseNowMs;
  let doubleDeliveryReplays = 0;

  // Scenario A: 2 manual PM submissions replayed twice.
  const scenarioASubmissions = [
    {
      clientSubmissionId: "pm-r20-sub-1",
      title: "Fix checkout button state",
      summary: "Button stays disabled after applying promo code",
      severity: "high" as const,
    },
    {
      clientSubmissionId: "pm-r20-sub-2",
      title: "Fix receipt PDF spacing",
      summary: "Totals row overlaps tax line on narrow print view",
      severity: "medium" as const,
    },
  ];
  for (let pass = 0; pass < 2; pass += 1) {
    nowMs += 1_000;
    const page = await plugin.poll!({
      projectId,
      installationId,
      cursorToken: store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null,
      maxItems: 50,
      config: { submissions: scenarioASubmissions },
      secrets: {},
      nowMs,
    });
    store.ingestBatchAtomic({
      projectId,
      pluginName: plugin.manifest.name,
      items: toAtomicBatchItems(page.events, projectId, installationId),
      nextCursorToken: page.nextCursorToken,
      advanceCursor: true,
      nowMs,
    });
    store.drainOutbox({ projectId, nowMs: nowMs + 100 });
    doubleDeliveryReplays += 1;
  }

  // Scenario B: Injected crash/abort between ingest and cursor commit -> atomic rollback -> replay.
  nowMs += 5_000;
  const countBeforeCrashB = store.listProjectWorkItems(projectId).length;
  const cursorBeforeCrashB = store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null;
  const subB = [
    {
      clientSubmissionId: "pm-r20-sub-3",
      title: "Manual push crash before commit",
      summary: "Verifies atomic rollback before cursor commit",
      severity: "high" as const,
    },
  ];
  const pollManualB = async () =>
    await plugin.poll!({
      projectId,
      installationId,
      cursorToken: "manual-cur-b",
      maxItems: 50,
      config: { submissions: subB },
      secrets: {},
      nowMs,
    });

  let crashBThrown = false;
  const pageB1 = await pollManualB();
  try {
    store.ingestBatchAtomic({
      projectId,
      pluginName: plugin.manifest.name,
      items: toAtomicBatchItems(pageB1.events, projectId, installationId),
      nextCursorToken: "manual-cur-b",
      advanceCursor: true,
      nowMs,
      injectCrashBeforeCommit: true,
    });
  } catch {
    crashBThrown = true;
  }
  const rolledBackCleanly =
    crashBThrown &&
    store.listProjectWorkItems(projectId).length === countBeforeCrashB &&
    (store.getCursor(projectId, plugin.manifest.name)?.cursorToken ?? null) === cursorBeforeCrashB;

  nowMs += 1_000;
  const pageB2 = await pollManualB();
  store.ingestBatchAtomic({
    projectId,
    pluginName: plugin.manifest.name,
    items: toAtomicBatchItems(pageB2.events, projectId, installationId),
    nextCursorToken: "manual-cur-b",
    advanceCursor: true,
    nowMs,
  });
  store.drainOutbox({ projectId, nowMs: nowMs + 100 });

  // Scenario C: Injected crash between outbox commit and workflow start + crash before outbox ack.
  nowMs += 5_000;
  const pageC = await plugin.poll!({
    projectId,
    installationId,
    cursorToken: "manual-cur-c",
    maxItems: 50,
    config: {
      submissions: [
        {
          clientSubmissionId: "pm-r20-sub-4",
          title: "Manual push crash before workflow start",
          summary: "Verifies outbox recovery and idempotent workflow start",
          severity: "critical" as const,
        },
      ],
    },
    secrets: {},
    nowMs,
  });
  store.ingestBatchAtomic({
    projectId,
    pluginName: plugin.manifest.name,
    items: toAtomicBatchItems(pageC.events, projectId, installationId),
    nextCursorToken: "manual-cur-c",
    advanceCursor: true,
    nowMs,
  });

  let crashBeforeStartThrown = false;
  try {
    store.drainOutbox({
      projectId,
      nowMs: nowMs + 100,
      injectCrashBeforeWorkflowStart: true,
    });
  } catch {
    crashBeforeStartThrown = true;
  }

  let crashBeforeAckThrown = false;
  try {
    store.drainOutbox({
      projectId,
      nowMs: nowMs + 200,
      includeStaleClaimed: true,
      injectCrashBeforeOutboxAck: true,
    });
  } catch {
    crashBeforeAckThrown = true;
  }

  const recovered = store.drainOutbox({
    projectId,
    nowMs: nowMs + 300,
    includeStaleClaimed: true,
  });

  const expectedOccurrences = 4;
  const actualWorkItems = store.listProjectWorkItems(projectId).length;
  const actualWorkflowRuns = store.listProjectWorkflowRuns(projectId).length;
  const duplicateWorkItems = Math.max(0, actualWorkItems - expectedOccurrences);
  const duplicateWorkflowRuns = Math.max(0, actualWorkflowRuns - expectedOccurrences);
  const droppedOccurrences = Math.max(
    0,
    expectedOccurrences - Math.min(actualWorkItems, actualWorkflowRuns),
  );
  const exactOneToOne =
    actualWorkItems === expectedOccurrences &&
    actualWorkflowRuns === expectedOccurrences &&
    duplicateWorkItems === 0 &&
    duplicateWorkflowRuns === 0 &&
    droppedOccurrences === 0;

  const faults: R20ConnectorFaultBreakdown = {
    doubleDeliveryReplays,
    pollWebhookConvergences: 0,
    badSignaturesRejected: 0,
    crashBeforeCursorCommitRecovered: rolledBackCleanly,
    crashBeforeWorkflowStartRecovered: crashBeforeStartThrown,
    crashBeforeOutboxAckRecovered: crashBeforeAckThrown && recovered.deduplicatedRuns === 1,
  };

  return {
    connector: "manual",
    pluginName: plugin.manifest.name,
    conformancePassed: conformance.passed,
    expectedOccurrences,
    actualWorkItems,
    actualWorkflowRuns,
    duplicateWorkItems,
    duplicateWorkflowRuns,
    droppedOccurrences,
    exactOneToOne,
    faults,
    passed:
      conformance.passed &&
      exactOneToOne &&
      faults.crashBeforeCursorCommitRecovered &&
      faults.crashBeforeWorkflowStartRecovered &&
      faults.crashBeforeOutboxAckRecovered,
  };
};

/**
 * Executes the Milestone C2 `R20` replay & crash-restart qualification suite across Bugsnag,
 * Sentry, and Manual PM push.
 */
export const runR20ReplayQualification = async (
  options?: R20HarnessOptions,
): Promise<R20QualificationReport> => {
  const installationId = options?.installationId ?? "inst-r20-loopback";
  const executedAtIso = options?.executedAtIso ?? DEFAULT_EXECUTED_AT_ISO;
  const baseNowMs = options?.baseNowMs ?? DEFAULT_BASE_NOW_MS;

  const store = new R20TransactionalHarnessStore();
  const bugsnagPlugin = options?.plugins?.bugsnag ?? createDefaultR20BugsnagPlugin();
  const sentryPlugin = options?.plugins?.sentry ?? createDefaultR20SentryPlugin();
  const manualPlugin = options?.plugins?.manual ?? createDefaultR20ManualPlugin();

  const connectors: ReadonlyArray<R20ConnectorResult> = [
    await qualifyBugsnagConnector(bugsnagPlugin, store, installationId, baseNowMs),
    await qualifySentryConnector(sentryPlugin, store, installationId, baseNowMs + 60_000),
    await qualifyManualConnector(manualPlugin, store, installationId, baseNowMs + 120_000),
  ];

  const totalExpectedOccurrences = connectors.reduce((sum, c) => sum + c.expectedOccurrences, 0);
  const totalWorkItems = connectors.reduce((sum, c) => sum + c.actualWorkItems, 0);
  const totalWorkflowRuns = connectors.reduce((sum, c) => sum + c.actualWorkflowRuns, 0);
  const totalDuplicateWorkItems = connectors.reduce((sum, c) => sum + c.duplicateWorkItems, 0);
  const totalDuplicateWorkflowRuns = connectors.reduce(
    (sum, c) => sum + c.duplicateWorkflowRuns,
    0,
  );
  const totalDroppedOccurrences = connectors.reduce((sum, c) => sum + c.droppedOccurrences, 0);
  const allOneToOne = connectors.every((c) => c.exactOneToOne);
  const passed = connectors.every((c) => c.passed);

  return {
    mode: "autonomous_loopback",
    executedAtIso,
    installationId,
    totalExpectedOccurrences,
    totalWorkItems,
    totalWorkflowRuns,
    totalDuplicateWorkItems,
    totalDuplicateWorkflowRuns,
    totalDroppedOccurrences,
    allOneToOne,
    passed,
    connectors,
  };
};

/**
 * Renders a sanitized § 3.8 Gate Evidence Markdown report for R20 replay & crash-restart
 * qualification, explicitly marking live credentialed vendor verification as `PENDING_EXTERNAL`.
 */
export const renderR20GateEvidenceMarkdown = (report: R20QualificationReport): string => {
  const lines: Array<string> = [
    "# Milestone C2 — § 3.8 Gate Evidence Report (`R20` Replay & Crash-Restart Qualification)",
    "",
    `- **Execution Mode:** \`${report.mode}\` (recorded sanitized fixtures + injected crash-restart faults)`,
    `- **Installation ID:** \`${report.installationId}\``,
    `- **Executed At (UTC):** \`${report.executedAtIso}\``,
    `- **Autonomous Local R20 Verdict:** \`${report.passed ? "PASS (LOCAL_ONLY)" : "FAIL"}\``,
    "- **Milestone C2 Release Gate Status:** `PENDING_EXTERNAL` (live credentialed Bugsnag/Sentry pilot pulls and Gate Signer sign-off required)",
    "",
    "## 1. Autonomous Local `R20` Connector Summary (Exact `1:1` Invariant)",
    "",
    "| Connector | Plugin | Conformance | Expected Occurrences | Work Items | Workflow Runs | Dup Items | Dup Runs | Dropped | Verdict |",
    "|---|---|---|---:|---:|---:|---:|---:|---:|---|",
  ];

  for (const c of report.connectors) {
    lines.push(
      `| \`${c.connector}\` | \`${c.pluginName}\` | ${c.conformancePassed ? "PASS" : "FAIL"} | \`${c.expectedOccurrences}\` | \`${c.actualWorkItems}\` | \`${c.actualWorkflowRuns}\` | \`${c.duplicateWorkItems}\` | \`${c.duplicateWorkflowRuns}\` | \`${c.droppedOccurrences}\` | ${c.passed ? "PASS" : "FAIL"} |`,
    );
  }

  lines.push(
    `| **TOTAL** | — | — | \`${report.totalExpectedOccurrences}\` | \`${report.totalWorkItems}\` | \`${report.totalWorkflowRuns}\` | \`${report.totalDuplicateWorkItems}\` | \`${report.totalDuplicateWorkflowRuns}\` | \`${report.totalDroppedOccurrences}\` | ${report.passed ? "PASS" : "FAIL"} |`,
    "",
    "## 2. Fault Injection & Signature Rejection Matrix",
    "",
    "| Connector | Full Double Replays | Poll/Webhook Convergences | Bad Signatures Rejected | Crash Before Cursor Commit | Crash Before Workflow Start | Crash Before Outbox Ack |",
    "|---|---:|---:|---:|---|---|---|",
  );

  for (const c of report.connectors) {
    lines.push(
      `| \`${c.connector}\` | \`${c.faults.doubleDeliveryReplays}\` | \`${c.faults.pollWebhookConvergences}\` | \`${c.faults.badSignaturesRejected}\` | ${c.faults.crashBeforeCursorCommitRecovered ? "RECOVERED (0 dup)" : "FAIL"} | ${c.faults.crashBeforeWorkflowStartRecovered ? "RECOVERED (0 dup)" : "FAIL"} | ${c.faults.crashBeforeOutboxAckRecovered ? "RECOVERED (0 dup)" : "FAIL"} |`,
    );
  }

  lines.push(
    "",
    "## 3. External & Credentialed Sign-Off Requirements (C2 Exit Gate)",
    "",
    "| Gate Item | Requirement | Status |",
    "|---|---|---|",
    "| Live Bugsnag Pilot Pull & Signed Webhook (`C2-4`, `C2-6`) | Project-scoped `BUGSNAG_AUTH_TOKEN` + `BUGSNAG_WEBHOOK_SECRET` against sandbox/pilot project; empirically confirm Bugsnag reopen fields match `docs/factory/c2/connectors/bugsnag.md` | `PENDING_EXTERNAL` |",
    "| Live Sentry Pilot Pull & Signed Webhook (`C2-5`, `C2-6`) | Project-scoped `SENTRY_AUTH_TOKEN` + `SENTRY_CLIENT_SECRET` against sandbox/pilot project; empirically confirm Sentry regression fields match `docs/factory/c2/connectors/sentry.md` | `PENDING_EXTERNAL` |",
    "| Formal Gate Signer Sign-Off (§ 3.8) | Second-person review of R20 local evidence + live Bugsnag/Sentry convergence logs | `PENDING_EXTERNAL` |",
    "",
  );

  return lines.join("\n");
};

const isDirectExecution = (): boolean => {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  return NodePath.resolve(argv1) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
};

if (isDirectExecution()) {
  const jsonOutput = process.argv.includes("--json");
  const report = await runR20ReplayQualification();
  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(renderR20GateEvidenceMarkdown(report));
  }
  if (!report.passed) {
    process.exitCode = 1;
  }
}
