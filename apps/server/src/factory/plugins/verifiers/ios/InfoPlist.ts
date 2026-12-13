const XML_ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

// Nested dictionaries and arrays hold keys of their own; only the top dictionary's count.
const INNERMOST_CONTAINER = /<(dict|array)>(?:(?!<(?:dict|array)>)[\s\S])*?<\/\1>/g;

const xmlStrings = (text: string): ReadonlyMap<string, string> | null => {
  let dict = /<plist[^>]*>\s*<dict>([\s\S]*)<\/dict>\s*<\/plist>/.exec(text)?.[1];
  if (dict === undefined) return null;
  for (let previous = ""; previous !== dict;) {
    previous = dict;
    dict = dict.replace(INNERMOST_CONTAINER, "");
  }
  const strings = new Map<string, string>();
  for (const [, key, value] of dict.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)) {
    strings.set(
      key!,
      value!.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITY[name]!).trim(),
    );
  }
  return strings;
};

// bplist00: objects, an offset table, and a 32-byte trailer naming the top object.
const binaryStrings = (bytes: Buffer): ReadonlyMap<string, string> | null => {
  if (bytes.length < 40 || bytes.toString("latin1", 0, 8) !== "bplist00") return null;
  const trailer = bytes.length - 32;
  const offsetSize = bytes[trailer + 6]!;
  const refSize = bytes[trailer + 7]!;
  const count = Number(bytes.readBigUInt64BE(trailer + 8));
  const top = Number(bytes.readBigUInt64BE(trailer + 16));
  const table = Number(bytes.readBigUInt64BE(trailer + 24));
  if (offsetSize < 1 || offsetSize > 4 || refSize < 1 || refSize > 4) return null;
  if (top >= count || table + count * offsetSize > trailer) return null;
  const offsetOf = (ref: number) =>
    ref < count ? bytes.readUIntBE(table + ref * offsetSize, offsetSize) : -1;
  // A length nibble of 0xF means an int object follows with the real length.
  const lengthAt = (at: number): [length: number, start: number] => {
    const nibble = bytes[at]! & 0x0f;
    if (nibble !== 0x0f) return [nibble, at + 1];
    const width = 1 << (bytes[at + 1]! & 0x0f);
    if ((bytes[at + 1]! & 0xf0) !== 0x10 || width > 4) throw new Error("unsupported length");
    return [bytes.readUIntBE(at + 2, width), at + 2 + width];
  };
  const stringAt = (ref: number): string | null => {
    const at = offsetOf(ref);
    if (at < 8 || at >= table) return null;
    const kind = bytes[at]! >> 4;
    const [length, start] = lengthAt(at);
    if (kind === 0x5) return bytes.toString("latin1", start, start + length);
    if (kind !== 0x6) return null;
    const utf16 = Buffer.from(bytes.subarray(start, start + 2 * length));
    return utf16.swap16().toString("utf16le");
  };
  const root = offsetOf(top);
  if (bytes[root]! >> 4 !== 0xd) return null;
  const [size, start] = lengthAt(root);
  const refAt = (index: number) => bytes.readUIntBE(start + index * refSize, refSize);
  const strings = new Map<string, string>();
  for (let index = 0; index < size; index++) {
    const key = stringAt(refAt(index));
    const value = stringAt(refAt(size + index));
    if (key !== null && value !== null) strings.set(key, value.trim());
  }
  return strings;
};

/** The top-level string values of an Info.plist, XML or binary, or null when unreadable. */
export const readInfoPlistStrings = (bytes: Buffer): ReadonlyMap<string, string> | null => {
  try {
    return binaryStrings(bytes) ?? xmlStrings(bytes.toString("utf8"));
  } catch {
    return null;
  }
};
