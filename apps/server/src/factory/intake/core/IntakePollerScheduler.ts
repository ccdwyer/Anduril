// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 project scope digest for unambiguous intake secret env prefixes.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IntakeCursorState } from "@t3tools/contracts/factoryIntake";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import { IntakePluginRegistryPort } from "./IntakePluginRegistryPort.ts";
import { IntakeStorePort } from "./IntakeStorePort.ts";
import { PayloadRedactor } from "../redaction/PayloadRedactor.ts";
import { prepareIntakeBatch } from "./IntakeBatch.ts";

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
  readonly allowGlobalSecretRefs?: boolean;
}

export interface IntakePollerSchedulerOptions {
  readonly installationId?: string;
  readonly defaultMaxItems?: number;
  readonly defaultWorkflowName?: string;
  readonly defaultWorkflowVersion?: number;
  readonly now?: () => number;
  readonly fetch?: typeof globalThis.fetch;
  readonly pollTimeoutMs?: number;
  readonly maxConsecutive4xxBeforeCursorReset?: number;
  readonly allowGlobalSecretRefs?: boolean;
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
const ALLOWED_INTAKE_SECRET_ENV_PREFIX = "FACTORY_INTAKE_";

/**
 * Internal binding-config marker set exclusively by `PluginRpc` when a verified `globalOperator`
 * intentionally binds an unscoped `FACTORY_INTAKE_*` secret reference (R2-S2-04).
 */
export const GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY = "__factoryGlobalSecretRefApproved";

const ALLOWED_INTAKE_SECRET_ENV_RE = /^FACTORY_INTAKE_[A-Z0-9_]+$/;
const DEFAULT_POLL_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONSECUTIVE_4XX_BEFORE_CURSOR_RESET = 3;

/** Sanitizes a projectId into the uppercase env-var segment used for project-scoped intake secrets. */
const sanitizeProjectIdForIntakeSecret = (projectId: string): string =>
  projectId
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

/**
 * Computes the unambiguous canonical env-var prefix for project-scoped intake secrets:
 * `FACTORY_INTAKE_<SANITIZED_PROJECT_ID>_<8_HEX_SHA256_OF_RAW_PROJECT_ID>__` (R2-S2-04).
 * Including an 8-hex SHA-256 digest of the raw projectId plus a `__` delimiter eliminates both
 * prefix collisions (`project:web` vs `project:web-admin`) and sanitization collisions (`a-b` vs `a_b` / `a.b`).
 */
export const formatProjectIntakeSecretEnvPrefix = (projectId: string): string => {
  const trimmed = projectId.trim();
  const sanitized = sanitizeProjectIdForIntakeSecret(trimmed);
  if (sanitized.length === 0) return "";
  const hash8 = NodeCrypto.createHash("sha256")
    .update(trimmed, "utf8")
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  return `${ALLOWED_INTAKE_SECRET_ENV_PREFIX}${sanitized}_${hash8}__`;
};

/** Validates that a secret environment variable reference belongs strictly to the `FACTORY_INTAKE_*` namespace. */
export const isAllowedIntakeSecretEnvRef = (envRef: string): boolean =>
  ALLOWED_INTAKE_SECRET_ENV_RE.test(envRef.trim());

/**
 * Validates that a secret environment variable reference is strictly scoped to the target project:
 * `FACTORY_INTAKE_<SANITIZED_PROJECT_ID>_<8_HEX_SHA256>__<SECRET>` (R2-S2-04).
 */
export const isProjectScopedIntakeSecretEnvRef = (projectId: string, envRef: string): boolean => {
  const trimmed = envRef.trim();
  if (!ALLOWED_INTAKE_SECRET_ENV_RE.test(trimmed)) return false;
  const requiredPrefix = formatProjectIntakeSecretEnvPrefix(projectId);
  if (requiredPrefix.length === 0) return false;
  if (!trimmed.startsWith(requiredPrefix) || trimmed.length <= requiredPrefix.length) return false;
  const suffix = trimmed.slice(requiredPrefix.length);
  return suffix.length > 0 && !suffix.startsWith("_");
};

const isPermanent4xxPollError = (message: string): boolean =>
  /\bHTTP\s+4(?!29)\d\d\b/i.test(message);

const isPollPage = Schema.is(
  Schema.Struct({
    events: Schema.Array(Schema.Unknown),
    nextCursorToken: Schema.NullOr(Schema.String),
    hasMore: Schema.Boolean,
    rateLimit: Schema.optional(Schema.Struct({ retryAfterMs: Schema.Finite })),
  }),
);

const hasValidContinuation = (page: unknown, previous: string | null): boolean => {
  if (!isPollPage(page)) return false;
  const token = page.nextCursorToken;
  if (token !== null && (!token.isWellFormed() || token.includes("\0"))) return false;
  if (!page.hasMore) return true;
  // A rate-limited adapter can ask to retry the same page without consuming it.
  if (token === previous)
    return page.events.length === 0 && (page.rateLimit?.retryAfterMs ?? 0) >= 1;
  return !!token;
};

const clearNextUrlFromCursorToken = (cursorToken: string | null): string | null => {
  if (cursorToken === null || cursorToken.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(cursorToken) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    if (typeof parsed.nextUrl !== "string" || parsed.nextUrl.trim().length === 0) return null;
    const cleared: Record<string, unknown> = { ...parsed, nextUrl: null };
    if ("nextCursor" in cleared) {
      cleared.nextCursor = null;
    }
    return JSON.stringify(cleared);
  } catch {
    return null;
  }
};

const wrapFetchWithTimeout = (
  baseFetch: typeof globalThis.fetch,
  timeoutMs: number,
): typeof globalThis.fetch =>
  ((
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal =
      init?.signal !== undefined && init.signal !== null
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal;
    return baseFetch(input, { ...init, signal });
  }) as typeof globalThis.fetch;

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
    if (
      input.allowGlobalSecretRefs !== true &&
      !isProjectScopedIntakeSecretEnvRef(input.projectId, trimmedRef)
    ) {
      return yield* new IntakePollerError({
        reason: "poll_failed",
        message: `Secret binding "${secretName}" references env var "${envRef}" outside project scope (${formatProjectIntakeSecretEnvPrefix(input.projectId)}*).`,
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
  const pollTimeoutMs = Math.max(100, Math.trunc(options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS));
  const maxConsecutive4xx = Math.max(
    1,
    Math.trunc(
      options.maxConsecutive4xxBeforeCursorReset ?? DEFAULT_MAX_CONSECUTIVE_4XX_BEFORE_CURSOR_RESET,
    ),
  );
  const resolveSecrets = options.resolveSecrets ?? defaultResolveSecrets;
  const consecutive4xxByTarget = new Map<string, { page: string; count: number }>();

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
    const readBinding = Option.isSome(pluginHostOpt)
      ? pluginHostOpt.value.getBinding(input.projectId, pluginName).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.mapError(
            (error) => new IntakePollerError({ reason: "store", message: error.message }),
          ),
        )
      : Effect.undefined;
    const binding = yield* readBinding;
    const pluginConfig = binding?.config ?? {};
    const secretBindings = binding?.secretBindings ?? {};
    const paused = Effect.gen(function* () {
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
    });
    if (Option.isSome(pluginHostOpt) ? !binding?.enabled : existingCursor?.enabled === false)
      return yield* paused;
    const stillEnabled = Effect.gen(function* () {
      if (!binding) return true;
      const current = yield* readBinding;
      if (!current?.enabled) return false;
      if (!Equal.equals(current, binding)) {
        return yield* new IntakePollerError({
          reason: "poll_failed",
          message: "Intake plugin configuration changed during polling. Retry the poll.",
        });
      }
      return true;
    });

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

    const allowGlobalSecretRefs =
      options.allowGlobalSecretRefs === true ||
      pluginConfig[GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY] === true;

    const secrets = yield* resolveSecrets({
      projectId: input.projectId,
      pluginName,
      secretBindings,
      declaredSecretNames: adapter.manifest.secretNames,
      allowGlobalSecretRefs,
    });

    const targetKey = `${input.projectId}\0${pluginName}`;
    const timedFetch =
      options.fetch === undefined ? undefined : wrapFetchWithTimeout(options.fetch, pollTimeoutMs);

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
            ...(timedFetch === undefined ? {} : { fetch: timedFetch }),
          }),
        ),
      // A vendor exception can contain the raw event. Only its retry classification may escape.
      catch: (cause) => ({
        permanent4xx: isPermanent4xxPollError(
          cause instanceof Error ? cause.message : String(cause),
        ),
      }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: pollTimeoutMs,
        orElse: () =>
          Effect.fail(
            new IntakePollerError({
              reason: "poll_failed",
              message: "Intake plugin did not finish polling before the deadline.",
            }),
          ),
      }),
      Effect.tapError((error) =>
        Effect.gen(function* () {
          const token = existingCursor?.cursorToken;
          if (
            !("permanent4xx" in error && error.permanent4xx) ||
            !token ||
            !(yield* stillEnabled)
          ) {
            consecutive4xxByTarget.delete(targetKey);
            return;
          }
          const clearedToken = clearNextUrlFromCursorToken(token);
          if (clearedToken === null) {
            consecutive4xxByTarget.delete(targetKey);
            return;
          }
          const page = NodeCrypto.createHash("sha256").update(token).digest("hex");
          const previous = consecutive4xxByTarget.get(targetKey);
          const count = previous?.page === page ? previous.count + 1 : 1;
          if (count < maxConsecutive4xx) {
            consecutive4xxByTarget.set(targetKey, { page, count });
            return;
          }
          consecutive4xxByTarget.delete(targetKey);
          yield* store
            .ingestBatchAtomic({
              projectId: input.projectId,
              pluginName,
              items: [],
              nextCursorToken: clearedToken,
              expectedCursor: existingCursor,
              advanceCursor: true,
              enabled: true,
              nowMs,
            })
            .pipe(Effect.ignore);
        }),
      ),
      Effect.mapError((error) =>
        "permanent4xx" in error
          ? new IntakePollerError({
              reason: "poll_failed",
              message: "Polling failed. Refresh before retrying.",
            })
          : error,
      ),
    );
    consecutive4xxByTarget.delete(targetKey);
    if (!(yield* stillEnabled)) return yield* paused;
    if (!hasValidContinuation(page, existingCursor?.cursorToken ?? null)) {
      return yield* new IntakePollerError({
        reason: "poll_failed",
        message: "Polling failed. Refresh before retrying.",
      });
    }

    const batchItems = prepareIntakeBatch(
      page.events,
      input.projectId,
      installationId,
      redactor,
      options,
    );
    if (!batchItems) {
      return yield* new IntakePollerError({
        reason: "poll_failed",
        message: "Intake plugin returned an invalid event.",
      });
    }

    const receivedAtMs = yield* currentTimeMs(input.nowMs);
    const retryAfterMs = Math.max(0, Math.trunc(page.rateLimit?.retryAfterMs ?? 0));
    if (!Number.isSafeInteger(receivedAtMs + retryAfterMs)) {
      return yield* new IntakePollerError({
        reason: "poll_failed",
        message: "Intake plugin returned an invalid retry delay.",
      });
    }
    const ingested = yield* store
      .ingestBatchAtomic({
        projectId: input.projectId,
        pluginName,
        items: batchItems,
        nextCursorToken: page.nextCursorToken,
        ...(retryAfterMs > 0 ? { rateLimitResetAtMs: receivedAtMs + retryAfterMs } : {}),
        expectedCursor: existingCursor,
        advanceCursor: true,
        enabled: true,
        nowMs: receivedAtMs,
      })
      .pipe(
        Effect.mapError(
          (error) => new IntakePollerError({ reason: "store", message: error.message }),
        ),
      );

    return {
      status: "polled",
      cursor: ingested.cursor,
      ingestedCount: ingested.createdCount,
      deduplicatedCount: ingested.deduplicatedCount,
      hasMore: page.hasMore,
      retryAfterMs,
    } satisfies PollPluginOnceResult;
  });

  const pollAllEnabled: IntakePollerScheduler["Service"]["pollAllEnabled"] = Effect.fn(
    "IntakePollerScheduler.pollAllEnabled",
  )(function* (pollOptions) {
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
      const outcome = yield* pollOnce({ ...pollOptions, ...target }).pipe(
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
