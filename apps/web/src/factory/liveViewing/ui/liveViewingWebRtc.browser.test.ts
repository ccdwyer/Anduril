import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { LiveViewingSessionId } from "@t3tools/contracts/factoryLiveViewing";
import { expect, it, vi } from "vite-plus/test";
import { connectVideo, gatherOffer } from "./liveViewingWebRtc";

const http = vi.hoisted(() => vi.fn<typeof import("./liveViewingHttp").fetchLiveViewing>());
vi.mock(import("./liveViewingHttp"), () => ({ fetchLiveViewing: http }));

it.each(["publish", "watch"] as const)(
  "decodes a real video track over a local WebRTC %s connection and closes its resource",
  async (role) => {
    const controller = new AbortController();
    const remote = new RTCPeerConnection({ iceServers: [] });
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 96;
    const ctx = canvas.getContext("2d")!;
    const timer = window.setInterval(() => {
      ctx.fillStyle = "red";
      ctx.fillRect(0, 0, 128, 96);
    }, 50);
    const source = canvas.captureStream(12);
    const track = source.getVideoTracks()[0]!;
    const video = document.createElement("video");
    video.muted = true;
    const decoded = Promise.withResolvers<void>();
    const receive = (stream: MediaStream | null) => {
      video.srcObject = stream;
      if (stream) void video.play().then(() => decoded.resolve(), decoded.reject);
    };
    const actions: string[] = [];
    http.mockImplementation(async (_env, _url, init) => {
      const body = JSON.parse(String(init?.body));
      actions.push(body.action);
      if (body.action === "close") return new Response(null, { status: 204 });
      await remote.setRemoteDescription({ type: "offer", sdp: body.offer });
      if (role === "watch") remote.addTrack(track, source);
      await remote.setLocalDescription(await remote.createAnswer());
      const answer = await gatherOffer(remote, AbortSignal.timeout(5000));
      return Response.json({ answer });
    });
    if (role === "publish") remote.ontrack = (event) => receive(new MediaStream([event.track]));
    try {
      await connectVideo({
        environmentId: EnvironmentId.make("env:test"),
        sessionId: LiveViewingSessionId.make("session:peer"),
        room: "f".repeat(32),
        signal: controller.signal,
        ...(role === "publish"
          ? { track, publisherId: "00000000-0000-4000-8000-000000000001" }
          : { onVideo: receive }),
      });
      expect(actions).toEqual([role]);
      await decoded.promise;
      expect(video.videoWidth).toEqual(128);
      expect(video.videoHeight).toEqual(96);
      expect(remote.getTransceivers().map((t) => t.currentDirection)).toEqual([
        role === "publish" ? "recvonly" : "sendonly",
      ]);
      controller.abort();
      expect(actions).toEqual([role, "close"]);
      expect(track.readyState).toBe("live");
    } finally {
      controller.abort();
      remote.close();
      track.stop();
      window.clearInterval(timer);
      video.srcObject = null;
    }
  },
);
