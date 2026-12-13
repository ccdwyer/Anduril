import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { HarnessCapabilityPolicyPort } from "../e/ports/HarnessCapabilityPolicyPort.ts";
import * as HarnessCapabilityPolicy from "./HarnessCapabilityPolicy.ts";
import { makeDefaultProviderAdapters, makeMetaMuseCodeAdapter } from "./ProviderAdapters.ts";
import { runProviderQualMigrations } from "./ProviderQualMigrations.ts";
import * as QualificationRunner from "./QualificationRunner.ts";

describe("QualificationRunner (Two-Track Harness Qualification Suite)", () => {
  it.effect(
    "refuses missing model identity before probes and binds role grants to the digest",
    () =>
      Effect.gen(function* () {
        const runner = yield* QualificationRunner.QualificationRunner;
        const adapter = makeMetaMuseCodeAdapter();
        const enrollment = yield* adapter.verifyEnrollment("linux");
        const run = { os: "linux", persistToPolicy: false } as const;
        const result = yield* Effect.result(
          runner.qualify({
            ...run,
            adapter: {
              ...adapter,
              verifyEnrollment: () => Effect.succeed({ ...enrollment, modelId: null }),
              probeTrack1Interactive: () => Effect.die("unexpected probe"),
            },
          }),
        );
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.strictEqual(result.failure.reason, "missing_model_id");
        const original = yield* runner.qualify({ ...run, adapter });
        const restricted = yield* runner.qualify({
          ...run,
          adapter: { ...adapter, candidateNoninteractiveRoles: [] },
        });
        assert.notStrictEqual(
          original.profile.evidenceDigestSha256,
          restricted.profile.evidenceDigestSha256,
        );
        assert.strictEqual(
          HarnessCapabilityPolicy.classifyProfileStatus(restricted.profile),
          "failed",
        );
      }).pipe(Effect.provide(QualificationRunner.layer)),
  );

  it.effect(
    "qualifies all 5 provider families, stamps Track 2-only harnesses as noninteractive, and persists tested-only rows",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const policyLayer = HarnessCapabilityPolicy.layer.pipe(Layer.provideMerge(sqlite));
      const runnerLayer = QualificationRunner.layer.pipe(Layer.provideMerge(policyLayer));

      return Effect.gen(function* () {
        yield* runProviderQualMigrations();
        const runner = yield* QualificationRunner.QualificationRunner;
        const policy = yield* HarnessCapabilityPolicyPort;

        const adapters = Object.values(makeDefaultProviderAdapters());
        const reports = yield* runner.qualifyAll({
          adapters,
          os: "macos",
          persistToPolicy: true,
          enabledForDeployment: true,
        });

        assert.strictEqual(reports.length, 5);

        const byFamily = new Map(reports.map((report) => [report.family, report]));

        // Anthropic Claude Code & OpenAI Codex reproduce B1 Track 1 interactive qualification.
        assert.strictEqual(byFamily.get("anthropic_claude_code")?.assignedTrack, "interactive");
        assert.isTrue(byFamily.get("anthropic_claude_code")?.track1Passed);
        assert.strictEqual(byFamily.get("anthropic_claude_code")?.matrixRow?.status, "qualified");

        assert.strictEqual(byFamily.get("openai_codex")?.assignedTrack, "interactive");
        assert.isTrue(byFamily.get("openai_codex")?.track1Passed);

        // Grok Build passes Track 1 with fallback_only steering & explicit unsupported note (partial, not fake equality).
        assert.strictEqual(byFamily.get("xai_grok_build")?.assignedTrack, "interactive");
        assert.strictEqual(byFamily.get("xai_grok_build")?.profile.nativeSteering, "fallback_only");
        assert.strictEqual(byFamily.get("xai_grok_build")?.matrixRow?.status, "partial");

        // Meta Muse Code passes Track 2 only -> automatically stamped `noninteractive` and excluded from builder.
        const muse = byFamily.get("meta_muse_code");
        assert.isDefined(muse);
        assert.strictEqual(muse?.track1Passed, false);
        assert.strictEqual(muse?.track2Passed, true);
        assert.strictEqual(muse?.assignedTrack, "noninteractive");
        assert.isFalse(muse?.profile.supportedRoles.includes("builder") ?? true);
        assert.isAbove(muse?.profile.unsupportedNotes.length ?? 0, 0);

        // Policy layer MUST hard-refuse interactive builder for Meta Muse Code.
        const refusedBuilder = yield* Effect.result(
          policy.assertEligibleForRole({
            family: "meta_muse_code",
            os: "macos",
            role: "builder",
            interactiveRequired: true,
          }),
        );
        assert.strictEqual(refusedBuilder._tag, "Failure");
        if (refusedBuilder._tag === "Failure") {
          assert.strictEqual(refusedBuilder.failure.reason, "noninteractive_builder_forbidden");
        }

        // Google Gemini records exact modelId.
        assert.strictEqual(byFamily.get("google_gemini")?.profile.modelId, "gemini-2.5-pro");

        // Linux & Windows cells for all 5 families MUST remain `untested` because only macos was run.
        const linuxRows = yield* policy.listMatrixRows({ os: "linux" });
        assert.strictEqual(linuxRows.length, 5);
        assert.isTrue(linuxRows.every((row) => row.status === "untested" && row.profile === null));
      }).pipe(Effect.provide(runnerLayer));
    },
  );

  it.effect(
    "rejects Meta Muse Code enrollment when only binary detection succeeds without authenticated live turn",
    () =>
      Effect.gen(function* () {
        const runner = yield* QualificationRunner.QualificationRunner;
        const binaryOnlyMuse = makeMetaMuseCodeAdapter({
          binaryDetected: true,
          authenticatedTurnVerified: false,
        });
        const result = yield* Effect.result(
          runner.qualify({
            adapter: binaryOnlyMuse,
            os: "linux",
            persistToPolicy: false,
          }),
        );
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.strictEqual(result.failure.reason, "enrollment_rejected");
          assert.strictEqual(result.failure.family, "meta_muse_code");
          assert.strictEqual(result.failure.os, "linux");
        }
      }).pipe(Effect.provide(QualificationRunner.layer)),
  );

  it.effect(
    "stamps Track 2 failure with zero supported roles and records explicit failure notes",
    () =>
      Effect.gen(function* () {
        const brokenAdapter = makeMetaMuseCodeAdapter({
          track2Overrides: {
            recovery: false,
            evidenceAccess: false,
            budgetEnforcement: false,
          },
        });
        const enrollment = yield* brokenAdapter.verifyEnrollment("windows");
        const track1 = yield* brokenAdapter.probeTrack1Interactive("windows");
        const track2 = yield* brokenAdapter.probeTrack2Noninteractive("windows");
        const evaluated = QualificationRunner.evaluateQualificationProbes({
          adapter: brokenAdapter,
          os: "windows",
          enrollment,
          track1,
          track2,
          qualifiedAtMs: 1_700_000_000_000,
        });

        assert.isFalse(evaluated.track1Passed);
        assert.isFalse(evaluated.track2Passed);
        assert.strictEqual(evaluated.assignedTrack, "noninteractive");
        assert.deepStrictEqual(evaluated.profile.supportedRoles, []);
        assert.isTrue(
          evaluated.profile.unsupportedNotes.some((n) => n.includes("Track 2 recovery failed")),
        );
      }),
  );

  it.effect(
    "S3-28: classifies genuinely noninteractive Track-2-passing profile with track1.evidenceAccess=false as partial rather than failed",
    () =>
      Effect.gen(function* () {
        const noninteractiveOnlyAdapter = makeMetaMuseCodeAdapter({
          track1Overrides: {
            evidenceAccess: false,
            raceMatrixPassed: false,
            steeringDrillsPassed: false,
          },
          track2Overrides: {
            recovery: true,
            evidenceAccess: true,
            budgetEnforcement: true,
          },
        });
        const enrollment = yield* noninteractiveOnlyAdapter.verifyEnrollment("linux");
        const track1 = yield* noninteractiveOnlyAdapter.probeTrack1Interactive("linux");
        const track2 = yield* noninteractiveOnlyAdapter.probeTrack2Noninteractive("linux");
        const evaluated = QualificationRunner.evaluateQualificationProbes({
          adapter: noninteractiveOnlyAdapter,
          os: "linux",
          enrollment,
          track1,
          track2,
          qualifiedAtMs: 1_700_000_000_000,
        });

        assert.isFalse(evaluated.track1Passed);
        assert.isTrue(evaluated.track2Passed);
        assert.strictEqual(evaluated.assignedTrack, "noninteractive");
        assert.isTrue(evaluated.profile.evidenceAccess);
        assert.strictEqual(
          HarnessCapabilityPolicy.classifyProfileStatus(evaluated.profile),
          "partial",
        );
      }),
  );
});
