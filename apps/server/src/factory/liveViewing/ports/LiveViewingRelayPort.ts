import type {
  CaptureSourceId,
  FactoryLiveViewingError,
  LiveViewingFrameMeta,
  LiveViewingNetworkPath,
  LiveViewingPathMeasurement,
  LiveViewingSessionId,
} from "@t3tools/contracts/factoryLiveViewing";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface DeliverLiveViewingFrameInput {
  readonly sessionId: LiveViewingSessionId;
  readonly networkPath: LiveViewingNetworkPath;
  readonly frame: LiveViewingFrameMeta;
  readonly payloadBytes?: Uint8Array;
  readonly visibleActionAtMs: number;
}

export interface DeliverLiveViewingFrameResult {
  /** Internal verified relay response. Strip before serialization to clients. */
  readonly payloadBytes?: Uint8Array;
  readonly deliveredAtMs: number;
  readonly networkPath: LiveViewingNetworkPath;
  readonly relayHopCount: number;
  readonly relayId: string | null;
}

export interface MeasureLiveViewingPathLatencyInput {
  readonly networkPath: LiveViewingNetworkPath;
  readonly sampleCount: number;
  readonly targetP95Ms?: number;
  readonly clockOffsetMs?: number;
  readonly sessionId?: LiveViewingSessionId;
  readonly captureSourceId?: CaptureSourceId;
}

/**
 * `LV-2` transport & latency measurement port supporting independent `"local"` and `"relayed"`
 * delivery paths for loopback and relay trial verification.
 */
export class LiveViewingRelayPort extends Context.Service<
  LiveViewingRelayPort,
  {
    readonly deliverFrame: (
      input: DeliverLiveViewingFrameInput,
    ) => Effect.Effect<DeliverLiveViewingFrameResult, FactoryLiveViewingError>;
    readonly measurePathLatency: (
      input: MeasureLiveViewingPathLatencyInput,
    ) => Effect.Effect<LiveViewingPathMeasurement, FactoryLiveViewingError>;
  }
>()("t3/factory/liveViewing/ports/LiveViewingRelayPort") {}
