// oxlint-disable effecttsgo/node-builtin-import -- Hash each file from the same bytes Git stores.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type {
  FactoryFirstVersion,
  FactoryFirstVersionFile,
  FactorySaveFirstVersionResult,
} from "@t3tools/contracts/factoryPlugins";
import { scanCheckpointPayload } from "../../fleet/checkpoints/CheckpointSecretScanner.ts";
import { gitEnvironment, resolveGit } from "../../verification/TrustedTools.ts";

const MB = 1024 * 1024;
const limits = { files: 2000, file: 10 * MB, total: 200 * MB, scan: MB / 4, named: 20 };

const OWN_FOLDER = ".git-first-version-";
/** Never offered: what a tool can make again. */
const GENERATED = [
  "node_modules",
  "bower_components",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".vite",
  ".expo",
  ".gradle",
  "Pods",
  "DerivedData",
  "__pycache__",
  ".venv",
  "venv",
];
const SYSTEM = [".DS_Store", "Thumbs.db"];
const EXAMPLES = [".env.example", ".env.sample", ".env.template"];
/** A `!` line here would win over `info/exclude`, so an example that holds a secret gets none. */
const suggestIgnore = (files: ReadonlyArray<FactoryFirstVersionFile>) => {
  const held = new Set(files.flatMap((f) => (f.hold ? NodePath.posix.basename(f.path) : [])));
  return Buffer.from(
    [
      ...GENERATED.map((name) => name + "/"),
      ...SYSTEM,
      ".env",
      ".env.*",
      ...EXAMPLES.filter((name) => !held.has(name)).map((name) => "!" + name),
      "",
    ].join("\n"),
  );
};

const generated = (path: string) => {
  const parts = path.split("/");
  const at = parts.findIndex(
    (part, i) => part.startsWith(OWN_FOLDER) || (i < parts.length - 1 && GENERATED.includes(part)),
  );
  return at < 0 ? undefined : parts.slice(0, at + 1).join("/");
};

const SECRET_NAME =
  /^(.*\.env(\..*)?|\.envrc|.*\.(pem|key|p8|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519).*|\.npmrc|\.pypirc|\.netrc|credentials.*|secrets.*|service-account.*\.json)$/i;
const holdsSecret = async (path: string, content: Buffer) => {
  const name = NodePath.posix.basename(path);
  if (EXAMPLES.includes(name.toLowerCase())) return scanned(content);
  return SECRET_NAME.test(name) || scanned(content);
};
const OVERLAP = 16 * 1024;
/** Searches all of the content, a piece at a time so that the server keeps answering. */
const scanned = async (content: Buffer) => {
  const order = content.subarray(0, 2).toString("hex");
  const wide = order === "fffe" ? "utf-16le" : order === "feff" ? "utf-16be" : null;
  const text = wide ? Buffer.from(new TextDecoder(wide).decode(content)) : content;
  for (let start = 0; start < text.length; start += limits.scan) {
    const piece = text.subarray(Math.max(0, start - OVERLAP), start + limits.scan);
    if (hasSecret(piece)) return true;
    if (piece.includes(0)) {
      // UTF-16 text without a mark: every other byte of a password is zero.
      const letters = piece.filter((byte) => byte !== 0);
      if (letters.length < piece.length * 0.75 && hasSecret(letters)) return true;
    }
    await NodeTimersPromises.setImmediate();
  }
  return false;
};
const hasSecret = (uncommittedDiffBytes: Uint8Array) =>
  !scanCheckpointPayload({ sourceCommit: "", turnSummary: "", openWaits: [], uncommittedDiffBytes })
    .passed;

const FLAGS = [
  "-c",
  "core.hooksPath=" + NodeOS.devNull,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.safecrlf=false",
  "-c",
  "maintenance.auto=false",
];

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Git printed more than the buffer holds; `stdout` is its start. */
  readonly cut: boolean;
}
const tryGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = {},
  input = "",
): Promise<GitResult> =>
  new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      resolveGit([cwd]),
      [...FLAGS, ...args],
      {
        cwd,
        env: { ...gitEnvironment, LC_ALL: "C", GIT_LITERAL_PATHSPECS: "1", ...env },
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 16 * MB,
      },
      (error, stdout, stderr) =>
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout,
          stderr,
          cut: (error?.code as unknown) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        }),
    );
    // A Git that stops early closes its input; its exit code says why.
    child.stdin?.on("error", () => undefined).end(input);
  });
const git = async (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) => {
  const result = await tryGit(cwd, args, env);
  if (result.code !== 0) throw new Error("Git could not " + args[0] + ".");
  return result.stdout.trimEnd();
};

/** The person's own Git settings, which the isolated runs above leave out. */
const ownSetting = async (cwd: string, key: string) => {
  const { HOME, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM } = process.env;
  const result = await tryGit(cwd, ["config", "--get", key], {
    HOME,
    XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM,
  });
  return result.code === 0 ? result.stdout.trim() : "";
};

const scratchFolder = () =>
  NodeFSP.mkdtemp(NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "first-version-"));

type Refused = Extract<FactoryFirstVersion, { status: "refused" }>;
const refused = (reason: Refused["reason"], folders: ReadonlyArray<string>): Refused => ({
  status: "refused",
  reason,
  folders,
});

/** The folders that hold the most, by the first part of each path. */
const largest = (sizes: ReadonlyArray<readonly [path: string, size: number]>) => {
  const totals = new Map<string, number>();
  for (const [path, size] of sizes) {
    const folder = path.includes("/") ? path.slice(0, path.indexOf("/")) : path;
    totals.set(folder, (totals.get(folder) ?? 0) + size);
  }
  return [...totals]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([folder]) => folder);
};

type Place = { readonly gitDir: string | null; readonly root: string };
const locate = async (folder: string): Promise<Place | Refused | "has_version"> => {
  const root = await NodeFSP.realpath(folder);
  const top = await tryGit(root, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) {
    if (!top.stderr.includes("not a git repository") || NodeFS.existsSync(root + "/.git"))
      throw new Error("Git could not read this folder.");
    return { root, gitDir: null };
  }
  const found = top.stdout.trimEnd();
  if (NodePath.resolve(found) !== root) return refused("inside_repository", [found]);
  const head = await tryGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.code === 0) return "has_version";
  return { root, gitDir: await git(root, ["rev-parse", "--absolute-git-dir"]) };
};

/** An empty repository elsewhere lets Git apply a folder's own ignore rules without changing it. */
const readingArgs = async ({ root, gitDir }: Place, scratch: string) => {
  if (gitDir) return [];
  const empty = NodePath.join(scratch, "empty");
  await git(scratch, ["init", "--quiet", "--bare", "--template=", empty]);
  return ["--git-dir=" + empty, "--work-tree=" + root];
};

/** The paths a `!` line in one of the folder's own ignore files keeps, whatever `info/exclude` says. */
const keptByIgnore = async (root: string, args: ReadonlyArray<string>, paths: string[]) => {
  const kept = new Set<string>();
  if (!paths.length) return kept;
  const rules = await tryGit(
    root,
    [...args, "check-ignore", "--no-index", "--verbose", "--non-matching", "-z", "--stdin"],
    // This command refuses literal pathspecs, and "./" keeps a leading ":" an ordinary name.
    { GIT_LITERAL_PATHSPECS: undefined },
    paths.map((path) => `./${path}\0`).join(""),
  );
  // 1 means that no rule matches any of them.
  if (rules.code > 1) throw new Error("Git could not read the ignore rules.");
  const fields = rules.stdout.split("\0");
  for (let i = 0; i + 3 < fields.length; i += 4)
    if (NodePath.basename(fields[i]!) === ".gitignore" && fields[i + 2]!.startsWith("!"))
      kept.add(fields[i + 3]!.slice(2));
  return kept;
};

const listPaths = async ({ root, gitDir }: Place, args: ReadonlyArray<string>) => {
  const list = [...args, "ls-files", "-z", "--others"];
  const folders = GENERATED.map((name) => `--exclude=${name}/`);
  const [listed, skipped] = await Promise.all([
    tryGit(root, [
      ...list,
      "--exclude-standard",
      ...folders,
      ...SYSTEM.map((name) => "--exclude=" + name),
      `--exclude=${OWN_FOLDER}*`,
      ...(gitDir ? ["--cached"] : []),
    ]),
    tryGit(root, [...list, "--ignored", "--directory", ...folders]),
  ]);
  if ((listed.code !== 0 && !listed.cut) || skipped.code !== 0)
    throw new Error("Git could not list this folder.");
  return {
    cut: listed.cut,
    paths: listed.stdout.split("\0").filter(Boolean),
    skipped: skipped.stdout.split("\0").filter(Boolean),
  };
};

/** Never waits: opening a named pipe put in a file's place would otherwise hang for good. */
const openFile = async (file: string) => {
  // Windows has neither flag; a missing one counts as 0.
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const handle = await NodeFSP.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  const stat = await handle.stat();
  if (stat.isFile()) return { handle, stat };
  await handle.close();
  throw new Error("This is not an ordinary file.");
};
const within = (root: string, path: string) =>
  path === root || path.startsWith(root + NodePath.sep);

const stagedFiles = (root: string) => git(root, ["ls-files", "--stage", "-z"]);
/** Staged content that a new index would drop for good, because the folder does not hold it. */
const stagedOnly = async (root: string, staged: string) => {
  const lost: string[] = [];
  for (const entry of staged.split("\0").filter(Boolean)) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    const id = entry.split(" ")[1]!;
    if (!(await holds(root, path, id).catch(() => false))) lost.push(path);
  }
  return lost;
};
const holds = async (root: string, path: string, id: string) => {
  const blob = (size: number) =>
    NodeCrypto.createHash(id.length === 64 ? "sha256" : "sha1").update(`blob ${size}\0`);
  if (id === blob(0).digest("hex")) return true;
  const file = NodePath.join(root, path);
  if (!within(root, await NodeFSP.realpath(NodePath.dirname(file)))) return false;
  // Git may have changed the line endings when it staged the file.
  const matches = (content: Buffer) =>
    [content, Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1")].some(
      (c) => blob(c.length).update(c).digest("hex") === id,
    );
  if ((await NodeFSP.lstat(file)).isSymbolicLink())
    return matches(Buffer.from(await NodeFSP.readlink(file)));
  const { handle, stat } = await openFile(file);
  try {
    if (stat.size <= limits.file) return matches(await handle.readFile());
    // Read a large file only when it can be the same one.
    if (Number(await git(root, ["cat-file", "-s", id])) !== stat.size) return false;
    const hash = blob(stat.size);
    for await (const part of handle.createReadStream({ autoClose: false })) hash.update(part);
    return hash.digest("hex") === id;
  } finally {
    await handle.close();
  }
};

interface Listing {
  readonly fingerprint: Sha256Hex;
  readonly files: ReadonlyArray<FactoryFirstVersionFile>;
  readonly leftOut: ReadonlyArray<string>;
  readonly moreLeftOut?: number;
  /** What Git had staged while this was read. */
  readonly staged: string;
  /** The `.gitignore` to add when the folder has none. */
  readonly suggested: Buffer | null;
}

/** Reads each file once. With `copy`, the ticked files are written from the bytes just hashed. */
const readFolder = async (
  place: Place,
  scratch: string,
  copy?: { readonly to: string; readonly ticked: ReadonlySet<string> },
): Promise<Listing | Refused> => {
  const { root } = place;
  const args = await readingArgs(place, scratch);
  const listed = await listPaths(place, args);
  const leftOut = new Set(listed.skipped.flatMap((path) => generated(path) ?? []));
  const paths: string[] = [];
  for (const path of new Set(listed.paths)) {
    const skipped = generated(path);
    if (skipped) leftOut.add(skipped);
    else if (!SYSTEM.includes(NodePath.posix.basename(path))) paths.push(path);
  }
  if (listed.cut || paths.length > limits.files)
    return refused("too_many", largest(paths.map((path) => [path, 1])));

  const inside = (path: string) => within(root, path);
  const entries: Array<{ path: string; file: string; stat: NodeFS.Stats }> = [];
  const nested: string[] = [];
  for (const path of paths.toSorted()) {
    const file = NodePath.join(root, path);
    // A staged file can be gone from the folder. An unreadable name is not offered.
    const stat = await NodeFSP.lstat(file).catch(() => undefined);
    if (stat?.isDirectory()) nested.push(path.replace(/\/$/, ""));
    else if (stat?.isFile() || stat?.isSymbolicLink()) entries.push({ path, file, stat });
    else if (path.includes("\uFFFD")) leftOut.add(path);
  }
  if (nested.length) return refused("contains_repository", nested.slice(0, 3));
  const counted = entries.filter((e) => e.stat.isFile() && e.stat.size <= limits.file);
  if (counted.reduce((sum, e) => sum + e.stat.size, 0) > limits.total)
    return refused("too_big", largest(counted.map((e) => [e.path, e.stat.size])));
  const staged = place.gitDir ? await stagedFiles(root) : "";
  const lost = await stagedOnly(root, staged);
  if (lost.length) return refused("staged", lost.slice(0, 3));

  const hash = NodeCrypto.createHash("sha256");
  const note = (...parts: ReadonlyArray<unknown>) => hash.update(JSON.stringify(parts) + "\n");
  note("folder", root);
  const files: FactoryFirstVersionFile[] = [];
  const target = async (path: string) => {
    if (!copy?.ticked.has(path)) return undefined;
    const file = NodePath.join(copy.to, path);
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
    return file;
  };
  for (const { path, file, stat } of entries) {
    if (!inside(await NodeFSP.realpath(NodePath.dirname(file)))) {
      leftOut.add(path);
      continue;
    }
    if (stat.isSymbolicLink()) {
      const link = await NodeFSP.readlink(file);
      const end = NodePath.resolve(NodePath.dirname(file), link);
      if (!inside(await NodeFSP.realpath(end).catch(() => end))) {
        leftOut.add(path);
        continue;
      }
      note(path, "link", link);
      files.push({ path, bytes: Buffer.byteLength(link) });
      const to = await target(path);
      if (to) await NodeFSP.symlink(link, to);
      continue;
    }
    const { handle, stat: now } = await openFile(file);
    try {
      if (now.size > limits.file) {
        note(path, "too_large", now.size, now.mtimeMs);
        files.push({ path, bytes: now.size, hold: "too_large" });
        continue;
      }
      const content = await handle.readFile();
      const runs = (now.mode & 0o111) !== 0;
      note(path, runs, NodeCrypto.createHash("sha256").update(content).digest("hex"));
      files.push({
        path,
        bytes: content.length,
        ...((await holdsSecret(path, content)) ? { hold: "secret" as const } : {}),
      });
      const to = await target(path);
      if (to) await NodeFSP.writeFile(to, content, { mode: runs ? 0o700 : 0o600 });
    } finally {
      await handle.close();
    }
  }
  const kept = await keptByIgnore(
    root,
    args,
    files.flatMap((file) => (file.hold ? file.path : [])),
  );
  const suggested = NodeFS.lstatSync(NodePath.join(root, ".gitignore"), { throwIfNoEntry: false })
    ? null
    : suggestIgnore(files);
  if (suggested) {
    note(".gitignore", "suggested");
    files.unshift({ path: ".gitignore", bytes: suggested.length });
    const to = await target(".gitignore");
    if (to) await NodeFSP.writeFile(to, suggested);
  }
  return {
    fingerprint: Sha256Hex.make(hash.digest("hex")),
    files: files.map((file) =>
      kept.has(file.path) ? { ...file, keptByIgnore: true as const } : file,
    ),
    leftOut: [...leftOut].toSorted().slice(0, limits.named),
    ...(leftOut.size > limits.named ? { moreLeftOut: leftOut.size - limits.named } : {}),
    staged,
    suggested,
  };
};

/** Null when the folder has a first version by now. */
export const listFirstVersion = async (folder: string): Promise<FactoryFirstVersion | null> => {
  const place = await locate(folder);
  if (place === "has_version") return null;
  if ("status" in place) return place;
  const scratch = await scratchFolder();
  try {
    const listing = await readFolder(place, scratch);
    if ("status" in listing) return listing;
    const { suggested, staged: _, ...rest } = listing;
    return {
      status: "ready",
      ...rest,
      suggestedIgnore: suggested !== null,
      needsName: !(await ownSetting(place.root, "user.name")),
    };
  } finally {
    await inTurn([() => NodeFSP.rm(scratch, { recursive: true, force: true })]);
  }
};

/** Tries every step. Failing to tidy up must not hide what happened, or stop the next step. */
const inTurn = async (steps: ReadonlyArray<() => Promise<unknown>>) => {
  for (const step of steps) await step().catch(() => undefined);
};

/** One `info/exclude` line that matches exactly this path. */
const excludeLine = (path: string) =>
  "/" +
  path
    .replace(/[\\*?[\]]/g, "\\$&")
    .replace(/[\r\n]/g, "?")
    .replace(/ $/, "\\ ");

export const saveFirstVersion = async (
  folder: string,
  input: {
    readonly fingerprint: string;
    readonly paths: ReadonlyArray<string>;
    readonly name?: string | undefined;
  },
): Promise<FactorySaveFirstVersionResult> => {
  const place = await locate(folder);
  if (place === "has_version") return { status: "changed" };
  if ("status" in place) return place;
  const { root } = place;
  const scratch = await scratchFolder();
  let own: string | undefined;
  let lock: string | undefined;
  let saved = false;
  const undo: Array<() => Promise<unknown>> = [];
  try {
    const staged = NodePath.join(scratch, "files");
    await NodeFSP.mkdir(staged);
    const ticked = new Set(input.paths);
    const listing = await readFolder(place, scratch, { to: staged, ticked });
    if ("status" in listing) return listing;
    const offered = new Set(listing.files.flatMap((f) => (f.hold === "too_large" ? [] : f.path)));
    if (listing.fingerprint !== input.fingerprint || !ticked.isSubsetOf(offered))
      return { status: "changed" };
    const name = (await ownSetting(root, "user.name")) || input.name;
    if (!name) return { status: "changed" };

    let gitDir = place.gitDir;
    if (!gitDir) {
      // Built next to the files and renamed into place, so a failure never leaves half a repository.
      own = await NodeFSP.mkdtemp(NodePath.join(root, OWN_FOLDER));
      const branch = (await ownSetting(root, "init.defaultBranch")) || "main";
      await git(own, ["init", "--quiet", "--template=", "--initial-branch=" + branch]);
      gitDir = NodePath.join(own, ".git");
    }
    const env = { GIT_DIR: gitDir };
    // An empty repository in front of the real objects: no filter or attribute there changes a file.
    const clean = NodePath.join(scratch, "clean");
    const format = await git(root, ["rev-parse", "--show-object-format"], env);
    await git(scratch, ["init", "-q", "--bare", "--template=", "--object-format=" + format, clean]);
    const build = {
      GIT_DIR: clean,
      GIT_OBJECT_DIRECTORY: NodePath.resolve(
        root,
        await git(root, ["rev-parse", "--git-path", "objects"], env),
      ),
      GIT_WORK_TREE: staged,
      GIT_INDEX_FILE: NodePath.join(scratch, "index"),
    };
    await git(staged, ["add", "--force", "--all"], build);
    const added = (await git(staged, ["ls-files", "-z"], build)).split("\0").filter(Boolean);
    const same = (paths: Iterable<string>) =>
      JSON.stringify([...paths].map((path) => path.normalize("NFC")).toSorted());
    if (same(added) !== same(ticked)) throw new Error("Git did not take exactly these files.");
    if (!(await ownSetting(root, "user.name"))) {
      await git(root, ["config", "user.name", name], env);
      if (!(await ownSetting(root, "user.email")))
        await git(root, ["config", "user.email", ""], env);
    }
    const email = await ownSetting(root, "user.email");
    const commit = await git(
      staged,
      ["commit-tree", await git(staged, ["write-tree"], build), "-m", "First version"],
      {
        ...build,
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
      },
    );
    const draft = { ...build, GIT_WORK_TREE: root, GIT_INDEX_FILE: NodePath.join(scratch, "new") };
    await git(root, ["read-tree", commit], draft);
    // Only so that Git does not have to compare every file again.
    await tryGit(root, ["update-index", "-q", "--refresh"], draft);
    // Git's own lock: a Git command in a terminal cannot stage anything until this is done.
    const next = NodePath.join(gitDir, "index.lock");
    await NodeFSP.copyFile(draft.GIT_INDEX_FILE, next, NodeFS.constants.COPYFILE_EXCL);
    lock = next;
    if (place.gitDir && (await stagedFiles(root)) !== listing.staged) return { status: "changed" };

    // Too large counts as well: nothing searched that file.
    const held = listing.files.filter((f) => f.hold && !ticked.has(f.path));
    if (held.length) {
      const exclude = NodePath.resolve(
        root,
        await git(root, ["rev-parse", "--git-path", "info/exclude"], env),
      );
      // A copied project can bring its own `.git`, where these may lead to files elsewhere.
      const kind = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });
      const folder = kind(NodePath.dirname(exclude));
      if (folder?.isDirectory() === false || kind(exclude)?.isFile() === false)
        throw new Error("Git's list of ignored files is a link.");
      const before = await NodeFSP.readFile(exclude).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      undo.push(() =>
        before ? NodeFSP.writeFile(exclude, before) : NodeFSP.rm(exclude, { force: true }),
      );
      await NodeFSP.mkdir(NodePath.dirname(exclude), { recursive: true });
      await NodeFSP.appendFile(
        exclude,
        "\n# Left out of the first version: may hold a password, or too large to search for one.\n" +
          held.map((f) => excludeLine(f.path) + "\n").join(""),
      );
    }
    if (listing.suggested && ticked.has(".gitignore")) {
      const file = NodePath.join(root, ".gitignore");
      // Fails when somebody made one meanwhile, and only then it is not ours to remove.
      const handle = await NodeFSP.open(file, "wx");
      undo.push(() => NodeFSP.rm(file, { force: true }));
      try {
        await handle.writeFile(listing.suggested);
      } finally {
        await handle.close();
      }
    }
    // An empty old value: refused if the branch got a commit in the meantime.
    await git(
      root,
      ["update-ref", "-m", "commit (initial): First version", "HEAD", commit, ""],
      env,
    );
    // An existing repository has its first version from here on.
    saved = !own;
    await NodeFSP.rename(next, NodePath.join(gitDir, "index"));
    lock = undefined;
    if (own) await NodeFSP.rename(gitDir, NodePath.join(root, ".git"));
    saved = true;
    return { status: "saved" };
  } finally {
    const remove = (path: string | undefined) =>
      path ? [() => NodeFSP.rm(path, { recursive: true, force: true })] : [];
    await inTurn([
      ...(saved ? [] : undo.toReversed()),
      ...remove(lock),
      ...remove(own),
      ...remove(scratch),
    ]);
  }
};
