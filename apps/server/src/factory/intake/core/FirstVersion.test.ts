// oxlint-disable effecttsgo/node-builtin-import -- Real folders and Git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, assert, beforeEach, it, vi } from "@effect/vitest";
import { listFirstVersion, saveFirstVersion } from "./FirstVersion.ts";

const TOKEN = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
let home: string;
let root: string;
beforeEach(() => {
  home = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "a84-first-")));
  root = NodePath.join(home, "site");
  NodeFS.mkdirSync(root);
  NodeFS.writeFileSync(home + "/gitconfig", "[user]\n name = Robin\n email = robin@example.test\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", home + "/gitconfig");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  // What a failed clean-up leaves goes away with this folder.
  NodeFS.mkdirSync(home + "/tmp");
  for (const name of ["TMPDIR", "TEMP"]) vi.stubEnv(name, home + "/tmp");
});
afterEach(() => {
  vi.restoreAllMocks();
  NodeModule.syncBuiltinESMExports();
  vi.unstubAllEnvs();
  NodeFS.rmSync(home, { recursive: true, force: true });
});
const write = (files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    const file = NodePath.join(root, path);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, content);
  }
};
const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
const tracked = () => git("ls-tree", "-r", "--name-only", "HEAD").split("\n").toSorted();
const ready = async () => {
  const listing = await listFirstVersion(root);
  assert(listing?.status === "ready");
  return listing;
};
const ticked = (listing: Awaited<ReturnType<typeof ready>>) => ({
  fingerprint: listing.fingerprint,
  paths: listing.files.filter((f) => !f.hold).map((f) => f.path),
});

it("saves exactly the ticked files, and keeps an unticked secret out for good", async () => {
  write({
    "index.html": "<h1>Hi</h1>",
    "src/a b.js": "let a;\r\n",
    ".env": "A=1",
    ".env.example": "KEY=" + TOKEN,
    "config[1].json": `{"token":"${TOKEN}"}`,
    "notes.txt": "not now",
    "node_modules/x/i.js": "x",
    "web/app/dist/i.js": "x",
    ".DS_Store": "x",
  });
  NodeFS.symlinkSync(home + "/gitconfig", root + "/outside");
  NodeFS.symlinkSync("index.html", root + "/start.html");
  const listing = await ready();
  assert.deepInclude(listing, {
    suggestedIgnore: true,
    needsName: false,
    leftOut: ["node_modules", "outside", "web/app/dist"],
  });
  assert.deepStrictEqual(
    listing.files.map((f) => [f.path, f.hold]),
    [
      [".gitignore", undefined],
      [".env", "secret"],
      [".env.example", "secret"],
      ["config[1].json", "secret"],
      ["index.html", undefined],
      ["notes.txt", undefined],
      ["src/a b.js", undefined],
      ["start.html", undefined],
    ],
  );
  assert.deepStrictEqual(
    NodeFS.readdirSync(root).filter((name) => name.startsWith(".git")),
    [],
  );

  const { fingerprint, paths } = ticked(listing);
  const chosen = paths.filter((path) => path !== "notes.txt");
  assert.deepStrictEqual(await saveFirstVersion(root, { fingerprint, paths: chosen }), {
    status: "saved",
  });
  assert.deepStrictEqual(tracked(), chosen.toSorted());
  assert.strictEqual(
    git("log", "--format=%an <%ae> %s"),
    "Robin <robin@example.test> First version",
  );
  assert.strictEqual(git("branch", "--show-current"), "main");
  assert.strictEqual(git("cat-file", "-s", "HEAD:src/a b.js"), "8");
  assert.strictEqual(git("status", "--porcelain"), "?? notes.txt\n?? outside");
  git("add", "--all");
  assert.deepStrictEqual(git("diff", "--cached", "--name-only").split("\n"), [
    "notes.txt",
    "outside",
  ]);
  assert.deepStrictEqual(
    NodeFS.readdirSync(root)
      .filter((name) => name.startsWith(".git"))
      .toSorted(),
    [".git", ".gitignore"],
  );
  assert.isNull(await listFirstVersion(root));
});

it("takes a likely secret only when it is ticked, and leaves a very large file out", async () => {
  write({ ".gitignore": "*.log\n", "a.log": "x", "server.key": "key", "index.html": "x" });
  write({ "film.mov": "" });
  NodeFS.truncateSync(root + "/film.mov", 10 * 1024 * 1024 + 1);
  const listing = await ready();
  assert.isFalse(listing.suggestedIgnore);
  assert.deepStrictEqual(
    listing.files.map((f) => [f.path, f.hold]),
    [
      [".gitignore", undefined],
      ["film.mov", "too_large"],
      ["index.html", undefined],
      ["server.key", "secret"],
    ],
  );
  const { fingerprint } = listing;
  const save = (...paths: string[]) => saveFirstVersion(root, { fingerprint, paths });
  assert.deepStrictEqual(await save("index.html", "film.mov"), { status: "changed" });
  assert.deepStrictEqual(await save("index.html", "a.log"), { status: "changed" });
  assert.isFalse(NodeFS.existsSync(root + "/.git"));
  assert.deepStrictEqual(await save("index.html", "server.key"), { status: "saved" });
  assert.deepStrictEqual(tracked(), ["index.html", "server.key"]);
  // Nobody searched it for secrets, so a later "git add ." must not take it either.
  assert.strictEqual(git("status", "--porcelain"), "?? .gitignore");
});

it("looks for secrets in all of a long, binary or UTF-16 file, and says when the ignore file keeps one", async () => {
  write({
    ".gitignore": "*.pem\n!keep.pem\n",
    "keep.pem": "x",
    "long.txt": "word ".repeat(300_000) + "\n" + TOKEN + "\n",
    "edge.txt": "\n".repeat(1024 * 1024 - 20) + TOKEN + "\n",
    "clean.txt": "word ".repeat(300_000),
    "prod.env": "A=1",
    "app.keystore": "x",
  });
  NodeFS.writeFileSync(root + "/wide.txt", Buffer.from("\uFEFF" + TOKEN, "utf16le"));
  NodeFS.writeFileSync(root + "/unmarked.txt", Buffer.from(TOKEN, "utf16le"));
  NodeFS.writeFileSync(root + "/app.db", Buffer.from("\0\x01" + TOKEN + "\0\xff", "latin1"));
  NodeFS.writeFileSync(root + "/photo.png", Buffer.from("\x89PNG\0\0\0\rIHDR\0", "latin1"));
  const listing = await ready();
  assert.deepStrictEqual(
    listing.files.map((f) => [f.path, f.hold, f.keptByIgnore]),
    [
      [".gitignore", undefined, undefined],
      ["app.db", "secret", undefined],
      ["app.keystore", "secret", undefined],
      ["clean.txt", undefined, undefined],
      ["edge.txt", "secret", undefined],
      ["keep.pem", "secret", true],
      ["long.txt", "secret", undefined],
      ["photo.png", undefined, undefined],
      ["prod.env", "secret", undefined],
      ["unmarked.txt", "secret", undefined],
      ["wide.txt", "secret", undefined],
    ],
  );
  assert.deepStrictEqual(await saveFirstVersion(root, ticked(listing)), { status: "saved" });
  assert.strictEqual(git("status", "--porcelain"), "?? keep.pem");
});

it("does not save content the person has not seen", async () => {
  write({ "index.html": "seen" });
  const stale = ticked(await ready());
  write({ "index.html": "newer" });
  assert.deepStrictEqual(await saveFirstVersion(root, stale), { status: "changed" });
  assert.isFalse(NodeFS.existsSync(root + "/.git"));
  assert.isFalse(NodeFS.existsSync(root + "/.gitignore"));

  // The file changes after it was read, while Git still works.
  const input = ticked(await ready());
  const mkdtemp = NodeFSP.mkdtemp;
  const spy = vi.spyOn(NodeFS.promises, "mkdtemp").mockImplementation(((prefix: string) => {
    if (prefix.startsWith(root)) write({ "index.html": "during" });
    return mkdtemp(prefix);
  }) as never);
  NodeModule.syncBuiltinESMExports();
  assert.deepStrictEqual(await saveFirstVersion(root, input), { status: "saved" });
  assert.strictEqual(spy.mock.calls.length, 2);
  assert.strictEqual(git("show", "HEAD:index.html"), "newer");
  assert.strictEqual(git("status", "--porcelain"), " M index.html");
});

it("refuses a folder inside or around another repository, and one with too much in it", async () => {
  write({ "one/index.html": "x" });
  NodeChildProcess.execFileSync("git", ["init", "-q", home + "/outer"]);
  NodeFS.mkdirSync(home + "/outer/site");
  assert.deepStrictEqual(await listFirstVersion(home + "/outer/site"), {
    status: "refused",
    reason: "inside_repository",
    folders: [home + "/outer"],
  });
  const seen = ticked(await ready());
  git("init", "-q", "one");
  const nested = { status: "refused", reason: "contains_repository", folders: ["one"] };
  assert.deepStrictEqual(await listFirstVersion(root), nested as never);
  assert.deepStrictEqual(await saveFirstVersion(root, seen), nested as never);
  NodeFS.rmSync(root + "/one", { recursive: true });

  NodeFS.mkdirSync(root + "/video");
  for (let i = 0; i < 21; i++) {
    NodeFS.writeFileSync(`${root}/video/${i}`, "");
    NodeFS.truncateSync(`${root}/video/${i}`, 10 * 1024 * 1024);
  }
  assert.deepInclude(await listFirstVersion(root), { reason: "too_big", folders: ["video"] });
  NodeFS.rmSync(root + "/video", { recursive: true });
  write(Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`many/${i}`, ""])));
  assert.deepInclude(await listFirstVersion(root), { reason: "too_many", folders: ["many"] });
});

it("finishes a repository without a commit and leaves its settings alone", async () => {
  git("init", "-q", "-b", "trunk", "--object-format=sha256");
  write({
    "index.html": "x",
    ".env": "A=1",
    ".gitattributes": "* text=auto\n*.html filter=shout",
    "win.txt": "a\r\nb\r\n",
    ".git/hooks/post-commit": "#!/bin/sh\ntouch ran\n",
    ".git/hooks/reference-transaction": "#!/bin/sh\ntouch ran\n",
  });
  for (const hook of ["post-commit", "reference-transaction"])
    NodeFS.chmodSync(`${root}/.git/hooks/${hook}`, 0o755);
  git("config", "commit.gpgSign", "true");
  git("config", "filter.shout.clean", "touch ran; tr a-z A-Z");
  git("-c", "core.hooksPath=/dev/null", "add", ".env");
  const config = NodeFS.readFileSync(root + "/.git/config", "utf8");
  const listing = await ready();
  assert.deepStrictEqual(await saveFirstVersion(root, ticked(listing)), { status: "saved" });
  assert.deepStrictEqual(tracked(), [".gitattributes", ".gitignore", "index.html", "win.txt"]);
  // The person's own rule for line endings, which any other commit would follow too.
  assert.strictEqual(git("cat-file", "-s", "HEAD:win.txt"), "4");
  assert.strictEqual(git("show", "HEAD:index.html"), "x");
  assert.strictEqual(git("branch", "--show-current"), "trunk");
  assert.strictEqual(git("ls-files", ".env"), "");
  assert.strictEqual(NodeFS.readFileSync(root + "/.git/config", "utf8"), config);
  assert.include(NodeFS.readFileSync(root + "/.git/info/exclude", "utf8"), "\n/.env\n");
  assert.isFalse(NodeFS.existsSync(root + "/ran"));
});

it("refuses to drop staged content that is nowhere else", async () => {
  git("init", "-q");
  write({
    "a.txt": "first",
    "gone.txt": "x",
    "dist/i.js": "x",
    "win.txt": "a\r\n",
    "same.txt": "x",
  });
  write({ "added.txt": "x" });
  git("-c", "core.autocrlf=true", "add", "a.txt", "gone.txt", "dist/i.js", "win.txt", "same.txt");
  git("add", "--intent-to-add", "added.txt");
  const seen = ticked(await ready());
  write({ "a.txt": "second", "dist/i.js": "y" });
  NodeFS.rmSync(root + "/gone.txt");
  const index = NodeFS.readFileSync(root + "/.git/index");
  const staged = {
    status: "refused",
    reason: "staged",
    folders: ["a.txt", "dist/i.js", "gone.txt"],
  };
  assert.deepStrictEqual(await listFirstVersion(root), staged as never);
  assert.deepStrictEqual(await saveFirstVersion(root, seen), staged as never);
  assert.isTrue(index.equals(NodeFS.readFileSync(root + "/.git/index")));
  assert.isFalse(NodeFS.existsSync(root + "/.gitignore"));
});

it("does not wait on a pipe or read outside the folder to compare staged content", async () => {
  git("init", "-q");
  const large = "x".repeat(11 * 1024 * 1024);
  write({ "pipe.txt": "x", "src/a.txt": "x", "same.bin": large, "size.bin": large });
  git("add", "--all");
  NodeFS.rmSync(root + "/pipe.txt");
  NodeChildProcess.execFileSync("mkfifo", [root + "/pipe.txt"]);
  NodeFS.renameSync(root + "/src", home + "/src");
  NodeFS.symlinkSync(home + "/src", root + "/src");
  write({ "size.bin": large + "x" });
  assert.deepStrictEqual(await listFirstVersion(root), {
    status: "refused",
    reason: "staged",
    folders: ["pipe.txt", "size.bin", "src/a.txt"],
  } as never);
});

it("leaves a repository as it was when the commit cannot be made", async () => {
  git("init", "-q", "-b", "trunk");
  write({ "index.html": "x", ".env": "A=1", ".git/info/exclude": "mine\n" });
  git("add", "index.html");
  const kept = ["index", "info/exclude"].map((name) => NodePath.join(root, ".git", name));
  const before = kept.map((file) => NodeFS.readFileSync(file, "hex"));
  const input = ticked(await ready());
  write({ ".git/refs/heads/trunk.lock": "" });
  const failure = await saveFirstVersion(root, input).catch((error: Error) => error.message);
  assert.strictEqual(failure, "Git could not update-ref.");
  assert.deepStrictEqual(
    kept.map((file) => NodeFS.readFileSync(file, "hex")),
    before,
  );
  assert.isFalse(NodeFS.existsSync(root + "/.gitignore"));
  assert.isFalse(NodeFS.existsSync(root + "/.git/index.lock"));
  assert.deepInclude((await ready()).files, { path: ".env", bytes: 3, hold: "secret" });

  // A Git command that is still running owns the index.
  NodeFS.rmSync(root + "/.git/refs/heads/trunk.lock");
  write({ ".git/index.lock": "theirs" });
  assert.isDefined(await saveFirstVersion(root, input).catch((error: Error) => error.message));
  assert.strictEqual(NodeFS.readFileSync(root + "/.git/index.lock", "utf8"), "theirs");
  assert.throws(() => git("rev-parse", "--verify", "--quiet", "HEAD"));
});

it.each(["exclude", "info"])(
  "does not write through a linked %s out of the project",
  async (name) => {
    git("init", "-q");
    write({ "index.html": "x", ".env": "A=1" });
    NodeFS.mkdirSync(home + "/info");
    NodeFS.writeFileSync(home + "/info/exclude", "outside\n");
    NodeFS.rmSync(root + "/.git/info", { recursive: true, force: true });
    if (name === "exclude") NodeFS.mkdirSync(root + "/.git/info");
    const link = name === "info" ? "info" : "info/exclude";
    NodeFS.symlinkSync(NodePath.join(home, link), NodePath.join(root, ".git", link));
    const failure = await saveFirstVersion(root, ticked(await ready())).catch(
      (error: Error) => error.message,
    );
    assert.strictEqual(failure, "Git's list of ignored files is a link.");
    assert.strictEqual(NodeFS.readFileSync(home + "/info/exclude", "utf8"), "outside\n");
    assert.isFalse(NodeFS.existsSync(root + "/.gitignore"));
    assert.throws(() => git("rev-parse", "--verify", "--quiet", "HEAD"));
  },
);

it("reports a saved version even when the clean-up fails", async () => {
  write({ "index.html": "x" });
  const input = ticked(await ready());
  const rm = vi.spyOn(NodeFS.promises, "rm").mockRejectedValue(new Error("busy"));
  NodeModule.syncBuiltinESMExports();
  assert.deepStrictEqual(await saveFirstVersion(root, input), { status: "saved" });
  assert.strictEqual(rm.mock.calls.length, 2);
  assert.deepStrictEqual(tracked(), [".gitignore", "index.html"]);
});

it("removes a half-written ignore file, but never one that appeared meanwhile", async () => {
  write({ "index.html": "x" });
  const input = ticked(await ready());
  const open = NodeFSP.open;
  let full = true;
  vi.spyOn(NodeFS.promises, "open").mockImplementation((async (...args: [string, string]) => {
    if (args[0] !== root + "/.gitignore" || args[1] !== "wx") return open(...args);
    if (!full) write({ ".gitignore": "theirs" });
    const handle = await open(...args);
    handle.writeFile = async () => {
      await handle.write("node_mod");
      throw new Error("disk full");
    };
    return handle;
  }) as never);
  NodeModule.syncBuiltinESMExports();
  const save = () => saveFirstVersion(root, input).catch((error: Error) => error.message);
  assert.strictEqual(await save(), "disk full");
  assert.deepStrictEqual(NodeFS.readdirSync(root), ["index.html"]);
  full = false;
  assert.include(await save(), "EEXIST");
  assert.strictEqual(NodeFS.readFileSync(root + "/.gitignore", "utf8"), "theirs");
});

it("ties the list to its folder, and says how many folders it does not name", async () => {
  write(Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`p${i}/dist/i.js`, "x"])));
  const listing = await ready();
  assert.strictEqual(listing.leftOut.length, 20);
  assert.strictEqual(listing.moreLeftOut, 2);
  NodeFS.cpSync(root, home + "/copy", { recursive: true });
  assert.deepStrictEqual(await saveFirstVersion(home + "/copy", ticked(listing)), {
    status: "changed",
  });
});

it("removes only what it made when it cannot finish", async () => {
  write({ "index.html": "x" });
  const input = ticked(await ready());
  vi.spyOn(NodeFS.promises, "rename").mockRejectedValue(new Error("disk full"));
  NodeModule.syncBuiltinESMExports();
  const failure = await saveFirstVersion(root, input).catch((error: Error) => error.message);
  assert.strictEqual(failure, "disk full");
  assert.deepStrictEqual(NodeFS.readdirSync(root), ["index.html"]);
});

it("asks for a name when Git has none, and a later commit still works", async () => {
  NodeFS.writeFileSync(home + "/gitconfig", "");
  write({ "index.html": "x" });
  const listing = await ready();
  assert.isTrue(listing.needsName);
  const input = ticked(listing);
  assert.deepStrictEqual(await saveFirstVersion(root, input), { status: "changed" });
  assert.deepStrictEqual(await saveFirstVersion(root, { ...input, name: "Kim" }), {
    status: "saved",
  });
  write({ "index.html": "y" });
  git("commit", "-qam", "Second");
  assert.strictEqual(git("log", "--format=%an <%ae>|%cn <%ce>"), "Kim <>|Kim <>\nKim <>|Kim <>");
});
