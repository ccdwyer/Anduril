import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_LIVE_VIEWING_HTTP_PREFIX as prefix,
  type LiveViewingSessionId,
} from "@t3tools/contracts/factoryLiveViewing";
import { randomUUID } from "../../../lib/utils";
import { fetchLiveViewing } from "./liveViewingHttp";

type Options = {
  environmentId: EnvironmentId;
  sessionId: LiveViewingSessionId;
  room: string;
  signal: AbortSignal;
} & (
  | { publisherId: string; track: MediaStreamTrack }
  | { onVideo: (stream: MediaStream | null) => void }
);

// The authenticated gateway owns WHIP/WHEP resources. Gather all candidates before
// posting so the browser never needs the upstream resource URL or bearer token.
export async function gatherOffer(peer: RTCPeerConnection, signal: AbortSignal) {
  signal.throwIfAborted();
  if (peer.iceGatheringState !== "complete") {
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        peer.removeEventListener("icegatheringstatechange", changed);
        signal.removeEventListener("abort", done);
        if (signal.aborted) reject(signal.reason);
        else resolve();
      };
      const changed = () => {
        if (peer.iceGatheringState === "complete") done();
      };
      peer.addEventListener("icegatheringstatechange", changed);
      signal.addEventListener("abort", done);
    });
  }
  if (!peer.localDescription?.sdp) throw new Error("Missing video offer");
  return peer.localDescription.sdp;
}

export async function connectVideo(options: Options) {
  const { environmentId, sessionId, signal, room } = options;
  if (signal.aborted || typeof RTCPeerConnection === "undefined") return;
  const path = prefix + "/sessions/" + encodeURIComponent(sessionId) + "/rtc";
  const connection = randomUUID();
  const post = (fields: object, abort: AbortSignal) =>
    fetchLiveViewing(environmentId, path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room, connection, ...fields }),
      signal: abort,
    });
  const peer = new RTCPeerConnection({ iceServers: [] });
  const lifetime = new AbortController();
  const timeout = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(9000)]);
  let posted = false;
  const close = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal.removeEventListener("abort", close);
    peer.close();
    if ("onVideo" in options) options.onVideo(null);
    if (posted) void post({ action: "close" }, AbortSignal.timeout(3000)).catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  peer.onconnectionstatechange = () => {
    if (["failed", "closed", "disconnected"].includes(peer.connectionState)) close();
  };
  try {
    if ("track" in options) {
      peer.addTransceiver(options.track, {
        direction: "sendonly",
        sendEncodings: [{ maxBitrate: 2500000 }],
      });
    } else {
      peer.addTransceiver("video", { direction: "recvonly" });
      peer.ontrack = ({ track }) => {
        if (track.kind !== "video" || lifetime.signal.aborted) return;
        track.onended = close;
        track.onmute = close;
        options.onVideo(new MediaStream([track]));
      };
    }
    await peer.setLocalDescription(await peer.createOffer());
    const offer = await gatherOffer(peer, timeout);
    timeout.throwIfAborted();
    posted = true;
    const fields =
      "track" in options
        ? { action: "publish", publisherId: options.publisherId, offer }
        : { action: "watch", offer };
    let response = await post(fields, timeout);
    // A WHEP request can race the publisher's first RTP packet. Retry once,
    // without reopening capture or retrying rejected authorization.
    if (response.status === 503 && !("track" in options)) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 1000));
      timeout.throwIfAborted();
      response = await post(fields, timeout);
    }
    if (!response.ok) return close();
    const body: unknown = await response.json();
    timeout.throwIfAborted();
    if (!body || typeof body !== "object" || !("answer" in body) || typeof body.answer !== "string")
      return close();
    await peer.setRemoteDescription({ type: "answer", sdp: body.answer });
    timeout.addEventListener(
      "abort",
      () => {
        if (peer.connectionState !== "connected") close();
      },
      { once: true },
    );
  } catch {
    close();
  }
}
