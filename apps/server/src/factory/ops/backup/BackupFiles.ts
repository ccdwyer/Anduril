// oxlint-disable effecttsgo/node-builtin-import -- Hash SQLite and evidence files larger than a Node buffer.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

export function sha256File(file: string) {
  const hash = NodeCrypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const fd = NodeFS.openSync(file, "r");
  try {
    for (;;) {
      const length = NodeFS.readSync(fd, chunk);
      if (!length) return hash.digest("hex");
      hash.update(chunk.subarray(0, length));
    }
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function copyPrivate(source: string, target: string) {
  NodeFS.copyFileSync(source, target, NodeFS.constants.COPYFILE_EXCL);
  NodeFS.chmodSync(target, 0o600);
  return sha256File(target);
}
