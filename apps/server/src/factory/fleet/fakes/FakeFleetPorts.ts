// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic in-memory SHA-256 digest for tests.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryLeaseFence, type FactoryRequestId } from "@t3tools/contracts/factory";
import { CheckpointManifest, FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import {
  LeaseId,
  SlotId,
  WorkerCredentialId,
  WorkerId,
  type AffinityReassignmentReason,
  type LeaseRecord,
  type PlacementHistoryEntry,
  type RequestPlacementView,
  type SchedulerQueueState,
  type SlotPoolKind,
  type WorkerCapability,
  type WorkerDescriptor,
  type WorkerIsolationMode,
  type WorkerOs,
} from "@t3tools/contracts/factoryFleet";
import type {
  FactoryProjectRole,
  ProjectAccessAction,
  ProjectMemberEntry,
  ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import {
  CheckpointPort,
  CheckpointPortError,
  type RestoreCheckpointResult,
} from "../checkpoints/CheckpointPort.ts";
import {
  IsolationProbePort,
  type HostIsolationProbeResult,
  type InteractiveSlotTeardownReport,
  type PreparedProjectBoundary,
} from "../isolation/IsolationProbePort.ts";
import {
  LeaseFenceVerifierPort,
  type LeaseFenceVerificationResult,
} from "../leases/LeaseFenceVerifierPort.ts";
import { LeasePort, LeasePortError } from "../leases/LeasePort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import {
  SchedulerPort,
  SchedulerPortError,
  type RequestSlotResult,
  type SlotRecord,
} from "../scheduler/SchedulerPort.ts";
import {
  WorkerRegistryError,
  WorkerRegistryPort,
  type IssuedWorkerCredential,
  type WorkerWorkspaceWipeRecord,
} from "../registry/WorkerRegistryPort.ts";

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const decodeCheckpointManifest = Schema.decodeUnknownSync(CheckpointManifest);
const isWorkerRegistryError = Schema.is(WorkerRegistryError);
const isLeasePortError = Schema.is(LeasePortError);
const isSchedulerPortError = Schema.is(SchedulerPortError);
const isCheckpointPortError = Schema.is(CheckpointPortError);

const SECRET_PATTERNS: ReadonlyArray<{ readonly name: string; readonly regex: RegExp }> = [
  { name: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "github_pat", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "openai_or_stripe_key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "private_key_pem", regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { name: "bearer_token", regex: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/ },
  {
    name: "secret_env_assignment",
    regex: /\b(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|CLIENT_SECRET|PASSWORD)\s*=\s*\S{6,}/i,
  },
  { name: "dotenv_file_diff", regex: /^(?:\+\+\+|---)\s+[ab]\/(?:.*\/)?\.env(?:\.|$)/m },
];

const scanCheckpointForSecrets = (text: string): string | null => {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.regex.test(text)) return pattern.name;
  }
  return null;
};

const REVOCATION_AUDIT_NOTE =
  "Worker revoked immediately: future check-ins, leases, credential minting, and artifact reads are denied. Bytes already downloaded prior to revocation cannot be cryptographically recalled; workspace wipe directive queued.";

export interface FakeWorkerRegistryHandle {
  readonly service: WorkerRegistryPort["Service"];
  readonly snapshot: () => ReadonlyArray<WorkerDescriptor>;
  readonly tokenFor: (workerId: WorkerId) => string | undefined;
  readonly wipesFor: (workerId: WorkerId) => ReadonlyArray<WorkerWorkspaceWipeRecord>;
  readonly setWorkerStatusForTest: (workerId: WorkerId, status: WorkerDescriptor["status"]) => void;
}

export function makeFakeWorkerRegistry(options?: {
  readonly now?: () => number;
}): FakeWorkerRegistryHandle {
  let seq = 0;
  const nextNow = () => (options?.now ? options.now() : 1_700_000_000_000 + ++seq * 1_000);
  const workers = new Map<string, WorkerDescriptor>();
  const tokens = new Map<string, string>();
  const pendingWipes = new Set<string>();
  const wipes = new Map<string, Array<WorkerWorkspaceWipeRecord>>();
  const credentials = new Map<string, IssuedWorkerCredential>();

  const service: WorkerRegistryPort["Service"] = {
    enroll: (input) =>
      Effect.try({
        try: () => {
          const workerId = input.workerId ?? WorkerId.make(`worker:${++seq}`);
          if (workers.has(workerId)) {
            throw new WorkerRegistryError({
              reason: "already_exists",
              workerId,
              message: `Worker ${workerId} is already enrolled.`,
            });
          }
          const enrolledAtMs = input.enrolledAtMs ?? nextNow();
          const worker: WorkerDescriptor = {
            workerId,
            hostName: input.hostName,
            os: input.os,
            labels: { ...input.labels },
            allowedProjectIds:
              input.allowedProjectIds === undefined ? null : input.allowedProjectIds,
            capabilities: [...input.capabilities],
            interactiveSlotsTotal: input.interactiveSlotsTotal,
            headlessSlotsTotal: input.headlessSlotsTotal,
            status: "active",
            isolationMode: input.isolationMode ?? "os_user_and_exclusive_slot",
            enrolledAtMs,
            lastCheckInAtMs: null,
            clockOffsetMs: null,
            clockUncertaintyMs: null,
          };
          const credentialId = WorkerCredentialId.make(`wcred:${++seq}`);
          const enrollmentToken = TrimmedNonEmptyString.make(`wktok:${workerId}:${seq}`);
          workers.set(workerId, worker);
          tokens.set(workerId, enrollmentToken);
          return { worker, enrollmentToken, credentialId };
        },
        catch: (cause) =>
          isWorkerRegistryError(cause)
            ? cause
            : new WorkerRegistryError({
                reason: "store",
                message: `Worker enrollment failed: ${String(cause)}`,
              }),
      }),

    checkIn: (input) =>
      Effect.try({
        try: () => {
          const existing = workers.get(input.workerId);
          if (existing === undefined) {
            throw new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `Worker ${input.workerId} not found.`,
            });
          }
          if (existing.status === "revoked") {
            throw new WorkerRegistryError({
              reason: "worker_revoked",
              workerId: input.workerId,
              message: `Worker ${input.workerId} has been revoked.`,
            });
          }
          const expectedToken = tokens.get(input.workerId);
          if (expectedToken === undefined || expectedToken !== input.bearerToken) {
            throw new WorkerRegistryError({
              reason: "invalid_token",
              workerId: input.workerId,
              message: `Invalid bearer token for worker ${input.workerId}.`,
            });
          }
          const checkedInAtMs = input.checkedInAtMs ?? nextNow();
          const updated: WorkerDescriptor = {
            ...existing,
            capabilities:
              input.reportedCapabilities !== undefined
                ? [...input.reportedCapabilities]
                : existing.capabilities,
            lastCheckInAtMs: checkedInAtMs,
            clockOffsetMs: input.clockOffsetMs ?? existing.clockOffsetMs,
            clockUncertaintyMs: input.clockUncertaintyMs ?? existing.clockUncertaintyMs,
          };
          workers.set(input.workerId, updated);
          return {
            worker: updated,
            wipePending: pendingWipes.has(input.workerId),
            serverTimeMs: checkedInAtMs,
          };
        },
        catch: (cause) =>
          isWorkerRegistryError(cause)
            ? cause
            : new WorkerRegistryError({
                reason: "store",
                message: `Worker check-in failed: ${String(cause)}`,
              }),
      }),

    updateLabels: (input) =>
      Effect.try({
        try: () => {
          const existing = workers.get(input.workerId);
          if (existing === undefined) {
            throw new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `Worker ${input.workerId} not found.`,
            });
          }
          if (existing.status === "revoked") {
            throw new WorkerRegistryError({
              reason: "worker_revoked",
              workerId: input.workerId,
              message: `Cannot update labels on revoked worker ${input.workerId}.`,
            });
          }
          const updated: WorkerDescriptor = {
            ...existing,
            labels: { ...input.labels },
            allowedProjectIds:
              input.allowedProjectIds === undefined
                ? existing.allowedProjectIds
                : input.allowedProjectIds,
            capabilities:
              input.capabilities === undefined ? existing.capabilities : [...input.capabilities],
          };
          workers.set(input.workerId, updated);
          return updated;
        },
        catch: (cause) =>
          isWorkerRegistryError(cause)
            ? cause
            : new WorkerRegistryError({
                reason: "store",
                message: `Update worker labels failed: ${String(cause)}`,
              }),
      }),

    drain: (workerId) =>
      Effect.try({
        try: () => {
          const existing = workers.get(workerId);
          if (existing === undefined) {
            throw new WorkerRegistryError({
              reason: "not_found",
              workerId,
              message: `Worker ${workerId} not found.`,
            });
          }
          if (existing.status === "revoked") {
            throw new WorkerRegistryError({
              reason: "worker_revoked",
              workerId,
              message: `Revoked worker ${workerId} cannot be drained.`,
            });
          }
          const updated: WorkerDescriptor = { ...existing, status: "draining" };
          workers.set(workerId, updated);
          return updated;
        },
        catch: (cause) =>
          isWorkerRegistryError(cause)
            ? cause
            : new WorkerRegistryError({
                reason: "store",
                message: `Drain worker failed: ${String(cause)}`,
              }),
      }),

    revoke: (workerId) =>
      Effect.try({
        try: () => {
          const existing = workers.get(workerId);
          if (existing === undefined) {
            throw new WorkerRegistryError({
              reason: "not_found",
              workerId,
              message: `Worker ${workerId} not found.`,
            });
          }
          const updated: WorkerDescriptor = { ...existing, status: "revoked" };
          workers.set(workerId, updated);
          pendingWipes.add(workerId);
          return {
            worker: updated,
            wipeRequested: true,
            auditNote: REVOCATION_AUDIT_NOTE,
          };
        },
        catch: (cause) =>
          isWorkerRegistryError(cause)
            ? cause
            : new WorkerRegistryError({
                reason: "store",
                message: `Revoke worker failed: ${String(cause)}`,
              }),
      }),

    recordWorkspaceWipe: (input) =>
      Effect.try({
        try: () => {
          if (!workers.has(input.workerId)) {
            throw new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `Worker ${input.workerId} not found.`,
            });
          }
          const record: WorkerWorkspaceWipeRecord = {
            workerId: input.workerId,
            wipedAtMs: input.wipedAtMs ?? nextNow(),
            verifiedClean: input.verifiedClean,
            note: input.note ?? null,
          };
          const list = wipes.get(input.workerId) ?? [];
          list.push(record);
          wipes.set(input.workerId, list);
          if (input.verifiedClean) {
            pendingWipes.delete(input.workerId);
          }
          return record;
        },
        catch: (cause) =>
          isWorkerRegistryError(cause)
            ? cause
            : new WorkerRegistryError({
                reason: "store",
                message: `Record workspace wipe failed: ${String(cause)}`,
              }),
      }),

    getWorker: (workerId) => Effect.sync(() => Option.fromNullishOr(workers.get(workerId))),

    listWorkers: (filter) =>
      Effect.sync(() =>
        [...workers.values()].filter((worker) => {
          if (filter?.status !== undefined && worker.status !== filter.status) return false;
          if (filter?.os !== undefined && worker.os !== filter.os) return false;
          if (
            filter?.projectId !== undefined &&
            worker.allowedProjectIds !== null &&
            !worker.allowedProjectIds.includes(filter.projectId)
          ) {
            return false;
          }
          return true;
        }),
      ),

    issueShortLivedCredential: (input) =>
      Effect.try({
        try: () => {
          const worker = workers.get(input.workerId);
          if (worker === undefined) {
            throw new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `Worker ${input.workerId} not found.`,
            });
          }
          if (worker.status === "revoked") {
            throw new WorkerRegistryError({
              reason: "worker_revoked",
              workerId: input.workerId,
              message: `Refusing to mint credential for revoked worker ${input.workerId}.`,
            });
          }
          if (
            worker.allowedProjectIds !== null &&
            !worker.allowedProjectIds.includes(input.projectId)
          ) {
            throw new WorkerRegistryError({
              reason: "invalid_input",
              workerId: input.workerId,
              message: `Worker ${input.workerId} is not allowed to access project ${input.projectId}.`,
            });
          }
          const issuedAtMs = input.nowMs ?? nextNow();
          const ttlMs = input.ttlMs ?? 300_000;
          const credentialId = WorkerCredentialId.make(`projcred:${++seq}`);
          const issued: IssuedWorkerCredential = {
            credentialId,
            workerId: input.workerId,
            projectId: input.projectId,
            token: TrimmedNonEmptyString.make(`short:${input.workerId}:${input.projectId}:${seq}`),
            issuedAtMs,
            expiresAtMs: issuedAtMs + ttlMs,
          };
          credentials.set(credentialId, issued);
          return issued;
        },
        catch: (cause) =>
          isWorkerRegistryError(cause)
            ? cause
            : new WorkerRegistryError({
                reason: "store",
                message: `Issue short-lived credential failed: ${String(cause)}`,
              }),
      }),

    authenticateWorkerToken: (workerId, bearerToken, authOptions) =>
      Effect.try({
        try: () => {
          const worker = workers.get(workerId);
          if (worker === undefined) {
            throw new WorkerRegistryError({
              reason: "not_found",
              workerId,
              message: `Worker ${workerId} not found.`,
            });
          }
          if (worker.status === "revoked" && authOptions?.allowRevoked !== true) {
            throw new WorkerRegistryError({
              reason: "worker_revoked",
              workerId,
              message: `Worker ${workerId} is revoked.`,
            });
          }
          if (tokens.get(workerId) !== bearerToken) {
            throw new WorkerRegistryError({
              reason: "invalid_token",
              workerId,
              message: `Invalid bearer token for worker ${workerId}.`,
            });
          }
          return worker;
        },
        catch: (cause) =>
          isWorkerRegistryError(cause)
            ? cause
            : new WorkerRegistryError({
                reason: "store",
                message: `Authenticate worker failed: ${String(cause)}`,
              }),
      }),
  };

  return {
    service,
    snapshot: () => [...workers.values()],
    tokenFor: (workerId) => tokens.get(workerId),
    wipesFor: (workerId) => [...(wipes.get(workerId) ?? [])],
    setWorkerStatusForTest: (workerId, status) => {
      const existing = workers.get(workerId);
      if (existing !== undefined) {
        workers.set(workerId, { ...existing, status });
      }
    },
  };
}

export interface FakeLeaseStoreHandle {
  readonly service: LeasePort["Service"];
  readonly fenceVerifier: LeaseFenceVerifierPort["Service"];
  readonly snapshot: () => ReadonlyArray<LeaseRecord>;
}

export function makeFakeLeaseStore(options?: {
  readonly workerRegistry?: FakeWorkerRegistryHandle;
  readonly now?: () => number;
}): FakeLeaseStoreHandle {
  let seq = 0;
  let currentNowMs = 1_700_000_000_000;
  const now = (explicitMs?: number) => {
    if (explicitMs !== undefined) {
      currentNowMs = explicitMs;
      return explicitMs;
    }
    if (options?.now) return options.now();
    currentNowMs += 1_000;
    return currentNowMs;
  };
  const leases = new Map<string, LeaseRecord>();
  const activeLeaseByStep = new Map<string, string>();
  const fenceCounterByStep = new Map<string, number>();

  const getWorkerStatus = (workerId: WorkerId): WorkerDescriptor["status"] | null => {
    const match = options?.workerRegistry?.snapshot().find((w) => w.workerId === workerId);
    return match?.status ?? null;
  };

  const isLeaseActive = (lease: LeaseRecord, atMs: number): boolean =>
    lease.revokedAtMs === null && lease.releasedAtMs === null && lease.expiresAtMs > atMs;

  const verifyFenceSync = (input: {
    readonly stepId: string;
    readonly attemptId?: string;
    readonly fenceToken: number;
    readonly workerId?: WorkerId;
    readonly emitterId?: string;
    readonly nowMs?: number;
  }): LeaseFenceVerificationResult => {
    const atMs = input.nowMs ?? (options?.now ? options.now() : currentNowMs);
    if (input.workerId !== undefined && getWorkerStatus(input.workerId) === "revoked") {
      return {
        valid: false,
        reason: "worker_revoked",
        message: `Worker ${input.workerId} is revoked.`,
      };
    }
    const activeId = activeLeaseByStep.get(input.stepId);
    if (activeId === undefined) {
      const stepLeases = [...leases.values()].filter((l) => l.stepId === input.stepId);
      const matching = stepLeases.find((l) => l.fenceToken === input.fenceToken);
      if (matching?.revokedAtMs !== null && matching !== undefined) {
        return {
          valid: false,
          reason: "lease_revoked",
          message: `Lease ${matching.leaseId} for step ${input.stepId} was revoked.`,
        };
      }
      if (matching !== undefined && matching.expiresAtMs <= atMs) {
        return {
          valid: false,
          reason: "lease_expired",
          message: `Lease ${matching.leaseId} for step ${input.stepId} has expired.`,
        };
      }
      return {
        valid: false,
        reason: "not_found",
        message: `No active lease exists for step ${input.stepId}.`,
      };
    }
    const active = leases.get(activeId);
    if (active === undefined) {
      return {
        valid: false,
        reason: "not_found",
        message: `Active lease ${activeId} missing.`,
      };
    }
    if (getWorkerStatus(active.workerId) === "revoked") {
      return {
        valid: false,
        reason: "worker_revoked",
        message: `Lease owner worker ${active.workerId} is revoked.`,
      };
    }
    if (active.revokedAtMs !== null) {
      return {
        valid: false,
        reason: "lease_revoked",
        message: `Lease ${active.leaseId} has been revoked.`,
      };
    }
    if (active.expiresAtMs <= atMs) {
      return {
        valid: false,
        reason: "lease_expired",
        message: `Lease ${active.leaseId} expired at ${active.expiresAtMs}.`,
      };
    }
    if (active.fenceToken !== input.fenceToken) {
      return {
        valid: false,
        reason: "stale_fence",
        message: `Stale fence ${input.fenceToken}; current active fence for ${input.stepId} is ${active.fenceToken}.`,
      };
    }
    if (input.attemptId !== undefined && active.attemptId !== input.attemptId) {
      return {
        valid: false,
        reason: "stale_fence",
        message: `Attempt ${input.attemptId} does not match active lease attempt ${active.attemptId}.`,
      };
    }
    if (input.workerId !== undefined && active.workerId !== input.workerId) {
      return {
        valid: false,
        reason: "stale_fence",
        message: `Worker ${input.workerId} does not own active lease for ${input.stepId}.`,
      };
    }
    if (input.emitterId !== undefined && active.emitterId !== input.emitterId) {
      return {
        valid: false,
        reason: "stale_fence",
        message: `Emitter ${input.emitterId} does not match active lease emitter ${active.emitterId}.`,
      };
    }
    return { valid: true };
  };

  const service: LeasePort["Service"] = {
    acquire: (input) =>
      Effect.try({
        try: () => {
          const workerStatus = getWorkerStatus(input.workerId);
          if (workerStatus === "revoked") {
            throw new LeasePortError({
              reason: "worker_revoked",
              message: `Revoked worker ${input.workerId} cannot acquire a lease.`,
            });
          }
          if (workerStatus === "draining") {
            throw new LeasePortError({
              reason: "worker_draining",
              message: `Draining worker ${input.workerId} cannot acquire new leases.`,
            });
          }
          const atMs = now(input.nowMs);
          const currentActiveId = activeLeaseByStep.get(input.stepId);
          if (currentActiveId !== undefined) {
            const currentActive = leases.get(currentActiveId);
            if (currentActive !== undefined && isLeaseActive(currentActive, atMs)) {
              throw new LeasePortError({
                reason: "lease_conflict",
                leaseId: currentActive.leaseId,
                message: `Step ${input.stepId} already has active lease ${currentActive.leaseId} (fence ${currentActive.fenceToken}).`,
              });
            }
            activeLeaseByStep.delete(input.stepId);
          }
          const nextFence = (fenceCounterByStep.get(input.stepId) ?? 0) + 1;
          fenceCounterByStep.set(input.stepId, nextFence);
          const leaseId = LeaseId.make(`lease:${++seq}`);
          const record: LeaseRecord = {
            leaseId,
            workerId: input.workerId,
            projectId: input.projectId,
            requestId: input.requestId,
            runId: input.runId,
            stepId: input.stepId,
            attemptId: input.attemptId,
            slotId: input.slotId,
            poolKind: input.poolKind,
            fenceToken: FactoryLeaseFence.make(nextFence),
            emitterId: input.emitterId,
            emitterEpoch: input.emitterEpoch,
            acquiredAtMs: atMs,
            expiresAtMs: atMs + input.ttlMs,
            revokedAtMs: null,
            releasedAtMs: null,
          };
          leases.set(leaseId, record);
          activeLeaseByStep.set(input.stepId, leaseId);
          return record;
        },
        catch: (cause) =>
          isLeasePortError(cause)
            ? cause
            : new LeasePortError({
                reason: "store",
                message: `Lease acquire failed: ${String(cause)}`,
              }),
      }),

    renew: (input) =>
      Effect.try({
        try: () => {
          const existing = leases.get(input.leaseId);
          if (existing === undefined) {
            throw new LeasePortError({
              reason: "not_found",
              leaseId: input.leaseId,
              message: `Lease ${input.leaseId} not found.`,
            });
          }
          const atMs = now(input.nowMs);
          if (getWorkerStatus(input.workerId) === "revoked") {
            throw new LeasePortError({
              reason: "worker_revoked",
              leaseId: input.leaseId,
              message: `Worker ${input.workerId} is revoked.`,
            });
          }
          if (
            existing.workerId !== input.workerId ||
            existing.fenceToken !== input.fenceToken ||
            activeLeaseByStep.get(existing.stepId) !== existing.leaseId
          ) {
            throw new LeasePortError({
              reason: "stale_fence",
              leaseId: input.leaseId,
              message: `Fence ${input.fenceToken} is stale for lease ${input.leaseId}.`,
            });
          }
          if (existing.revokedAtMs !== null || existing.releasedAtMs !== null) {
            throw new LeasePortError({
              reason: "stale_fence",
              leaseId: input.leaseId,
              message: `Lease ${input.leaseId} is no longer active.`,
            });
          }
          if (existing.expiresAtMs <= atMs) {
            activeLeaseByStep.delete(existing.stepId);
            throw new LeasePortError({
              reason: "lease_expired",
              leaseId: input.leaseId,
              message: `Lease ${input.leaseId} expired before renewal.`,
            });
          }
          const updated: LeaseRecord = {
            ...existing,
            expiresAtMs: atMs + input.extendTtlMs,
          };
          leases.set(input.leaseId, updated);
          return updated;
        },
        catch: (cause) =>
          isLeasePortError(cause)
            ? cause
            : new LeasePortError({
                reason: "store",
                message: `Lease renew failed: ${String(cause)}`,
              }),
      }),

    release: (input) =>
      Effect.try({
        try: () => {
          const existing = leases.get(input.leaseId);
          if (existing === undefined) {
            throw new LeasePortError({
              reason: "not_found",
              leaseId: input.leaseId,
              message: `Lease ${input.leaseId} not found.`,
            });
          }
          if (existing.workerId !== input.workerId || existing.fenceToken !== input.fenceToken) {
            throw new LeasePortError({
              reason: "stale_fence",
              leaseId: input.leaseId,
              message: `Stale fence or wrong worker releasing lease ${input.leaseId}.`,
            });
          }
          const atMs = now(input.nowMs);
          const updated: LeaseRecord = { ...existing, releasedAtMs: atMs };
          leases.set(input.leaseId, updated);
          if (activeLeaseByStep.get(existing.stepId) === existing.leaseId) {
            activeLeaseByStep.delete(existing.stepId);
          }
          return updated;
        },
        catch: (cause) =>
          isLeasePortError(cause)
            ? cause
            : new LeasePortError({
                reason: "store",
                message: `Lease release failed: ${String(cause)}`,
              }),
      }),

    revokeForWorker: (workerId, nowMs) =>
      Effect.sync(() => {
        const atMs = now(nowMs);
        const revoked: Array<LeaseRecord> = [];
        for (const [leaseId, lease] of leases.entries()) {
          if (
            lease.workerId === workerId &&
            lease.revokedAtMs === null &&
            lease.releasedAtMs === null
          ) {
            const updated: LeaseRecord = { ...lease, revokedAtMs: atMs };
            leases.set(leaseId, updated);
            if (activeLeaseByStep.get(lease.stepId) === leaseId) {
              activeLeaseByStep.delete(lease.stepId);
            }
            revoked.push(updated);
          }
        }
        return revoked;
      }),

    verifyActiveFence: (input) => Effect.sync(() => verifyFenceSync(input)),

    getActiveLease: (stepId, requestId) =>
      Effect.sync(() => {
        const atMs = options?.now ? options.now() : currentNowMs;
        if (requestId !== undefined) {
          for (const lease of leases.values()) {
            if (
              lease.stepId === stepId &&
              lease.requestId === requestId &&
              isLeaseActive(lease, atMs)
            ) {
              return Option.some(lease);
            }
          }
          return Option.none();
        }
        const activeId = activeLeaseByStep.get(stepId);
        if (activeId === undefined) return Option.none();
        const lease = leases.get(activeId);
        if (lease === undefined || !isLeaseActive(lease, atMs)) return Option.none();
        return Option.some(lease);
      }),

    listLeases: (filter) =>
      Effect.sync(() => {
        const atMs = options?.now ? options.now() : currentNowMs;
        return [...leases.values()].filter((lease) => {
          if (filter?.workerId !== undefined && lease.workerId !== filter.workerId) return false;
          if (filter?.projectId !== undefined && lease.projectId !== filter.projectId) return false;
          if (filter?.requestId !== undefined && lease.requestId !== filter.requestId) return false;
          if (filter?.activeOnly && !isLeaseActive(lease, atMs)) return false;
          return true;
        });
      }),
  };

  const fenceVerifier: LeaseFenceVerifierPort["Service"] = LeaseFenceVerifierPort.of({
    verifyLeaseForEffect: Effect.fn("LeaseFenceVerifierPort.verifyLeaseForEffect")((input) =>
      Effect.sync(() =>
        verifyFenceSync({
          stepId: input.stepId,
          attemptId: input.attemptId,
          fenceToken: input.leaseFence,
          emitterId: input.emitterId,
        }),
      ),
    ),
    verifyWorkerAccessForArtifact: Effect.fn(
      "LeaseFenceVerifierPort.verifyWorkerAccessForArtifact",
    )((input) =>
      Effect.sync(() => {
        if (input.workerId !== undefined && input.workerId !== null) {
          if (getWorkerStatus(input.workerId) === "revoked") {
            return {
              valid: false,
              reason: "worker_revoked",
              message: `Revoked worker ${input.workerId} cannot write artifacts.`,
            };
          }
        }
        const activeId = activeLeaseByStep.get(input.stepId);
        if (activeId === undefined) {
          return {
            valid: false,
            reason: "not_found",
            message: `No active lease for step ${input.stepId}.`,
          };
        }
        const active = leases.get(activeId);
        if (active === undefined) {
          return {
            valid: false,
            reason: "not_found",
            message: `Active lease ${activeId} missing.`,
          };
        }
        if (
          input.projectId !== undefined &&
          input.projectId !== null &&
          active.projectId !== input.projectId
        ) {
          return {
            valid: false,
            reason: "project_mismatch",
            message: `Artifact project ${input.projectId} does not match leased project ${active.projectId}.`,
          };
        }
        return verifyFenceSync({
          stepId: input.stepId,
          attemptId: input.attemptId,
          fenceToken: input.leaseFence ?? active.fenceToken,
          ...(input.workerId === undefined || input.workerId === null
            ? {}
            : { workerId: input.workerId }),
        });
      }),
    ),
  });

  return {
    service,
    fenceVerifier,
    snapshot: () => [...leases.values()],
  };
}

export interface FakeSchedulerHandle {
  readonly service: SchedulerPort["Service"];
  readonly syncSlotsFromRegistry: () => void;
}

export function makeFakeScheduler(options: {
  readonly workerRegistry: FakeWorkerRegistryHandle;
  readonly now?: () => number;
}): FakeSchedulerHandle {
  let seq = 0;
  const now = () => (options.now ? options.now() : 1_700_000_000_000 + ++seq * 1_000);
  const slots = new Map<string, SlotRecord>();
  const queue = new Map<string, SchedulerQueueState>();
  const affinity = new Map<string, WorkerId>();
  const placementHistory = new Map<string, Array<PlacementHistoryEntry>>();
  const requestProject = new Map<string, ProjectId>();

  const syncSlotsFromRegistry = () => {
    for (const worker of options.workerRegistry.snapshot()) {
      for (let i = 1; i <= worker.interactiveSlotsTotal; i++) {
        const slotId = SlotId.make(`${worker.workerId}:interactive:${i}`);
        if (!slots.has(slotId)) {
          slots.set(slotId, {
            slotId,
            workerId: worker.workerId,
            poolKind: "interactive",
            occupiedByRequestId: null,
            occupiedByRunId: null,
            occupiedByStepId: null,
            occupiedByProjectId: null,
            assignedAtMs: null,
          });
        }
      }
      for (let i = 1; i <= worker.headlessSlotsTotal; i++) {
        const slotId = SlotId.make(`${worker.workerId}:headless:${i}`);
        if (!slots.has(slotId)) {
          slots.set(slotId, {
            slotId,
            workerId: worker.workerId,
            poolKind: "headless",
            occupiedByRequestId: null,
            occupiedByRunId: null,
            occupiedByStepId: null,
            occupiedByProjectId: null,
            assignedAtMs: null,
          });
        }
      }
    }
  };

  const workerMatches = (
    worker: WorkerDescriptor,
    projectId: ProjectId,
    requiredCapabilities: ReadonlyArray<WorkerCapability>,
  ): boolean => {
    if (worker.status !== "active") return false;
    if (worker.allowedProjectIds !== null && !worker.allowedProjectIds.includes(projectId)) {
      return false;
    }
    return requiredCapabilities.every((cap) => worker.capabilities.includes(cap));
  };

  const waitingReasonFor = (
    requiredPool: SlotPoolKind,
    requiredCapabilities: ReadonlyArray<WorkerCapability>,
    occupiedCount: number,
    totalMatchingSlots: number,
  ): string => {
    if (totalMatchingSlots === 0) {
      const caps = requiredCapabilities.join(", ") || requiredPool;
      return TrimmedNonEmptyString.make(
        `Waiting for a compatible ${requiredPool} worker (${caps}). No active matching slots available.`,
      );
    }
    if (requiredCapabilities.includes("ios.simulator")) {
      const countText =
        totalMatchingSlots === 2 ? "Both Mac slots are" : `All ${totalMatchingSlots} Mac slots are`;
      return TrimmedNonEmptyString.make(`Waiting for an iOS simulator. ${countText} occupied.`);
    }
    return TrimmedNonEmptyString.make(
      `Waiting for a ${requiredPool} slot (${occupiedCount}/${totalMatchingSlots} matching slots occupied).`,
    );
  };

  const reassignmentReasonFor = (
    preferred: WorkerDescriptor | undefined,
    projectId: ProjectId,
    requiredCapabilities: ReadonlyArray<WorkerCapability>,
  ): AffinityReassignmentReason => {
    if (preferred === undefined) return "preferred_worker_offline";
    if (preferred.status === "draining") return "preferred_worker_draining";
    if (preferred.status === "revoked") return "preferred_worker_revoked";
    if (preferred.status === "offline") return "preferred_worker_offline";
    if (
      (preferred.allowedProjectIds !== null && !preferred.allowedProjectIds.includes(projectId)) ||
      !requiredCapabilities.every((cap) => preferred.capabilities.includes(cap))
    ) {
      return "capability_mismatch";
    }
    return "slot_occupied_timeout";
  };

  const service: SchedulerPort["Service"] = {
    requestSlot: (input) =>
      Effect.sync((): RequestSlotResult => {
        syncSlotsFromRegistry();
        const atMs = input.nowMs ?? now();
        requestProject.set(input.requestId, input.projectId);
        const queueKey = `${input.requestId.length}:${input.requestId}${input.stepId}`;
        const allWorkers = options.workerRegistry.snapshot();
        const workersById = new Map(allWorkers.map((w) => [w.workerId, w]));
        const matchingWorkers = allWorkers.filter((w) =>
          workerMatches(w, input.projectId, input.requiredCapabilities),
        );
        const matchingWorkerIds = new Set(matchingWorkers.map((w) => w.workerId));

        // Strict pool separation: ONLY slots matching `input.requiredPool` are ever considered.
        const matchingSlots = [...slots.values()].filter(
          (slot) => slot.poolKind === input.requiredPool && matchingWorkerIds.has(slot.workerId),
        );
        const preferredWorkerId = input.preferredWorkerId ?? affinity.get(input.requestId) ?? null;

        let chosenSlot: SlotRecord | undefined;
        let reassignmentReason: AffinityReassignmentReason | null = null;
        let reassignmentMessage: string | null = null;

        if (preferredWorkerId !== null) {
          chosenSlot = matchingSlots.find(
            (slot) => slot.workerId === preferredWorkerId && slot.occupiedByRequestId === null,
          );
          if (chosenSlot === undefined) {
            const alternate = matchingSlots.find((slot) => slot.occupiedByRequestId === null);
            if (alternate !== undefined) {
              chosenSlot = alternate;
              const preferredWorker = workersById.get(preferredWorkerId);
              reassignmentReason = reassignmentReasonFor(
                preferredWorker,
                input.projectId,
                input.requiredCapabilities,
              );
              reassignmentMessage = `Moved from ${preferredWorkerId} to ${alternate.workerId} (${reassignmentReason}).`;
            }
          }
        } else {
          chosenSlot = matchingSlots.find((slot) => slot.occupiedByRequestId === null);
        }

        if (chosenSlot === undefined) {
          const occupiedCount = matchingSlots.filter((s) => s.occupiedByRequestId !== null).length;
          const queueState: SchedulerQueueState = {
            requestId: input.requestId,
            runId: input.runId,
            stepId: input.stepId,
            projectId: input.projectId,
            requiredPool: input.requiredPool,
            requiredCapabilities: [...input.requiredCapabilities],
            waitingReason: waitingReasonFor(
              input.requiredPool,
              input.requiredCapabilities,
              occupiedCount,
              matchingSlots.length,
            ),
            occupiedCount,
            totalMatchingSlots: matchingSlots.length,
            enqueuedAtMs: queue.get(queueKey)?.enqueuedAtMs ?? atMs,
          };
          queue.set(queueKey, queueState);
          return { _tag: "Queued", queueState };
        }

        const assigned: SlotRecord = {
          ...chosenSlot,
          occupiedByRequestId: input.requestId,
          occupiedByRunId: input.runId,
          occupiedByStepId: input.stepId,
          occupiedByProjectId: input.projectId,
          assignedAtMs: atMs,
        };
        slots.set(assigned.slotId, assigned);
        queue.delete(queueKey);
        affinity.set(input.requestId, assigned.workerId);
        const history = placementHistory.get(input.requestId) ?? [];
        history.push({
          workerId: assigned.workerId,
          slotId: assigned.slotId,
          poolKind: assigned.poolKind,
          fromWorkerId:
            reassignmentReason !== null && preferredWorkerId !== assigned.workerId
              ? preferredWorkerId
              : null,
          reassignmentReason,
          reasonText: reassignmentMessage,
          recordedAtMs: atMs,
        });
        placementHistory.set(input.requestId, history);

        return {
          _tag: "Assigned",
          slot: assigned,
          workerId: assigned.workerId,
          reassignmentReason,
          reassignmentMessage,
        };
      }),

    releaseSlot: (slotId, expectedRunIdOrNowMs) =>
      Effect.try({
        try: () => {
          syncSlotsFromRegistry();
          const existing = slots.get(slotId);
          if (existing === undefined) {
            throw new SchedulerPortError({
              reason: "not_found",
              slotId,
              message: `Slot ${slotId} not found.`,
            });
          }
          const expectedRunId =
            typeof expectedRunIdOrNowMs === "string"
              ? expectedRunIdOrNowMs
              : typeof expectedRunIdOrNowMs === "object" && expectedRunIdOrNowMs !== null
                ? expectedRunIdOrNowMs.expectedRunId
                : undefined;
          if (expectedRunId !== undefined && existing.occupiedByRunId !== expectedRunId) {
            throw new SchedulerPortError({
              reason: "invalid_input",
              slotId,
              message: `Slot ${slotId} is not owned by run ${expectedRunId}.`,
            });
          }
          const released: SlotRecord = {
            ...existing,
            occupiedByRequestId: null,
            occupiedByRunId: null,
            occupiedByStepId: null,
            occupiedByProjectId: null,
            assignedAtMs: null,
          };
          slots.set(slotId, released);
          return released;
        },
        catch: (cause) =>
          isSchedulerPortError(cause)
            ? cause
            : new SchedulerPortError({
                reason: "store",
                slotId,
                message: `Release slot failed: ${String(cause)}`,
              }),
      }),

    transferSlot: (input) =>
      Effect.try({
        try: () => {
          syncSlotsFromRegistry();
          const existing = slots.get(input.slotId);
          if (existing === undefined) {
            throw new SchedulerPortError({
              reason: "not_found",
              slotId: input.slotId,
              message: `Slot ${input.slotId} not found.`,
            });
          }
          if (existing.occupiedByRunId !== input.fromRunId) {
            throw new SchedulerPortError({
              reason: "invalid_input",
              slotId: input.slotId,
              message: `Slot ${input.slotId} is not owned by run ${input.fromRunId}.`,
            });
          }
          if (existing.occupiedByProjectId !== input.projectId) {
            throw new SchedulerPortError({
              reason: "project_not_allowed",
              slotId: input.slotId,
              message: `Cannot transfer slot ${input.slotId} across projects.`,
            });
          }
          const transferred: SlotRecord = {
            ...existing,
            occupiedByRequestId: input.toRequestId ?? existing.occupiedByRequestId,
            occupiedByRunId: input.toRunId,
            occupiedByStepId: input.toStepId,
            assignedAtMs: input.nowMs ?? now(),
          };
          slots.set(input.slotId, transferred);
          return transferred;
        },
        catch: (cause) =>
          isSchedulerPortError(cause)
            ? cause
            : new SchedulerPortError({
                reason: "store",
                slotId: input.slotId,
                message: `Transfer slot failed: ${String(cause)}`,
              }),
      }),

    getQueueState: (filter) =>
      Effect.sync(() =>
        [...queue.values()].filter(
          (item) => filter?.projectId === undefined || item.projectId === filter.projectId,
        ),
      ),

    getPoolOccupancy: (filter) =>
      Effect.sync(() => {
        syncSlotsFromRegistry();
        const counts = {
          interactiveOccupied: 0,
          interactiveTotal: 0,
          headlessOccupied: 0,
          headlessTotal: 0,
        };
        for (const slot of slots.values()) {
          if (filter?.workerIds && !filter.workerIds.includes(slot.workerId)) continue;
          counts[`${slot.poolKind}Total`]++;
          if (slot.occupiedByRequestId !== null) counts[`${slot.poolKind}Occupied`]++;
        }
        return counts;
      }),

    listSlots: (filter) =>
      Effect.sync(() => {
        syncSlotsFromRegistry();
        return [...slots.values()].filter((slot) => {
          if (filter?.workerId !== undefined && slot.workerId !== filter.workerId) return false;
          if (filter?.poolKind !== undefined && slot.poolKind !== filter.poolKind) return false;
          if (filter?.occupiedOnly && slot.occupiedByRequestId === null) return false;
          return true;
        });
      }),

    recordPlacement: (input) =>
      Effect.sync(() => {
        const entry: PlacementHistoryEntry = {
          workerId: input.workerId,
          slotId: input.slotId,
          poolKind: input.poolKind,
          fromWorkerId: input.fromWorkerId ?? null,
          reassignmentReason: input.reassignmentReason ?? null,
          reasonText: input.reasonText ?? null,
          recordedAtMs: input.recordedAtMs ?? now(),
        };
        requestProject.set(input.requestId, input.projectId);
        affinity.set(input.requestId, input.workerId);
        const list = placementHistory.get(input.requestId) ?? [];
        list.push(entry);
        placementHistory.set(input.requestId, list);
        return entry;
      }),

    getRequestPlacement: (requestId) =>
      Effect.sync(() => {
        const projectId = requestProject.get(requestId);
        if (projectId === undefined) return Option.none();
        const history = [...(placementHistory.get(requestId) ?? [])];
        const activeSlot = [...slots.values()].find((s) => s.occupiedByRequestId === requestId);
        const lastMove = [...history].reverse().find((h) => h.reassignmentReason !== null);
        const view: RequestPlacementView = {
          requestId,
          projectId,
          preferredWorkerId: affinity.get(requestId) ?? null,
          activeWorkerId: activeSlot?.workerId ?? null,
          activeSlotId: activeSlot?.slotId ?? null,
          activePoolKind: activeSlot?.poolKind ?? null,
          lastReassignmentReason: lastMove?.reassignmentReason ?? null,
          lastReassignmentMessage: lastMove?.reasonText ?? null,
          queueWait: [...queue.values()].find((item) => item.requestId === requestId) ?? null,
          history,
        };
        return Option.some(view);
      }),
  };

  return {
    service,
    syncSlotsFromRegistry,
  };
}

export interface FakeCheckpointStoreHandle {
  readonly service: CheckpointPort["Service"];
  readonly snapshot: () => ReadonlyArray<CheckpointManifest>;
}

export function makeFakeCheckpointStore(options?: {
  readonly workerRegistry?: FakeWorkerRegistryHandle;
  readonly leaseStore?: FakeLeaseStoreHandle;
  readonly now?: () => number;
}): FakeCheckpointStoreHandle {
  let seq = 0;
  const now = () => (options?.now ? options.now() : 1_700_000_000_000 + ++seq * 1_000);
  const checkpoints = new Map<
    string,
    { readonly manifest: CheckpointManifest; readonly diffBytes: Uint8Array }
  >();

  const service: CheckpointPort["Service"] = {
    save: (input) =>
      Effect.try({
        try: () => {
          const sourceWorker = options?.workerRegistry
            ?.snapshot()
            .find((w) => w.workerId === input.sourceWorkerId);
          if (sourceWorker?.status === "revoked") {
            throw new CheckpointPortError({
              reason: "worker_revoked",
              message: `Revoked worker ${input.sourceWorkerId} cannot save checkpoints.`,
            });
          }
          if (options?.leaseStore !== undefined) {
            const activeCheck = Effect.runSync(
              options.leaseStore.service.verifyActiveFence({
                stepId: input.stepId,
                attemptId: input.attemptId,
                fenceToken: input.leaseFence,
                workerId: input.sourceWorkerId,
              }),
            );
            if (!activeCheck.valid) {
              throw new CheckpointPortError({
                reason: activeCheck.reason === "worker_revoked" ? "worker_revoked" : "stale_fence",
                message: activeCheck.message ?? "Lease fence rejected for checkpoint save.",
              });
            }
          }

          const diffText = new TextDecoder().decode(input.uncommittedDiffBytes);
          const scanSurface = [
            input.turnSummary,
            ...input.openWaits.map((w) => w.unblocker),
            diffText,
          ].join("\n");
          const matchedRule = scanCheckpointForSecrets(scanSurface);
          if (matchedRule !== null) {
            throw new CheckpointPortError({
              reason: "checkpoint_secret_detected",
              message: `Checkpoint rejected by secret scanner (${matchedRule}).`,
            });
          }

          const checkpointId = input.checkpointId ?? FactoryCheckpointId.make(`ckpt:${++seq}`);
          const diffSha = sha256Hex(input.uncommittedDiffBytes);
          const createdAtMs = input.createdAtMs ?? now();

          let manifest: CheckpointManifest;
          try {
            manifest = decodeCheckpointManifest({
              checkpointId,
              projectId: input.projectId,
              requestId: input.requestId,
              runId: input.runId,
              stepId: input.stepId,
              attemptId: input.attemptId,
              sourceWorkerId: input.sourceWorkerId,
              sourceCommit: input.sourceCommit,
              dependencyLockHash: input.dependencyLockHash,
              uncommittedDiffSha256: diffSha,
              uncommittedDiffBytes: input.uncommittedDiffBytes.byteLength,
              intentRevision: input.intentRevision,
              turnSummary: input.turnSummary,
              openWaits: [...input.openWaits],
              secretScanPassed: true,
              createdAtMs,
            });
          } catch (cause) {
            throw new CheckpointPortError({
              reason: "invalid_manifest",
              checkpointId,
              message: `Invalid checkpoint manifest: ${String(cause)}`,
            });
          }

          checkpoints.set(checkpointId, {
            manifest,
            diffBytes: new Uint8Array(input.uncommittedDiffBytes),
          });
          return manifest;
        },
        catch: (cause) =>
          isCheckpointPortError(cause)
            ? cause
            : new CheckpointPortError({
                reason: "store",
                message: `Save checkpoint failed: ${String(cause)}`,
              }),
      }),

    get: (checkpointId) =>
      Effect.sync(() => Option.fromNullishOr(checkpoints.get(checkpointId)?.manifest)),

    listByRequest: (requestId, opts) =>
      Effect.sync(() =>
        [...checkpoints.values()]
          .map((entry) => entry.manifest)
          .filter(
            (m) =>
              m.requestId === requestId && (opts?.runId === undefined || m.runId === opts.runId),
          )
          .toSorted((a, b) => a.createdAtMs - b.createdAtMs),
      ),

    readDiffBundle: (checkpointId) =>
      Effect.try({
        try: () => {
          const entry = checkpoints.get(checkpointId);
          if (entry === undefined) {
            throw new CheckpointPortError({
              reason: "not_found",
              checkpointId,
              message: `Checkpoint ${checkpointId} not found.`,
            });
          }
          const actualSha = sha256Hex(entry.diffBytes);
          if (actualSha !== entry.manifest.uncommittedDiffSha256) {
            throw new CheckpointPortError({
              reason: "sha256_mismatch",
              checkpointId,
              message: `Stored diff bundle SHA-256 mismatch for ${checkpointId}.`,
            });
          }
          return {
            manifest: entry.manifest,
            diffBytes: new Uint8Array(entry.diffBytes),
          };
        },
        catch: (cause) =>
          isCheckpointPortError(cause)
            ? cause
            : new CheckpointPortError({
                reason: "store",
                checkpointId,
                message: `Read checkpoint bundle failed: ${String(cause)}`,
              }),
      }),

    restoreToWorkspace: (input) =>
      Effect.try({
        try: () => {
          const targetWorker = options?.workerRegistry
            ?.snapshot()
            .find((w) => w.workerId === input.targetWorkerId);
          if (targetWorker?.status === "revoked") {
            throw new CheckpointPortError({
              reason: "worker_revoked",
              checkpointId: input.checkpointId,
              message: `Revoked worker ${input.targetWorkerId} cannot restore checkpoints.`,
            });
          }
          const entry = checkpoints.get(input.checkpointId);
          if (entry === undefined) {
            throw new CheckpointPortError({
              reason: "not_found",
              checkpointId: input.checkpointId,
              message: `Checkpoint ${input.checkpointId} not found.`,
            });
          }
          const actualSha = sha256Hex(entry.diffBytes);
          if (actualSha !== entry.manifest.uncommittedDiffSha256) {
            throw new CheckpointPortError({
              reason: "sha256_mismatch",
              checkpointId: input.checkpointId,
              message: `Diff SHA-256 verification failed restoring ${input.checkpointId}.`,
            });
          }
          const result: RestoreCheckpointResult = {
            manifest: entry.manifest,
            targetWorkerId: input.targetWorkerId,
            targetWorkspacePath: input.targetWorkspacePath,
            verifiedCommit: entry.manifest.sourceCommit,
            verifiedDependencyLockHash: entry.manifest.dependencyLockHash,
            appliedDiffBytes: entry.diffBytes.byteLength,
            restoredAtMs: input.restoredAtMs ?? now(),
          };
          return result;
        },
        catch: (cause) =>
          isCheckpointPortError(cause)
            ? cause
            : new CheckpointPortError({
                reason: "store",
                checkpointId: input.checkpointId,
                message: `Restore checkpoint failed: ${String(cause)}`,
              }),
      }),
  };

  return {
    service,
    snapshot: () => [...checkpoints.values()].map((entry) => entry.manifest),
  };
}

const roleAllowsAction = (
  roles: ReadonlyArray<FactoryProjectRole>,
  globalOperator: boolean,
  action: ProjectAccessAction,
): boolean => {
  if (action === "manage_fleet") {
    return globalOperator || roles.includes("operator") || roles.includes("owner");
  }
  if (
    action === "author_workflow" ||
    action === "publish_workflow" ||
    action === "edit_prompt_templates"
  ) {
    return (
      globalOperator ||
      roles.includes("workflow_admin") ||
      roles.includes("operator") ||
      roles.includes("owner")
    );
  }
  if (action === "remove_approval_gate") {
    return globalOperator || roles.includes("owner");
  }
  if (
    globalOperator &&
    (action === "read_request" || action === "read_artifact" || action === "read_snapshot")
  ) {
    return true;
  }
  if (roles.length === 0) return false;
  switch (action) {
    case "read_request":
    case "read_artifact":
    case "read_snapshot":
      return true;
    case "steer":
    case "open_pr":
    case "publish_preview":
      return roles.includes("pm") || roles.includes("developer") || roles.includes("owner");
    case "approve":
      return roles.includes("pm") || roles.includes("owner") || roles.includes("gate_approver");
    case "manage_intake":
      return roles.includes("pm") || roles.includes("operator") || roles.includes("owner");
  }
};

export interface FakeProjectRoleStoreHandle {
  readonly service: ProjectRolePort["Service"];
  readonly registerPrincipal: (input: {
    readonly subject: string;
    readonly actorId: SteeringAuthorId;
    readonly displayName: string;
    readonly globalOperator?: boolean;
  }) => void;
}

export function makeFakeProjectRoleStore(options?: {
  readonly now?: () => number;
}): FakeProjectRoleStoreHandle {
  let seq = 0;
  const now = () => (options?.now ? options.now() : 1_700_000_000_000 + ++seq * 1_000);
  const principalsByActor = new Map<
    string,
    {
      readonly actorId: SteeringAuthorId;
      displayName: string;
      globalOperator: boolean;
    }
  >();
  const subjectToActor = new Map<string, SteeringAuthorId>();
  const memberships = new Map<
    string,
    Map<string, { roles: Array<FactoryProjectRole>; updatedAtMs: number }>
  >();
  const requestToProject = new Map<FactoryRequestId, ProjectId>();

  const buildPrincipal = (actorId: SteeringAuthorId): ProjectPrincipal => {
    const info = principalsByActor.get(actorId) ?? {
      actorId,
      displayName: TrimmedNonEmptyString.make(actorId),
      globalOperator: false,
    };
    const rolesByProject: Record<ProjectId, Array<FactoryProjectRole>> = {};
    for (const [projectId, projectMap] of memberships.entries()) {
      const entry = projectMap.get(actorId);
      if (entry !== undefined && entry.roles.length > 0) {
        rolesByProject[projectId as ProjectId] = [...entry.roles];
      }
    }
    return {
      actorId,
      displayName: info.displayName,
      rolesByProject,
      globalOperator: info.globalOperator,
    };
  };

  const rolesForActorInProject = (
    actorId: SteeringAuthorId,
    projectId: ProjectId,
  ): ReadonlyArray<FactoryProjectRole> => memberships.get(projectId)?.get(actorId)?.roles ?? [];

  const registerPrincipal: FakeProjectRoleStoreHandle["registerPrincipal"] = (input) => {
    principalsByActor.set(input.actorId, {
      actorId: input.actorId,
      displayName: input.displayName,
      globalOperator: input.globalOperator ?? false,
    });
    subjectToActor.set(input.subject, input.actorId);
    subjectToActor.set(input.actorId, input.actorId);
  };

  const service: ProjectRolePort["Service"] = {
    principalByActorId: (actor) =>
      Effect.sync(() =>
        principalsByActor.has(actor) ? Option.some(buildPrincipal(actor)) : Option.none(),
      ),
    resolveActor: (session) =>
      Effect.sync(() => {
        if (session.subject === MCP_CLIENT_SUBJECT) return Option.none();
        const mappedActor = subjectToActor.get(session.subject);
        if (mappedActor !== undefined) {
          return Option.some(buildPrincipal(mappedActor));
        }
        if (principalsByActor.has(session.subject)) {
          return Option.some(buildPrincipal(SteeringAuthorId.make(session.subject)));
        }
        return Option.none();
      }),

    canAccessProject: (check) =>
      Effect.sync(() => {
        const principal = principalsByActor.get(check.actorId);
        const roles = rolesForActorInProject(check.actorId, check.projectId);
        return roleAllowsAction(roles, principal?.globalOperator ?? false, check.action);
      }),

    canAccessRequest: (actorId, requestId, action) =>
      Effect.sync(() => {
        const projectId = requestToProject.get(requestId);
        if (projectId === undefined) return false;
        const principal = principalsByActor.get(actorId);
        const roles = rolesForActorInProject(actorId, projectId);
        return roleAllowsAction(roles, principal?.globalOperator ?? false, action);
      }),

    listVisibleRequestIds: (actorId, candidateRequestIds) =>
      Effect.sync(() => {
        const principal = principalsByActor.get(actorId);
        const globalOperator = principal?.globalOperator ?? false;
        const candidates = candidateRequestIds ?? [...requestToProject.keys()];
        return candidates.filter((requestId) => {
          const projectId = requestToProject.get(requestId);
          if (projectId === undefined) return false;
          const roles = rolesForActorInProject(actorId, projectId);
          return roleAllowsAction(roles, globalOperator, "read_request");
        });
      }),

    bindRequestProject: (requestId, projectId) =>
      Effect.sync(() => {
        requestToProject.set(requestId, projectId);
      }),

    getProjectForRequest: (requestId) =>
      Effect.sync(() => Option.fromNullishOr(requestToProject.get(requestId))),

    listProjectMembers: (projectId) =>
      Effect.sync(() => {
        const projectMap = memberships.get(projectId);
        if (projectMap === undefined) return [];
        const entries: Array<ProjectMemberEntry> = [];
        for (const [actorId, membership] of projectMap.entries()) {
          if (membership.roles.length === 0) continue;
          const info = principalsByActor.get(actorId);
          entries.push({
            actorId: SteeringAuthorId.make(actorId),
            displayName: info?.displayName ?? TrimmedNonEmptyString.make(actorId),
            projectId,
            roles: [...membership.roles],
            updatedAtMs: membership.updatedAtMs,
          });
        }
        return entries;
      }),

    setRole: (input) =>
      Effect.sync(() => {
        const updatedAtMs = input.updatedAtMs ?? now();
        const existingPrincipal = principalsByActor.get(input.actorId);
        const displayName =
          input.displayName ??
          existingPrincipal?.displayName ??
          TrimmedNonEmptyString.make(input.actorId);
        principalsByActor.set(input.actorId, {
          actorId: input.actorId,
          displayName,
          globalOperator: existingPrincipal?.globalOperator ?? false,
        });
        subjectToActor.set(input.actorId, input.actorId);

        let projectMap = memberships.get(input.projectId);
        if (projectMap === undefined) {
          projectMap = new Map();
          memberships.set(input.projectId, projectMap);
        }
        const entry = projectMap.get(input.actorId) ?? { roles: [], updatedAtMs };
        if (!entry.roles.includes(input.role)) {
          entry.roles.push(input.role);
        }
        entry.updatedAtMs = updatedAtMs;
        projectMap.set(input.actorId, entry);

        return {
          actorId: input.actorId,
          displayName,
          projectId: input.projectId,
          roles: [...entry.roles],
          updatedAtMs,
        };
      }),

    revokeRole: (input) =>
      Effect.sync(() => {
        const projectMap = memberships.get(input.projectId);
        const entry = projectMap?.get(input.actorId);
        if (entry === undefined || entry.roles.length === 0) {
          return { revoked: false, remainingRoles: [] };
        }
        if (input.role === undefined) {
          entry.roles = [];
          return { revoked: true, remainingRoles: [] };
        }
        const before = entry.roles.length;
        entry.roles = entry.roles.filter((r) => r !== input.role);
        return {
          revoked: entry.roles.length < before,
          remainingRoles: [...entry.roles],
        };
      }),
  };

  return {
    service,
    registerPrincipal,
  };
}

export interface FakeIsolationProbeHandle {
  readonly service: IsolationProbePort["Service"];
  readonly setHostSupport: (support: {
    readonly supportsOsUserPerProject: boolean;
    readonly supportsExclusiveInteractiveSlot: boolean;
  }) => void;
}

export function makeFakeIsolationProbe(options?: {
  readonly supportsOsUserPerProject?: boolean;
  readonly supportsExclusiveInteractiveSlot?: boolean;
  readonly now?: () => number;
}): FakeIsolationProbeHandle {
  let seq = 0;
  const now = () => (options?.now ? options.now() : 1_700_000_000_000 + ++seq * 1_000);
  let supportsOsUserPerProject = options?.supportsOsUserPerProject ?? true;
  let supportsExclusiveInteractiveSlot = options?.supportsExclusiveInteractiveSlot ?? true;

  const recommendedMode = (): WorkerIsolationMode =>
    supportsOsUserPerProject && supportsExclusiveInteractiveSlot
      ? "os_user_and_exclusive_slot"
      : "one_worker_per_project";

  const service: IsolationProbePort["Service"] = {
    probeHost: (os: WorkerOs) =>
      Effect.sync((): HostIsolationProbeResult => {
        const mode = recommendedMode();
        return {
          os,
          supportsOsUserPerProject,
          supportsExclusiveInteractiveSlot,
          recommendedMode: mode,
          details: [
            `os=${os}`,
            `os_user_per_project=${supportsOsUserPerProject}`,
            `exclusive_interactive_slot=${supportsExclusiveInteractiveSlot}`,
            `mode=${mode}`,
          ],
          probedAtMs: now(),
        };
      }),

    prepareProjectBoundary: (projectId, poolKind) =>
      Effect.sync((): PreparedProjectBoundary => {
        const mode = recommendedMode();
        const slug = projectId.replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase();
        return {
          projectId,
          poolKind,
          isolationMode: mode,
          osUser:
            mode === "os_user_and_exclusive_slot" && poolKind === "headless"
              ? `factory-proj-${slug}`
              : null,
          workspaceDir: `/var/factory/projects/${slug}/${poolKind}`,
          scrubbedEnvKeys: ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "OPENAI_API_KEY"],
          preparedAtMs: now(),
        };
      }),

    teardownInteractiveSlot: (slotId) =>
      Effect.sync((): InteractiveSlotTeardownReport => ({
        slotId,
        wipedBrowserProfile: true,
        wipedSimulatorData: true,
        wipedClipboard: true,
        wipedTempDir: true,
        clean: true,
        completedAtMs: now(),
      })),
  };

  return {
    service,
    setHostSupport: (support) => {
      supportsOsUserPerProject = support.supportsOsUserPerProject;
      supportsExclusiveInteractiveSlot = support.supportsExclusiveInteractiveSlot;
    },
  };
}

export interface FakeC1Environment {
  readonly workerRegistry: FakeWorkerRegistryHandle;
  readonly leaseStore: FakeLeaseStoreHandle;
  readonly scheduler: FakeSchedulerHandle;
  readonly checkpointStore: FakeCheckpointStoreHandle;
  readonly projectRoles: FakeProjectRoleStoreHandle;
  readonly isolationProbe: FakeIsolationProbeHandle;
  readonly layer: Layer.Layer<
    | WorkerRegistryPort
    | LeasePort
    | LeaseFenceVerifierPort
    | SchedulerPort
    | CheckpointPort
    | ProjectRolePort
    | IsolationProbePort
  >;
}

/** Composes all 7 deterministic in-memory C1 Wave 0 fakes into one shared Effect Layer. */
export function makeFakeC1Layer(options?: {
  readonly now?: () => number;
  readonly supportsOsUserPerProject?: boolean;
  readonly supportsExclusiveInteractiveSlot?: boolean;
}): FakeC1Environment {
  const workerRegistry = makeFakeWorkerRegistry(options?.now ? { now: options.now } : {});
  const leaseStore = makeFakeLeaseStore({
    workerRegistry,
    ...(options?.now ? { now: options.now } : {}),
  });
  const scheduler = makeFakeScheduler({
    workerRegistry,
    ...(options?.now ? { now: options.now } : {}),
  });
  const checkpointStore = makeFakeCheckpointStore({
    workerRegistry,
    leaseStore,
    ...(options?.now ? { now: options.now } : {}),
  });
  const projectRoles = makeFakeProjectRoleStore(options?.now ? { now: options.now } : {});
  const isolationProbe = makeFakeIsolationProbe({
    ...(options?.supportsOsUserPerProject !== undefined
      ? { supportsOsUserPerProject: options.supportsOsUserPerProject }
      : {}),
    ...(options?.supportsExclusiveInteractiveSlot !== undefined
      ? { supportsExclusiveInteractiveSlot: options.supportsExclusiveInteractiveSlot }
      : {}),
    ...(options?.now ? { now: options.now } : {}),
  });

  const layer = Layer.mergeAll(
    Layer.succeed(WorkerRegistryPort, workerRegistry.service),
    Layer.succeed(LeasePort, leaseStore.service),
    Layer.succeed(LeaseFenceVerifierPort, leaseStore.fenceVerifier),
    Layer.succeed(SchedulerPort, scheduler.service),
    Layer.succeed(CheckpointPort, checkpointStore.service),
    Layer.succeed(ProjectRolePort, projectRoles.service),
    Layer.succeed(IsolationProbePort, isolationProbe.service),
  );

  return {
    workerRegistry,
    leaseStore,
    scheduler,
    checkpointStore,
    projectRoles,
    isolationProbe,
    layer,
  };
}
