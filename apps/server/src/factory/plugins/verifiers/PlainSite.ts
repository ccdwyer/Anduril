// oxlint-disable effecttsgo/node-builtin-import -- Copies committed files inside a throwaway checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { PLAIN_SITE, type PlainSiteRefusal } from "@t3tools/contracts";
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

export interface PlainSite {
  readonly files: ReadonlyArray<string>;
  /** Committed files that are not copied, without the ones in dot folders. */
  readonly leftOut: ReadonlyArray<string>;
}

/** Reads `git ls-tree -r -l -z --full-tree` output. When in doubt a project is not a plain site. */
function readPlainSite(tree: string): PlainSite | PlainSiteRefusal {
  const files: string[] = [];
  const leftOut: string[] = [];
  const names = new Map<string, string>();
  const pages: string[] = [];
  let bytes = 0;
  let refusal: PlainSiteRefusal | undefined;
  for (const line of tree.split("\0")) {
    const match = /^(\d{6}) \w+ [0-9a-f]+ +(\d+|-)\t([\s\S]+)$/.exec(line);
    if (!match) {
      if (line) throw new Error("Unreadable tree entry");
      continue;
    }
    const [, mode, size, file] = match as unknown as [string, string, string, string];
    const parts = file.split("/");
    if (parts.some((part) => part.startsWith("."))) continue;
    const name = parts.at(-1)!.toLowerCase();
    const extension = NodePath.posix.extname(name);
    if (mode !== "100644" && mode !== "100755") {
      refusal ??= { reason: "link", file };
      continue;
    }
    if (file === "build.mjs") return { reason: "build" };
    if (file === "package.json") return { reason: "package" };
    if (SERVER_FILES.has(extension) || SERVER_NAMES.has(name))
      refusal ??= { reason: "server", file };
    if (SOURCE_FILES.has(extension) || SOURCE_NAMES.has(name))
      refusal ??= { reason: "source", file };
    if (name === "index.html" && parts.length > 1) pages.push(parts.slice(0, -1).join("/"));
    if (!WEB_FILES.has(extension)) {
      leftOut.push(file);
      continue;
    }
    // macOS keeps two names that differ only in case, or in how an accent is stored, in one file.
    for (let end = 1; end <= parts.length; end++) {
      const path = parts.slice(0, end).join("/");
      const folded = path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
      const other = names.get(folded);
      if (other !== undefined && other !== path) refusal ??= { reason: "clash", file: path };
      names.set(folded, path);
    }
    bytes += Number(size);
    files.push(file);
  }
  if (refusal) return refusal;
  if (!files.includes("index.html")) {
    const [folder] = pages.toSorted((a, b) => a.length - b.length);
    return folder === undefined ? { reason: "missing" } : { reason: "folder", file: folder };
  }
  if (files.length > MAX_FILES || bytes > MAX_BYTES) return { reason: "large" };
  return { files, leftOut };
}

export const readPlainSiteAt = async (repo: string, revision: string, signal?: AbortSignal) => {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    resolveGit([repo]),
    ["-c", "core.fsmonitor=false", "ls-tree", "-r", "-l", "-z", "--full-tree", revision],
    {
      cwd: repo,
      env: gitEnvironment,
      timeout: 10_000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: "utf8",
      ...(signal ? { signal } : {}),
    },
  );
  return readPlainSite(stdout);
};

const hasBuildScript = async (checkout: string, signal: AbortSignal) => {
  const manifest = NodePath.join(checkout, "package.json");
  const info = await NodeFS.promises.lstat(manifest);
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) return false;
  const text = await NodeFS.promises.readFile(manifest, { encoding: "utf8", signal });
  try {
    const build = (JSON.parse(text) as { scripts?: { build?: unknown } } | null)?.scripts?.build;
    return typeof build === "string" && build.trim() !== "";
  } catch {
    return false;
  }
};

/** Copies the site of the checked out commit. Returns the reason when it is not a plain site. */
export async function copyPlainSite(checkout: string, output: string, signal: AbortSignal) {
  const site = await readPlainSiteAt(checkout, "HEAD", signal);
  if ("reason" in site)
    return site.reason === "package" && (await hasBuildScript(checkout, signal))
      ? ({ reason: "build" } as const)
      : site;
  await NodeFS.promises.mkdir(output);
  for (const file of site.files) {
    signal.throwIfAborted();
    const from = NodePath.join(checkout, file);
    const to = NodePath.join(output, file);
    if (!(await NodeFS.promises.lstat(from)).isFile()) return { reason: "link", file } as const;
    await NodeFS.promises.mkdir(NodePath.dirname(to), { recursive: true });
    await NodeFS.promises.copyFile(from, to, NodeFS.constants.COPYFILE_EXCL);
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

export function plainSiteRefusal({ reason, file }: PlainSiteRefusal): string {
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
