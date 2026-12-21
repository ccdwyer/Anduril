// oxlint-disable effecttsgo/node-builtin-import -- read before and written after the server's own runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as Schema from "effect/Schema";
import { factoryPrivateValues, restoreFactoryPrivateValues } from "../factory/ServerEnvironment.ts";
import type { ChecksChoice } from "./savedChecks.ts";

/**
 * A one-time key and the file it opens. The settings are only in the file, and only the new process
 * has the key, so a file that Ctrl+C leaves behind before it is read tells nobody anything.
 */
const RESTART_ENV = "ANDURIL_RESTART";
const CIPHER = "aes-256-gcm";

const RestartNote = Schema.Struct({
  /** The port in use, so a server that had moved to a free one keeps its address. */
  port: Schema.Finite,
  /** The choice to go back to when this start fails. Null when nothing was saved. */
  undo: Schema.optionalKey(Schema.NullOr(Schema.Literals(["web", "building"]))),
  /** The start before this one failed, so this one runs without the new choice. */
  failed: Schema.optionalKey(Schema.Literal(true)),
  /** Factory's private settings. They were removed from the environment at the first start. */
  settings: Schema.Record(Schema.String, Schema.String),
});
type RestartNote = typeof RestartNote.Type;
const decodeNote = Schema.decodeUnknownSync(Schema.fromJsonString(RestartNote));
const encodeNote = Schema.encodeSync(Schema.fromJsonString(RestartNote));

export const canReplaceProcess = (platform: NodeJS.Platform) =>
  platform !== "win32" && typeof process.execve === "function" && process.send === undefined;

export const isRestart = () => process.env[RESTART_ENV] !== undefined;

const noteFile = (home: string) => NodePath.join(home, "restart");

/** Something here that a note cannot replace. */
export const restartBlocked = (home: string) =>
  NodeFS.lstatSync(noteFile(home), { throwIfNoEntry: false })?.isDirectory() === true;

/** The environment names the file, so nothing but a regular file with this one name is opened. */
function readNoteFile(file: string) {
  const home = NodePath.dirname(file);
  if (file !== noteFile(home)) throw new Error("Not a restart note");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const opened = NodeFS.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!NodeFS.fstatSync(opened).isFile()) throw new Error("Not a restart note");
    return { home, content: NodeFS.readFileSync(opened) };
  } finally {
    NodeFS.closeSync(opened);
  }
}

/**
 * What the process before this one left for it. The key leaves the environment at once, before
 * anything can start a child. "unreadable" says nothing more: a cause could quote the settings.
 */
export function takeRestartNote():
  | (Omit<RestartNote, "settings"> & { readonly home: string })
  | "unreadable"
  | undefined {
  const handed = process.env[RESTART_ENV];
  if (handed === undefined) return undefined;
  delete process.env[RESTART_ENV];
  const [key = "", iv = "", tag = ""] = handed.split(":", 3);
  const file = handed.slice([key, iv, tag, ""].join(":").length);
  try {
    const opened = NodeCrypto.createDecipheriv(
      CIPHER,
      Buffer.from(key, "hex"),
      Buffer.from(iv, "hex"),
    ).setAuthTag(Buffer.from(tag, "hex"));
    const { home, content } = readNoteFile(file);
    const { settings, ...note } = decodeNote(
      opened.update(content, undefined, "utf8") + opened.final("utf8"),
    );
    NodeFS.rmSync(file, { force: true });
    restoreFactoryPrivateValues(settings);
    return { ...note, home };
  } catch {
    return "unreadable";
  }
}

/**
 * Loads the program again in this same process: same number, terminal and arguments. Call it once
 * the server has shut down. It only returns by throwing.
 */
export function replaceProcess(
  home: string,
  environment: Readonly<Record<string, string | undefined>>,
  note: { readonly port: number; readonly undo?: ChecksChoice | undefined; readonly failed?: true },
): never {
  const file = noteFile(home);
  NodeFS.rmSync(file, { force: true });
  const { port, failed } = note;
  const key = NodeCrypto.randomBytes(32);
  const iv = NodeCrypto.randomBytes(12);
  const closed = NodeCrypto.createCipheriv(CIPHER, key, iv);
  const content = Buffer.concat([
    closed.update(
      encodeNote({
        port,
        ...(failed ? { failed } : { undo: note.undo ?? null }),
        settings: factoryPrivateValues(),
      }),
    ),
    closed.final(),
  ]);
  NodeFS.writeFileSync(file, content, { flag: "wx", mode: 0o600 });
  const handed = [...[key, iv, closed.getAuthTag()].map((part) => part.toString("hex")), file];
  const args = NodeSea.isSea()
    ? process.argv.slice(2)
    : [...process.execArgv, ...process.argv.slice(1)];
  const env = Object.fromEntries(
    Object.entries({ ...environment, [RESTART_ENV]: handed.join(":") }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  try {
    // Node calls execve experimental. That line means nothing to the person at this terminal.
    process.removeAllListeners("warning");
    return process.execve!(process.execPath, [process.execPath, ...args], env);
  } catch (cause) {
    NodeFS.rmSync(file, { force: true });
    throw cause;
  }
}
