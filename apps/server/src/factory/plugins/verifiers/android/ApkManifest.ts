import * as NodeZlib from "node:zlib";

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const PACKAGE_NAME = /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/;
const NO_INDEX = 0xffffffff;

const zipEntry = (zip: Buffer, wanted: string): Buffer | null => {
  const searchFrom = Math.max(0, zip.length - 22 - 0xffff);
  let end = -1;
  for (let at = zip.length - 22; at >= searchFrom; at--) {
    if (zip.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let index = 0; index < count; index++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (zip.toString("utf8", at + 46, at + 46 + nameLength) === wanted) {
      const local = zip.readUInt32LE(at + 42);
      if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) return null;
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      if (start + size > zip.length) return null;
      const data = zip.subarray(start, start + size);
      if (method === 0) return data;
      if (method !== 8) return null;
      return NodeZlib.inflateRawSync(data, { maxOutputLength: MAX_MANIFEST_BYTES });
    }
    at = next;
  }
  return null;
};

const poolString = (pool: Buffer, index: number): string | null => {
  const count = pool.readUInt32LE(8);
  if (index >= count) return null;
  const utf8 = (pool.readUInt32LE(16) & 0x100) !== 0;
  let at = pool.readUInt32LE(20) + pool.readUInt32LE(pool.readUInt16LE(2) + 4 * index);
  if (utf8) {
    // Each length is one byte, or two when the high bit is set; the byte length comes second.
    at += pool[at]! & 0x80 ? 2 : 1;
    const length = pool[at]! & 0x80 ? ((pool[at]! & 0x7f) << 8) | pool[at + 1]! : pool[at]!;
    at += pool[at]! & 0x80 ? 2 : 1;
    return pool.toString("utf8", at, at + length);
  }
  let length = pool.readUInt16LE(at);
  at += 2;
  if (length & 0x8000) {
    length = ((length & 0x7fff) << 16) | pool.readUInt16LE(at);
    at += 2;
  }
  return pool.toString("utf16le", at, at + 2 * length);
};

// Binary XML (aapt2): a string pool chunk, then element chunks. The first element is <manifest>.
const manifestPackage = (xml: Buffer): string | null => {
  if (xml.length < 8 || xml.readUInt16LE(0) !== 0x0003) return null;
  let pool: Buffer | null = null;
  for (let at = xml.readUInt16LE(2); at + 8 <= xml.length;) {
    const type = xml.readUInt16LE(at);
    const size = xml.readUInt32LE(at + 4);
    if (size < 8 || at + size > xml.length) return null;
    const chunk = xml.subarray(at, at + size);
    if (type === 0x0001) pool = chunk;
    if (type === 0x0102) {
      if (pool === null || poolString(pool, chunk.readUInt32LE(20)) !== "manifest") return null;
      const start = 16 + chunk.readUInt16LE(24);
      const width = chunk.readUInt16LE(26);
      for (let index = 0; index < chunk.readUInt16LE(28); index++) {
        const attr = start + index * width;
        if (attr + 20 > chunk.length) return null;
        if (
          chunk.readUInt32LE(attr) !== NO_INDEX ||
          poolString(pool, chunk.readUInt32LE(attr + 4)) !== "package"
        )
          continue;
        const raw = chunk.readUInt32LE(attr + 8);
        const value =
          raw !== NO_INDEX
            ? poolString(pool, raw)
            : chunk[attr + 15] === 0x03
              ? poolString(pool, chunk.readUInt32LE(attr + 16))
              : null;
        return value !== null && PACKAGE_NAME.test(value) ? value : null;
      }
      return null;
    }
    at += size;
  }
  return null;
};

/** The package a built APK declares in its binary AndroidManifest.xml, or null when unreadable. */
export const readApkPackageName = (apk: Buffer): string | null => {
  try {
    const manifest = zipEntry(apk, "AndroidManifest.xml");
    return manifest === null ? null : manifestPackage(manifest);
  } catch {
    return null;
  }
};
