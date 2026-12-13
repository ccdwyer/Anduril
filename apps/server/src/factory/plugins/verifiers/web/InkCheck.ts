import * as NodeZlib from "node:zlib";

interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly rgb: (x: number, y: number) => readonly [number, number, number];
}

/** Width and height from a PNG header, without decoding pixels. */
export const pngSize = (png: Uint8Array): { width: number; height: number } | undefined => {
  const bytes = Buffer.from(png);
  if (bytes.length < 24 || bytes.readUInt32BE(12) !== 0x49484452) return undefined;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};

// Chromium captures are 8-bit, non-interlaced RGB or RGBA; anything else is not judged.
export const decodePng = (png: Uint8Array): Pixels | undefined => {
  const bytes = Buffer.from(png);
  if (bytes.length < 33 || bytes.readUInt32BE(12) !== 0x49484452) return undefined;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const [depth, type, , , interlace] = bytes.subarray(24, 29);
  if (depth !== 8 || (type !== 2 && type !== 6) || interlace !== 0) return undefined;
  const chunks: Array<Buffer> = [];
  for (let at = 8; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    if (bytes.toString("latin1", at + 4, at + 8) === "IDAT")
      chunks.push(bytes.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  let raw: Buffer;
  try {
    raw = NodeZlib.inflateSync(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
  const channels = type === 6 ? 4 : 3;
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return undefined;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const value = raw[y * (stride + 1) + 1 + i]!;
      const left = i >= channels ? out[y * stride + i - channels]! : 0;
      const up = y > 0 ? out[(y - 1) * stride + i]! : 0;
      const corner = y > 0 && i >= channels ? out[(y - 1) * stride + i - channels]! : 0;
      const guess = left + up - corner;
      const [dl, du, dc] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)];
      const predictor =
        filter === 1
          ? left
          : filter === 2
            ? up
            : filter === 3
              ? (left + up) >> 1
              : filter === 4
                ? dl <= du && dl <= dc
                  ? left
                  : du <= dc
                    ? up
                    : corner
                : 0;
      out[y * stride + i] = (value + predictor) & 255;
    }
  }
  return {
    width,
    height,
    rgb: (x, y) => {
      const at = y * stride + x * channels;
      return [out[at]!, out[at + 1]!, out[at + 2]!];
    },
  };
};

const luminance = (rgb: readonly number[]) =>
  rgb
    .map((value) => value / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0);

export interface InkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Compares a capture with the text's ink against one without it. Text is readable where some
 * pixels inside its line boxes change by at least the contrast the DOM check treats as legible.
 * Returns undefined when the captures cannot be compared.
 */
export const inkIsReadable = (
  withInk: Uint8Array,
  withoutInk: Uint8Array,
  lines: ReadonlyArray<InkArea>,
): boolean | undefined => {
  const on = decodePng(withInk);
  const off = decodePng(withoutInk);
  if (!on || !off || on.width !== off.width || on.height !== off.height) return undefined;
  let changed = 0;
  for (const line of lines) {
    const right = Math.min(on.width, Math.floor(line.x + line.width));
    const bottom = Math.min(on.height, Math.floor(line.y + line.height));
    for (let y = Math.max(0, Math.ceil(line.y)); y < bottom; y++)
      for (let x = Math.max(0, Math.ceil(line.x)); x < right; x++) {
        const [light, dark] = [luminance(on.rgb(x, y)), luminance(off.rgb(x, y))].sort(
          (a, b) => b - a,
        );
        if ((light! + 0.05) / (dark! + 0.05) >= 1.1 && ++changed >= 4) return true;
      }
  }
  return false;
};

/** A capture of one solid colour shows nothing drawn. */
export const isBlank = (png: Uint8Array): boolean | undefined => {
  const pixels = decodePng(png);
  if (!pixels) return undefined;
  const [r, g, b] = pixels.rgb(0, 0);
  for (let y = 0; y < pixels.height; y++)
    for (let x = 0; x < pixels.width; x++) {
      const [pr, pg, pb] = pixels.rgb(x, y);
      if (pr !== r || pg !== g || pb !== b) return false;
    }
  return true;
};
