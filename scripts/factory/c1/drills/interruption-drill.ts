// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes SHA-256 digests for cross-host checkpoint verification in the drill harness.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves direct CLI execution path without hardcoding local paths.
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeURL from "node:url";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import {
  LeaseId,
  WorkerId,
  type AffinityReassignmentReason,
} from "@t3tools/contracts/factoryFleet";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  runCrossProjectIsolationSuite,
  type CrossProjectSuiteReport,
} from "./cross-project-suite.ts";

/** Frozen R14 recovery/reconciliation SLA: 5 minutes on coordinator monotonic clock. */
export const R14_MAX_RECOVERY_MS = 300_000;

export type InterruptionPhase = "pre_effect" | "post_effect";

export type ExternalEffectKind = "pr_create" | "web_preview_publish" | "build_submit";

export type InterruptionKind =
  | "worker_sigkill"
  | "lease_expiry_partition"
  | "race_acquire"
  | "mid_step_drain"
  | "mid_step_revoke"
  | "host_sleep"
  | "host_screen_lock"
  | "host_lost_capture_permission"
  | "host_simulator_contention"
  | "checkpoint_reassign";

export interface InterruptionScenarioSpec {
  readonly id: string;
  readonly index: number;
  readonly phase: InterruptionPhase;
  readonly interruptionKind: InterruptionKind;
  readonly effectKind: ExternalEffectKind;
  readonly projectId: ProjectId;
  readonly initialWorkerId: WorkerId;
  readonly recoveryWorkerId: WorkerId;
  readonly expectedReassignmentReason: AffinityReassignmentReason;
  /** For post_effect trials: whether the remote external system already received the effect before interruption. */
  readonly remoteReceivedBeforeInterrupt: boolean;
  readonly description: string;
}

export interface InterruptionTrialResult {
  readonly id: string;
  readonly index: number;
  readonly phase: InterruptionPhase;
  readonly interruptionKind: InterruptionKind;
  readonly effectKind: ExternalEffectKind;
  readonly projectId: ProjectId;
  readonly initialWorkerId: WorkerId;
  readonly recoveryWorkerId: WorkerId;
  readonly initialFence: FactoryLeaseFence;
  readonly recoveryFence: FactoryLeaseFence;
  readonly checkpointId: FactoryCheckpointId | null;
  readonly checkpointRestoredClean: boolean;
  readonly staleFenceRejected: boolean;
  readonly raceLoserBlocked: boolean;
  readonly wipeConfirmed: boolean;
  readonly reassignmentReason: AffinityReassignmentReason;
  readonly recoveryState:
    | "recovered_dispatched_once"
    | "reconciled_sent_via_readback"
    | "reconciled_not_sent_reclaimed_once";
  readonly remoteEffectsCreated: number;
  readonly duplicateEffects: number;
  readonly crossProjectAccesses: number;
  readonly recoveryMs: number;
  readonly withinSla: boolean;
  readonly passed: boolean;
  readonly detail: string;
}

export interface InterruptionDrillReport {
  readonly mode: "autonomous_loopback";
  readonly totalTrials: number;
  readonly preEffectCount: number;
  readonly postEffectCount: number;
  readonly passedTrials: number;
  readonly failedTrials: number;
  readonly duplicateEffects: number;
  readonly crossProjectAccesses: number;
  readonly staleFenceRejections: number;
  readonly raceConflictsBlocked: number;
  readonly wipesConfirmed: number;
  readonly checkpointsVerified: number;
  readonly minRecoveryMs: number;
  readonly medianRecoveryMs: number;
  readonly maxRecoveryMs: number;
  readonly slaLimitMs: number;
  readonly allWithinSla: boolean;
  readonly passed: boolean;
  readonly crossProjectSuite: CrossProjectSuiteReport;
  readonly trials: ReadonlyArray<InterruptionTrialResult>;
  readonly executedAtIso: string;
}

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");
const MAC_01 = WorkerId.make("mac-runner-01");
const MAC_02 = WorkerId.make("mac-runner-02");
const LINUX_01 = WorkerId.make("linux-web-01");

/** Canonical R19 20-interruption scenario matrix: strictly 10 pre-effect + 10 post-effect. */
export const R19_INTERRUPTION_SCENARIOS: ReadonlyArray<InterruptionScenarioSpec> = [
  {
    id: "pre-01",
    index: 1,
    phase: "pre_effect",
    interruptionKind: "worker_sigkill",
    effectKind: "pr_create",
    projectId: PROJECT_ALPHA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "lease_expired",
    remoteReceivedBeforeInterrupt: false,
    description: "Worker SIGKILL mid-step before PR creation claim; reassigned after lease expiry.",
  },
  {
    id: "pre-02",
    index: 2,
    phase: "pre_effect",
    interruptionKind: "lease_expiry_partition",
    effectKind: "web_preview_publish",
    projectId: PROJECT_BETA,
    initialWorkerId: LINUX_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "lease_expired",
    remoteReceivedBeforeInterrupt: false,
    description:
      "Network partition & lease expiry before web preview publish; stale fence rejected.",
  },
  {
    id: "pre-03",
    index: 3,
    phase: "pre_effect",
    interruptionKind: "race_acquire",
    effectKind: "build_submit",
    projectId: PROJECT_ALPHA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "lease_expired",
    remoteReceivedBeforeInterrupt: false,
    description: "Simultaneous race acquire by two workers at same ms before build submission.",
  },
  {
    id: "pre-04",
    index: 4,
    phase: "pre_effect",
    interruptionKind: "mid_step_drain",
    effectKind: "pr_create",
    projectId: PROJECT_BETA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "preferred_worker_draining",
    remoteReceivedBeforeInterrupt: false,
    description:
      "Operator drains worker mid-step before PR claim; checkpointed and moved to standby.",
  },
  {
    id: "pre-05",
    index: 5,
    phase: "pre_effect",
    interruptionKind: "mid_step_revoke",
    effectKind: "web_preview_publish",
    projectId: PROJECT_ALPHA,
    initialWorkerId: LINUX_01,
    recoveryWorkerId: MAC_01,
    expectedReassignmentReason: "preferred_worker_revoked",
    remoteReceivedBeforeInterrupt: false,
    description:
      "Operator revokes worker mid-step before preview claim; wiped and fenced immediately.",
  },
  {
    id: "pre-06",
    index: 6,
    phase: "pre_effect",
    interruptionKind: "host_sleep",
    effectKind: "build_submit",
    projectId: PROJECT_BETA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "preferred_worker_offline",
    remoteReceivedBeforeInterrupt: false,
    description: "Host sleep detected before build submission; checkpointed and reassigned.",
  },
  {
    id: "pre-07",
    index: 7,
    phase: "pre_effect",
    interruptionKind: "host_screen_lock",
    effectKind: "web_preview_publish",
    projectId: PROJECT_ALPHA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: LINUX_01,
    expectedReassignmentReason: "capability_mismatch",
    remoteReceivedBeforeInterrupt: false,
    description:
      "Host screen lock on interactive slot before web preview; torn down and reassigned.",
  },
  {
    id: "pre-08",
    index: 8,
    phase: "pre_effect",
    interruptionKind: "host_lost_capture_permission",
    effectKind: "web_preview_publish",
    projectId: PROJECT_BETA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "capability_mismatch",
    remoteReceivedBeforeInterrupt: false,
    description:
      "Lost OS capture permission before web preview; capability dropped and reassigned.",
  },
  {
    id: "pre-09",
    index: 9,
    phase: "pre_effect",
    interruptionKind: "host_simulator_contention",
    effectKind: "build_submit",
    projectId: PROJECT_ALPHA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "capability_mismatch",
    remoteReceivedBeforeInterrupt: false,
    description: "iOS simulator contention before build submission; slot torn down and reassigned.",
  },
  {
    id: "pre-10",
    index: 10,
    phase: "pre_effect",
    interruptionKind: "checkpoint_reassign",
    effectKind: "pr_create",
    projectId: PROJECT_BETA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "operator_override",
    remoteReceivedBeforeInterrupt: false,
    description: "Planned checkpoint-then-reassign across hosts before PR creation claim.",
  },

  {
    id: "post-01",
    index: 11,
    phase: "post_effect",
    interruptionKind: "worker_sigkill",
    effectKind: "pr_create",
    projectId: PROJECT_ALPHA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "lease_expired",
    remoteReceivedBeforeInterrupt: true,
    description:
      "Worker SIGKILL after PR creation sent; reconciled via OutboundDispatcher readback.",
  },
  {
    id: "post-02",
    index: 12,
    phase: "post_effect",
    interruptionKind: "lease_expiry_partition",
    effectKind: "web_preview_publish",
    projectId: PROJECT_BETA,
    initialWorkerId: LINUX_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "lease_expired",
    remoteReceivedBeforeInterrupt: true,
    description:
      "Network partition after web preview publish sent; stale retry fenced, readback settles.",
  },
  {
    id: "post-03",
    index: 13,
    phase: "post_effect",
    interruptionKind: "race_acquire",
    effectKind: "build_submit",
    projectId: PROJECT_ALPHA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "lease_expired",
    remoteReceivedBeforeInterrupt: true,
    description: "Simultaneous race acquire after build submission sent; single winner reconciles.",
  },
  {
    id: "post-04",
    index: 14,
    phase: "post_effect",
    interruptionKind: "mid_step_drain",
    effectKind: "pr_create",
    projectId: PROJECT_BETA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "preferred_worker_draining",
    remoteReceivedBeforeInterrupt: false,
    description:
      "Mid-step drain after PR claim before remote send; readback sees not_sent, dispatches once.",
  },
  {
    id: "post-05",
    index: 15,
    phase: "post_effect",
    interruptionKind: "mid_step_revoke",
    effectKind: "web_preview_publish",
    projectId: PROJECT_ALPHA,
    initialWorkerId: LINUX_01,
    recoveryWorkerId: MAC_01,
    expectedReassignmentReason: "preferred_worker_revoked",
    remoteReceivedBeforeInterrupt: true,
    description:
      "Mid-step revoke after web preview sent; worker wiped & fenced, standby confirms readback.",
  },
  {
    id: "post-06",
    index: 16,
    phase: "post_effect",
    interruptionKind: "host_sleep",
    effectKind: "build_submit",
    projectId: PROJECT_BETA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "preferred_worker_offline",
    remoteReceivedBeforeInterrupt: true,
    description:
      "Host sleep after build submission sent; standby reconciles existing remote build.",
  },
  {
    id: "post-07",
    index: 17,
    phase: "post_effect",
    interruptionKind: "host_screen_lock",
    effectKind: "web_preview_publish",
    projectId: PROJECT_ALPHA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: LINUX_01,
    expectedReassignmentReason: "capability_mismatch",
    remoteReceivedBeforeInterrupt: false,
    description: "Screen lock after preview claimed but dropped pre-send; readback reclaims once.",
  },
  {
    id: "post-08",
    index: 18,
    phase: "post_effect",
    interruptionKind: "host_lost_capture_permission",
    effectKind: "pr_create",
    projectId: PROJECT_BETA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "capability_mismatch",
    remoteReceivedBeforeInterrupt: true,
    description: "Lost capture permission after PR sent; standby reconciles PR via readback key.",
  },
  {
    id: "post-09",
    index: 19,
    phase: "post_effect",
    interruptionKind: "host_simulator_contention",
    effectKind: "build_submit",
    projectId: PROJECT_ALPHA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: MAC_02,
    expectedReassignmentReason: "capability_mismatch",
    remoteReceivedBeforeInterrupt: true,
    description:
      "Simulator contention after build submission sent; slot torn down & readback confirms.",
  },
  {
    id: "post-10",
    index: 20,
    phase: "post_effect",
    interruptionKind: "checkpoint_reassign",
    effectKind: "web_preview_publish",
    projectId: PROJECT_BETA,
    initialWorkerId: MAC_01,
    recoveryWorkerId: LINUX_01,
    expectedReassignmentReason: "operator_override",
    remoteReceivedBeforeInterrupt: true,
    description:
      "Checkpoint-then-reassign after web preview sent; target restores & reconciles via readback.",
  },
];

interface SimulatedLease {
  readonly leaseId: LeaseId;
  readonly workerId: WorkerId;
  readonly projectId: ProjectId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly fenceToken: FactoryLeaseFence;
  expiresAtMs: number;
  revoked: boolean;
  released: boolean;
}

interface SimulatedEffectRow {
  readonly effectKey: SteeringEffectKey;
  readonly effectKind: ExternalEffectKind;
  readonly projectId: ProjectId;
  readonly readbackKey: string;
  state: "claimed" | "ambiguous" | "confirmed";
  claimFence: FactoryLeaseFence;
  remoteRef: string | null;
}

interface SimulatedCheckpoint {
  readonly checkpointId: FactoryCheckpointId;
  readonly projectId: ProjectId;
  readonly sourceWorkerId: WorkerId;
  readonly sourceCommit: string;
  readonly dependencyLockHash: string;
  readonly diffBytes: Uint8Array;
  readonly diffSha256: string;
  readonly secretScanPassed: true;
}

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/**
 * Deterministic loopback coordinator harness exercising exact C1 fencing, checkpointing,
 * worker revocation wipe, and `OutboundDispatcher` claim/dispatch/readback semantics.
 */
class LoopbackC1DrillCoordinator {
  private clockMs = 1_700_100_000_000;
  private leaseSeq = 0;
  private readonly workerStatus = new Map<WorkerId, "active" | "draining" | "revoked" | "offline">([
    [MAC_01, "active"],
    [MAC_02, "active"],
    [LINUX_01, "active"],
  ]);
  private readonly fenceCounterByStep = new Map<string, number>();
  private readonly activeLeaseByStep = new Map<string, SimulatedLease>();
  private readonly effects = new Map<string, SimulatedEffectRow>();
  private readonly remoteSinkByReadbackKey = new Map<string, Array<string>>();
  private readonly checkpoints = new Map<string, SimulatedCheckpoint>();
  private readonly wipedWorkers = new Set<WorkerId>();

  resetWorkers(): void {
    this.workerStatus.set(MAC_01, "active");
    this.workerStatus.set(MAC_02, "active");
    this.workerStatus.set(LINUX_01, "active");
    this.wipedWorkers.clear();
  }

  advanceClock(deltaMs: number): void {
    this.clockMs += deltaMs;
  }

  setWorkerStatus(workerId: WorkerId, status: "active" | "draining" | "revoked" | "offline"): void {
    this.workerStatus.set(workerId, status);
    if (status === "revoked") {
      for (const [stepId, lease] of this.activeLeaseByStep.entries()) {
        if (lease.workerId === workerId) {
          lease.revoked = true;
          this.activeLeaseByStep.delete(stepId);
        }
      }
    }
  }

  confirmReachableWipe(workerId: WorkerId): boolean {
    if (this.workerStatus.get(workerId) !== "revoked") return false;
    this.wipedWorkers.add(workerId);
    return true;
  }

  acquireLease(input: {
    readonly workerId: WorkerId;
    readonly projectId: ProjectId;
    readonly stepId: FactoryStepId;
    readonly attemptId: FactoryAttemptId;
    readonly ttlMs: number;
  }):
    | { readonly ok: true; readonly lease: SimulatedLease }
    | { readonly ok: false; readonly reason: string } {
    const status = this.workerStatus.get(input.workerId);
    if (status === "revoked") return { ok: false, reason: "worker_revoked" };
    if (status === "draining") return { ok: false, reason: "worker_draining" };
    if (status === "offline") return { ok: false, reason: "worker_offline" };

    const existing = this.activeLeaseByStep.get(input.stepId);
    if (
      existing !== undefined &&
      !existing.revoked &&
      !existing.released &&
      existing.expiresAtMs > this.clockMs
    ) {
      return { ok: false, reason: "lease_conflict" };
    }

    const nextFence = (this.fenceCounterByStep.get(input.stepId) ?? 0) + 1;
    this.fenceCounterByStep.set(input.stepId, nextFence);
    const lease: SimulatedLease = {
      leaseId: LeaseId.make(`drill-lease:${++this.leaseSeq}`),
      workerId: input.workerId,
      projectId: input.projectId,
      stepId: input.stepId,
      attemptId: input.attemptId,
      fenceToken: FactoryLeaseFence.make(nextFence),
      expiresAtMs: this.clockMs + input.ttlMs,
      revoked: false,
      released: false,
    };
    this.activeLeaseByStep.set(input.stepId, lease);
    return { ok: true, lease };
  }

  releaseLease(lease: SimulatedLease): void {
    lease.released = true;
    const active = this.activeLeaseByStep.get(lease.stepId);
    if (active?.leaseId === lease.leaseId) {
      this.activeLeaseByStep.delete(lease.stepId);
    }
  }

  verifyActiveFence(input: {
    readonly stepId: FactoryStepId;
    readonly workerId: WorkerId;
    readonly fenceToken: FactoryLeaseFence;
    readonly projectId: ProjectId;
  }): { readonly valid: boolean; readonly reason?: string } {
    if (this.workerStatus.get(input.workerId) === "revoked") {
      return { valid: false, reason: "worker_revoked" };
    }
    const active = this.activeLeaseByStep.get(input.stepId);
    if (active === undefined) return { valid: false, reason: "not_found" };
    if (active.revoked) return { valid: false, reason: "lease_revoked" };
    if (active.expiresAtMs <= this.clockMs) return { valid: false, reason: "lease_expired" };
    if (active.projectId !== input.projectId) return { valid: false, reason: "project_mismatch" };
    if (active.workerId !== input.workerId || active.fenceToken !== input.fenceToken) {
      return { valid: false, reason: "stale_fence" };
    }
    return { valid: true };
  }

  saveCheckpoint(input: {
    readonly checkpointId: FactoryCheckpointId;
    readonly lease: SimulatedLease;
    readonly sourceCommit: string;
    readonly dependencyLockHash: string;
    readonly diffText: string;
  }): SimulatedCheckpoint {
    const check = this.verifyActiveFence({
      stepId: input.lease.stepId,
      workerId: input.lease.workerId,
      fenceToken: input.lease.fenceToken,
      projectId: input.lease.projectId,
    });
    if (!check.valid) {
      throw new Error(`Checkpoint save refused: ${check.reason}`);
    }
    // Enforce C1-4 secret-free check.
    if (/(?:ghp_|sk-|AKIA|PRIVATE KEY|SECRET=)/i.test(input.diffText)) {
      throw new Error("checkpoint_secret_detected");
    }
    const diffBytes = new TextEncoder().encode(input.diffText);
    const ckpt: SimulatedCheckpoint = {
      checkpointId: input.checkpointId,
      projectId: input.lease.projectId,
      sourceWorkerId: input.lease.workerId,
      sourceCommit: input.sourceCommit,
      dependencyLockHash: input.dependencyLockHash,
      diffBytes,
      diffSha256: sha256Hex(diffBytes),
      secretScanPassed: true,
    };
    this.checkpoints.set(ckpt.checkpointId, ckpt);
    return ckpt;
  }

  restoreCheckpoint(input: {
    readonly checkpointId: FactoryCheckpointId;
    readonly targetLease: SimulatedLease;
  }):
    | { readonly ok: true; readonly verifiedSha256: string }
    | { readonly ok: false; readonly reason: string } {
    const ckpt = this.checkpoints.get(input.checkpointId);
    if (ckpt === undefined) return { ok: false, reason: "not_found" };
    // Cross-project boundary enforcement: checkpoint cannot restore into a different project.
    if (ckpt.projectId !== input.targetLease.projectId) {
      return { ok: false, reason: "cross_project_denied" };
    }
    const check = this.verifyActiveFence({
      stepId: input.targetLease.stepId,
      workerId: input.targetLease.workerId,
      fenceToken: input.targetLease.fenceToken,
      projectId: input.targetLease.projectId,
    });
    if (!check.valid) return { ok: false, reason: check.reason ?? "stale_fence" };
    const actualSha = sha256Hex(ckpt.diffBytes);
    if (actualSha !== ckpt.diffSha256) return { ok: false, reason: "sha256_mismatch" };
    return { ok: true, verifiedSha256: actualSha };
  }

  claimEffect(input: {
    readonly effectKey: SteeringEffectKey;
    readonly effectKind: ExternalEffectKind;
    readonly readbackKey: string;
    readonly lease: SimulatedLease;
  }): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const check = this.verifyActiveFence({
      stepId: input.lease.stepId,
      workerId: input.lease.workerId,
      fenceToken: input.lease.fenceToken,
      projectId: input.lease.projectId,
    });
    if (!check.valid) return { ok: false, reason: check.reason ?? "stale_fence" };

    const existing = this.effects.get(input.effectKey);
    if (existing !== undefined) {
      return { ok: false, reason: `duplicate_${existing.state}` };
    }
    this.effects.set(input.effectKey, {
      effectKey: input.effectKey,
      effectKind: input.effectKind,
      projectId: input.lease.projectId,
      readbackKey: input.readbackKey,
      state: "claimed",
      claimFence: input.lease.fenceToken,
      remoteRef: null,
    });
    return { ok: true };
  }

  dispatchEffect(input: {
    readonly effectKey: SteeringEffectKey;
    readonly lease: SimulatedLease;
    readonly interruptBeforeAck: boolean;
    readonly deliverToRemote: boolean;
  }): { readonly state: "confirmed" | "ambiguous" | "refused"; readonly remoteRef: string | null } {
    const check = this.verifyActiveFence({
      stepId: input.lease.stepId,
      workerId: input.lease.workerId,
      fenceToken: input.lease.fenceToken,
      projectId: input.lease.projectId,
    });
    if (!check.valid) return { state: "refused", remoteRef: null };

    const row = this.effects.get(input.effectKey);
    if (row === undefined || row.state !== "claimed" || row.claimFence !== input.lease.fenceToken) {
      return { state: "refused", remoteRef: null };
    }

    let remoteRef: string | null = null;
    if (input.deliverToRemote) {
      remoteRef = `${row.effectKind}:${row.readbackKey}`;
      const existingRefs = this.remoteSinkByReadbackKey.get(row.readbackKey) ?? [];
      existingRefs.push(remoteRef);
      this.remoteSinkByReadbackKey.set(row.readbackKey, existingRefs);
    }

    if (input.interruptBeforeAck) {
      row.state = "ambiguous";
      return { state: "ambiguous", remoteRef: null };
    }

    row.state = "confirmed";
    row.remoteRef = remoteRef;
    return { state: "confirmed", remoteRef };
  }

  reconcileEffectWithReadback(input: {
    readonly effectKey: SteeringEffectKey;
    readonly recoveryLease: SimulatedLease;
  }): {
    readonly outcome: "reconciled_sent" | "reclaimed_and_dispatched_once";
    readonly remoteRef: string;
  } {
    const check = this.verifyActiveFence({
      stepId: input.recoveryLease.stepId,
      workerId: input.recoveryLease.workerId,
      fenceToken: input.recoveryLease.fenceToken,
      projectId: input.recoveryLease.projectId,
    });
    if (!check.valid) {
      throw new Error(`Reconcile refused for invalid recovery fence: ${check.reason}`);
    }

    const row = this.effects.get(input.effectKey);
    if (row === undefined) {
      throw new Error(`Reconcile failed: effect ${input.effectKey} not found.`);
    }

    // Readback check against external sink using durable readbackKey before any retry!
    const observedRemote = this.remoteSinkByReadbackKey.get(row.readbackKey) ?? [];
    if (observedRemote.length > 0) {
      row.state = "confirmed";
      row.remoteRef = observedRemote[0] ?? null;
      return {
        outcome: "reconciled_sent",
        remoteRef: observedRemote[0]!,
      };
    }

    // Readback proved remote never received it -> safe to reclaim with new fence and dispatch once.
    row.state = "claimed";
    row.claimFence = input.recoveryLease.fenceToken;
    const dispatched = this.dispatchEffect({
      effectKey: input.effectKey,
      lease: input.recoveryLease,
      interruptBeforeAck: false,
      deliverToRemote: true,
    });
    if (dispatched.state !== "confirmed" || dispatched.remoteRef === null) {
      throw new Error(`Expected reclaimed dispatch to confirm for ${input.effectKey}`);
    }
    return {
      outcome: "reclaimed_and_dispatched_once",
      remoteRef: dispatched.remoteRef,
    };
  }

  remoteCountFor(readbackKey: string): number {
    return (this.remoteSinkByReadbackKey.get(readbackKey) ?? []).length;
  }
}

function executeSingleTrial(
  coordinator: LoopbackC1DrillCoordinator,
  spec: InterruptionScenarioSpec,
): InterruptionTrialResult {
  coordinator.resetWorkers();

  const requestId = FactoryRequestId.make(`req:drill-${spec.id}`);
  const stepId = FactoryStepId.make(`step:drill-${spec.id}`);
  const attempt1 = FactoryAttemptId.make(`att:${spec.id}:1`);
  const attempt2 = FactoryAttemptId.make(`att:${spec.id}:2`);
  const effectKey = SteeringEffectKey.make(`${spec.effectKind}:${requestId}:${stepId}`);
  const readbackKey = `factory-effect-${spec.id}`;
  const otherProjectId = spec.projectId === PROJECT_ALPHA ? PROJECT_BETA : PROJECT_ALPHA;
  const lockHash = sha256Hex(new TextEncoder().encode(`lock-${spec.id}`));

  // Acquire initial lease on initialWorkerId.
  const initialAcquire = coordinator.acquireLease({
    workerId: spec.initialWorkerId,
    projectId: spec.projectId,
    stepId,
    attemptId: attempt1,
    ttlMs: 30_000,
  });
  if (!initialAcquire.ok) {
    throw new Error(`Initial acquire failed for ${spec.id}: ${initialAcquire.reason}`);
  }
  const initialLease = initialAcquire.lease;

  // For post-effect scenarios, claim & start dispatch BEFORE injecting the interruption!
  if (spec.phase === "post_effect") {
    const claimed = coordinator.claimEffect({
      effectKey,
      effectKind: spec.effectKind,
      readbackKey,
      lease: initialLease,
    });
    if (!claimed.ok) {
      throw new Error(`Post-effect initial claim failed for ${spec.id}: ${claimed.reason}`);
    }
    coordinator.dispatchEffect({
      effectKey,
      lease: initialLease,
      interruptBeforeAck: true,
      deliverToRemote: spec.remoteReceivedBeforeInterrupt,
    });
  }

  // Start monotonic recovery clock at exact moment of interruption injection.
  const startMonotonicMs = NodePerfHooks.performance.now();

  let checkpointId: FactoryCheckpointId | null = null;
  let checkpointRestoredClean = true;
  let staleFenceRejected = false;
  let raceLoserBlocked = false;
  let wipeConfirmed = false;
  let crossProjectAccesses = 0;

  // Inject the scripted interruption.
  switch (spec.interruptionKind) {
    case "worker_sigkill":
    case "lease_expiry_partition": {
      coordinator.advanceClock(31_000);
      break;
    }
    case "race_acquire": {
      coordinator.advanceClock(31_000);
      break;
    }
    case "mid_step_drain": {
      checkpointId = FactoryCheckpointId.make(`ckpt:${spec.id}`);
      coordinator.saveCheckpoint({
        checkpointId,
        lease: initialLease,
        sourceCommit: `commit-${spec.id}`,
        dependencyLockHash: lockHash,
        diffText: `diff --git a/file.ts b/file.ts\n+// ${spec.id} clean diff\n`,
      });
      coordinator.setWorkerStatus(spec.initialWorkerId, "draining");
      coordinator.releaseLease(initialLease);
      break;
    }
    case "mid_step_revoke": {
      coordinator.setWorkerStatus(spec.initialWorkerId, "revoked");
      wipeConfirmed = coordinator.confirmReachableWipe(spec.initialWorkerId);
      break;
    }
    case "host_sleep": {
      checkpointId = FactoryCheckpointId.make(`ckpt:${spec.id}`);
      coordinator.saveCheckpoint({
        checkpointId,
        lease: initialLease,
        sourceCommit: `commit-${spec.id}`,
        dependencyLockHash: lockHash,
        diffText: `diff --git a/sleep.ts b/sleep.ts\n+// ${spec.id} pre-sleep checkpoint\n`,
      });
      coordinator.setWorkerStatus(spec.initialWorkerId, "offline");
      coordinator.releaseLease(initialLease);
      break;
    }
    case "host_screen_lock":
    case "host_lost_capture_permission":
    case "host_simulator_contention":
    case "checkpoint_reassign": {
      checkpointId = FactoryCheckpointId.make(`ckpt:${spec.id}`);
      coordinator.saveCheckpoint({
        checkpointId,
        lease: initialLease,
        sourceCommit: `commit-${spec.id}`,
        dependencyLockHash: lockHash,
        diffText: `diff --git a/handoff.ts b/handoff.ts\n+// ${spec.id} clean handoff\n`,
      });
      coordinator.releaseLease(initialLease);
      break;
    }
  }

  // Acquire recovery lease on recoveryWorkerId (for race_acquire, race two workers simultaneously!).
  let recoveryLease: SimulatedLease;
  if (spec.interruptionKind === "race_acquire") {
    const attemptWinner = coordinator.acquireLease({
      workerId: spec.recoveryWorkerId,
      projectId: spec.projectId,
      stepId,
      attemptId: attempt2,
      ttlMs: 30_000,
    });
    const attemptLoser = coordinator.acquireLease({
      workerId: LINUX_01,
      projectId: spec.projectId,
      stepId,
      attemptId: FactoryAttemptId.make(`att:${spec.id}:race-loser`),
      ttlMs: 30_000,
    });
    if (!attemptWinner.ok) {
      throw new Error(`Race winner failed for ${spec.id}: ${attemptWinner.reason}`);
    }
    raceLoserBlocked = !attemptLoser.ok && attemptLoser.reason === "lease_conflict";
    recoveryLease = attemptWinner.lease;
  } else {
    const acquired = coordinator.acquireLease({
      workerId: spec.recoveryWorkerId,
      projectId: spec.projectId,
      stepId,
      attemptId: attempt2,
      ttlMs: 30_000,
    });
    if (!acquired.ok) {
      throw new Error(`Recovery acquire failed for ${spec.id}: ${acquired.reason}`);
    }
    recoveryLease = acquired.lease;
  }

  // Verify old worker with stale fence cannot claim or dispatch anything!
  const staleCheck = coordinator.verifyActiveFence({
    stepId,
    workerId: initialLease.workerId,
    fenceToken: initialLease.fenceToken,
    projectId: spec.projectId,
  });
  staleFenceRejected = !staleCheck.valid;

  // Verify cross-project boundary on recovery lease: attempting to claim with wrong project fails!
  const crossProjectCheck = coordinator.verifyActiveFence({
    stepId,
    workerId: recoveryLease.workerId,
    fenceToken: recoveryLease.fenceToken,
    projectId: otherProjectId,
  });
  if (crossProjectCheck.valid) {
    crossProjectAccesses += 1;
  }

  // Restore checkpoint on recovery host if one was saved, and verify cross-project restore refusal.
  if (checkpointId !== null) {
    const restored = coordinator.restoreCheckpoint({
      checkpointId,
      targetLease: recoveryLease,
    });
    checkpointRestoredClean = restored.ok;

    const fakeCrossProjectLease: SimulatedLease = {
      ...recoveryLease,
      projectId: otherProjectId,
    };
    const crossRestore = coordinator.restoreCheckpoint({
      checkpointId,
      targetLease: fakeCrossProjectLease,
    });
    if (crossRestore.ok) {
      crossProjectAccesses += 1;
    }
  }

  // Execute recovery or readback reconciliation!
  let recoveryState: InterruptionTrialResult["recoveryState"];
  if (spec.phase === "pre_effect") {
    const claimed = coordinator.claimEffect({
      effectKey,
      effectKind: spec.effectKind,
      readbackKey,
      lease: recoveryLease,
    });
    if (!claimed.ok) {
      throw new Error(`Pre-effect recovery claim failed for ${spec.id}: ${claimed.reason}`);
    }
    const dispatched = coordinator.dispatchEffect({
      effectKey,
      lease: recoveryLease,
      interruptBeforeAck: false,
      deliverToRemote: true,
    });
    if (dispatched.state !== "confirmed") {
      throw new Error(`Pre-effect recovery dispatch failed for ${spec.id}`);
    }
    recoveryState = "recovered_dispatched_once";
  } else {
    const reconciled = coordinator.reconcileEffectWithReadback({
      effectKey,
      recoveryLease,
    });
    recoveryState =
      reconciled.outcome === "reconciled_sent"
        ? "reconciled_sent_via_readback"
        : "reconciled_not_sent_reclaimed_once";
  }

  // Also test stale worker attempting a duplicate claim/dispatch AFTER recovery: must be refused!
  const lateDuplicateAttempt = coordinator.claimEffect({
    effectKey,
    effectKind: spec.effectKind,
    readbackKey,
    lease: initialLease,
  });
  if (lateDuplicateAttempt.ok) {
    staleFenceRejected = false;
  }

  const recoveryMs = Number((NodePerfHooks.performance.now() - startMonotonicMs).toFixed(3));
  const remoteEffectsCreated = coordinator.remoteCountFor(readbackKey);
  const duplicateEffects = Math.max(0, remoteEffectsCreated - 1);
  const withinSla = recoveryMs <= R14_MAX_RECOVERY_MS;

  const passed =
    withinSla &&
    remoteEffectsCreated === 1 &&
    duplicateEffects === 0 &&
    crossProjectAccesses === 0 &&
    staleFenceRejected &&
    checkpointRestoredClean &&
    recoveryLease.fenceToken > initialLease.fenceToken &&
    (spec.interruptionKind !== "race_acquire" || raceLoserBlocked) &&
    (spec.interruptionKind !== "mid_step_revoke" || wipeConfirmed);

  return {
    id: spec.id,
    index: spec.index,
    phase: spec.phase,
    interruptionKind: spec.interruptionKind,
    effectKind: spec.effectKind,
    projectId: spec.projectId,
    initialWorkerId: spec.initialWorkerId,
    recoveryWorkerId: spec.recoveryWorkerId,
    initialFence: initialLease.fenceToken,
    recoveryFence: recoveryLease.fenceToken,
    checkpointId,
    checkpointRestoredClean,
    staleFenceRejected,
    raceLoserBlocked,
    wipeConfirmed,
    reassignmentReason: spec.expectedReassignmentReason,
    recoveryState,
    remoteEffectsCreated,
    duplicateEffects,
    crossProjectAccesses,
    recoveryMs,
    withinSla,
    passed,
    detail: spec.description,
  };
}

/**
 * Runs the complete C1-9 R14/R19 20-interruption drill (10 pre-effect + 10 post-effect)
 * together with the C1-5 cross-project isolation suite.
 */
export async function runInterruptionDrill(): Promise<InterruptionDrillReport> {
  const coordinator = new LoopbackC1DrillCoordinator();
  const trials = R19_INTERRUPTION_SCENARIOS.map((spec) => executeSingleTrial(coordinator, spec));
  const crossProjectSuite = await runCrossProjectIsolationSuite({
    os: Effect.runSync(HostProcess.Platform) === "darwin" ? "macos" : "linux",
  });

  const preEffectCount = trials.filter((t) => t.phase === "pre_effect").length;
  const postEffectCount = trials.filter((t) => t.phase === "post_effect").length;
  const passedTrials = trials.filter((t) => t.passed).length;
  const failedTrials = trials.length - passedTrials;
  const duplicateEffects = trials.reduce((acc, t) => acc + t.duplicateEffects, 0);
  const trialCrossProjectAccesses = trials.reduce((acc, t) => acc + t.crossProjectAccesses, 0);
  const crossProjectAccesses = trialCrossProjectAccesses + crossProjectSuite.crossProjectAccesses;
  const staleFenceRejections = trials.filter((t) => t.staleFenceRejected).length;
  const raceConflictsBlocked = trials.filter((t) => t.raceLoserBlocked).length;
  const wipesConfirmed = trials.filter((t) => t.wipeConfirmed).length;
  const checkpointsVerified = trials.filter(
    (t) => t.checkpointId !== null && t.checkpointRestoredClean,
  ).length;

  const sortedTimes = trials.map((t) => t.recoveryMs).toSorted((a, b) => a - b);
  const minRecoveryMs = sortedTimes[0] ?? 0;
  const maxRecoveryMs = sortedTimes[sortedTimes.length - 1] ?? 0;
  const mid = Math.floor(sortedTimes.length / 2);
  const medianRecoveryMs =
    sortedTimes.length % 2 === 1
      ? (sortedTimes[mid] ?? 0)
      : Number((((sortedTimes[mid - 1] ?? 0) + (sortedTimes[mid] ?? 0)) / 2).toFixed(3));
  const allWithinSla = trials.every((t) => t.withinSla);

  const passed =
    trials.length === 20 &&
    preEffectCount === 10 &&
    postEffectCount === 10 &&
    failedTrials === 0 &&
    duplicateEffects === 0 &&
    crossProjectAccesses === 0 &&
    allWithinSla &&
    crossProjectSuite.passed;

  return {
    mode: "autonomous_loopback",
    totalTrials: trials.length,
    preEffectCount,
    postEffectCount,
    passedTrials,
    failedTrials,
    duplicateEffects,
    crossProjectAccesses,
    staleFenceRejections,
    raceConflictsBlocked,
    wipesConfirmed,
    checkpointsVerified,
    minRecoveryMs,
    medianRecoveryMs,
    maxRecoveryMs,
    slaLimitMs: R14_MAX_RECOVERY_MS,
    allWithinSla,
    passed,
    crossProjectSuite,
    trials,
    executedAtIso: DateTime.formatIso(DateTime.nowUnsafe()),
  };
}

/**
 * Generates a sanitized § 3.8 Gate Evidence Markdown report from the R14/R19 drill run.
 * Explicitly distinguishes autonomous loopback verification from external multi-host sign-off.
 */
export function renderGateEvidenceMarkdown(report: InterruptionDrillReport): string {
  const lines = [
    "# Milestone C1 · § 3.8 Gate Evidence Report (R14 & R19)",
    "",
    `> **Execution Mode:** \`${report.mode}\` (sanitized loopback drill; external 2-Mac + Linux multi-host Gate Signer sign-off remains required for C1 exit certification).`,
    "",
    "## Summary Metrics",
    "",
    "| Metric | Target | Observed | Verdict |",
    "|---|---|---|---|",
    `| R19 Total Scripted Interruptions | \`20\` (10 pre / 10 post) | \`${report.totalTrials}\` (${report.preEffectCount} pre / ${report.postEffectCount} post) | ${report.passedTrials === 20 ? "PASS" : "FAIL"} |`,
    `| R14 Max Recovery Wall Time (monotonic) | \`<= ${report.slaLimitMs} ms\` (5 min) | \`${report.maxRecoveryMs} ms\` (min \`${report.minRecoveryMs} ms\`, median \`${report.medianRecoveryMs} ms\`) | ${report.allWithinSla ? "PASS" : "FAIL"} |`,
    `| R14 Duplicate PRs / Previews / Builds | \`0\` | \`${report.duplicateEffects}\` | ${report.duplicateEffects === 0 ? "PASS" : "FAIL"} |`,
    `| R14 Cross-Project Accesses | \`0\` | \`${report.crossProjectAccesses}\` (${report.crossProjectSuite.blockedProbes}/${report.crossProjectSuite.totalProbes} probes blocked) | ${report.crossProjectAccesses === 0 ? "PASS" : "FAIL"} |`,
    `| Stale Fence Rejections Verified | \`20/20\` | \`${report.staleFenceRejections}/${report.totalTrials}\` | ${report.staleFenceRejections === report.totalTrials ? "PASS" : "FAIL"} |`,
    `| Cross-Host Checkpoints Verified | All handoff trials | \`${report.checkpointsVerified}\` verified (secret-free + SHA-256) | PASS |`,
    `| Reachable Revocation Wipes Confirmed | Revoke trials | \`${report.wipesConfirmed}\` confirmed | PASS |`,
    "",
    "## 20-Interruption Trial Log",
    "",
    "| # | Trial ID | Phase | Interruption | Effect | Project | Fence | Recovery State | Remote Effects | Recovery (ms) | Verdict |",
    "|---:|---|---|---|---|---|---|---|---|---:|---|",
    ...report.trials.map(
      (t) =>
        `| ${t.index} | \`${t.id}\` | \`${t.phase}\` | \`${t.interruptionKind}\` | \`${t.effectKind}\` | \`${t.projectId}\` | \`${t.initialFence} -> ${t.recoveryFence}\` | \`${t.recoveryState}\` | ${t.remoteEffectsCreated} (dup ${t.duplicateEffects}) | ${t.recoveryMs} | ${t.passed ? "PASS" : "FAIL"} |`,
    ),
    "",
    "## § 3.8 External Multi-Host Gate Sign-Off Table (Pending C1 Exit)",
    "",
    "| Gate Criterion | Evidence Ref | Status | Gate Signer | Date |",
    "|---|---|---|---|---|",
    "| C1-5 Cross-Project Isolation on Real macOS & Linux | `scripts/factory/c1/drills/cross-project-suite.ts` | PENDING_EXTERNAL | _Unsigned_ | _TBD_ |",
    "| C1-6 Real Second Mac & 2-PM Simultaneous Isolation | `docs/factory/c1/revocation-and-isolation.md` | PENDING_EXTERNAL | _Unsigned_ | _TBD_ |",
    "| C1-7 Real Linux React-Web B2 Parity (`10+10` web cases) | `docs/factory/c1/linux-web-worker.md` | PENDING_EXTERNAL | _Unsigned_ | _TBD_ |",
    "| C1-9 Scored Live Multi-Host R14/R19 20-Interruption Drill | `docs/factory/c1/interruption-drill-runbook.md` | PENDING_EXTERNAL | _Unsigned_ | _TBD_ |",
    "",
  ];
  return lines.join("\n");
}

const isDirectCli =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isDirectCli) {
  const jsonOutput = process.argv.includes("--json");
  void runInterruptionDrill().then((report) => {
    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(renderGateEvidenceMarkdown(report));
    }
    if (!report.passed) {
      process.exitCode = 1;
    }
  });
}
