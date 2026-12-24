// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 for fake hash chains & fingerprints.
import * as NodeCrypto from "node:crypto";

import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  AuditEventId,
  type AuditEventRecord,
  type CoordinatorRecoveryMode,
  LegalHoldId,
  type LegalHoldRecord,
  type LegalHoldTargetKind,
  type RetentionPolicy,
} from "@t3tools/contracts/factoryCompliance";
import type { ArtifactId, Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { WorkerOs } from "@t3tools/contracts/factoryFleet";
import {
  type AttributableRunOutcome,
  type BudgetBreachReason,
  type BudgetCapSpec,
  type BudgetUsageView,
  type CredentialRecordView,
  OrgBudgetId,
  OrgCredentialId,
  type OrgProjectPolicyOverride,
} from "@t3tools/contracts/factoryOrg";
import type {
  CompatibilityMatrixRow,
  FactoryAgentRole,
  HarnessCapabilityProfile,
  ProviderFamily,
} from "@t3tools/contracts/factoryProviders";
import type { FactoryProjectRole, ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  type AppendAuditEventInput,
  AuditLogPort,
  AuditLogPortError,
  type QueryAuditLogFilter,
} from "../audit/AuditLogPort.ts";
import {
  BlobStorageBackendPort,
  BlobStorageBackendPortError,
} from "../storage/BlobStorageBackendPort.ts";
import {
  BudgetEnforcementPort,
  BudgetEnforcementPortError,
  type BudgetProceedDecision,
  type ListRunOutcomesFilter,
  type RecordBudgetUsageDelta,
  type SetBudgetCapInput,
} from "../../org/budgets/BudgetEnforcementPort.ts";
import {
  type ActiveCredentialSessionRegistration,
  type AssertCredentialForEffectInput,
  CredentialStatusPort,
  CredentialStatusPortError,
  type RevokeCredentialInput,
  type RotateCredentialInput,
} from "../../org/credentials/CredentialStatusPort.ts";
import {
  type AssertHarnessRoleEligibilityInput,
  HarnessCapabilityPolicyPort,
  HarnessCapabilityPolicyPortError,
  type ListCompatibilityMatrixFilter,
  type SetDeploymentProviderEnabledInput,
} from "../../providers/HarnessCapabilityPolicyPort.ts";
import {
  type AuthorizeOrgActionInput,
  DEFAULT_ORG_ROLE_POLICIES,
  OrgRolePolicyPort,
  type SetProjectPolicyInput,
} from "../../org/policies/OrgRolePolicyPort.ts";
import {
  type EnterReadOnlyRecoveryInput,
  ReadOnlyRecoveryGuardPort,
  ReadOnlyRecoveryGuardPortError,
  type ReconcileRequestManualInput,
} from "../backup/ReadOnlyRecoveryGuardPort.ts";
import {
  type DeleteArtifactCascadeInput,
  type DeletionHookArtifactEvent,
  type DeletionHookDecisionEvent,
  DeletionHooksPort,
  type PlaceLegalHoldInput,
  type ReleaseLegalHoldInput,
  RetentionDeletionPort,
  RetentionDeletionPortError,
} from "../retention/RetentionDeletionPort.ts";

const sha256Hex = (input: string | Uint8Array): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input).digest("hex");

const isValidSha256 = (value: string): boolean => /^[a-f0-9]{64}$/.test(value);

const computeAuditRecordHash = (record: {
  readonly seq: number;
  readonly actorId: string;
  readonly projectId: string | null;
  readonly category: string;
  readonly entityId: string;
  readonly summary: string;
  readonly payloadSha256: string;
  readonly prevHash: string | null;
  readonly createdAtMs: number;
}): Sha256Hex =>
  sha256Hex(
    [
      String(record.seq),
      record.actorId,
      record.projectId ?? "",
      record.category,
      record.entityId,
      record.summary,
      record.payloadSha256,
      record.prevHash ?? "GENESIS",
      String(record.createdAtMs),
    ].join("|"),
  );

export interface FakeOrgRolePolicyController {
  readonly service: OrgRolePolicyPort["Service"];
  readonly layer: Layer.Layer<OrgRolePolicyPort>;
  readonly setActorRoles: (
    projectId: ProjectId,
    actorId: SteeringAuthorId,
    roles: ReadonlyArray<FactoryProjectRole>,
  ) => void;
}

export function makeFakeOrgRolePolicyPort(): FakeOrgRolePolicyController {
  const actorRoles = new Map<string, ReadonlyArray<FactoryProjectRole>>();
  const overrides = new Map<string, OrgProjectPolicyOverride>();

  const defaultActionsByRole = new Map<FactoryProjectRole, ReadonlySet<ProjectAccessAction>>(
    DEFAULT_ORG_ROLE_POLICIES.map((rule) => [rule.role, new Set(rule.allowedActions)]),
  );

  const roleKey = (projectId: ProjectId, actorId: SteeringAuthorId) => `${projectId}\0${actorId}`;
  const overrideKey = (projectId: ProjectId, role: FactoryProjectRole) => `${projectId}\0${role}`;

  const effectiveActionsFor = (
    projectId: ProjectId,
    role: FactoryProjectRole,
  ): ReadonlySet<ProjectAccessAction> => {
    const override = overrides.get(overrideKey(projectId, role));
    if (override !== undefined) return new Set(override.allowedActions);
    return defaultActionsByRole.get(role) ?? new Set<ProjectAccessAction>();
  };

  const service = OrgRolePolicyPort.of({
    authorize: Effect.fn("FakeOrgRolePolicyPort.authorize")((input: AuthorizeOrgActionInput) =>
      Effect.sync(() => {
        const roles = actorRoles.get(roleKey(input.projectId, input.actorId)) ?? [];
        const matchedRoles = roles.filter((role) =>
          effectiveActionsFor(input.projectId, role).has(input.action),
        );
        return {
          allowed: matchedRoles.length > 0,
          matchedRoles,
          reason:
            matchedRoles.length > 0
              ? null
              : `Actor ${input.actorId} lacks "${input.action}" on project ${input.projectId}.`,
        };
      }),
    ),
    setProjectPolicy: Effect.fn("FakeOrgRolePolicyPort.setProjectPolicy")(function* (
      input: SetProjectPolicyInput,
    ) {
      const updatedAtMs = input.updatedAtMs ?? (yield* Clock.currentTimeMillis);
      const override: OrgProjectPolicyOverride = {
        projectId: input.projectId,
        role: input.role,
        allowedActions: [...new Set(input.allowedActions)],
        updatedBy: input.actorId,
        updatedAtMs,
      };
      overrides.set(overrideKey(input.projectId, input.role), override);
      return override;
    }),
    listPolicies: Effect.fn("FakeOrgRolePolicyPort.listPolicies")((projectId?: ProjectId) =>
      Effect.sync(() => {
        const filteredOverrides = [...overrides.values()].filter(
          (entry) => projectId === undefined || entry.projectId === projectId,
        );
        return {
          defaults: DEFAULT_ORG_ROLE_POLICIES,
          overrides: filteredOverrides,
        };
      }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(OrgRolePolicyPort, service),
    setActorRoles: (projectId, actorId, roles) => {
      actorRoles.set(roleKey(projectId, actorId), [...roles]);
    },
  };
}

interface StoredCredentialEntry {
  view: CredentialRecordView;
  secretValue: string;
}

export interface FakeCredentialStatusController {
  readonly service: CredentialStatusPort["Service"];
  readonly layer: Layer.Layer<CredentialStatusPort>;
  readonly getTerminatedSessionIds: () => ReadonlyArray<string>;
  readonly trackClaimedEffectForSecret: (
    projectId: ProjectId,
    secretName: string,
    effectKey: string,
  ) => void;
}

export function makeFakeCredentialStatusPort(): FakeCredentialStatusController {
  const credentialsById = new Map<OrgCredentialId, StoredCredentialEntry>();
  const activeSessions = new Map<string, ActiveCredentialSessionRegistration>();
  const terminatedSessionIds: Array<string> = [];
  const claimedEffectsBySecret = new Map<string, Set<string>>();
  let seq = 0;

  const secretKey = (projectId: ProjectId, secretName: string) => `${projectId}\0${secretName}`;

  const findEntriesForSecret = (projectId: ProjectId, secretName: string) =>
    [...credentialsById.values()]
      .filter((entry) => entry.view.projectId === projectId && entry.view.secretName === secretName)
      .toSorted((a, b) => a.view.version - b.view.version);

  const terminateSessionsFor = Effect.fn("FakeCredentialStatusPort.terminateSessionsFor")(
    function* (credentialId: OrgCredentialId) {
      const matching = [...activeSessions.values()].filter(
        (session) => session.credentialId === credentialId,
      );
      for (const session of matching) {
        activeSessions.delete(session.sessionId);
        terminatedSessionIds.push(session.sessionId);
        if (session.onTerminate !== undefined) {
          yield* session.onTerminate().pipe(Effect.ignore);
        }
      }
      return matching.length;
    },
  );

  const service = CredentialStatusPort.of({
    resolveActiveSecret: Effect.fn("FakeCredentialStatusPort.resolveActiveSecret")(
      function* (projectId, secretName) {
        const entries = findEntriesForSecret(projectId, secretName);
        const active = [...entries].toReversed().find((entry) => entry.view.status === "active");
        if (active === undefined) {
          const hasRevoked = entries.some((entry) => entry.view.status === "revoked");
          return yield* new CredentialStatusPortError({
            reason: hasRevoked ? "credential_revoked" : "not_found",
            message: hasRevoked
              ? `Credential "${secretName}" for project ${projectId} is revoked.`
              : `Credential "${secretName}" for project ${projectId} not found.`,
          });
        }
        return {
          credentialId: active.view.credentialId,
          projectId: active.view.projectId,
          secretName: active.view.secretName,
          version: active.view.version,
          secretValue: active.secretValue,
        };
      },
    ),
    listCredentials: Effect.fn("FakeCredentialStatusPort.listCredentials")((projectId, options) =>
      Effect.sync(() => {
        const includeRevoked = options?.includeRevoked ?? false;
        return [...credentialsById.values()]
          .map((entry) => entry.view)
          .filter(
            (view) => view.projectId === projectId && (includeRevoked || view.status !== "revoked"),
          )
          .toSorted((a, b) =>
            a.secretName === b.secretName
              ? a.version - b.version
              : a.secretName.localeCompare(b.secretName),
          );
      }),
    ),
    rotate: Effect.fn("FakeCredentialStatusPort.rotate")(function* (input: RotateCredentialInput) {
      const secretName = input.secretName.trim();
      if (secretName.length === 0 || input.secretValue.length === 0) {
        return yield* new CredentialStatusPortError({
          reason: "invalid_input",
          message: "secretName and secretValue must be non-empty.",
        });
      }
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const existing = findEntriesForSecret(input.projectId, secretName);
      const latest = existing.at(-1);
      const previousVersion = latest?.view.version ?? null;

      for (const entry of existing) {
        if (entry.view.status === "active") {
          entry.view = {
            ...entry.view,
            status: (input.gracePeriodMs ?? 0) > 0 ? "rotated_grace" : "revoked",
            rotatedAtMs: nowMs,
            revokedAtMs: (input.gracePeriodMs ?? 0) > 0 ? null : nowMs,
          };
        }
      }

      seq += 1;
      const version = (previousVersion ?? 0) + 1;
      const credentialId = OrgCredentialId.make(
        `cred:${input.projectId}:${secretName}:v${version}:${seq}`,
      );
      const view: CredentialRecordView = {
        credentialId,
        projectId: input.projectId,
        secretName: TrimmedNonEmptyString.make(secretName),
        version,
        status: "active",
        fingerprintSha256: sha256Hex(input.secretValue),
        rotatedAtMs: previousVersion === null ? null : nowMs,
        revokedAtMs: null,
      };
      credentialsById.set(credentialId, { view, secretValue: input.secretValue });
      return { credential: view, previousVersion };
    }),
    revoke: Effect.fn("FakeCredentialStatusPort.revoke")(function* (input: RevokeCredentialInput) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const target =
        input.credentialId !== undefined
          ? credentialsById.get(input.credentialId)
          : ([...findEntriesForSecret(input.projectId, input.secretName)]
              .toReversed()
              .find((entry) => entry.view.status !== "revoked") ??
            findEntriesForSecret(input.projectId, input.secretName).at(-1));

      if (target === undefined || target.view.projectId !== input.projectId) {
        return yield* new CredentialStatusPortError({
          reason: "not_found",
          message: `Credential "${input.secretName}" for project ${input.projectId} not found.`,
        });
      }

      target.view = {
        ...target.view,
        status: "revoked",
        revokedAtMs: nowMs,
      };
      const terminatedSessionsCount = yield* terminateSessionsFor(target.view.credentialId);
      const pendingEffects = claimedEffectsBySecret.get(
        secretKey(input.projectId, target.view.secretName),
      );
      const reconciliationTriggeredCount = pendingEffects?.size ?? 0;

      return {
        credential: target.view,
        terminatedSessionsCount,
        reconciliationTriggeredCount,
      };
    }),
    assertNotRevokedForEffect: Effect.fn("FakeCredentialStatusPort.assertNotRevokedForEffect")(
      (input: AssertCredentialForEffectInput) =>
        Effect.sync(() => {
          if (input.credentialId !== undefined && input.credentialId !== null) {
            const entry = credentialsById.get(input.credentialId);
            if (entry === undefined) {
              return {
                allowed: false,
                credentialId: input.credentialId,
                reason: `Credential ${input.credentialId} not found.`,
              };
            }
            if (entry.view.status === "revoked") {
              return {
                allowed: false,
                credentialId: entry.view.credentialId,
                reason: `Credential ${entry.view.credentialId} (${entry.view.secretName}) is revoked.`,
              };
            }
            return { allowed: true, credentialId: entry.view.credentialId, reason: null };
          }

          if (
            input.projectId !== undefined &&
            input.projectId !== null &&
            input.secretName !== undefined &&
            input.secretName !== null
          ) {
            const entries = findEntriesForSecret(input.projectId, input.secretName);
            const active = entries.find((entry) => entry.view.status === "active");
            if (active !== undefined) {
              return { allowed: true, credentialId: active.view.credentialId, reason: null };
            }
            const revoked = entries.at(-1);
            if (revoked !== undefined && revoked.view.status === "revoked") {
              return {
                allowed: false,
                credentialId: revoked.view.credentialId,
                reason: `Credential "${input.secretName}" for project ${input.projectId} is revoked.`,
              };
            }
          }

          // If any credential for this project/effect has been explicitly revoked with no active replacement, deny.
          if (input.projectId !== undefined && input.projectId !== null) {
            const projectEntries = [...credentialsById.values()].filter(
              (entry) => entry.view.projectId === input.projectId,
            );
            const bySecret = new Map<string, Array<StoredCredentialEntry>>();
            for (const entry of projectEntries) {
              const list = bySecret.get(entry.view.secretName) ?? [];
              list.push(entry);
              bySecret.set(entry.view.secretName, list);
            }
            for (const [name, list] of bySecret.entries()) {
              const hasActive = list.some((e) => e.view.status === "active");
              const latest = list.toSorted((a, b) => a.view.version - b.view.version).at(-1);
              if (!hasActive && latest !== undefined && latest.view.status === "revoked") {
                return {
                  allowed: false,
                  credentialId: latest.view.credentialId,
                  reason: `Credential "${name}" for project ${input.projectId} is revoked.`,
                };
              }
            }
          }

          return { allowed: true, credentialId: null, reason: null };
        }),
    ),
    registerActiveSession: Effect.fn("FakeCredentialStatusPort.registerActiveSession")((input) =>
      Effect.sync(() => {
        activeSessions.set(input.sessionId, input);
      }),
    ),
    terminateActiveSessionsForCredential: terminateSessionsFor,
  });

  return {
    service,
    layer: Layer.succeed(CredentialStatusPort, service),
    getTerminatedSessionIds: () => [...terminatedSessionIds],
    trackClaimedEffectForSecret: (projectId, secretName, effectKey) => {
      const key = secretKey(projectId, secretName);
      const set = claimedEffectsBySecret.get(key) ?? new Set<string>();
      set.add(effectKey);
      claimedEffectsBySecret.set(key, set);
    },
  };
}

const evaluateBudgetUsageBreach = (
  cap: BudgetCapSpec,
  spent: { readonly turns: number; readonly durationMs: number; readonly costUsd: number },
): BudgetBreachReason | null => {
  if (cap.maxTurns !== undefined && spent.turns > cap.maxTurns) return "max_turns";
  if (cap.maxDurationMs !== undefined && spent.durationMs > cap.maxDurationMs) {
    return "max_duration_ms";
  }
  if (spent.costUsd > cap.maxCostUsd) return "max_cost_usd";
  return null;
};

export interface FakeBudgetEnforcementController {
  readonly service: BudgetEnforcementPort["Service"];
  readonly layer: Layer.Layer<BudgetEnforcementPort>;
}

export function makeFakeBudgetEnforcementPort(): FakeBudgetEnforcementController {
  const projectBudgets = new Map<ProjectId, BudgetUsageView>();
  const requestBudgets = new Map<FactoryRequestId, BudgetUsageView>();
  const outcomes = new Map<string, AttributableRunOutcome>();

  const updateBudget = (
    current: BudgetUsageView,
    delta: RecordBudgetUsageDelta,
    nowMs: number,
  ): BudgetUsageView => {
    const spentTurns = current.spentTurns + (delta.turnsDelta ?? 0);
    const spentDurationMs = current.spentDurationMs + (delta.durationMsDelta ?? 0);
    const spentCostUsd = Number((current.spentCostUsd + (delta.costUsdDelta ?? 0)).toFixed(6));
    const breach = evaluateBudgetUsageBreach(current.cap, {
      turns: spentTurns,
      durationMs: spentDurationMs,
      costUsd: spentCostUsd,
    });
    return {
      ...current,
      spentTurns,
      spentDurationMs,
      spentCostUsd,
      exceeded: breach !== null,
      exceededReason: breach,
      updatedAtMs: nowMs,
    };
  };

  const service = BudgetEnforcementPort.of({
    checkCanProceed: Effect.fn("FakeBudgetEnforcementPort.checkCanProceed")(
      ({ projectId, requestId }) =>
        Effect.sync(() => {
          const reqBudget = requestBudgets.get(requestId);
          if (reqBudget !== undefined && reqBudget.exceeded && reqBudget.exceededReason !== null) {
            return {
              allowed: false,
              scopeKind: "request",
              scopeId: reqBudget.scopeId,
              reason: reqBudget.exceededReason,
              message: `Request ${requestId} exceeded budget cap (${reqBudget.exceededReason}).`,
              usage: reqBudget,
            } satisfies BudgetProceedDecision;
          }
          const effectiveProjectId = projectId ?? reqBudget?.projectId ?? null;
          if (effectiveProjectId !== null) {
            const projBudget = projectBudgets.get(effectiveProjectId);
            if (
              projBudget !== undefined &&
              projBudget.exceeded &&
              projBudget.exceededReason !== null
            ) {
              return {
                allowed: false,
                scopeKind: "project",
                scopeId: projBudget.scopeId,
                reason: projBudget.exceededReason,
                message: `Project ${effectiveProjectId} exceeded budget cap (${projBudget.exceededReason}).`,
                usage: projBudget,
              } satisfies BudgetProceedDecision;
            }
          }
          return { allowed: true } satisfies BudgetProceedDecision;
        }),
    ),
    setBudgetCap: Effect.fn("FakeBudgetEnforcementPort.setBudgetCap")(function* (
      input: SetBudgetCapInput,
    ) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const existing =
        input.scopeKind === "project"
          ? projectBudgets.get(input.projectId)
          : input.requestId !== undefined
            ? requestBudgets.get(input.requestId)
            : undefined;
      const spentTurns = existing?.spentTurns ?? 0;
      const spentDurationMs = existing?.spentDurationMs ?? 0;
      const spentCostUsd = existing?.spentCostUsd ?? 0;
      const breach = evaluateBudgetUsageBreach(input.cap, {
        turns: spentTurns,
        durationMs: spentDurationMs,
        costUsd: spentCostUsd,
      });
      const view: BudgetUsageView = {
        budgetId:
          existing?.budgetId ?? OrgBudgetId.make(`budget:${input.scopeKind}:${input.scopeId}`),
        scopeKind: input.scopeKind,
        scopeId: TrimmedNonEmptyString.make(input.scopeId),
        projectId: input.projectId,
        requestId: input.scopeKind === "request" ? (input.requestId ?? null) : null,
        cap: input.cap,
        spentTurns,
        spentDurationMs,
        spentCostUsd,
        exceeded: breach !== null,
        exceededReason: breach,
        updatedAtMs: nowMs,
      };
      if (input.scopeKind === "project") {
        projectBudgets.set(input.projectId, view);
      } else if (input.requestId !== undefined) {
        requestBudgets.set(input.requestId, view);
      } else {
        return yield* new BudgetEnforcementPortError({
          reason: "invalid_input",
          message: "requestId is required when scopeKind is 'request'.",
        });
      }
      return view;
    }),
    getBudgetUsage: Effect.fn("FakeBudgetEnforcementPort.getBudgetUsage")(
      ({ projectId, requestId }) =>
        Effect.sync(() => {
          return {
            projectBudget: projectBudgets.get(projectId) ?? null,
            requestBudget: requestId !== undefined ? (requestBudgets.get(requestId) ?? null) : null,
          };
        }),
    ),
    recordUsage: Effect.fn("FakeBudgetEnforcementPort.recordUsage")(function* (delta) {
      if (
        (delta.turnsDelta ?? 0) < 0 ||
        (delta.durationMsDelta ?? 0) < 0 ||
        (delta.costUsdDelta ?? 0) < 0
      ) {
        return yield* new BudgetEnforcementPortError({
          reason: "invalid_input",
          message: "Budget usage deltas must be non-negative.",
        });
      }
      const nowMs = delta.nowMs ?? (yield* Clock.currentTimeMillis);
      const currentProj = projectBudgets.get(delta.projectId);
      const nextProj = currentProj !== undefined ? updateBudget(currentProj, delta, nowMs) : null;
      if (nextProj !== null) projectBudgets.set(delta.projectId, nextProj);

      const currentReq = requestBudgets.get(delta.requestId);
      const nextReq = currentReq !== undefined ? updateBudget(currentReq, delta, nowMs) : null;
      if (nextReq !== null) requestBudgets.set(delta.requestId, nextReq);

      const breachReason = nextReq?.exceededReason ?? nextProj?.exceededReason ?? null;
      return {
        projectBudget: nextProj,
        requestBudget: nextReq,
        breached: breachReason !== null,
        breachReason,
      };
    }),
    recordRunOutcome: Effect.fn("FakeBudgetEnforcementPort.recordRunOutcome")((outcome) =>
      Effect.sync(() => {
        outcomes.set(outcome.outcomeId, outcome);
        return outcome;
      }),
    ),
    listRunOutcomes: Effect.fn("FakeBudgetEnforcementPort.listRunOutcomes")(
      (filter?: ListRunOutcomesFilter) =>
        Effect.sync(() => {
          if (filter?.allowedProjectIds !== undefined && filter.allowedProjectIds.length === 0) {
            return [];
          }
          const allowedSet =
            filter?.allowedProjectIds !== undefined ? new Set(filter.allowedProjectIds) : null;
          let list = [...outcomes.values()].filter((row) => {
            if (filter?.projectId !== undefined && row.projectId !== filter.projectId) return false;
            if (allowedSet !== null && !allowedSet.has(row.projectId)) return false;
            if (filter?.workflowId !== undefined && row.workflowId !== filter.workflowId)
              return false;
            if (filter?.harnessFamily !== undefined && row.harnessFamily !== filter.harnessFamily) {
              return false;
            }
            if (filter?.sinceMs !== undefined && row.completedAtMs < filter.sinceMs) return false;
            return true;
          });
          list = list.toSorted((a, b) => a.completedAtMs - b.completedAtMs);
          if (filter?.limit !== undefined) {
            list = list.slice(0, filter.limit);
          }
          return list;
        }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(BudgetEnforcementPort, service),
  };
}

export interface FakeAuditLogController {
  readonly service: AuditLogPort["Service"];
  readonly layer: Layer.Layer<AuditLogPort>;
  /** Deliberately mutates a stored record in-place to verify tamper detection. */
  readonly tamperRecordSummaryForTest: (seq: number, tamperedSummary: string) => void;
}

export function makeFakeAuditLogPort(): FakeAuditLogController {
  const entries: Array<AuditEventRecord> = [];

  const service = AuditLogPort.of({
    append: Effect.fn("FakeAuditLogPort.append")(function* (input: AppendAuditEventInput) {
      if (!isValidSha256(input.payloadSha256)) {
        return yield* new AuditLogPortError({
          reason: "invalid_input",
          message: `Invalid payloadSha256: ${input.payloadSha256}`,
        });
      }
      const createdAtMs = input.createdAtMs ?? (yield* Clock.currentTimeMillis);
      const seq = entries.length + 1;
      const prev = entries.at(-1);
      const prevHash = prev?.recordHash ?? null;
      const recordHash = computeAuditRecordHash({
        seq,
        actorId: input.actorId,
        projectId: input.projectId,
        category: input.category,
        entityId: input.entityId,
        summary: input.summary,
        payloadSha256: input.payloadSha256,
        prevHash,
        createdAtMs,
      });
      const record: AuditEventRecord = {
        auditId: AuditEventId.make(`audit:${seq}`),
        seq,
        actorId: input.actorId,
        projectId: input.projectId,
        category: input.category,
        entityId: TrimmedNonEmptyString.make(input.entityId),
        summary: TrimmedNonEmptyString.make(input.summary),
        payloadSha256: input.payloadSha256,
        prevHash,
        recordHash,
        createdAtMs,
      };
      entries.push(record);
      return record;
    }),
    query: Effect.fn("FakeAuditLogPort.query")((filter?: QueryAuditLogFilter) =>
      Effect.sync(() => {
        if (filter?.allowedProjectIds !== undefined && filter.allowedProjectIds.length === 0) {
          return [];
        }
        const allowedSet =
          filter?.allowedProjectIds !== undefined ? new Set(filter.allowedProjectIds) : null;
        let matched = entries.filter((row) => {
          if (filter?.projectId !== undefined && row.projectId !== filter.projectId) return false;
          if (allowedSet !== null && (row.projectId === null || !allowedSet.has(row.projectId))) {
            return false;
          }
          if (filter?.actorId !== undefined && row.actorId !== filter.actorId) return false;
          if (filter?.category !== undefined && row.category !== filter.category) return false;
          if (filter?.entityId !== undefined && row.entityId !== filter.entityId) return false;
          if (filter?.sinceMs !== undefined && row.createdAtMs < filter.sinceMs) return false;
          if (filter?.untilMs !== undefined && row.createdAtMs > filter.untilMs) return false;
          if (filter?.afterSeq !== undefined && row.seq <= filter.afterSeq) return false;
          return true;
        });
        if (filter?.limit !== undefined) {
          matched = matched.slice(0, filter.limit);
        }
        return matched;
      }),
    ),
    verifyHashChain: Effect.fn("FakeAuditLogPort.verifyHashChain")(() =>
      Effect.sync(() => {
        let expectedPrevHash: Sha256Hex | null = null;
        for (let idx = 0; idx < entries.length; idx += 1) {
          const entry = entries[idx]!;
          const expectedSeq = idx + 1;
          if (entry.seq !== expectedSeq) {
            return {
              valid: false,
              checkedCount: idx + 1,
              brokenAtSeq: entry.seq,
              reason: `Expected seq ${expectedSeq}, found ${entry.seq}.`,
            };
          }
          if (entry.prevHash !== expectedPrevHash) {
            return {
              valid: false,
              checkedCount: idx + 1,
              brokenAtSeq: entry.seq,
              reason: `Broken prevHash link at seq ${entry.seq}.`,
            };
          }
          const computed = computeAuditRecordHash(entry);
          if (entry.recordHash !== undefined && entry.recordHash !== computed) {
            return {
              valid: false,
              checkedCount: idx + 1,
              brokenAtSeq: entry.seq,
              reason: `Record hash mismatch at seq ${entry.seq}.`,
            };
          }
          expectedPrevHash = computed;
        }
        return {
          valid: true,
          checkedCount: entries.length,
          brokenAtSeq: null,
          reason: null,
        };
      }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(AuditLogPort, service),
    tamperRecordSummaryForTest: (seq, tamperedSummary) => {
      const idx = entries.findIndex((entry) => entry.seq === seq);
      if (idx >= 0) {
        entries[idx] = {
          ...entries[idx]!,
          summary: TrimmedNonEmptyString.make(tamperedSummary),
        };
      }
    },
  };
}

export interface FakeDeletionHooksController {
  readonly service: DeletionHooksPort["Service"];
  readonly layer: Layer.Layer<DeletionHooksPort>;
  readonly deletedArtifacts: ReadonlyArray<DeletionHookArtifactEvent>;
  readonly deletedDecisions: ReadonlyArray<DeletionHookDecisionEvent>;
}

export function makeFakeDeletionHooksPort(options?: {
  readonly derivedCountPerArtifact?: number;
}): FakeDeletionHooksController {
  const deletedArtifacts: Array<DeletionHookArtifactEvent> = [];
  const deletedDecisions: Array<DeletionHookDecisionEvent> = [];
  const derivedCount = options?.derivedCountPerArtifact ?? 1;

  const service = DeletionHooksPort.of({
    onArtifactDeleted: Effect.fn("FakeDeletionHooksPort.onArtifactDeleted")((event) =>
      Effect.sync(() => {
        deletedArtifacts.push(event);
        return { purgedCount: derivedCount };
      }),
    ),
    onDecisionDeleted: Effect.fn("FakeDeletionHooksPort.onDecisionDeleted")((event) =>
      Effect.sync(() => {
        deletedDecisions.push(event);
        return { purgedCount: derivedCount };
      }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(DeletionHooksPort, service),
    deletedArtifacts,
    deletedDecisions,
  };
}

interface FakeSnapshotEntry {
  readonly snapshotId: string;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId | null;
  readonly createdAtMs: number;
}

export interface FakeRetentionDeletionController {
  readonly service: RetentionDeletionPort["Service"];
  readonly layer: Layer.Layer<RetentionDeletionPort>;
  readonly seedSnapshot: (entry: FakeSnapshotEntry) => void;
  readonly seedArtifact: (artifactId: ArtifactId, projectId: ProjectId) => void;
  readonly hasArtifact: (artifactId: ArtifactId) => boolean;
  readonly getTombstones: () => ReadonlyArray<{
    readonly artifactId: ArtifactId;
    readonly deletedAtMs: number;
    readonly actorId: SteeringAuthorId;
  }>;
}

export function makeFakeRetentionDeletionPort(options?: {
  readonly deletionHooks?: DeletionHooksPort["Service"];
}): FakeRetentionDeletionController {
  const policies = new Map<ProjectId, RetentionPolicy>();
  const holds = new Map<LegalHoldId, LegalHoldRecord>();
  const snapshots = new Map<string, FakeSnapshotEntry>();
  const artifacts = new Map<ArtifactId, ProjectId>();
  const tombstones: Array<{
    readonly artifactId: ArtifactId;
    readonly deletedAtMs: number;
    readonly actorId: SteeringAuthorId;
  }> = [];
  let holdSeq = 0;

  const findActiveHold = (
    targetKind: LegalHoldTargetKind,
    targetId: string,
    projectId?: ProjectId,
  ): LegalHoldRecord | undefined =>
    [...holds.values()].find(
      (hold) =>
        hold.releasedAtMs === null &&
        hold.targetKind === targetKind &&
        hold.targetId === targetId &&
        (projectId === undefined || hold.projectId === projectId),
    );

  const service = RetentionDeletionPort.of({
    setRetentionPolicy: Effect.fn("FakeRetentionDeletionPort.setRetentionPolicy")(
      function* (policy) {
        const updatedAtMs = policy.updatedAtMs ?? (yield* Clock.currentTimeMillis);
        const stored: RetentionPolicy = { ...policy, updatedAtMs };
        policies.set(policy.projectId, stored);
        return stored;
      },
    ),
    getRetentionPolicy: Effect.fn("FakeRetentionDeletionPort.getRetentionPolicy")((projectId) =>
      Effect.sync(() => {
        return Option.fromUndefinedOr(policies.get(projectId));
      }),
    ),
    sweepExpiredSnapshots: Effect.fn("FakeRetentionDeletionPort.sweepExpiredSnapshots")(
      (nowMs, projectId) =>
        Effect.sync(() => {
          const sweptSnapshotIds: Array<string> = [];
          const skippedUnderHoldIds: Array<string> = [];
          for (const snap of Array.from(snapshots.values())) {
            if (projectId !== undefined && snap.projectId !== projectId) continue;
            const policy = policies.get(snap.projectId);
            const retentionDays = policy?.ambientSnapshotRetentionDays ?? 7;
            const cutoffMs = nowMs - retentionDays * 86_400_000;
            if (snap.createdAtMs > cutoffMs) continue;
            const requestHold =
              snap.requestId !== null
                ? findActiveHold("request", snap.requestId, snap.projectId)
                : undefined;
            const artifactHold = findActiveHold("artifact", snap.snapshotId, snap.projectId);
            if (requestHold !== undefined || artifactHold !== undefined) {
              skippedUnderHoldIds.push(snap.snapshotId);
              continue;
            }
            snapshots.delete(snap.snapshotId);
            sweptSnapshotIds.push(snap.snapshotId);
          }
          return { sweptSnapshotIds, skippedUnderHoldIds, sweptAtMs: nowMs };
        }),
    ),
    deleteArtifactCascade: Effect.fn("FakeRetentionDeletionPort.deleteArtifactCascade")(function* (
      input: DeleteArtifactCascadeInput,
    ) {
      const hold = findActiveHold("artifact", input.artifactId, input.projectId);
      if (hold !== undefined) {
        return {
          artifactId: input.artifactId,
          deleted: false,
          blockedByHoldId: hold.holdId,
          purgedDerivedCount: 0,
          tombstoneRecordedAtMs: null,
        };
      }
      const deletedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      artifacts.delete(input.artifactId);
      let purgedDerivedCount = 0;
      const hooksOpt =
        options?.deletionHooks !== undefined
          ? Option.some(options.deletionHooks)
          : yield* Effect.serviceOption(DeletionHooksPort);
      if (Option.isSome(hooksOpt)) {
        const res = yield* hooksOpt.value.onArtifactDeleted({
          artifactId: input.artifactId,
          projectId: input.projectId,
          actorId: input.actorId,
          reason: input.reason,
          deletedAtMs,
        });
        purgedDerivedCount += res.purgedCount;
      }
      tombstones.push({
        artifactId: input.artifactId,
        deletedAtMs,
        actorId: input.actorId,
      });
      return {
        artifactId: input.artifactId,
        deleted: true,
        blockedByHoldId: null,
        purgedDerivedCount,
        tombstoneRecordedAtMs: deletedAtMs,
      };
    }),
    placeLegalHold: Effect.fn("FakeRetentionDeletionPort.placeLegalHold")(function* (
      input: PlaceLegalHoldInput,
    ) {
      holdSeq += 1;
      const createdAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const hold: LegalHoldRecord = {
        holdId: LegalHoldId.make(`hold:${holdSeq}`),
        projectId: input.projectId,
        targetKind: input.targetKind,
        targetId: TrimmedNonEmptyString.make(input.targetId),
        ownerId: input.ownerId,
        reason: TrimmedNonEmptyString.make(input.reason),
        createdAtMs,
        releasedAtMs: null,
      };
      holds.set(hold.holdId, hold);
      return hold;
    }),
    releaseLegalHold: Effect.fn("FakeRetentionDeletionPort.releaseLegalHold")(function* (
      input: ReleaseLegalHoldInput,
    ) {
      const existing = holds.get(input.holdId);
      if (existing === undefined || existing.projectId !== input.projectId) {
        return yield* new RetentionDeletionPortError({
          reason: "not_found",
          holdId: input.holdId,
          message: `Legal hold ${input.holdId} not found in project ${input.projectId}.`,
        });
      }
      const releasedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const updated: LegalHoldRecord = { ...existing, releasedAtMs };
      holds.set(input.holdId, updated);
      return updated;
    }),
    isUnderLegalHold: Effect.fn("FakeRetentionDeletionPort.isUnderLegalHold")(
      ({ projectId, targetKind, targetId }) =>
        Effect.sync(() => {
          return Option.fromUndefinedOr(findActiveHold(targetKind, targetId, projectId));
        }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(RetentionDeletionPort, service),
    seedSnapshot: (entry) => {
      snapshots.set(entry.snapshotId, entry);
    },
    seedArtifact: (artifactId, projectId) => {
      artifacts.set(artifactId, projectId);
    },
    hasArtifact: (artifactId) => artifacts.has(artifactId),
    getTombstones: () => [...tombstones],
  };
}

export interface FakeReadOnlyRecoveryGuardController {
  readonly service: ReadOnlyRecoveryGuardPort["Service"];
  readonly layer: Layer.Layer<ReadOnlyRecoveryGuardPort>;
}

export function makeFakeReadOnlyRecoveryGuardPort(): FakeReadOnlyRecoveryGuardController {
  let state: CoordinatorRecoveryMode = {
    mode: "normal",
    restoredFromBackupId: null,
    pendingReconciliationRequestIds: [],
    missingBlobCount: 0,
    enteredAtMs: null,
  };

  const service = ReadOnlyRecoveryGuardPort.of({
    getRecoveryStatus: Effect.fn("FakeReadOnlyRecoveryGuardPort.getRecoveryStatus")(() =>
      Effect.sync(() => {
        return state;
      }),
    ),
    assertWriteAllowed: Effect.fn("FakeReadOnlyRecoveryGuardPort.assertWriteAllowed")(
      (requestId: FactoryRequestId) =>
        Effect.sync(() => {
          if (state.mode === "normal") {
            return { allowed: true, mode: "normal" as const, reason: null };
          }
          const isPending = state.pendingReconciliationRequestIds.includes(requestId);
          const reason = isPending
            ? `Request ${requestId} is locked in read-only recovery pending post-restore reconciliation (backup ${state.restoredFromBackupId ?? "unknown"}).`
            : state.missingBlobCount > 0
              ? `Coordinator is in read-only recovery with ${state.missingBlobCount} missing blob(s).`
              : `Coordinator is in read-only recovery pending reconciliation of ${state.pendingReconciliationRequestIds.length} request(s).`;
          return { allowed: false, mode: "read_only_recovery" as const, reason };
        }),
    ),
    enterReadOnlyRecovery: Effect.fn("FakeReadOnlyRecoveryGuardPort.enterReadOnlyRecovery")(
      function* (input: EnterReadOnlyRecoveryInput) {
        const enteredAtMs = input.enteredAtMs ?? (yield* Clock.currentTimeMillis);
        state = {
          mode: "read_only_recovery",
          restoredFromBackupId: input.backupId,
          pendingReconciliationRequestIds: [...new Set(input.pendingRequestIds)],
          missingBlobCount: input.missingBlobCount ?? 0,
          enteredAtMs,
        };
        return state;
      },
    ),
    reconcileRequestManual: Effect.fn("FakeReadOnlyRecoveryGuardPort.reconcileRequestManual")(
      function* (input: ReconcileRequestManualInput) {
        if (!state.pendingReconciliationRequestIds.includes(input.requestId)) {
          return yield* new ReadOnlyRecoveryGuardPortError({
            reason: "not_found",
            message: `Request ${input.requestId} is not pending post-restore reconciliation.`,
          });
        }
        const remaining = state.pendingReconciliationRequestIds.filter(
          (id) => id !== input.requestId,
        );
        const canResumeNormal = remaining.length === 0 && state.missingBlobCount === 0;
        state = {
          ...state,
          mode: canResumeNormal ? "normal" : "read_only_recovery",
          pendingReconciliationRequestIds: remaining,
        };
        return state;
      },
    ),
  });

  return {
    service,
    layer: Layer.succeed(ReadOnlyRecoveryGuardPort, service),
  };
}

export interface FakeBlobStorageBackendController {
  readonly service: BlobStorageBackendPort["Service"];
  readonly layer: Layer.Layer<BlobStorageBackendPort>;
  readonly count: () => number;
}

export function makeFakeBlobStorageBackendPort(): FakeBlobStorageBackendController {
  const blobs = new Map<Sha256Hex, Uint8Array>();

  const validateKey = (sha256: Sha256Hex) =>
    isValidSha256(sha256)
      ? Effect.void
      : Effect.fail(
          new BlobStorageBackendPortError({
            reason: "invalid_key",
            sha256,
            message: `Invalid SHA-256 blob key: ${sha256}`,
          }),
        );

  const service = BlobStorageBackendPort.of({
    putBlob: Effect.fn("FakeBlobStorageBackendPort.putBlob")(function* (sha256, bytes) {
      yield* validateKey(sha256);
      blobs.set(sha256, new Uint8Array(bytes));
    }),
    getBlob: Effect.fn("FakeBlobStorageBackendPort.getBlob")(function* (sha256) {
      yield* validateKey(sha256);
      const found = blobs.get(sha256);
      return found === undefined ? Option.none() : Option.some(new Uint8Array(found));
    }),
    deleteBlob: Effect.fn("FakeBlobStorageBackendPort.deleteBlob")(function* (sha256) {
      yield* validateKey(sha256);
      return blobs.delete(sha256);
    }),
    hasBlob: Effect.fn("FakeBlobStorageBackendPort.hasBlob")(function* (sha256) {
      yield* validateKey(sha256);
      return blobs.has(sha256);
    }),
  });

  return {
    service,
    layer: Layer.succeed(BlobStorageBackendPort, service),
    count: () => blobs.size,
  };
}

export interface FakeHarnessCapabilityPolicyController {
  readonly service: HarnessCapabilityPolicyPort["Service"];
  readonly layer: Layer.Layer<HarnessCapabilityPolicyPort>;
}

export function makeFakeHarnessCapabilityPolicyPort(): FakeHarnessCapabilityPolicyController {
  const rows = new Map<string, CompatibilityMatrixRow>();

  const rowKey = (family: ProviderFamily, harnessName: string, os: WorkerOs) =>
    `${family}\0${harnessName}\0${os}`;

  const findRow = (family: ProviderFamily, os: WorkerOs, harnessName?: string) => {
    if (harnessName !== undefined) {
      return rows.get(rowKey(family, harnessName, os));
    }
    return [...rows.values()].find((row) => row.family === family && row.os === os);
  };

  const service = HarnessCapabilityPolicyPort.of({
    assertEligibleForRole: Effect.fn("FakeHarnessCapabilityPolicyPort.assertEligibleForRole")(
      function* (input: AssertHarnessRoleEligibilityInput) {
        const row = findRow(input.family, input.os, input.harnessName);
        if (row === undefined || row.profile === null) {
          return yield* new HarnessCapabilityPolicyPortError({
            reason: "not_found",
            family: input.family,
            os: input.os,
            message: `No qualified harness capability profile recorded for ${input.family} on ${input.os}.`,
          });
        }
        if (!row.enabledForDeployment) {
          return yield* new HarnessCapabilityPolicyPortError({
            reason: "provider_disabled",
            family: input.family,
            os: input.os,
            message: `Provider family ${input.family} on ${input.os} is disabled for this deployment.`,
          });
        }
        // R22 / E-1 / E-2 hard invariant: a noninteractive harness can NEVER accept an interactive builder role.
        if (
          input.role === "builder" &&
          input.interactiveRequired &&
          row.profile.track === "noninteractive"
        ) {
          return yield* new HarnessCapabilityPolicyPortError({
            reason: "noninteractive_builder_forbidden",
            family: input.family,
            os: input.os,
            message: `Harness ${row.harnessName} (${input.family}) is qualified as noninteractive and cannot accept an interactive builder assignment.`,
          });
        }
        if (!row.profile.supportedRoles.includes(input.role as FactoryAgentRole)) {
          return yield* new HarnessCapabilityPolicyPortError({
            reason: "unsupported_role",
            family: input.family,
            os: input.os,
            message: `Harness ${row.harnessName} (${input.family}) does not support role "${input.role}".`,
          });
        }
        return {
          eligible: true,
          track: row.profile.track,
          reason: null,
        };
      },
    ),
    recordQualificationResult: Effect.fn(
      "FakeHarnessCapabilityPolicyPort.recordQualificationResult",
    )(function* (profile: HarnessCapabilityProfile, options) {
      const updatedAtMs = options?.updatedAtMs ?? (yield* Clock.currentTimeMillis);
      const status =
        profile.recovery && profile.evidenceAccess
          ? profile.unsupportedNotes.length === 0
            ? ("qualified" as const)
            : ("partial" as const)
          : ("failed" as const);
      const existing = rows.get(rowKey(profile.family, profile.harnessName, profile.os));
      const row: CompatibilityMatrixRow = {
        family: profile.family,
        harnessName: profile.harnessName,
        os: profile.os,
        status,
        enabledForDeployment:
          options?.enabledForDeployment ?? existing?.enabledForDeployment ?? true,
        profile,
        updatedAtMs,
      };
      rows.set(rowKey(profile.family, profile.harnessName, profile.os), row);
      return row;
    }),
    listMatrixRows: Effect.fn("FakeHarnessCapabilityPolicyPort.listMatrixRows")(
      (filter?: ListCompatibilityMatrixFilter) =>
        Effect.sync(() => {
          return [...rows.values()]
            .filter((row) => {
              if (filter?.family !== undefined && row.family !== filter.family) return false;
              if (filter?.os !== undefined && row.os !== filter.os) return false;
              if (filter?.enabledOnly === true && !row.enabledForDeployment) return false;
              return true;
            })
            .toSorted((a, b) =>
              `${a.family}:${a.os}:${a.harnessName}`.localeCompare(
                `${b.family}:${b.os}:${b.harnessName}`,
              ),
            );
        }),
    ),
    getHarnessProfile: Effect.fn("FakeHarnessCapabilityPolicyPort.getHarnessProfile")(
      ({ family, os, harnessName }) =>
        Effect.sync(() => {
          return Option.fromUndefinedOr(findRow(family, os, harnessName));
        }),
    ),
    setDeploymentProviderEnabled: Effect.fn(
      "FakeHarnessCapabilityPolicyPort.setDeploymentProviderEnabled",
    )(function* (input: SetDeploymentProviderEnabledInput) {
      const updatedAtMs = input.updatedAtMs ?? (yield* Clock.currentTimeMillis);
      const updated: Array<CompatibilityMatrixRow> = [];
      for (const [key, row] of rows.entries()) {
        if (row.family !== input.family) continue;
        if (input.os !== undefined && row.os !== input.os) continue;
        const next: CompatibilityMatrixRow = {
          ...row,
          enabledForDeployment: input.enabled,
          updatedAtMs,
        };
        rows.set(key, next);
        updated.push(next);
      }
      return updated;
    }),
  });

  return {
    service,
    layer: Layer.succeed(HarnessCapabilityPolicyPort, service),
  };
}

export interface FakeEPortsBundle {
  readonly orgRolePolicy: FakeOrgRolePolicyController;
  readonly credentialStatus: FakeCredentialStatusController;
  readonly budgetEnforcement: FakeBudgetEnforcementController;
  readonly auditLog: FakeAuditLogController;
  readonly deletionHooks: FakeDeletionHooksController;
  readonly retentionDeletion: FakeRetentionDeletionController;
  readonly readOnlyRecoveryGuard: FakeReadOnlyRecoveryGuardController;
  readonly blobStorage: FakeBlobStorageBackendController;
  readonly harnessCapabilityPolicy: FakeHarnessCapabilityPolicyController;
  readonly layer: Layer.Layer<
    | OrgRolePolicyPort
    | CredentialStatusPort
    | BudgetEnforcementPort
    | AuditLogPort
    | DeletionHooksPort
    | RetentionDeletionPort
    | ReadOnlyRecoveryGuardPort
    | BlobStorageBackendPort
    | HarnessCapabilityPolicyPort
  >;
}

export function makeFakeEPortsBundle(): FakeEPortsBundle {
  const orgRolePolicy = makeFakeOrgRolePolicyPort();
  const credentialStatus = makeFakeCredentialStatusPort();
  const budgetEnforcement = makeFakeBudgetEnforcementPort();
  const auditLog = makeFakeAuditLogPort();
  const deletionHooks = makeFakeDeletionHooksPort();
  const retentionDeletion = makeFakeRetentionDeletionPort({
    deletionHooks: deletionHooks.service,
  });
  const readOnlyRecoveryGuard = makeFakeReadOnlyRecoveryGuardPort();
  const blobStorage = makeFakeBlobStorageBackendPort();
  const harnessCapabilityPolicy = makeFakeHarnessCapabilityPolicyPort();

  const layer = Layer.mergeAll(
    orgRolePolicy.layer,
    credentialStatus.layer,
    budgetEnforcement.layer,
    auditLog.layer,
    deletionHooks.layer,
    retentionDeletion.layer,
    readOnlyRecoveryGuard.layer,
    blobStorage.layer,
    harnessCapabilityPolicy.layer,
  );

  return {
    orgRolePolicy,
    credentialStatus,
    budgetEnforcement,
    auditLog,
    deletionHooks,
    retentionDeletion,
    readOnlyRecoveryGuard,
    blobStorage,
    harnessCapabilityPolicy,
    layer,
  };
}
