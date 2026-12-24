import * as NodeZlib from "node:zlib";
import type { VerificationArtifact } from "@t3tools/contracts/factoryEvidence";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { extractPng } from "@t3tools/shared/png";
import * as Effect from "effect/Effect";

// PNG bit depths depend on the IHDR color type.
const pngChannels = [1, 0, 3, 1, 2, 0, 4];
const pngDepths: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

// Adam7 passes specify the first column and row, then the horizontal and vertical spacing.
const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

// A capture can be incomplete before the verifier hashes it. Check its own chunk checksums too.
export const completePng = (bytes: Uint8Array) =>
  Effect.promise(async (signal) => {
    if (extractPng(bytes)?.byteLength !== bytes.byteLength) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const parts: Uint8Array[] = [];
    let hasPalette = false;
    for (let start = 8; start < bytes.length;) {
      const length = view.getUint32(start);
      const type = String.fromCharCode(...bytes.subarray(start + 4, start + 8));
      const end = start + 8 + length;
      // PNG readers must understand every critical chunk. IHDR occurs exactly once.
      if (start !== 8 && /^[A-Z]/.test(type) && !["PLTE", "IDAT", "IEND"].includes(type))
        return false;
      if (
        start === 8 &&
        (type !== "IHDR" ||
          length !== 13 ||
          view.getInt32(16) <= 0 ||
          view.getInt32(20) <= 0 ||
          !pngDepths[view.getUint8(25)]?.includes(view.getUint8(24)) ||
          view.getUint8(26) !== 0 ||
          view.getUint8(27) !== 0 ||
          view.getUint8(28) > 1)
      )
        return false;
      if (NodeZlib.crc32(bytes.subarray(start + 4, end)) !== view.getUint32(end)) return false;
      if (type === "PLTE") {
        const colors = length / 3;
        if (
          hasPalette ||
          parts.length > 0 ||
          !Number.isInteger(colors) ||
          colors < 1 ||
          colors > 256 ||
          (view.getUint8(25) === 3 && colors > 2 ** view.getUint8(24))
        )
          return false;
        hasPalette = true;
      }
      if (type === "IDAT") {
        if (view.getUint8(25) === 3 && !hasPalette) return false;
        if (length > 0) parts.push(bytes.subarray(start + 8, end));
      }
      start = end + 4;
    }
    if (!parts.length) return false;
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    const bits = view.getUint8(24) * (pngChannels[view.getUint8(25)] ?? 0);
    const passes = view.getUint8(28) === 1 ? adam7 : ([[0, 0, 1, 1]] as const);
    const layout = [];
    let expected = 0;
    for (const [x, y, dx, dy] of passes) {
      if (width <= x || height <= y) continue;
      const columns = Math.ceil((width - x) / dx);
      const stride = 1 + Math.ceil((columns * bits) / 8);
      expected += Math.ceil((height - y) / dy) * stride;
      layout.push({ end: expected, stride });
    }
    if (expected > 128 * 1024 * 1024) return false;
    // Stream the scanlines so a compressed capture cannot allocate a whole raster during review.
    let size = 0;
    let pass = 0;
    let nextFilter = 0;
    try {
      const pixels = NodeZlib.createInflate();
      for (const part of parts) pixels.write(part);
      pixels.end();
      for await (const chunk of pixels) {
        if (signal.aborted || size + chunk.length > expected) return false;
        while (nextFilter < size + chunk.length) {
          const current = layout[pass];
          if (!current || chunk[nextFilter - size] > 4) return false;
          nextFilter += current.stride;
          if (nextFilter === current.end) pass++;
        }
        size += chunk.length;
      }
      return size === expected;
    } catch {
      return false;
    }
  });

const completeScreenshot = (format: string | undefined, bytes: Uint8Array) => {
  if (imageMimeTypeFromBytes(bytes) !== format || !readImageDimensions(bytes)) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format === "image/jpeg") {
    if (bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return false;
    // Skip metadata by segment length. Its embedded thumbnails can have their own scan markers.
    for (let offset = 2; offset + 4 < bytes.length - 2;) {
      if (bytes[offset++] !== 0xff) return false;
      while (bytes[offset] === 0xff) offset++;
      if (offset + 3 > bytes.length - 2) return false;
      const marker = bytes[offset++];
      const length = header.getUint16(offset);
      if (length < 2) return false;
      offset += length;
      if (marker === 0xda) return length >= 8 && offset < bytes.length - 2;
    }
  }
  if (format === "image/webp") {
    if (header.getUint32(4, true) + 8 !== bytes.byteLength) return false;
    // An extended WebP canvas (VP8X) can carry dimensions without any picture.
    let hasImage = false;
    for (let offset = 12; offset < bytes.length;) {
      if (offset + 8 > bytes.length) return false;
      const type = String.fromCharCode(...bytes.subarray(offset, offset + 4));
      const length = header.getUint32(offset + 4, true);
      offset += 8;
      if (offset + length > bytes.length) return false;
      if (type === "VP8L") {
        // Only version zero is defined in the top three bits of the lossless header.
        hasImage = length > 5 && bytes[offset] === 0x2f && (bytes[offset + 4]! & 0xe0) === 0;
      }
      if (type === "VP8 ") {
        // The first partition follows the 10-byte key frame header.
        if (length <= 10) return false;
        const partitionBytes = (header.getUint32(offset, true) & 0xffffff) >>> 5;
        hasImage =
          partitionBytes <= length - 10 &&
          bytes[offset + 3] === 0x9d &&
          bytes[offset + 4] === 0x01 &&
          bytes[offset + 5] === 0x2a;
      }
      offset += length + (length % 2);
      if (offset > bytes.length) return false;
    }
    return hasImage;
  }
  return false;
};

// Structure alone, such as {"nodes":[]}, records nothing that was observed.
const hasJsonContent = (value: unknown): boolean =>
  typeof value === "string"
    ? value.trim().length > 0
    : typeof value === "number" || typeof value === "boolean"
      ? true
      : value !== null && typeof value === "object" && Object.values(value).some(hasJsonContent);

export const isReadableProof = ({
  artifact,
  bytes,
}: {
  readonly artifact: VerificationArtifact;
  readonly bytes: Uint8Array;
}) => {
  if (
    !artifact.valid ||
    artifact.invalidatedAtMs !== null ||
    bytes.byteLength === 0 ||
    bytes.byteLength !== artifact.bytes
  )
    return Effect.succeed(false);
  const format = artifact.mimeType.split(";", 1)[0]?.trim().toLowerCase();
  if (artifact.kind === "screenshot" || format?.startsWith("image/"))
    return format === "image/png"
      ? completePng(bytes)
      : Effect.succeed(completeScreenshot(format, bytes));
  if (format === "application/json" || format?.startsWith("text/")) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return Effect.succeed(
        format === "application/json" ? hasJsonContent(JSON.parse(text)) : text.trim().length > 0,
      );
    } catch {
      return Effect.succeed(false);
    }
  }
  return Effect.succeed(true);
};
