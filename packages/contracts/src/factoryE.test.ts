import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProjectId } from "./baseSchemas.ts";
import { FactoryRequestId, FactoryRunId } from "./factory.ts";
import { WorkflowDefId } from "./factoryAuthoring.ts";
import {
  AuditEventId,
  AuditEventRecord,
  BackupId,
  CoordinatorRecoveryMode,
  FACTORY_COMPLIANCE_WS_METHODS,
  LegalHoldId,
  LegalHoldRecord,
  RetentionPolicy,
} from "./factoryCompliance.ts";
import { CriterionPlatform } from "./factoryEvidence.ts";
import { KnownWorkerCapability, WorkerCapability, WorkerOs } from "./factoryFleet.ts";
import {
  AttributableRunOutcome,
  BudgetCapSpec,
  BudgetUsageView,
  CredentialRecordView,
  FACTORY_ORG_WS_METHODS,
  OrgBudgetId,
  OrgCredentialId,
  OrgRolePolicyRule,
  RunOutcomeId,
} from "./factoryOrg.ts";
import {
  AndroidVerifierPresetConfig,
  VerifierPlatform,
  VerifierPresetConfig,
} from "./factoryPlugins.ts";
import {
  CompatibilityMatrixRow,
  FACTORY_PROVIDERS_WS_METHODS,
  FactoryAgentRole,
  HarnessCapabilityProfile,
  ProviderFamily,
  QualificationTrack,
} from "./factoryProviders.ts";
import { SteeringAuthorId, SteeringEffectRefusal } from "./factorySteering.ts";
import { WsRpcGroup } from "./rpc.ts";

const decodeOrgRolePolicy = Schema.decodeUnknownExit(OrgRolePolicyRule);
const decodeCredentialView = Schema.decodeUnknownExit(CredentialRecordView);
const decodeBudgetCap = Schema.decodeUnknownExit(BudgetCapSpec);
const decodeBudgetUsage = Schema.decodeUnknownExit(BudgetUsageView);
const decodeRunOutcome = Schema.decodeUnknownExit(AttributableRunOutcome);
const decodeHarnessProfile = Schema.decodeUnknownExit(HarnessCapabilityProfile);
const decodeMatrixRow = Schema.decodeUnknownExit(CompatibilityMatrixRow);
const decodeAuditEvent = Schema.decodeUnknownExit(AuditEventRecord);
const decodeRetentionPolicy = Schema.decodeUnknownExit(RetentionPolicy);
const decodeLegalHold = Schema.decodeUnknownExit(LegalHoldRecord);
const decodeRecoveryMode = Schema.decodeUnknownExit(CoordinatorRecoveryMode);
const decodeVerifierPreset = Schema.decodeUnknownExit(VerifierPresetConfig);
const decodeAndroidPreset = Schema.decodeUnknownExit(AndroidVerifierPresetConfig);

const isVerifierPlatform = Schema.is(VerifierPlatform);
const isCriterionPlatform = Schema.is(CriterionPlatform);
const isWorkerOs = Schema.is(WorkerOs);
const isKnownCapability = Schema.is(KnownWorkerCapability);
const isWorkerCapability = Schema.is(WorkerCapability);
const isProviderFamily = Schema.is(ProviderFamily);
const isQualificationTrack = Schema.is(QualificationTrack);
const isFactoryAgentRole = Schema.is(FactoryAgentRole);
const isSteeringEffectRefusal = Schema.is(SteeringEffectRefusal);

describe("Milestone E contracts", () => {
  it("widens VerifierPlatform, CriterionPlatform, WorkerOs, WorkerCapability, and SteeringEffectRefusal", () => {
    expect(isVerifierPlatform("web")).toBe(true);
    expect(isVerifierPlatform("ios")).toBe(true);
    expect(isVerifierPlatform("android")).toBe(true);
    expect(isVerifierPlatform("desktop")).toBe(false);

    expect(isCriterionPlatform("android")).toBe(true);

    expect(isWorkerOs("macos")).toBe(true);
    expect(isWorkerOs("linux")).toBe(true);
    expect(isWorkerOs("windows")).toBe(true);
    expect(isWorkerOs("freebsd")).toBe(false);

    expect(isKnownCapability("os.windows")).toBe(true);
    expect(isKnownCapability("android.emulator")).toBe(true);
    expect(isWorkerCapability("os.windows")).toBe(true);
    expect(isWorkerCapability("android.emulator")).toBe(true);

    expect(isSteeringEffectRefusal("read_only_recovery")).toBe(true);
    expect(isSteeringEffectRefusal("credential_revoked")).toBe(true);
    expect(isSteeringEffectRefusal("budget_cap_reached")).toBe(true);
  });

  it("keeps the shared source folders a mobile preset declares as part of its app", () => {
    const presets = [
      { platform: "ios", bundleId: "com.example.app" },
      { platform: "android", packageName: "com.example.app" },
    ].map((app) => ({
      schemaVersion: 1,
      presetId: `custom-${app.platform}`,
      buildCommand: "pnpm build",
      appLinkSchemes: [],
      accountProvider: { mode: "none" },
      login: { mode: "none" },
      ...app,
    }));
    for (const preset of presets) {
      const decoded = decodeVerifierPreset({ ...preset, sourcePaths: ["packages/shared"] });
      expect(Exit.isSuccess(decoded) && decoded.value).toMatchObject({
        sourcePaths: ["packages/shared"],
      });
      expect(Exit.isFailure(decodeVerifierPreset({ ...preset, sourcePaths: "packages" }))).toBe(
        true,
      );
    }
  });

  it("lets an iOS preset name a local WebDriverAgent port, never a URL", () => {
    const preset = {
      schemaVersion: 1,
      presetId: "custom-ios",
      platform: "ios",
      buildCommand: "pnpm build",
      bundleId: "com.example.app",
      appLinkSchemes: [],
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    };
    const decoded = decodeVerifierPreset({ ...preset, wdaPort: 8100 });
    expect(Exit.isSuccess(decoded) && decoded.value).toMatchObject({ wdaPort: 8100 });
    for (const wdaPort of [0, -1, 8100.5, "http://10.0.0.2:8100"])
      expect(Exit.isFailure(decodeVerifierPreset({ ...preset, wdaPort }))).toBe(true);
  });

  it("decodes portable AndroidVerifierPresetConfig via VerifierPresetConfig union", () => {
    const preset = {
      schemaVersion: 1,
      presetId: "expo-android-emulator",
      platform: "android",
      buildCommand: "pnpm --filter mobile android:build",
      packageName: "com.example.factoryapp",
      appLinkSchemes: ["factoryapp"],
      launchUrl: "factoryapp://home",
      emulatorDriver: "agent_device",
      emulatorAvdName: "Pixel_8_API_35",
      accountProvider: { mode: "none" },
      login: { mode: "none" },
      timeoutMs: 90_000,
    };
    expect(Exit.isSuccess(decodeAndroidPreset(preset))).toBe(true);
    expect(Exit.isSuccess(decodeVerifierPreset(preset))).toBe(true);
  });

  it("decodes org policies, credential metadata views, budgets, and Milestone F AttributableRunOutcome", () => {
    const sha = "a".repeat(64);
    expect(
      Exit.isSuccess(
        decodeOrgRolePolicy({
          role: "workflow_admin",
          allowedActions: ["author_workflow", "publish_workflow"],
          projectScoped: true,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeCredentialView({
          credentialId: OrgCredentialId.make("cred-1"),
          projectId: ProjectId.make("proj-1"),
          secretName: "GITHUB_TOKEN",
          version: 2,
          status: "active",
          fingerprintSha256: sha,
          rotatedAtMs: 1_700_000_000_000,
          revokedAtMs: null,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeBudgetCap({
          maxTurns: 25,
          maxDurationMs: 600_000,
          maxCostUsd: 12.5,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeBudgetUsage({
          budgetId: OrgBudgetId.make("budget:req-1"),
          scopeKind: "request",
          scopeId: "req-1",
          projectId: ProjectId.make("proj-1"),
          requestId: FactoryRequestId.make("req-1"),
          cap: { maxTurns: 10, maxCostUsd: 5.0 },
          spentTurns: 11,
          spentDurationMs: 42_000,
          spentCostUsd: 2.35,
          exceeded: true,
          exceededReason: "max_turns",
          updatedAtMs: 1_700_000_005_000,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeRunOutcome({
          outcomeId: RunOutcomeId.make("out-1"),
          runId: FactoryRunId.make("run-1"),
          projectId: ProjectId.make("proj-1"),
          requestId: FactoryRequestId.make("req-1"),
          workflowId: WorkflowDefId.make("wf-web-verify"),
          workflowVersion: 3,
          harnessFamily: "anthropic_claude_code",
          modelId: "claude-sonnet-4-6",
          effortLevel: "high",
          verdictCounts: { pass: 8, fail: 1, blocked: 0, exception: 1 },
          totalCostUsd: 1.42,
          totalDurationMs: 95_000,
          failureSignatures: ["verifier.a11y.snackbar_missing_label"],
          completedAtMs: 1_700_000_100_000,
        }),
      ),
    ).toBe(true);
  });

  it("supports all 5 R22 provider families, 2 qualification tracks, and compatibility matrix rows", () => {
    const families = [
      "anthropic_claude_code",
      "openai_codex",
      "xai_grok_build",
      "meta_muse_code",
      "google_gemini",
    ] as const;
    for (const family of families) {
      expect(isProviderFamily(family)).toBe(true);
    }
    expect(isQualificationTrack("interactive")).toBe(true);
    expect(isQualificationTrack("noninteractive")).toBe(true);
    for (const role of ["refiner", "builder", "reviewer", "verifier", "planner"] as const) {
      expect(isFactoryAgentRole(role)).toBe(true);
    }

    const profile = {
      family: "google_gemini",
      harnessName: "antigravity-acp",
      os: "windows",
      track: "interactive",
      supportedRoles: ["refiner", "builder", "reviewer", "verifier", "planner"],
      nativeSteering: "verified",
      safeFallback: true,
      interruption: "verified",
      evidenceAccess: true,
      recovery: true,
      modelId: "gemini-3-pro",
      unsupportedNotes: [],
      qualifiedAtMs: 1_700_000_000_000,
      evidenceDigestSha256: "b".repeat(64),
    };
    expect(Exit.isSuccess(decodeHarnessProfile(profile))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeMatrixRow({
          family: "google_gemini",
          harnessName: "antigravity-acp",
          os: "windows",
          status: "qualified",
          enabledForDeployment: true,
          profile,
          updatedAtMs: 1_700_000_000_000,
        }),
      ),
    ).toBe(true);
  });

  it("decodes hash-chained audit records, retention policies, legal holds, and read-only recovery mode", () => {
    const sha1 = "c".repeat(64);
    const sha2 = "d".repeat(64);
    expect(
      Exit.isSuccess(
        decodeAuditEvent({
          auditId: AuditEventId.make("audit:1"),
          seq: 1,
          actorId: SteeringAuthorId.make("operator:alice"),
          projectId: ProjectId.make("proj-1"),
          category: "credential",
          entityId: "cred-1",
          summary: "Revoked credential cred-1",
          payloadSha256: sha1,
          prevHash: null,
          recordHash: sha2,
          createdAtMs: 1_700_000_000_000,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeRetentionPolicy({
          projectId: ProjectId.make("proj-1"),
          ambientSnapshotRetentionDays: 14,
          artifactRetentionDays: 90,
          auditRetentionDays: 365,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeLegalHold({
          holdId: LegalHoldId.make("hold:1"),
          projectId: ProjectId.make("proj-1"),
          targetKind: "artifact",
          targetId: "art:123",
          ownerId: SteeringAuthorId.make("owner:bob"),
          reason: "Pending compliance audit",
          createdAtMs: 1_700_000_000_000,
          releasedAtMs: null,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeRecoveryMode({
          mode: "read_only_recovery",
          restoredFromBackupId: BackupId.make("backup:2026-12-08"),
          pendingReconciliationRequestIds: [FactoryRequestId.make("req-1")],
          missingBlobCount: 0,
        }),
      ),
    ).toBe(true);
  });

  it("registers every Milestone E RPC method in WsRpcGroup", () => {
    const registered = new Set(WsRpcGroup.requests.keys());
    for (const method of [
      ...Object.values(FACTORY_ORG_WS_METHODS),
      ...Object.values(FACTORY_PROVIDERS_WS_METHODS),
      ...Object.values(FACTORY_COMPLIANCE_WS_METHODS),
    ]) {
      expect(registered.has(method)).toBe(true);
    }
  });
});
