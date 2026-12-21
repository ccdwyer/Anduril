import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { APP_CLI_NAME } from "../../packages/contracts/src/appIdentity.ts";
import { compareSemverVersions, parseSemver } from "../../packages/shared/src/semver.ts";
import { RELEASE_REPOSITORY } from "../../scripts/lib/release-repository.ts";
import { releasePackageFiles } from "../../scripts/lib/tagged-source-version.ts";

export const runners = {
  "darwin-arm64": "macos-15",
  "linux-x64": "ubuntu-24.04",
  "linux-arm64": "ubuntu-24.04-arm",
  "win32-x64": "windows-2025",
  "win32-arm64": "windows-11-arm",
};
const stable = /^(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})$/;
const read = (file) => NodeFS.readFileSync(file, "utf8");
const manifests = () => releasePackageFiles.map((file) => JSON.parse(read(file)).version);

export function checkVersion(version, sources, tags) {
  if (!sources.length || sources.some((value) => !stable.test(value)))
    throw new Error("Expected stable versions in all release manifests.");
  const versions = tags
    .filter((tag) => /^v?\d+\.\d+\.\d+(?:[-+].+)?$/.test(tag))
    .map((tag) => tag.replace(/^v/, ""));
  const highest = [...sources, ...versions].sort(compareSemverVersions).at(-1);
  const parsed = parseSemver(highest);
  if (!parsed) throw new Error("Cannot determine the last release.");
  const suggestion = [
    parsed.major,
    parsed.minor,
    parsed.patch + (parsed.prerelease.length ? 0 : 1),
  ].join(".");
  if (
    typeof version !== "string" ||
    !stable.test(version) ||
    compareSemverVersions(version, highest) <= 0
  ) {
    throw new Error(
      `Choose a stable version above ${highest} without a v prefix. Try ${suggestion}.`,
    );
  }
}

export function assertDispatch(env) {
  if (
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REPOSITORY !== RELEASE_REPOSITORY ||
    !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA)
  ) {
    throw new Error("Start this workflow manually on main in the release repository.");
  }
}

export function requireChecks(runs, sha) {
  const matching = runs.filter(
    (run) =>
      run.head_sha === sha &&
      run.head_branch === "main" &&
      run.event === "push" &&
      run.name === "Anduril checks" &&
      run.path === ".github/workflows/anduril-checks.yml" &&
      run.head_repository?.full_name === RELEASE_REPOSITORY,
  );
  if (
    !matching.length ||
    matching.some((run) => run.status !== "completed" || run.conclusion !== "success")
  ) {
    throw new Error("Anduril checks must finish successfully on this exact push to main.");
  }
}

export const archiveName = (version, key) =>
  `${APP_CLI_NAME}-${version}-${key}.${key.startsWith("win32") ? "zip" : "tar.gz"}`;

export async function verifyFiles(folder, version, write = false) {
  const files = Object.keys(runners)
    .map((key) => archiveName(version, key))
    .sort();
  const expected = write ? files : [...files, "SHA256SUMS"].sort();
  const names = NodeFS.readdirSync(folder).sort();
  if (
    names.length !== expected.length ||
    names.some(
      (name, i) => name !== expected[i] || !NodeFS.lstatSync(NodePath.join(folder, name)).isFile(),
    )
  )
    throw new Error("Expected exactly one archive per platform and no extra files.");
  let sums = "";
  for (const name of files) {
    const hash = NodeCrypto.createHash("sha256");
    const file = NodePath.join(folder, name);
    if (!NodeFS.statSync(file).size) throw new Error("Empty archive");
    for await (const chunk of NodeFS.createReadStream(file)) hash.update(chunk);
    sums += hash.digest("hex") + "  " + name + "\n";
  }
  const output = NodePath.join(folder, "SHA256SUMS");
  if (write) NodeFS.writeFileSync(output, sums, { flag: "wx" });
  else if (read(output) !== sums) throw new Error("Release files do not match SHA256SUMS.");
  return [...files, "SHA256SUMS"].map((name) => NodePath.join(folder, name));
}

const gh = (...args) =>
  NodeChildProcess.execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const repo = "repos/" + RELEASE_REPOSITORY;
const pages = (path) => JSON.parse(gh("api", "--paginate", "--slurp", repo + path));

export async function releaseStep(step, env, api = pages, execute = gh, folder = "release") {
  assertDispatch(env);
  const version = env.RELEASE_VERSION;
  if (step === "assemble") return verifyFiles(folder, version, true);
  if (step !== "preflight" && step !== "publish") throw new Error("Unknown release step.");
  const tags = api("/tags?per_page=100")
    .flat()
    .map((tag) => tag.name);
  const releases = api("/releases?per_page=100")
    .flat()
    .map((release) => release.tag_name);
  checkVersion(version, manifests(), [...tags, ...releases]);
  if (step === "preflight") {
    const include = Object.entries(runners).map(([key, runner]) => ({ key, runner }));
    NodeFS.appendFileSync(env.GITHUB_OUTPUT, `matrix=${JSON.stringify({ include })}\n`);
    return;
  }
  if (env.PUBLISH !== "true") throw new Error("Publishing was not selected.");
  const files = await verifyFiles(folder, version);
  const sha = env.GITHUB_SHA;
  const runs = api(
    `/actions/workflows/anduril-checks.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=100`,
  );
  requireChecks(
    runs.flatMap((page) => page.workflow_runs),
    sha,
  );
  // Creating a ref (never updating one) also closes the race with a concurrent tag creation.
  execute(
    "api",
    "--method",
    "POST",
    repo + "/git/refs",
    "-f",
    "ref=refs/tags/v" + version,
    "-f",
    "sha=" + sha,
  );
  execute(
    "release",
    "create",
    "v" + version,
    "--repo",
    RELEASE_REPOSITORY,
    "--verify-tag",
    "--latest",
    "--generate-notes",
    ...files,
  );
}

if (import.meta.main) await releaseStep(process.argv[2], process.env);
