import { assert, describe, it } from "@effect/vitest";
import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { HarnessCapabilityProfile } from "@t3tools/contracts/factoryProviders";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { HarnessCapabilityPolicyPort } from "./HarnessCapabilityPolicyPort.ts";
import * as HarnessCapabilityPolicy from "./HarnessCapabilityPolicy.ts";
import { runProviderQualMigrations } from "./ProviderQualMigrations.ts";

const DIGEST_A = Sha256Hex.make("a".repeat(64));
const DIGEST_B = Sha256Hex.make("b".repeat(64));

const makeProfile = (
  overrides: Partial<HarnessCapabilityProfile> = {},
): HarnessCapabilityProfile => ({
  family: "anthropic_claude_code",
  harnessName: TrimmedNonEmptyString.make("Claude Code"),
  os: "macos",
  track: "interactive",
  supportedRoles: ["refiner", "builder", "reviewer", "verifier", "planner"],
  nativeSteering: "verified",
  safeFallback: true,
  interruption: "verified",
  evidenceAccess: true,
  recovery: true,
  modelId: TrimmedNonEmptyString.make("claude-sonnet-4-6"),
  unsupportedNotes: [],
  qualifiedAtMs: NonNegativeInt.make(1_700_000_000_000),
  evidenceDigestSha256: DIGEST_A,
  ...overrides,
});

const makeSqlitePolicyLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return HarnessCapabilityPolicy.layer.pipe(Layer.provideMerge(sqlite));
};

describe("HarnessCapabilityPolicy", () => {
  it.effect("isolates an explicit harness selection from invalid sibling evidence", () =>
    Effect.gen(function* () {
      yield* runProviderQualMigrations();
      const policy = yield* HarnessCapabilityPolicyPort;
      const sql = yield* SqlClient.SqlClient;
      const profile = makeProfile();
      yield* policy.recordQualificationResult(profile, { executionMode: "live_external" });
      yield* policy.recordQualificationResult(
        makeProfile({ harnessName: TrimmedNonEmptyString.make("Sibling") }),
      );
      yield* sql`UPDATE factory_compatibility_matrix_rows SET execution_mode = 'live_external'
                 WHERE harness_name = 'Sibling'`;
      const input = {
        family: profile.family,
        os: profile.os,
        role: "builder",
        interactiveRequired: true,
      } as const;
      const result = yield* policy.assertEligibleForRole({
        ...input,
        harnessName: profile.harnessName,
      });
      assert.isTrue(result.eligible);
      const invalid = yield* Effect.flip(
        policy.assertEligibleForRole({ ...input, harnessName: "Sibling" }),
      );
      assert.strictEqual(invalid.reason, "store");
      assert.strictEqual((yield* Effect.flip(policy.assertEligibleForRole(input))).reason, "store");
    }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );

  it.effect(
    "rejects a promoted mock record, missing models and interactive requests on a batch track",
    () =>
      Effect.gen(function* () {
        yield* runProviderQualMigrations();
        const policy = yield* HarnessCapabilityPolicyPort;
        const sql = yield* SqlClient.SqlClient;
        const input = {
          family: "anthropic_claude_code",
          os: "macos",
          role: "reviewer",
          interactiveRequired: true,
        } as const;
        for (const profile of [
          makeProfile({ modelId: null }),
          makeProfile({ track: "noninteractive" }),
          makeProfile({ nativeSteering: "fallback_only", safeFallback: false }),
        ]) {
          yield* policy.recordQualificationResult(profile, { executionMode: "live_external" });
          assert.isTrue(Exit.isFailure(yield* Effect.exit(policy.assertEligibleForRole(input))));
        }
        yield* policy.recordQualificationResult(makeProfile());
        yield* sql`UPDATE factory_compatibility_matrix_rows SET execution_mode = 'live_external'`;
        const result = yield* Effect.result(policy.assertEligibleForRole(input));
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") assert.strictEqual(result.failure.reason, "store");
      }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );

  it.effect(
    "returns untested rows for all unexecuted (family, os) pairs and rejects untested eligibility",
    () =>
      Effect.gen(function* () {
        yield* runProviderQualMigrations();
        const policy = yield* HarnessCapabilityPolicyPort;

        const rows = yield* policy.listMatrixRows();
        assert.strictEqual(
          rows.length,
          HarnessCapabilityPolicy.ALL_PROVIDER_FAMILIES.length *
            HarnessCapabilityPolicy.ALL_WORKER_OSES.length,
        );
        for (const row of rows) {
          assert.strictEqual(row.status, "untested");
          assert.isNull(row.profile);
          assert.strictEqual(
            row.harnessName,
            HarnessCapabilityPolicy.DEFAULT_HARNESS_NAME_BY_FAMILY[row.family],
          );
        }

        const untestedExit = yield* Effect.exit(
          policy.assertEligibleForRole({
            family: "anthropic_claude_code",
            os: "macos",
            role: "builder",
            interactiveRequired: true,
          }),
        );
        assert.isTrue(Exit.isFailure(untestedExit));
      }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );

  it.effect(
    "hard-refuses noninteractive harnesses for interactive builder role while allowing reviewer/verifier roles",
    () =>
      Effect.gen(function* () {
        yield* runProviderQualMigrations();
        const policy = yield* HarnessCapabilityPolicyPort;

        const noninteractiveProfile = makeProfile({
          family: "meta_muse_code",
          harnessName: TrimmedNonEmptyString.make("Muse Code"),
          os: "linux",
          track: "noninteractive",
          supportedRoles: ["reviewer", "verifier", "planner"],
          nativeSteering: "unsupported",
          interruption: "bounded_wait_only",
          unsupportedNotes: ["Native mid-turn steering unsupported."],
          evidenceDigestSha256: DIGEST_B,
        });

        const row = yield* policy.recordQualificationResult(noninteractiveProfile, {
          enabledForDeployment: true,
          updatedAtMs: 1_700_000_010_000,
          executionMode: "live_external",
        });
        assert.strictEqual(row.status, "partial");
        assert.strictEqual(row.profile?.track, "noninteractive");

        // Even if someone erroneously included "builder" in supportedRoles on a noninteractive track,
        // the policy MUST STILL hard-refuse interactive builder with `noninteractive_builder_forbidden`.
        const badRolesProfile = makeProfile({
          family: "xai_grok_build",
          harnessName: TrimmedNonEmptyString.make("Grok Build"),
          os: "linux",
          track: "noninteractive",
          supportedRoles: ["builder", "reviewer"],
          nativeSteering: "unsupported",
          interruption: "bounded_wait_only",
          unsupportedNotes: ["Track 1 failed."],
        });
        yield* policy.recordQualificationResult(badRolesProfile, {
          enabledForDeployment: true,
          executionMode: "live_external",
        });

        const refusedMuse = yield* Effect.result(
          policy.assertEligibleForRole({
            family: "meta_muse_code",
            os: "linux",
            role: "builder",
            interactiveRequired: true,
          }),
        );
        assert.strictEqual(refusedMuse._tag, "Failure");
        if (refusedMuse._tag === "Failure") {
          assert.strictEqual(refusedMuse.failure.reason, "noninteractive_builder_forbidden");
        }

        const refusedGrok = yield* Effect.result(
          policy.assertEligibleForRole({
            family: "xai_grok_build",
            os: "linux",
            role: "builder",
            interactiveRequired: true,
          }),
        );
        assert.strictEqual(refusedGrok._tag, "Failure");
        if (refusedGrok._tag === "Failure") {
          assert.strictEqual(refusedGrok.failure.reason, "noninteractive_builder_forbidden");
        }

        // Reviewer role on the same noninteractive harness succeeds.
        const allowedReviewer = yield* policy.assertEligibleForRole({
          family: "meta_muse_code",
          os: "linux",
          role: "reviewer",
          interactiveRequired: false,
        });
        assert.isTrue(allowedReviewer.eligible);
        assert.strictEqual(allowedReviewer.track, "noninteractive");

        // Untested macOS row for meta_muse_code MUST still read `untested`.
        const macRow = yield* policy.getHarnessProfile({
          family: "meta_muse_code",
          os: "macos",
        });
        assert.isTrue(Option.isSome(macRow));
        if (Option.isSome(macRow)) {
          assert.strictEqual(macRow.value.status, "untested");
          assert.isNull(macRow.value.profile);
        }
      }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );

  it.effect(
    "enforces deployment provider enable/disable flags and classifies qualified/partial/failed statuses",
    () =>
      Effect.gen(function* () {
        yield* runProviderQualMigrations();
        const policy = yield* HarnessCapabilityPolicyPort;

        const qualifiedProfile = makeProfile({
          family: "google_gemini",
          harnessName: TrimmedNonEmptyString.make("Gemini (Antigravity / ACP)"),
          os: "macos",
          modelId: TrimmedNonEmptyString.make("gemini-2.5-pro"),
        });
        assert.strictEqual(
          HarnessCapabilityPolicy.classifyProfileStatus(qualifiedProfile),
          "qualified",
        );

        const failedProfile = makeProfile({
          family: "openai_codex",
          harnessName: TrimmedNonEmptyString.make("Codex"),
          os: "windows",
          recovery: false,
          unsupportedNotes: ["Recovery check failed."],
        });
        assert.strictEqual(HarnessCapabilityPolicy.classifyProfileStatus(failedProfile), "failed");

        yield* policy.recordQualificationResult(qualifiedProfile, {
          enabledForDeployment: true,
          executionMode: "live_external",
        });
        yield* policy.recordQualificationResult(failedProfile, {
          enabledForDeployment: true,
          executionMode: "live_external",
        });

        // Qualified & enabled -> eligible for interactive builder.
        const ok = yield* policy.assertEligibleForRole({
          family: "google_gemini",
          os: "macos",
          role: "builder",
          interactiveRequired: true,
        });
        assert.isTrue(ok.eligible);
        assert.strictEqual(ok.track, "interactive");

        // Disabling deployment flag blocks eligibility immediately.
        const disabledRows = yield* policy.setDeploymentProviderEnabled({
          family: "google_gemini",
          os: "macos",
          enabled: false,
          updatedAtMs: 1_700_000_020_000,
        });
        assert.strictEqual(disabledRows.length, 1);
        assert.strictEqual(disabledRows[0]?.enabledForDeployment, false);

        const disabledResult = yield* Effect.result(
          policy.assertEligibleForRole({
            family: "google_gemini",
            os: "macos",
            role: "builder",
            interactiveRequired: true,
          }),
        );
        assert.strictEqual(disabledResult._tag, "Failure");
        if (disabledResult._tag === "Failure") {
          assert.strictEqual(disabledResult.failure.reason, "provider_disabled");
        }

        // Failed qualification row cannot accept any role even when enabled.
        const failedResult = yield* Effect.result(
          policy.assertEligibleForRole({
            family: "openai_codex",
            os: "windows",
            role: "reviewer",
            interactiveRequired: false,
          }),
        );
        assert.strictEqual(failedResult._tag, "Failure");
        if (failedResult._tag === "Failure") {
          assert.strictEqual(failedResult.failure.reason, "unsupported_role");
        }

        // Family-wide enable toggle re-enables all OS rows for google_gemini.
        const reEnabled = yield* policy.setDeploymentProviderEnabled({
          family: "google_gemini",
          enabled: true,
        });
        assert.strictEqual(reEnabled.length, 3);
        assert.isTrue(reEnabled.every((row) => row.enabledForDeployment));

        const enabledOnlyRows = yield* policy.listMatrixRows({
          family: "google_gemini",
          enabledOnly: true,
        });
        assert.strictEqual(enabledOnlyRows.length, 3);
      }).pipe(
        Effect.provide(
          HarnessCapabilityPolicy.makeLayer({ defaultEnabledForUntested: false }).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );

  it.effect(
    "S3-13 & S3-23: persists execution_mode, enforces append-only history, refuses loopback_mock in production, and requires harnessName when ambiguous",
    () =>
      Effect.gen(function* () {
        yield* runProviderQualMigrations();
        const policy = yield* HarnessCapabilityPolicyPort;
        const sql = yield* SqlClient.SqlClient;

        // 1. Record a loopback_mock profile -> refused by default production policy!
        const mockProfile = makeProfile({
          family: "anthropic_claude_code",
          harnessName: TrimmedNonEmptyString.make("Claude Code Mock"),
          os: "macos",
          evidenceDigestSha256: DIGEST_A,
        });
        yield* policy.recordQualificationResult(mockProfile, {
          enabledForDeployment: true,
          executionMode: "loopback_mock",
          updatedAtMs: 1_700_000_100_000,
        });

        const refusedMock = yield* Effect.result(
          policy.assertEligibleForRole({
            family: "anthropic_claude_code",
            os: "macos",
            harnessName: "Claude Code Mock",
            role: "builder",
            interactiveRequired: true,
          }),
        );
        assert.strictEqual(refusedMock._tag, "Failure");
        if (refusedMock._tag === "Failure") {
          assert.strictEqual(refusedMock.failure.reason, "provider_disabled");
          assert.include(refusedMock.failure.message, "loopback_mock");
        }

        // 2. Re-qualifying the same harness appends a NEW history row rather than overwriting!
        yield* policy.recordQualificationResult(mockProfile, {
          enabledForDeployment: true,
          executionMode: "live_external",
          updatedAtMs: 1_700_000_200_000,
        });

        const historyRows = yield* sql<{ readonly execution_mode: string }>`
          SELECT execution_mode FROM factory_provider_qualifications
          WHERE family = 'anthropic_claude_code' AND harness_name = 'Claude Code Mock'
          ORDER BY qualified_at_ms ASC
        `;
        assert.strictEqual(historyRows.length, 2);
        assert.isTrue(historyRows.some((r) => r.execution_mode === "loopback_mock"));
        assert.isTrue(historyRows.some((r) => r.execution_mode === "live_external"));

        // Append-only trigger refuses UPDATE and DELETE on factory_provider_qualifications
        const updateExit = yield* Effect.exit(
          sql`UPDATE factory_provider_qualifications SET execution_mode = 'live_external'`,
        );
        assert.isTrue(Exit.isFailure(updateExit));
        const deleteExit = yield* Effect.exit(sql`DELETE FROM factory_provider_qualifications`);
        assert.isTrue(Exit.isFailure(deleteExit));

        // Now that latest is live_external, assertEligibleForRole succeeds
        const liveOk = yield* policy.assertEligibleForRole({
          family: "anthropic_claude_code",
          os: "macos",
          harnessName: "Claude Code Mock",
          role: "builder",
          interactiveRequired: true,
        });
        assert.isTrue(liveOk.eligible);

        // 3. S3-23: Recording a second harness under the same (family, os) makes omitted harnessName ambiguous!
        const secondHarness = makeProfile({
          family: "anthropic_claude_code",
          harnessName: TrimmedNonEmptyString.make("Claude Code Alt"),
          os: "macos",
          evidenceDigestSha256: DIGEST_B,
        });
        yield* policy.recordQualificationResult(secondHarness, {
          enabledForDeployment: true,
          executionMode: "live_external",
          updatedAtMs: 1_700_000_300_000,
        });

        const ambiguousRes = yield* Effect.result(
          policy.getHarnessProfile({ family: "anthropic_claude_code", os: "macos" }),
        );
        assert.strictEqual(ambiguousRes._tag, "Failure");
        if (ambiguousRes._tag === "Failure") {
          assert.strictEqual(ambiguousRes.failure.reason, "invalid_input");
          assert.include(ambiguousRes.failure.message, "Multiple tested harnesses");
        }

        // Explicit harnessName resolves cleanly
        const explicitOpt = yield* policy.getHarnessProfile({
          family: "anthropic_claude_code",
          os: "macos",
          harnessName: "Claude Code Alt",
        });
        assert.isTrue(Option.isSome(explicitOpt));
      }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );
});
