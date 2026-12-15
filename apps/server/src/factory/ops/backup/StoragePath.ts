// oxlint-disable effecttsgo/node-builtin-import -- Reject symlinks before accessing local recovery files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const storagePath = (root: string, relative: string): string => {
  const parts = relative.split(/[\\/]/);
  if (
    NodePath.isAbsolute(relative) ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("Expected a relative file path inside the storage directory.");
  }
  let current = NodePath.resolve(root);
  for (const part of parts) {
    const parent = NodeFS.lstatSync(current, { throwIfNoEntry: false });
    if (parent && !parent.isDirectory())
      throw new Error(`Expected a directory without symlinks at ${current}.`);
    current = NodePath.join(current, part);
  }
  const file = NodeFS.lstatSync(current, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error(`Expected a regular file at ${current}.`);
  return current;
};
