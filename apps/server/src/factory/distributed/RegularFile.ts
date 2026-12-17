// oxlint-disable effecttsgo/node-builtin-import -- One descriptor from open to read, so nothing swapped in after the check is read.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

export const MAX_SERVED_FILE_BYTES = 16 * 1024 * 1024;

/**
 * The bytes of a regular file, or null for a link, FIFO, device, directory or anything over the cap.
 * The type and size come from the same descriptor that is read.
 */
export const readRegularFile = async (file: string, cap = MAX_SERVED_FILE_BYTES) => {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const handle = await NodeFSP.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  const bytes = await (async () => {
    const info = await handle.stat();
    if (!info.isFile() || info.size > cap) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > cap) return null;
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  })().catch(() => null);
  await handle.close().catch(() => undefined);
  return bytes;
};
