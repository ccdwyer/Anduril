import * as Schema from "effect/Schema";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { LiveViewingFrameMeta } from "@t3tools/contracts/factoryLiveViewing";
import * as Sse from "effect/encoding/Sse";
import { fetchLiveViewing } from "./liveViewingHttp";

export class ViewingAccessLost extends Schema.TaggedError<ViewingAccessLost>()(
  "ViewingAccessLost",
  {},
) {}

function checkResponse(response: Response) {
  if ([401, 403, 404, 410].includes(response.status)) throw new ViewingAccessLost();
  if (!response.ok) throw new Error("Live viewing request failed");
  return response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
}

export async function readLiveViewingStream(
  environmentId: EnvironmentId,
  path: string,
  signal: AbortSignal,
  onSession: (data: string) => void,
) {
  const response = await fetchLiveViewing(environmentId, path, {
    signal,
    headers: { Accept: "text/event-stream" },
  });
  if (checkResponse(response) !== "text/event-stream" || !response.body) {
    throw new ViewingAccessLost();
  }
  const parser = Sse.makeParser(
    (message) => {
      if (message._tag !== "Event" || signal.aborted) return;
      if (message.event === "access_lost") throw new ViewingAccessLost();
      onSession(message.data);
    },
    { maxEventSize: 64 * 1024 },
  );
  const reader = response.body
    .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
    .getReader();
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      const error = parser.feed(value);
      if (error) throw error;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function readLiveViewingFrame(
  environmentId: EnvironmentId,
  path: string,
  frame: Pick<
    LiveViewingFrameMeta,
    "mimeType" | "byteLength" | "contentSha256" | "width" | "height"
  >,
  signal: AbortSignal,
  onRoom?: (room: string) => void,
): Promise<Blob> {
  const response = await fetchLiveViewing(environmentId, path, { signal });
  const type = checkResponse(response);
  if (
    !type ||
    !["image/jpeg", "image/webp", "image/png"].includes(type) ||
    type !== frame.mimeType.toLowerCase()
  ) {
    throw new Error("Unexpected frame type");
  }
  const blob = await response.blob();
  if (blob.size !== frame.byteLength || !blob.size) throw new Error("Unexpected frame size");
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  const sha = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  if (sha !== frame.contentSha256) throw new Error("Frame checksum mismatch");
  signal.throwIfAborted();
  const bitmap = await createImageBitmap(blob);
  try {
    if (bitmap.width !== frame.width || bitmap.height !== frame.height)
      throw new Error("Unexpected frame dimensions");
    const room = response.headers.get("x-factory-video-room");
    if (room && /^[0-9a-f]{32}$/.test(room)) onRoom?.(room);
    return blob;
  } finally {
    bitmap.close();
  }
}
