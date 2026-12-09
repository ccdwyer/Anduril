import {
  TrimmedNonEmptyString,
  formatIntakeIdempotencyKey,
  type IntakeCursorState,
  type ProjectId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import { IntakePluginRegistryPort } from "../../c2/ports/IntakePluginRegistryPort.ts";
import { IntakeStorePort, type IntakeBatchItemInput } from "../../c2/ports/IntakeStorePort.ts";
import { PayloadRedactor } from "../redaction/PayloadRedactor.ts";

export class IntakePollerError extends Schema.TaggedError<IntakePollerError>()(
  "IntakePollerError",
  {
    reason: Schema.Literals([
      "plugin_not_found",
      "plugin_disabled",
      "rate_limited",
      "poll_failed",
      "store",
    ]),
    message: Schema.String,
  },
) {}

export interface ResolveIntakeSecretsInput {
  readonly projectId: ProjectId;
  readonly pluginName: string;
  readonly secretBindings: Readonly<Record<string, string>>;
  readonly declaredSecretNames: ReadonlyArray<string>;
}

export interface IntakePollerSchedulerOptions {
  readonly installationId?: string;
  readonly defaultMaxItems?: number;
  readonly defaultWorkflowName?: string;
  readonly defaultWorkflowVersion?: number;
  readonly now?: () => number;
  readonly fetch?: typeof globalThis.fetch;
  readonly resolveSecrets?: (
    input: ResolveIntakeSecretsInput,
  ) => Effect.Effect<Readonly<Record<string, string>>>;
}

export interface PollPluginOnceInput {
  readonly projectId: ProjectId;
  readonly pluginName: string;
  readonly maxItems?: number;
  readonly nowMs?: number;
  /** When true (e.g. manual `triggerPollNow` RPC), fail with `plugin_disabled` if disabled. */
  readonly failIfDisabled?: boolean;
  /** When true, fail with `rate_limited` instead of returning a `rate_limited` status outcome. */
  readonly failIfRateLimited?: boolean;
  readonly ignoreRateLimit?: boolean;
}

export interface PollPluginOnceResult {
  readonly status: "polled" | "paused_disabled" | "rate_limited";
  readonly cursor: IntakeCursorState;
  readonly ingestedCount: number;
  readonly deduplicatedCount: number;
  readonly hasMore: boolean;
  readonly retryAfterMs: number;
}

/**
 * C2-3 polling scheduler honoring B2 `PluginHostPort.isEnabled` (pauses polling while preserving
 * `factory_intake_cursors.cursor_token` across disable/re-enable) and `rateLimitResetAtMs` backoff.
 */
export class IntakePollerScheduler extends Context.Service<
  IntakePollerScheduler,
  {
    readonly pollOnce: (
      input: PollPluginOnceInput,
    ) => Effect.Effect<PollPluginOnceResult, IntakePollerError>;
    readonly pollAllEnabled: (options?: {
      readonly projectId?: ProjectId;
      readonly nowMs?: number;
    }) => Effect.Effect<ReadonlyArray<PollPluginOnceResult>, IntakePollerError>;
  }
>()("t3/factory/intake/core/IntakePollerScheduler") {}

/** Allowed environment variable prefix for intake plugin secret bindings (S2-14). */
export const ALLOWED_INTAKE_SECRET_ENV_PREFIX = "FACTORY_INTAKE_";

const ALLOWED_INTAKE_SECRET_ENV_RE = /^FACTORY_INTAKE_[A-Z0-9_]+$/;

/** Validates that a secret environment variable reference belongs strictly to the `FACTORY_INTAKE_*` namespace. */
export const isAllowedIntakeSecretEnvRef = (envRef: string): boolean =>
  ALLOWED_INTAKE_SECRET_ENV_RE.test(envRef.trim());

const defaultResolveSecrets = Effect.fn("IntakePollerScheduler.defaultResolveSecrets")(function* (
  input: ResolveIntakeSecretsInput,
): Effect.fn.Return<Readonly<Record<string, string>>, IntakePollerError> {
  const resolved: Record<string, string> = {};
  for (const [secretName, envRef] of Object.entries(input.secretBindings)) {
    const trimmedRef = envRef.trim();
    if (!isAllowedIntakeSecretEnvRef(trimmedRef)) {
      return yield* new IntakePollerError({
        reason: "poll_failed",
        message: `Secret binding "${secretName}" references disallowed env var "${envRef}"; references must match ${ALLOWED_INTAKE_SECRET_ENV_PREFIX}*.`,
      });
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

const makeFallbackCursor = (
  projectId: ProjectId,
  pluginName: string,
  existing: IntakeCursorState | null,
  enabled: boolean,
): IntakeCursorState => ({
  projectId,
  pluginName: TrimmedNonEmptyString.make(pluginName),
  cursorToken: existing?.cursorToken ?? null,
  lastPolledAtMs: existing?.lastPolledAtMs ?? null,
  rateLimitResetAtMs: existing?.rateLimitResetAtMs ?? null,
  backoffAttempt: existing?.backoffAttempt ?? 0,
  enabled,
});

const make = Effect.fn("IntakePollerScheduler.make")(function* (
  options: IntakePollerSchedulerOptions = {},
) {
  const store = yield* IntakeStorePort;
  const registry = yield* IntakePluginRegistryPort;
  const redactor = yield* PayloadRedactor;
  const constructedPluginHost = yield* Effect.serviceOption(PluginHostPort);

  const installationId = options.installationId?.trim() || "inst-local";
  const defaultMaxItems = Math.max(1, Math.trunc(options.defaultMaxItems ?? 100));
  const resolveSecrets = options.resolveSecrets ?? defaultResolveSecrets;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(Math.trunc(override))
      : options.now !== undefined
        ? Effect.sync(() => Math.trunc(options.now!()))
        : Clock.currentTimeMillis;

  const resolvePluginHost = () =>
    Effect.serviceOption(PluginHostPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedPluginHost)),
    );

  const pollOnce: IntakePollerScheduler["Service"]["pollOnce"] = Effect.fn(
    "IntakePollerScheduler.pollOnce",
  )(function* (input) {
    const pluginName = input.pluginName.trim();
    const adapterOpt = yield* registry
      .getAdapter(pluginName)
      .pipe(
        Effect.mapError(
          (error) => new IntakePollerError({ reason: "store", message: error.message }),
        ),
      );
    if (Option.isNone(adapterOpt) || adapterOpt.value.poll === undefined) {
      return yield* new IntakePollerError({
        reason: "plugin_not_found",
        message: `Poll-capable intake plugin "${pluginName}" is not registered.`,
      });
    }
    const adapter = adapterOpt.value;

    const nowMs = yield* currentTimeMs(input.nowMs);
    const cursorOpt = yield* store
      .getCursor(input.projectId, pluginName)
      .pipe(
        Effect.mapError(
          (error) => new IntakePollerError({ reason: "store", message: error.message }),
        ),
      );
    const existingCursor = Option.isSome(cursorOpt) ? cursorOpt.value : null;

    const pluginHostOpt = yield* resolvePluginHost();
    let pluginConfig: Readonly<Record<string, unknown>> = {};
    let secretBindings: Readonly<Record<string, string>> = {};
    let isPluginEnabled = existingCursor?.enabled ?? true;

    if (Option.isSome(pluginHostOpt)) {
      isPluginEnabled = yield* pluginHostOpt.value
        .isEnabled(input.projectId, pluginName)
        .pipe(
          Effect.mapError(
            (error) => new IntakePollerError({ reason: "store", message: error.message }),
          ),
        );
      const bindingOpt = yield* pluginHostOpt.value
        .getBinding(input.projectId, pluginName)
        .pipe(
          Effect.mapError(
            (error) => new IntakePollerError({ reason: "store", message: error.message }),
          ),
        );
      if (Option.isSome(bindingOpt)) {
        pluginConfig = bindingOpt.value.config;
        secretBindings = bindingOpt.value.secretBindings;
      }
    }

    if (!isPluginEnabled) {
      if (input.failIfDisabled === true) {
        return yield* new IntakePollerError({
          reason: "plugin_disabled",
          message: `Intake plugin "${pluginName}" is disabled for project "${input.projectId}".`,
        });
      }
      // Pause polling while strictly preserving `factory_intake_cursors.cursor_token`.
      return {
        status: "paused_disabled",
        cursor: makeFallbackCursor(input.projectId, pluginName, existingCursor, false),
        ingestedCount: 0,
        deduplicatedCount: 0,
        hasMore: false,
        retryAfterMs: 0,
      } satisfies PollPluginOnceResult;
    }

    if (
      input.ignoreRateLimit !== true &&
      existingCursor !== null &&
      existingCursor.rateLimitResetAtMs !== null &&
      existingCursor.rateLimitResetAtMs > nowMs
    ) {
      const retryAfterMs = existingCursor.rateLimitResetAtMs - nowMs;
      if (input.failIfRateLimited === true) {
        return yield* new IntakePollerError({
          reason: "rate_limited",
          message: `Intake plugin "${pluginName}" for project "${input.projectId}" is rate-limited for ${retryAfterMs}ms.`,
        });
      }
      return {
        status: "rate_limited",
        cursor: existingCursor,
        ingestedCount: 0,
        deduplicatedCount: 0,
        hasMore: false,
        retryAfterMs,
      } satisfies PollPluginOnceResult;
    }

    const secrets = yield* resolveSecrets({
      projectId: input.projectId,
      pluginName,
      secretBindings,
      declaredSecretNames: adapter.manifest.secretNames,
    });

    const page = yield* Effect.tryPromise({
      try: () =>
        Promise.resolve(
          adapter.poll!({
            projectId: input.projectId,
            installationId,
            cursorToken: existingCursor?.cursorToken ?? null,
            maxItems: Math.max(1, Math.trunc(input.maxItems ?? defaultMaxItems)),
            config: pluginConfig,
            secrets,
            nowMs,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          }),
        ),
      catch: (cause) =>
        new IntakePollerError({
          reason: "poll_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    const batchItems: Array<IntakeBatchItemInput> = page.events.map((event) => {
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
        nextCursorToken: page.nextCursorToken,
        expectedCursorToken: existingCursor?.cursorToken ?? null,
        advanceCursor: true,
        enabled: true,
        nowMs,
      })
      .pipe(
        Effect.mapError(
          (error) => new IntakePollerError({ reason: "store", message: error.message }),
        ),
      );

    let finalCursor = ingested.cursor;
    let retryAfterMs = 0;
    if (page.rateLimit !== undefined && page.rateLimit.retryAfterMs > 0) {
      retryAfterMs = Math.trunc(page.rateLimit.retryAfterMs);
      finalCursor = yield* store
        .recordRateLimitBackoff({
          projectId: input.projectId,
          pluginName,
          resetAtMs: nowMs + retryAfterMs,
          nowMs,
        })
        .pipe(
          Effect.mapError(
            (error) => new IntakePollerError({ reason: "store", message: error.message }),
          ),
        );
    }

    return {
      status: "polled",
      cursor: finalCursor,
      ingestedCount: ingested.createdCount,
      deduplicatedCount: ingested.deduplicatedCount,
      hasMore: page.hasMore,
      retryAfterMs,
    } satisfies PollPluginOnceResult;
  });

  const pollAllEnabled: IntakePollerScheduler["Service"]["pollAllEnabled"] = Effect.fn(
    "IntakePollerScheduler.pollAllEnabled",
  )(function* (pollOptions) {
    const nowMs = yield* currentTimeMs(pollOptions?.nowMs);
    const adapters = yield* registry
      .listAdapters()
      .pipe(
        Effect.mapError(
          (error) => new IntakePollerError({ reason: "store", message: error.message }),
        ),
      );
    const pollableNames = new Set(
      adapters
        .filter((adapter) => adapter.poll !== undefined)
        .map((adapter) => adapter.manifest.name),
    );

    const targets: Array<{ readonly projectId: ProjectId; readonly pluginName: string }> = [];
    const seen = new Set<string>();

    const pluginHostOpt = yield* resolvePluginHost();
    if (Option.isSome(pluginHostOpt)) {
      const bindings = yield* pluginHostOpt.value
        .listBindings(pollOptions?.projectId)
        .pipe(
          Effect.mapError(
            (error) => new IntakePollerError({ reason: "store", message: error.message }),
          ),
        );
      for (const binding of bindings) {
        if (!pollableNames.has(binding.pluginName)) continue;
        const key = `${binding.projectId}\0${binding.pluginName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push({ projectId: binding.projectId, pluginName: binding.pluginName });
      }
    } else {
      const cursors = yield* store
        .listCursors(
          pollOptions?.projectId === undefined ? undefined : { projectId: pollOptions.projectId },
        )
        .pipe(
          Effect.mapError(
            (error) => new IntakePollerError({ reason: "store", message: error.message }),
          ),
        );
      for (const cursor of cursors) {
        if (!pollableNames.has(cursor.pluginName)) continue;
        const key = `${cursor.projectId}\0${cursor.pluginName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push({ projectId: cursor.projectId, pluginName: cursor.pluginName });
      }
    }

    // S2-20: Isolate per-target failures so one failing plugin/project never stops remaining targets.
    const results: Array<PollPluginOnceResult> = [];
    for (const target of targets) {
      const outcome = yield* pollOnce({
        projectId: target.projectId,
        pluginName: target.pluginName,
        nowMs,
      }).pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((error) =>
          Effect.logWarning("factory.intake.poller.target-failed", {
            projectId: target.projectId,
            pluginName: target.pluginName,
            reason: error.reason,
            message: error.message,
          }).pipe(Effect.as({ ok: false as const })),
        ),
      );
      if (outcome.ok) {
        results.push(outcome.result);
      }
    }
    return results;
  });

  return IntakePollerScheduler.of({
    pollOnce,
    pollAllEnabled,
  });
});

export const layerWith = (
  options?: IntakePollerSchedulerOptions,
): Layer.Layer<
  IntakePollerScheduler,
  never,
  IntakeStorePort | IntakePluginRegistryPort | PayloadRedactor
> => Layer.effect(IntakePollerScheduler, make(options));

export const layer: Layer.Layer<
  IntakePollerScheduler,
  never,
  IntakeStorePort | IntakePluginRegistryPort | PayloadRedactor
> = layerWith();
