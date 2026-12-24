// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 qualification IDs.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { WorkerOs } from "@t3tools/contracts/factoryFleet";
import {
  type CompatibilityMatrixRow,
  type CompatibilityMatrixStatus,
  type FactoryAgentRole,
  HarnessCapabilityProfile,
  type ProviderFamily,
} from "@t3tools/contracts/factoryProviders";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type AssertHarnessRoleEligibilityInput,
  HarnessCapabilityPolicyPort,
  HarnessCapabilityPolicyPortError,
  type ListCompatibilityMatrixFilter,
  type SetDeploymentProviderEnabledInput,
} from "./HarnessCapabilityPolicyPort.ts";

/** All 5 Milestone E (`R22`) required provider families. */
export const ALL_PROVIDER_FAMILIES: ReadonlyArray<ProviderFamily> = [
  "anthropic_claude_code",
  "openai_codex",
  "xai_grok_build",
  "meta_muse_code",
  "google_gemini",
];

/** All supported fleet worker operating systems. */
export const ALL_WORKER_OSES: ReadonlyArray<WorkerOs> = ["macos", "linux", "windows"];

type TrimmedNonEmptyStringValue = typeof TrimmedNonEmptyString.Type;

/** Canonical default harness display name per provider family (used for untested matrix slots). */
export const DEFAULT_HARNESS_NAME_BY_FAMILY: Readonly<
  Record<ProviderFamily, TrimmedNonEmptyStringValue>
> = {
  anthropic_claude_code: TrimmedNonEmptyString.make("Claude Code"),
  openai_codex: TrimmedNonEmptyString.make("Codex"),
  xai_grok_build: TrimmedNonEmptyString.make("Grok Build"),
  meta_muse_code: TrimmedNonEmptyString.make("Muse Code"),
  google_gemini: TrimmedNonEmptyString.make("Gemini (Antigravity / ACP)"),
};

const ALL_OS_SCOPE = "__all__" as const;
type FlagScopeOs = typeof ALL_OS_SCOPE | WorkerOs;

const StringArrayJsonCodec = Schema.fromJsonString(Schema.Array(Schema.String));
const ProfileJsonCodec = Schema.fromJsonString(HarnessCapabilityProfile);
const encodeStringArrayJson = Schema.encodeSync(StringArrayJsonCodec);
const encodeProfileJson = Schema.encodeSync(ProfileJsonCodec);
const decodeProfileJson = Schema.decodeUnknownSync(ProfileJsonCodec);
const decodeProfile = Schema.decodeUnknownSync(HarnessCapabilityProfile);

interface MatrixSqlRow {
  readonly family: ProviderFamily;
  readonly harness_name: string;
  readonly os: WorkerOs;
  readonly status: CompatibilityMatrixStatus;
  readonly profile_json: string | null;
  readonly updated_at_ms: number;
  readonly execution_mode: "loopback_mock" | "live_external" | null;
}

interface FlagSqlRow {
  readonly family: ProviderFamily;
  readonly scope_os: FlagScopeOs;
  readonly enabled: number;
  readonly updated_at_ms: number;
}

export interface HarnessCapabilityPolicyOptions {
  /**
   * Default deployment-enabled state when no explicit flag has been set for a `(family, os)` pair.
   * Defaults to `true` for consented recorded qualifications, while untested cells default to `false`
   * unless explicitly enabled via `setDeploymentProviderEnabled` or `defaultEnabledForUntested`.
   */
  readonly defaultEnabledForUntested?: boolean;
  /**
   * S3-13: Explicit opt-in allowing `"loopback_mock"` qualification profiles to satisfy
   * `assertEligibleForRole` (for local/loopback integration tests only). Defaults to `false`
   * so production requires `"live_external"` qualification provenance!
   */
  readonly allowLoopbackMockProfiles?: boolean;
}

const mapSqlError = (operation: string) => (cause: unknown) =>
  new HarnessCapabilityPolicyPortError({
    reason: "store",
    message: `Provider qualification store error during ${operation}: ${String(cause)}`,
  });

const computeQualificationId = (profile: HarnessCapabilityProfile, recordedAtMs: number): string =>
  `qual:${NodeCrypto.createHash("sha256")
    .update(
      `${profile.family}|${profile.harnessName}|${profile.os}|${profile.qualifiedAtMs}|${profile.evidenceDigestSha256}|${recordedAtMs}`,
    )
    .digest("hex")
    .slice(0, 16)}:${NodeCrypto.randomUUID().slice(0, 8)}`;

/** Classifies a recorded qualification profile into a tested-only compatibility matrix status. */
export const classifyProfileStatus = (
  profile: HarnessCapabilityProfile,
): Exclude<CompatibilityMatrixStatus, "untested"> => {
  if (!profile.recovery || !profile.evidenceAccess || profile.supportedRoles.length === 0) {
    return "failed";
  }
  if (
    profile.track === "noninteractive" ||
    profile.unsupportedNotes.length > 0 ||
    profile.nativeSteering !== "verified" ||
    profile.interruption !== "verified" ||
    !profile.modelId
  ) {
    return "partial";
  }
  return "qualified";
};

const resolveFlagEnabled = (
  flags: ReadonlyMap<string, FlagSqlRow>,
  family: ProviderFamily,
  os: WorkerOs,
  fallback: boolean,
): { readonly enabled: boolean; readonly updatedAtMs: number | null } => {
  const osSpecific = flags.get(`${family}\0${os}`);
  if (osSpecific !== undefined) {
    return { enabled: osSpecific.enabled === 1, updatedAtMs: osSpecific.updated_at_ms };
  }
  const familyWide = flags.get(`${family}\0${ALL_OS_SCOPE}`);
  if (familyWide !== undefined) {
    return { enabled: familyWide.enabled === 1, updatedAtMs: familyWide.updated_at_ms };
  }
  return { enabled: fallback, updatedAtMs: null };
};

const makeHarnessCapabilityPolicy = Effect.fn("HarnessCapabilityPolicy.make")(function* (
  options?: HarnessCapabilityPolicyOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const defaultEnabledForUntested = options?.defaultEnabledForUntested ?? false;
  const allowLoopbackMockProfiles = options?.allowLoopbackMockProfiles ?? false;

  const loadFlagMap = () =>
    sql<FlagSqlRow>`
        SELECT family, scope_os, enabled, updated_at_ms
        FROM factory_deployment_provider_flags
      `.pipe(
      Effect.map((rows) => {
        const map = new Map<string, FlagSqlRow>();
        for (const row of rows) {
          map.set(`${row.family}\0${row.scope_os}`, row);
        }
        return map;
      }),
      Effect.mapError(mapSqlError("loadFlagMap")),
    );

  const loadPersistedRows = Effect.fn("HarnessCapabilityPolicy.loadPersistedRows")(function* (
    filter?: ListCompatibilityMatrixFilter,
  ) {
    const rows = yield* sql<MatrixSqlRow>`
          SELECT m.family, m.harness_name, m.os, m.status, m.profile_json, m.updated_at_ms, q.execution_mode
          FROM factory_compatibility_matrix_rows m
          LEFT JOIN factory_provider_qualifications q
            ON q.qualification_id = m.latest_qualification_id
            AND q.family = m.family AND q.harness_name = m.harness_name AND q.os = m.os
            AND q.profile_json = m.profile_json AND q.execution_mode = m.execution_mode
          ORDER BY m.family ASC, m.os ASC, m.harness_name ASC
        `.pipe(Effect.mapError(mapSqlError("loadPersistedRows")));
    return rows.filter((row) => {
      if (filter?.family !== undefined && row.family !== filter.family) return false;
      if (filter?.os !== undefined && row.os !== filter.os) return false;
      return true;
    });
  });

  const hydrateMatrixRow = (
    row: MatrixSqlRow,
    flags: ReadonlyMap<string, FlagSqlRow>,
  ): Effect.Effect<CompatibilityMatrixRow, HarnessCapabilityPolicyPortError> =>
    Effect.try({
      try: () => {
        const profile = row.profile_json !== null ? decodeProfileJson(row.profile_json) : null;
        if (
          profile !== null &&
          (row.execution_mode === null ||
            profile.family !== row.family ||
            profile.harnessName !== row.harness_name ||
            profile.os !== row.os)
        ) {
          throw new Error("Qualification does not match the recorded evidence");
        }
        const assessed = profile === null ? "untested" : classifyProfileStatus(profile);
        const status =
          row.status === "qualified" || (row.status === "partial" && assessed === "failed")
            ? assessed
            : row.status;
        const flag = resolveFlagEnabled(
          flags,
          row.family,
          row.os,
          profile !== null ? true : defaultEnabledForUntested,
        );
        return {
          family: row.family,
          harnessName: TrimmedNonEmptyString.make(row.harness_name),
          os: row.os,
          status: profile === null ? "untested" : status,
          enabledForDeployment: flag.enabled,
          profile,
          updatedAtMs: NonNegativeInt.make(Math.max(row.updated_at_ms, flag.updatedAtMs ?? 0)),
        } satisfies CompatibilityMatrixRow;
      },
      catch: () =>
        new HarnessCapabilityPolicyPortError({
          reason: "store",
          family: row.family,
          os: row.os,
          message: `Invalid qualification evidence for ${row.family}/${row.os}. Run qualification again.`,
        }),
    });

  /**
   * Builds the tested-only compatibility matrix across all 5 provider families × 3 OSes.
   * Any executed `(family, harnessName, os)` row carries its persisted qualification profile;
   * any unexecuted `(family, defaultHarnessName, os)` pair explicitly reads `status: "untested"`
   * with `profile: null`.
   */
  const listMatrixRows = Effect.fn("HarnessCapabilityPolicy.listMatrixRows")(function* (
    filter?: ListCompatibilityMatrixFilter,
    harnessName?: string,
  ) {
    const flags = yield* loadFlagMap();
    const persisted = yield* loadPersistedRows(filter);
    // Validate only the requested harness, but count all persisted rows for placeholder coverage.
    const selected =
      harnessName === undefined
        ? persisted
        : persisted.filter((row) => row.harness_name === harnessName);
    const hydrated = yield* Effect.forEach(selected, (row) => hydrateMatrixRow(row, flags));

    const byKey = new Map<string, CompatibilityMatrixRow>();
    const coveredFamilyOs = new Set(persisted.map((row) => `${row.family}\0${row.os}`));
    for (const row of hydrated) {
      byKey.set(`${row.family}\0${row.harnessName}\0${row.os}`, row);
    }

    const targetFamilies = filter?.family !== undefined ? [filter.family] : ALL_PROVIDER_FAMILIES;
    const targetOses = filter?.os !== undefined ? [filter.os] : ALL_WORKER_OSES;

    for (const family of targetFamilies) {
      const defaultHarness = DEFAULT_HARNESS_NAME_BY_FAMILY[family];
      for (const os of targetOses) {
        if (coveredFamilyOs.has(`${family}\0${os}`)) continue;
        const flag = resolveFlagEnabled(flags, family, os, defaultEnabledForUntested);
        const untestedRow: CompatibilityMatrixRow = {
          family,
          harnessName: defaultHarness,
          os,
          status: "untested",
          enabledForDeployment: flag.enabled,
          profile: null,
          updatedAtMs: NonNegativeInt.make(flag.updatedAtMs ?? 0),
        };
        byKey.set(`${family}\0${defaultHarness}\0${os}`, untestedRow);
      }
    }

    return [...byKey.values()]
      .filter((row) => (filter?.enabledOnly === true ? row.enabledForDeployment : true))
      .toSorted((a, b) =>
        `${a.family}:${a.os}:${a.harnessName}`.localeCompare(
          `${b.family}:${b.os}:${b.harnessName}`,
        ),
      );
  });

  const getHarnessProfile = Effect.fn("HarnessCapabilityPolicy.getHarnessProfile")(
    function* (input: {
      readonly family: ProviderFamily;
      readonly os: WorkerOs;
      readonly harnessName?: string;
    }) {
      const rows = yield* listMatrixRows({ family: input.family, os: input.os }, input.harnessName);
      if (input.harnessName !== undefined) {
        const exact = rows.find((row) => row.harnessName === input.harnessName);
        return Option.fromUndefinedOr(exact);
      }
      // S3-23: Require explicit harnessName whenever multiple tested harnesses exist for (family, os).
      const testedRows = rows.filter((row) => row.profile !== null);
      if (testedRows.length > 1) {
        return yield* new HarnessCapabilityPolicyPortError({
          reason: "invalid_input",
          family: input.family,
          os: input.os,
          message: `Multiple tested harnesses exist for ${input.family} on ${input.os} (${testedRows.map((r) => r.harnessName).join(", ")}); specify harnessName explicitly.`,
        });
      }
      return Option.fromUndefinedOr(testedRows[0] ?? rows[0]);
    },
  );

  const recordQualificationResult = Effect.fn("HarnessCapabilityPolicy.recordQualificationResult")(
    function* (
      rawProfile: HarnessCapabilityProfile,
      recordOptions?: {
        readonly enabledForDeployment?: boolean;
        readonly updatedAtMs?: number;
        readonly executionMode?: "loopback_mock" | "live_external";
      },
    ) {
      const profile = yield* Effect.try({
        try: () => decodeProfile(rawProfile),
        catch: (cause) =>
          new HarnessCapabilityPolicyPortError({
            reason: "invalid_input",
            family: rawProfile.family,
            os: rawProfile.os,
            message: `Invalid HarnessCapabilityProfile: ${String(cause)}`,
          }),
      });

      const nowMs = recordOptions?.updatedAtMs ?? (yield* Clock.currentTimeMillis);
      const executionMode = recordOptions?.executionMode ?? "loopback_mock";
      const qualificationId = computeQualificationId(profile, nowMs);
      const status = classifyProfileStatus(profile);
      const profileJson = encodeProfileJson(profile);
      const supportedRolesJson = encodeStringArrayJson(profile.supportedRoles);
      const unsupportedNotesJson = encodeStringArrayJson(profile.unsupportedNotes);

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // S3-13: Append-only INSERT (never INSERT OR REPLACE overwriting qualification history).
            yield* sql`
            INSERT INTO factory_provider_qualifications (
              qualification_id,
              family,
              harness_name,
              os,
              track,
              supported_roles_json,
              native_steering,
              safe_fallback,
              interruption,
              evidence_access,
              recovery,
              model_id,
              unsupported_notes_json,
              qualified_at_ms,
              evidence_digest_sha256,
              profile_json,
              execution_mode
            ) VALUES (
              ${qualificationId},
              ${profile.family},
              ${profile.harnessName},
              ${profile.os},
              ${profile.track},
              ${supportedRolesJson},
              ${profile.nativeSteering},
              ${profile.safeFallback ? 1 : 0},
              ${profile.interruption},
              ${profile.evidenceAccess ? 1 : 0},
              ${profile.recovery ? 1 : 0},
              ${profile.modelId ?? null},
              ${unsupportedNotesJson},
              ${profile.qualifiedAtMs},
              ${profile.evidenceDigestSha256},
              ${profileJson},
              ${executionMode}
            )
          `;

            yield* sql`
            INSERT INTO factory_compatibility_matrix_rows (
              family,
              harness_name,
              os,
              status,
              latest_qualification_id,
              profile_json,
              updated_at_ms,
              execution_mode
            ) VALUES (
              ${profile.family},
              ${profile.harnessName},
              ${profile.os},
              ${status},
              ${qualificationId},
              ${profileJson},
              ${nowMs},
              ${executionMode}
            )
            ON CONFLICT (family, harness_name, os) DO UPDATE SET
              status = excluded.status,
              latest_qualification_id = excluded.latest_qualification_id,
              profile_json = excluded.profile_json,
              updated_at_ms = excluded.updated_at_ms,
              execution_mode = excluded.execution_mode
          `;

            if (recordOptions?.enabledForDeployment !== undefined) {
              yield* sql`
              INSERT INTO factory_deployment_provider_flags (
                family,
                scope_os,
                enabled,
                reason,
                updated_at_ms
              ) VALUES (
                ${profile.family},
                ${profile.os},
                ${recordOptions.enabledForDeployment ? 1 : 0},
                ${"Recorded during qualification"},
                ${nowMs}
              )
              ON CONFLICT (family, scope_os) DO UPDATE SET
                enabled = excluded.enabled,
                reason = excluded.reason,
                updated_at_ms = excluded.updated_at_ms
            `;
            }
          }),
        )
        .pipe(Effect.mapError(mapSqlError("recordQualificationResult")));

      const flags = yield* loadFlagMap();
      const flag = resolveFlagEnabled(flags, profile.family, profile.os, true);
      return {
        family: profile.family,
        harnessName: profile.harnessName,
        os: profile.os,
        status,
        enabledForDeployment: flag.enabled,
        profile,
        updatedAtMs: NonNegativeInt.make(nowMs),
      } satisfies CompatibilityMatrixRow;
    },
  );

  const setDeploymentProviderEnabled = Effect.fn(
    "HarnessCapabilityPolicy.setDeploymentProviderEnabled",
  )(function* (input: SetDeploymentProviderEnabledInput) {
    const nowMs = input.updatedAtMs ?? (yield* Clock.currentTimeMillis);
    const scopeOs: FlagScopeOs = input.os ?? ALL_OS_SCOPE;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO factory_deployment_provider_flags (
              family,
              scope_os,
              enabled,
              reason,
              updated_at_ms
            ) VALUES (
              ${input.family},
              ${scopeOs},
              ${input.enabled ? 1 : 0},
              ${null},
              ${nowMs}
            )
            ON CONFLICT (family, scope_os) DO UPDATE SET
              enabled = excluded.enabled,
              updated_at_ms = excluded.updated_at_ms
          `;

          // When toggling family-wide, clear stale OS-specific overrides so the family toggle takes effect uniformly.
          if (input.os === undefined) {
            yield* sql`
              DELETE FROM factory_deployment_provider_flags
              WHERE family = ${input.family} AND scope_os != ${ALL_OS_SCOPE}
            `;
          }
        }),
      )
      .pipe(Effect.mapError(mapSqlError("setDeploymentProviderEnabled")));

    return yield* listMatrixRows({
      family: input.family,
      ...(input.os !== undefined ? { os: input.os } : {}),
    });
  });

  const isHarnessError = Schema.is(HarnessCapabilityPolicyPortError);
  const checkHarnessRoleEligibility = Effect.fn(
    "HarnessCapabilityPolicy.checkHarnessRoleEligibility",
  )(function* (input: AssertHarnessRoleEligibilityInput) {
    const rowOpt = yield* getHarnessProfile({
      family: input.family,
      os: input.os,
      ...(input.harnessName !== undefined ? { harnessName: input.harnessName } : {}),
    });
    if (Option.isNone(rowOpt)) {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "not_found",
        family: input.family,
        os: input.os,
        message: `No tested qualification profile recorded for ${input.family} on ${input.os} (status: untested).`,
      });
    }
    const row = rowOpt.value;
    const profile = row.profile;
    if (profile === null || row.status === "untested") {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "not_found",
        family: input.family,
        os: input.os,
        message: `No tested qualification profile recorded for ${input.family} on ${input.os} (status: untested).`,
      });
    }

    if (!row.enabledForDeployment) {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "provider_disabled",
        family: input.family,
        os: input.os,
        message: `Provider family ${input.family} on ${input.os} is disabled by deployment policy.`,
      });
    }

    if (row.status === "failed") {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "unsupported_role",
        family: input.family,
        os: input.os,
        message: `Harness ${row.harnessName} (${input.family}) failed qualification on ${input.os} and cannot accept role "${input.role}".`,
      });
    }

    // E-1 / E-2 / R22 non-negotiable invariant:
    // A `noninteractive` harness is HARD-REFUSED for any interactive `builder` role assignment.
    if (
      input.role === "builder" &&
      input.interactiveRequired &&
      profile.track === "noninteractive"
    ) {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "noninteractive_builder_forbidden",
        family: input.family,
        os: input.os,
        message: `Harness ${row.harnessName} (${input.family}) is qualified on track "noninteractive" and is forbidden from accepting an interactive builder assignment.`,
      });
    }

    if (
      input.interactiveRequired &&
      (profile.track !== "interactive" ||
        profile.interruption !== "verified" ||
        !(
          profile.nativeSteering === "verified" ||
          (profile.nativeSteering === "fallback_only" && profile.safeFallback)
        ))
    ) {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "unsupported_role",
        family: input.family,
        os: input.os,
        message: "The requested role requires verified interactive controls.",
      });
    }
    if (!profile.modelId) {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "provider_disabled",
        family: input.family,
        os: input.os,
        message: "Qualify an explicit model before using this harness.",
      });
    }

    // S3-13: Refuse non-live_external qualification profiles in production unless explicitly opted in.
    const [modeRow] = yield* sql<{ readonly execution_mode: "loopback_mock" | "live_external" }>`
        SELECT execution_mode
        FROM factory_compatibility_matrix_rows
        WHERE family = ${row.family} AND harness_name = ${row.harnessName} AND os = ${row.os}
        LIMIT 1
      `.pipe(Effect.mapError(mapSqlError("assertEligibleForRole.execution_mode")));
    const executionMode = modeRow?.execution_mode ?? "loopback_mock";
    if (executionMode !== "live_external" && !allowLoopbackMockProfiles) {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "provider_disabled",
        family: input.family,
        os: input.os,
        message: `Harness ${row.harnessName} (${input.family}) on ${input.os} only has "${executionMode}" qualification provenance; live_external qualification is required.`,
      });
    }

    if (!profile.supportedRoles.includes(input.role as FactoryAgentRole)) {
      return yield* new HarnessCapabilityPolicyPortError({
        reason: "unsupported_role",
        family: input.family,
        os: input.os,
        message: `Harness ${row.harnessName} (${input.family}) does not support role "${input.role}" on ${input.os}.`,
      });
    }

    return {
      eligible: true,
      track: profile.track,
      reason: null,
    };
  });

  return HarnessCapabilityPolicyPort.of({
    // Keep deployment flags, the validated profile and its execution mode in one SQLite snapshot.
    assertEligibleForRole: Effect.fn("HarnessCapabilityPolicy.assertEligibleForRole")(function* (
      input: AssertHarnessRoleEligibilityInput,
    ) {
      return yield* sql
        .withTransaction(checkHarnessRoleEligibility(input))
        .pipe(
          Effect.mapError((error) =>
            isHarnessError(error) ? error : mapSqlError("assertEligibleForRole")(error),
          ),
        );
    }),
    recordQualificationResult,
    listMatrixRows,
    getHarnessProfile,
    setDeploymentProviderEnabled,
  });
});

/** Creates a SQLite-backed `HarnessCapabilityPolicyPort` layer with custom policy options. */
export const makeLayer = (
  options?: HarnessCapabilityPolicyOptions,
): Layer.Layer<HarnessCapabilityPolicyPort, never, SqlClient.SqlClient> =>
  Layer.effect(HarnessCapabilityPolicyPort, makeHarnessCapabilityPolicy(options));

/** Live SQLite-backed `HarnessCapabilityPolicyPort` layer for Milestone E Wave 2 wiring. */
export const layer: Layer.Layer<HarnessCapabilityPolicyPort, never, SqlClient.SqlClient> =
  makeLayer();
