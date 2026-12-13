import * as NodeZlib from "node:zlib";

const u16 = (value: number) => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};
const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value >>> 0);
  return bytes;
};
const pad4 = (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);

const stringPool = (strings: ReadonlyArray<string>, utf8: boolean) => {
  const encoded = strings.map((text) =>
    utf8
      ? Buffer.concat([
          Buffer.from([text.length, Buffer.byteLength(text)]),
          Buffer.from(text),
          Buffer.from([0]),
        ])
      : Buffer.concat([u16(text.length), Buffer.from(text, "utf16le"), u16(0)]),
  );
  const offsets: Array<Buffer> = [];
  let at = 0;
  for (const bytes of encoded) {
    offsets.push(u32(at));
    at += bytes.length;
  }
  const data = pad4(Buffer.concat(encoded));
  const headerSize = 28;
  const stringsStart = headerSize + 4 * strings.length;
  return Buffer.concat([
    u16(0x0001),
    u16(headerSize),
    u32(stringsStart + data.length),
    u32(strings.length),
    u32(0),
    u32(utf8 ? 0x100 : 0),
    u32(stringsStart),
    u32(0),
    ...offsets,
    data,
  ]);
};

/**
 * A binary AndroidManifest.xml as aapt2 writes it: a string pool, then a `<manifest>` start tag
 * whose `package` attribute holds a string. `packageName: null` leaves the attribute out.
 */
export const binaryManifest = (
  packageName: string | null,
  options: { readonly utf8?: boolean; readonly element?: string } = {},
) => {
  const strings = ["versionCode", options.element ?? "manifest", "package", packageName ?? ""];
  const attributes =
    packageName === null
      ? []
      : [Buffer.concat([u32(0xffffffff), u32(2), u32(3), u16(8), Buffer.from([0, 0x03]), u32(3)])];
  const element = Buffer.concat([
    u16(0x0102),
    u16(16),
    u32(36 + 20 * attributes.length),
    u32(1),
    u32(0xffffffff),
    u32(0xffffffff),
    u32(1),
    u16(20),
    u16(20),
    u16(attributes.length),
    u16(0),
    u16(0),
    u16(0),
    ...attributes,
  ]);
  const body = Buffer.concat([stringPool(strings, options.utf8 ?? true), element]);
  return Buffer.concat([u16(0x0003), u16(8), u32(8 + body.length), body]);
};

/** A zip with the given entries, stored or deflated, with real CRC-32 values. */
export const zipArchive = (
  entries: ReadonlyArray<{ readonly name: string; readonly data: Buffer }>,
  deflate = true,
) => {
  const locals: Array<Buffer> = [];
  const central: Array<Buffer> = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const stored = deflate ? NodeZlib.deflateRawSync(data) : data;
    const fields = Buffer.concat([
      u16(20),
      u16(0),
      u16(deflate ? 8 : 0),
      u32(0),
      u32(NodeZlib.crc32(data)),
      u32(stored.length),
      u32(data.length),
      u16(Buffer.byteLength(name)),
      u16(0),
    ]);
    const local = Buffer.concat([u32(0x04034b50), fields, Buffer.from(name), stored]);
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        fields,
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        Buffer.from(name),
      ]),
    );
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  return Buffer.concat([
    ...locals,
    directory,
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(directory.length),
    u32(offset),
    u16(0),
  ]);
};

/** A minimal APK for `packageName`: a manifest plus a payload that makes builds differ. */
export const testApk = (packageName: string, payload = "classes-v1") =>
  zipArchive([
    { name: "AndroidManifest.xml", data: binaryManifest(packageName) },
    { name: "classes.dex", data: Buffer.from(payload) },
  ]);
