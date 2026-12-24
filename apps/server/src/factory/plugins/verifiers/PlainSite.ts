// oxlint-disable effecttsgo/node-builtin-import -- Runs Git on its own and writes inside a throwaway checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  PLAIN_SITE,
  type PlainSiteReason,
  type PlainSiteRefusal,
} from "@t3tools/contracts/factoryPlugins";
import { gitEnvironment, resolveGit } from "../../verification/TrustedTools.ts";

/** Starts with a dot, so the copy never contains itself. */
const PLAIN_SITE_DIR = ".anduril-site";

export const isPlainSite = (command: string) => command.trim() === PLAIN_SITE;
export const webOutputDir = (command: string, configured: string) =>
  isPlainSite(command) ? PLAIN_SITE_DIR : configured;

// The limits for keeping a verified build. A larger site could not be opened for review.
const MAX_FILES = 4096;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_LISTING_BYTES = 32 * 1024 * 1024;
/** How much is held in memory at once while copying. One file can be larger. */
const COPY_BYTES = 16 * 1024 * 1024;

const extensions = (list: string) => new Set(list.split(" ").map((name) => "." + name));
const WEB_FILES = extensions(
  "html htm css js mjs cjs json webmanifest map wasm xml txt vtt pdf " +
    "svg png apng jpg jpeg gif webp avif bmp ico woff woff2 ttf otf eot " +
    "mp3 m4a ogg wav mp4 webm ogv",
);
const SERVER_FILES = extensions("php phtml asp aspx jsp cgi rb py");
const SOURCE_FILES = extensions("ts tsx jsx vue svelte astro scss less");
const SERVER_NAMES = new Set(["composer.json", "gemfile", "go.mod", "dockerfile"]);
const SOURCE_NAMES = new Set(["_config.yml", "hugo.toml"]);

interface Entry {
  readonly mode: string;
  readonly blob: string;
  readonly size: number;
  readonly file: string;
}

export interface PlainSite {
  readonly files: ReadonlyArray<Entry>;
  /** Committed files that are not copied, without the ones in dot folders. */
  readonly leftOut: ReadonlyArray<string>;
}

type Refusal = PlainSiteRefusal & { readonly reason: PlainSiteReason };

async function runGit(
  repo: string,
  args: ReadonlyArray<string>,
  options: {
    readonly maxBuffer: number;
    readonly input?: string;
    readonly signal?: AbortSignal | undefined;
  },
) {
  const { input, ...limits } = options;
  const running = NodeUtil.promisify(NodeChildProcess.execFile)(
    resolveGit([repo]),
    ["-c", "core.fsmonitor=false", ...args],
    { cwd: repo, env: gitEnvironment, timeout: 30_000, encoding: "buffer", ...limits },
  );
  // Git's own exit reports the problem. A closed pipe must not end the server.
  running.child.stdin?.on("error", () => {});
  running.child.stdin?.end(input);
  return (await running).stdout;
}

const isFile = ({ mode }: Entry) => mode === "100644" || mode === "100755";

/** A name that is not valid UTF-8 comes out with a replacement character and is refused later. */
async function listTree(repo: string, commit: string, all: boolean, signal?: AbortSignal) {
  const args = ["ls-tree", ...(all ? ["-r"] : []), "-l", "-z", "--full-tree", commit];
  const listing = await runGit(repo, args, { maxBuffer: MAX_LISTING_BYTES, signal });
  return listing
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((line): Entry => {
      const match = /^(\d{6}) \w+ ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(line);
      if (!match) throw new Error("Unreadable tree entry");
      const [, mode, blob, size, file] = match as unknown as [
        string,
        string,
        string,
        string,
        string,
      ];
      return { mode, blob, size: Number(size), file };
    });
}

async function hasBuildScript(repo: string, { blob, size }: Entry, signal?: AbortSignal) {
  if (size > MAX_MANIFEST_BYTES) return false;
  const text = await runGit(repo, ["cat-file", "blob", blob], {
    maxBuffer: MAX_MANIFEST_BYTES,
    signal,
  });
  try {
    const manifest = JSON.parse(text.toString("utf8")) as { scripts?: { build?: unknown } } | null;
    const build = manifest?.scripts?.build;
    return typeof build === "string" && build.trim() !== "";
  } catch {
    return false;
  }
}

type BuildCommand = "node build.mjs" | "npm run build" | "npm ci && npm run build";

/**
 * The top of the project decides first. Macs and Windows find a file whatever its case, so a name
 * that is only spelled differently is refused: it would work on one computer and not on another.
 */
async function readTop(
  repo: string,
  commit: string,
  signal?: AbortSignal,
): Promise<{ readonly command: BuildCommand } | Refusal | undefined> {
  const top = await listTree(repo, commit, false, signal);
  const find = (name: string) => top.find((entry) => entry.file === name && isFile(entry));
  const manifest = find("package.json");
  // Only fixed commands. A project's script text can contain private configuration.
  if (manifest && (await hasBuildScript(repo, manifest, signal)))
    return { command: find("package-lock.json") ? "npm ci && npm run build" : "npm run build" };
  if (find("build.mjs")) return { command: "node build.mjs" };
  if (manifest) return { reason: "package" };
  const named = (name: string) => top.find(({ file }) => file.toLowerCase() === name)?.file;
  const taken = named(PLAIN_SITE_DIR);
  if (taken !== undefined) return { reason: "reserved", file: taken };
  for (const name of ["package.json", "build.mjs", "index.html"]) {
    const file = named(name);
    if (file !== undefined && !top.some((entry) => entry.file === name))
      return { reason: "case", file };
  }
  return undefined;
}

/** When in doubt a project is not a plain site. */
function readPlainSite(tree: ReadonlyArray<Entry>): PlainSite | Refusal {
  const files: Entry[] = [];
  const leftOut: string[] = [];
  const names = new Map<string, string>();
  const pages: string[] = [];
  let bytes = 0;
  let refusal: Refusal | undefined;
  for (const entry of tree) {
    const { file } = entry;
    const parts = file.split("/");
    if (parts.some((part) => part.startsWith("."))) continue;
    const name = parts.at(-1)!.toLowerCase();
    const extension = NodePath.posix.extname(name);
    if (!isFile(entry)) {
      refusal ??= { reason: "link", file };
      continue;
    }
    if (SERVER_FILES.has(extension) || SERVER_NAMES.has(name))
      refusal ??= { reason: "server", file };
    if (SOURCE_FILES.has(extension) || SOURCE_NAMES.has(name))
      refusal ??= { reason: "source", file };
    if (name === "index.html" && parts.length > 1) pages.push(parts.slice(0, -1).join("/"));
    if (!WEB_FILES.has(extension)) {
      leftOut.push(file);
      continue;
    }
    // A backslash is a folder separator on Windows.
    if (/[\\\uFFFD]/.test(file)) refusal ??= { reason: "name", file };
    // macOS keeps two names that differ only in case, or in how an accent is stored, in one file.
    for (let end = 1; end <= parts.length; end++) {
      const path = parts.slice(0, end).join("/");
      const folded = path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
      const other = names.get(folded);
      if (other !== undefined && other !== path) refusal ??= { reason: "clash", file: path };
      names.set(folded, path);
    }
    bytes += entry.size;
    files.push(entry);
  }
  if (refusal) return refusal;
  if (!files.some(({ file }) => file === "index.html")) {
    const [folder] = pages.toSorted((a, b) => a.length - b.length);
    return folder === undefined ? { reason: "missing" } : { reason: "folder", file: folder };
  }
  if (files.length > MAX_FILES || bytes > MAX_BYTES) return { reason: "large" };
  return { files, leftOut };
}

async function readWebsite(repo: string, commit: string, signal?: AbortSignal) {
  const top = await readTop(repo, commit, signal);
  if (top) return top;
  try {
    return readPlainSite(await listTree(repo, commit, true, signal));
  } catch (cause) {
    if ((cause as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      return { reason: "large" as const };
    throw cause;
  }
}

/** What one commit offers the browser check: its build command, its files as they are, or why not. */
export type CommittedWebsite =
  | { readonly command: BuildCommand }
  | { readonly leftOut: number; readonly leftOutNames: ReadonlyArray<string> }
  | Refusal;

const known = new Map<string, Promise<CommittedWebsite>>();
const MAX_KNOWN = 64;

/** Undefined when the project has no such commit. Throws when its files cannot be listed. */
export async function readCommittedWebsite(repo: string, revision: string) {
  const commit = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`], {
    maxBuffer: 1024,
  }).then(
    (id) => id.toString("utf8").trim(),
    () => undefined,
  );
  if (!commit) return undefined;
  // A commit never changes, so its answer does not either.
  const key = `${repo}\0${commit}`;
  const answer =
    known.get(key) ??
    readWebsite(repo, commit).then((site): CommittedWebsite =>
      "files" in site
        ? { leftOut: site.leftOut.length, leftOutNames: site.leftOut.slice(0, 3) }
        : site,
    );
  known.delete(key);
  known.set(key, answer);
  if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
  try {
    return await answer;
  } catch (cause) {
    if (known.get(key) === answer) known.delete(key);
    throw cause;
  }
}

function* inParts(files: ReadonlyArray<Entry>) {
  let part: Entry[] = [];
  let bytes = 0;
  for (const file of files) {
    if (part.length > 0 && bytes + file.size > COPY_BYTES) {
      yield { part, bytes };
      part = [];
      bytes = 0;
    }
    part.push(file);
    bytes += file.size;
  }
  yield { part, bytes };
}

/**
 * Writes the site of the checked out commit. The bytes come from Git and not from the checkout,
 * where .gitattributes can change them. Returns the reason when it is not a plain site.
 */
export async function copyPlainSite(checkout: string, output: string, signal: AbortSignal) {
  const site = await readWebsite(checkout, "HEAD", signal);
  if ("command" in site) return { reason: "build" } as const;
  if ("reason" in site) return site;
  await NodeFS.promises.mkdir(output);
  for (const { part, bytes } of inParts(site.files)) {
    const blobs = await runGit(checkout, ["cat-file", "--batch"], {
      input: part.map(({ blob }) => blob + "\n").join(""),
      maxBuffer: bytes + part.length * 256,
      signal,
    });
    let at = 0;
    for (const { blob, size, file } of part) {
      const start = blobs.indexOf("\n", at) + 1;
      const content = blobs.subarray(start, start + size);
      // The limits were counted with the listed sizes, so these must be the same.
      if (
        blobs.toString("latin1", at, start) !== `${blob} blob ${size}\n` ||
        content.length !== size
      )
        throw new Error("Unexpected Git object");
      at = start + size + 1;
      const to = NodePath.resolve(output, file);
      if (!to.startsWith(output + NodePath.sep)) throw new Error("File outside the output folder");
      await NodeFS.promises.mkdir(NodePath.dirname(to), { recursive: true });
      await NodeFS.promises.writeFile(to, content, { flag: "wx", signal });
    }
  }
  return site;
}

export const plainSiteNote = ({ leftOut }: PlainSite) =>
  "No build step: the files were opened as committed." +
  (leftOut.length === 1
    ? " 1 file was left out because it is not a web file."
    : leftOut.length
      ? ` ${leftOut.length} files were left out because they are not web files.`
      : "");

export function plainSiteRefusal({ reason, file }: Refusal): string {
  switch (reason) {
    case "build":
      return "This version has a build script, and the browser check opens the page without a build step. A project owner has to choose the build command under Browser check. Then verify again.";
    case "package":
      return 'This version has a package.json but no build script. Add a "build" script to it, or remove the file if the page works without it.';
    case "server":
      return `"${file}" needs a program on the web server. Factory can only check pages that work without one.`;
    case "source":
      return `"${file}" has to be built first. Add a build script to package.json or a build.mjs file.`;
    case "folder":
      return `The start page is in "${file}". Factory can check a website without a build step only when index.html is at the top of the project.`;
    case "case":
      return `"${file}" has to be named "${file?.toLowerCase()}", in small letters. Rename it and commit the change.`;
    case "reserved":
      return `Factory uses the name "${file}" for its own copy of the website. Rename that file or folder and commit the change.`;
    case "name":
      return `The name "${file}" has a backslash or characters that cannot be read as text. Rename it and commit the change.`;
    case "unread":
      return "Git could not list the committed files of this version. Check that Git works in the project folder, then verify again.";
    case "missing":
      return "There is no index.html at the top of the project, so there is no page to open.";
    case "link":
      return `"${file}" is a link or a submodule. Commit the files themselves so the check can show them.`;
    case "clash":
      return `Two committed names differ only in upper and lower case or in how an accent is stored: "${file}". Rename one of them.`;
    case "large":
      return "The website has more than 4,096 files or 128 MB, which is more than the browser check can keep.";
  }
}
