import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryEvidencePayload,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  DEFAULT_SNAPSHOT_BOUNDS,
  type AmbientSnapshot,
  type SnapshotPauseReason,
  type SnapshotTrigger,
} from "@t3tools/contracts/factorySnapshots";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { SnapshotStorePort, type SnapshotStoreError } from "./SnapshotStorePort.ts";
import { matchesSensitivePattern } from "./SnapshotStore.ts";

export interface TargetWindowSample {
  /** Identity of the captured target window (windowId / bundleId / origin / simulator udid). */
  readonly sourceIdentity: string | null;
  /** Optional window title or URL inspected against the sensitive-surface denylist. */
  readonly surfaceLabel?: string;
  readonly bytes: Uint8Array;
  readonly mimeType?: string;
}

export interface AmbientEvidenceEvent {
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId | null;
  readonly payload: typeof FactoryEvidencePayload.Type;
  readonly snapshot: AmbientSnapshot;
}

/** Optional sink invoked whenever the sampler records an ambient snapshot (`store: "ambient"`). */
export class SnapshotEvidenceEventSink extends Context.Service<
  SnapshotEvidenceEventSink,
  {
    readonly emit: (event: AmbientEvidenceEvent) => Effect.Effect<void>;
  }
>()("t3/factory/evidence/snapshots/SnapshotSampler/SnapshotEvidenceEventSink") {}

export interface SnapshotCaptureTarget {
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId?: FactoryStepId | null;
  readonly projectId: ProjectId;
  /** Target window identity pinned for this run; any mismatch fails closed immediately. */
  readonly expectedSourceIdentity: string;
  readonly captureFrame: () => Effect.Effect<TargetWindowSample | null>;
}

export type SampleOutcome =
  | { readonly _tag: "Recorded"; readonly snapshot: AmbientSnapshot }
  | { readonly _tag: "Duplicate"; readonly frameSha256: string }
  | { readonly _tag: "Paused"; readonly reason: "sensitive_surface" }
  | {
      readonly _tag: "Stopped";
      readonly reason: Exclude<SnapshotPauseReason, "sensitive_surface">;
    }
  | { readonly _tag: "NoFrame" };

/**
 * B2-1 (R18, N9): target-window interaction & 30 s changed-frame sampler. Fails closed on
 * unknown/mismatched source, pauses on sensitive surfaces, honors off-switch, tags `store: "ambient"`.
 */
export class SnapshotSampler extends Context.Service<
  SnapshotSampler,
  {
    readonly sampleOnce: (
      input: SnapshotCaptureTarget & {
        readonly trigger: SnapshotTrigger;
        readonly capturedAtMs?: number;
      },
    ) => Effect.Effect<SampleOutcome, SnapshotStoreError>;
    readonly captureOnInteraction: (
      input: SnapshotCaptureTarget & { readonly capturedAtMs?: number },
    ) => Effect.Effect<SampleOutcome, SnapshotStoreError>;
    readonly runPeriodicSampler: (
      input: SnapshotCaptureTarget & {
        readonly intervalMs?: number;
        readonly maxTicks?: number;
        readonly onTickComplete?: (tick: number, outcome: SampleOutcome) => Effect.Effect<void>;
      },
    ) => Effect.Effect<
      { readonly ticks: number; readonly stopReason: string | null },
      SnapshotStoreError
    >;
  }
>()("t3/factory/evidence/snapshots/SnapshotSampler") {}

const make = Effect.gen(function* () {
  const store = yield* SnapshotStorePort;
  const eventSink = yield* Effect.serviceOption(SnapshotEvidenceEventSink);

  const sampleOnce: SnapshotSampler["Service"]["sampleOnce"] = Effect.fn(
    "SnapshotSampler.sampleOnce",
  )(function* (input) {
    const status = yield* store.getStatus(input.runId, input.projectId);
    if (!status.config.enabled) {
      yield* store.pauseForSensitiveSurface(input.runId, "capture_disabled");
      return { _tag: "Stopped", reason: "capture_disabled" } as const;
    }
    if (status.usage.pausedReason === "unknown_source") {
      return { _tag: "Stopped", reason: "unknown_source" } as const;
    }
    if (status.usage.pausedReason === "bounds_reached") {
      return { _tag: "Stopped", reason: "bounds_reached" } as const;
    }

    const expected = input.expectedSourceIdentity.trim();
    if (expected.length === 0) {
      yield* store.pauseForSensitiveSurface(input.runId, "unknown_source");
      return { _tag: "Stopped", reason: "unknown_source" } as const;
    }

    const sample = yield* input.captureFrame();
    if (sample === null) {
      return { _tag: "NoFrame" } as const;
    }

    // Fail-closed source identity verification: unknown or unexpectedly changed source stops capture.
    const actualSource = sample.sourceIdentity?.trim() ?? "";
    if (actualSource.length === 0 || actualSource !== expected) {
      yield* store.pauseForSensitiveSurface(input.runId, "unknown_source");
      return { _tag: "Stopped", reason: "unknown_source" } as const;
    }

    // Sensitive-surface denylist pauses cleanly without throwing and resumes once exited.
    const surfaceText =
      sample.surfaceLabel === undefined ? actualSource : `${actualSource} ${sample.surfaceLabel}`;
    if (matchesSensitivePattern(surfaceText, status.config.sensitivePatterns)) {
      yield* store.pauseForSensitiveSurface(input.runId, "sensitive_surface");
      return { _tag: "Paused", reason: "sensitive_surface" } as const;
    }

    // Exiting a sensitive surface resumes capture before recording the frame.
    if (status.usage.pausedReason === "sensitive_surface") {
      yield* store.resumeCapture(input.runId);
    }

    const outcome = yield* store.recordFrame({
      requestId: input.requestId,
      runId: input.runId,
      projectId: input.projectId,
      trigger: input.trigger,
      sourceIdentity: actualSource,
      mimeType: sample.mimeType ?? "image/png",
      bytes: sample.bytes,
      ...(input.capturedAtMs === undefined ? {} : { capturedAtMs: input.capturedAtMs }),
    });

    switch (outcome._tag) {
      case "Recorded": {
        if (Option.isSome(eventSink)) {
          yield* eventSink.value.emit({
            requestId: input.requestId,
            runId: input.runId,
            stepId: input.stepId ?? null,
            snapshot: outcome.snapshot,
            payload: {
              type: "evidence",
              artifactRef: TrimmedNonEmptyString.make(outcome.snapshot.snapshotId),
              store: "ambient",
              snapshotId: TrimmedNonEmptyString.make(outcome.snapshot.snapshotId),
            },
          });
        }
        return { _tag: "Recorded", snapshot: outcome.snapshot } as const;
      }
      case "Duplicate":
        return { _tag: "Duplicate", frameSha256: outcome.frameSha256 } as const;
      case "Skipped":
        if (outcome.reason === "sensitive_surface") {
          return { _tag: "Paused", reason: "sensitive_surface" } as const;
        }
        return { _tag: "Stopped", reason: outcome.reason } as const;
    }
  });

  const captureOnInteraction: SnapshotSampler["Service"]["captureOnInteraction"] = (input) =>
    sampleOnce({ ...input, trigger: "interaction" });

  const runPeriodicSampler: SnapshotSampler["Service"]["runPeriodicSampler"] = Effect.fn(
    "SnapshotSampler.runPeriodicSampler",
  )(function* (input) {
    const initialStatus = yield* store.getStatus(input.runId, input.projectId);
    const intervalMs =
      input.intervalMs ??
      initialStatus.config.bounds.samplerIntervalMs ??
      DEFAULT_SNAPSHOT_BOUNDS.samplerIntervalMs;

    let ticks = 0;
    while (input.maxTicks === undefined || ticks < input.maxTicks) {
      if (ticks > 0) {
        yield* Effect.sleep(Duration.millis(intervalMs));
      }
      ticks += 1;
      const outcome = yield* sampleOnce({
        ...input,
        trigger: "sampler_30s",
      });
      if (input.onTickComplete !== undefined) {
        yield* input.onTickComplete(ticks, outcome);
      }
      if (outcome._tag === "Stopped") {
        return { ticks, stopReason: outcome.reason };
      }
    }
    return { ticks, stopReason: null };
  });

  return SnapshotSampler.of({
    sampleOnce,
    captureOnInteraction,
    runPeriodicSampler,
  });
});

export const layer = Layer.effect(SnapshotSampler, make);
