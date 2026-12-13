interface CaptureOptions {
  onVideoTrack?: (track: MediaStreamTrack) => void;
  signal: AbortSignal;
  onFrame: (frame: {
    bytes: Uint8Array;
    width: number;
    height: number;
    mimeType: string;
    capturedAtMs: number;
    sampledAt: number;
  }) => Promise<void>;
  onEnded: (reason: "ended" | "error" | "muted") => void;
}

const fps = 2;
const maxBytes = 512 * 1024;

// Call directly from the share gesture. Never re-open the picker on loss or failure.
export async function startDisplayCapture({
  signal,
  onFrame,
  onEnded,
  onVideoTrack,
}: CaptureOptions): Promise<{
  stop: () => void;
  surface: string;
}> {
  signal.throwIfAborted();
  const options = {
    audio: false,
    video: onVideoTrack
      ? { frameRate: { ideal: 15, max: 15 }, width: { max: 1280 }, height: { max: 720 } }
      : { frameRate: { ideal: fps, max: fps } },
    surfaceSwitching: "exclude",
    selfBrowserSurface: "exclude",
  } as const;
  let stream: MediaStream | undefined;
  const listeners = new AbortController();
  const events = { signal: listeners.signal };
  let timer: number | undefined;
  let video: HTMLVideoElement | undefined;
  const stop = () => {
    if (listeners.signal.aborted) return;
    listeners.abort();
    window.clearTimeout(timer);
    for (const track of stream?.getTracks() ?? []) track.stop();
    if (video) video.srcObject = null;
  };
  const finish = (reason: Parameters<CaptureOptions["onEnded"]>[0]) => {
    if (listeners.signal.aborted) return;
    stop();
    onEnded(reason);
  };

  try {
    signal.addEventListener("abort", stop, events);
    window.addEventListener("pagehide", () => finish("ended"), events);
    stream = await navigator.mediaDevices.getDisplayMedia(options);
    // A picker can resolve after the user already left the run.
    if (listeners.signal.aborted) {
      for (const track of stream.getTracks()) track.stop();
      listeners.signal.throwIfAborted();
    }
    const [track] = stream.getVideoTracks();
    if (!track || stream.getTracks().length !== 1 || track.readyState !== "live" || track.muted) {
      throw new Error("Expected one active display track");
    }
    onVideoTrack?.(track);
    const initial = track.getSettings();
    const label = track.label;
    track.addEventListener("ended", () => finish("ended"), events);
    track.addEventListener("mute", () => finish("muted"), events);
    track.addEventListener("capturehandlechange", () => finish("ended"), events);
    stream.addEventListener("addtrack", () => finish("ended"), events);
    stream.addEventListener(
      "removetrack",
      () => {
        track.stop();
        finish("ended");
      },
      events,
    );

    const player = document.createElement("video");
    video = player;
    player.muted = true;
    player.playsInline = true;
    player.addEventListener("error", () => finish("error"), events);
    player.srcObject = stream;
    await player.play();
    listeners.signal.throwIfAborted();
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("Display capture requires a 2D canvas");

    const active = () => {
      if (listeners.signal.aborted) return false;
      const current = track.getSettings();
      if (
        track.readyState !== "live" ||
        track.label !== label ||
        current.deviceId !== initial.deviceId ||
        current.displaySurface !== initial.displaySurface
      ) {
        finish("ended");
        return false;
      }
      if (track.muted) {
        finish("muted");
        return false;
      }
      return true;
    };

    const capture = async () => {
      try {
        if (!active()) return;
        const { videoWidth, videoHeight } = player;
        if (!videoWidth || !videoHeight) throw new Error("Empty display surface");
        const scale = Math.min(1, 1280 / videoWidth, 720 / videoHeight);
        const width = Math.max(1, Math.floor(videoWidth * scale));
        const height = Math.max(1, Math.floor(videoHeight * scale));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        const sampledAt = performance.now();
        const capturedAtMs = Date.now();
        ctx.drawImage(player, 0, 0, width, height);
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/jpeg", 0.72),
        );
        if (!blob || blob.type !== "image/jpeg" || !blob.size || blob.size > maxBytes) {
          throw new Error("Invalid display frame");
        }
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!active()) return;
        await onFrame({ bytes, width, height, mimeType: blob.type, capturedAtMs, sampledAt });
        // Wait for publication before sampling again. Never queue frames behind a slow uplink.
        if (active()) timer = window.setTimeout(() => void capture(), 1000 / fps);
      } catch {
        finish("error");
      }
    };
    timer = window.setTimeout(() => void capture(), 0);
    return { stop, surface: initial.displaySurface ?? "unknown" };
  } catch (error) {
    stop();
    throw error;
  }
}
