import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { RELEASE_REPOSITORY } from "../../scripts/lib/release-repository.ts";
import { buildEnvironment } from "./anduril-build.mjs";
import {
  archiveName,
  assertDispatch,
  checkVersion,
  releaseStep,
  requireChecks,
  runners,
  verifyFiles,
} from "./anduril-release.mjs";

const env = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: RELEASE_REPOSITORY,
  GITHUB_SHA: "a".repeat(40),
  RELEASE_VERSION: "9999.0.0",
  PUBLISH: "true",
};
const green = {
  head_sha: env.GITHUB_SHA,
  head_branch: "main",
  name: "Anduril checks",
  event: "push",
  path: ".github/workflows/anduril-checks.yml",
  head_repository: { full_name: RELEASE_REPOSITORY },
  status: "completed",
  conclusion: "success",
};

NodeTest.test("version exceeds every manifest, previous release and reserved tag", () => {
  for (const bad of [
    "1.2.9",
    "1.2.10",
    "v1.3.0",
    "1.3.0-rc.1",
    "01.3.0",
    "1.3.0\n",
    "1.3.0; echo bad",
  ]) {
    NodeAssert.throws(
      () => checkVersion(bad, ["1.1.0", "1.2.9"], ["v1.2.10", "unrelated"]),
      /Try 1.2.11/,
    );
  }
  NodeAssert.throws(() => checkVersion("1.2.10", ["1.2.11", "1.2.9"], ["v1.2.8"]), /Try 1.2.12/);
  checkVersion("1.3.0", ["1.2.0"], ["v1.3.0-preview.1"]);
});

NodeTest.test("only a manual release on the repository's main branch can proceed", () => {
  assertDispatch(env);
  for (const override of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_REPOSITORY: "fork/example" },
    { GITHUB_SHA: "main" },
  ]) {
    NodeAssert.throws(() => assertDispatch({ ...env, ...override }));
  }
});

NodeTest.test("only completed, successful main push checks on the exact commit count", () => {
  requireChecks([green], env.GITHUB_SHA);
  for (const override of [
    { head_sha: "b".repeat(40) },
    { event: "pull_request" },
    { head_branch: "test" },
    { head_repository: null },
    { path: "other" },
    { name: "Other checks" },
    { conclusion: "cancelled" },
    { status: "in_progress" },
    { conclusion: "failure" },
  ]) {
    NodeAssert.throws(() => requireChecks([{ ...green, ...override }], env.GITHUB_SHA));
  }
  NodeAssert.throws(() => requireChecks([], env.GITHUB_SHA));
  NodeAssert.throws(() => requireChecks([green, { ...green, status: "queued" }], env.GITHUB_SHA));
});

NodeTest.test("build inputs exclude local and hosted configuration", () => {
  NodeAssert.deepEqual(
    buildEnvironment({
      PATH: "bin",
      VITE_PLUS_HOME: "local",
      VITE_CLERK_PUBLISHABLE_KEY: "key",
      T3CODE_RELAY_URL: "host",
      T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "token",
      T3CODE_TELEMETRY_CHANNEL: "stable",
      T3CODE_DESKTOP_UPDATE_REPOSITORY: "other/app",
      GH_TOKEN: "token",
      NODE_OPTIONS: "extra",
    }),
    { PATH: "bin", T3CODE_DESKTOP_UPDATE_REPOSITORY: RELEASE_REPOSITORY },
  );
});

NodeTest.test("publishing rechecks all five assets and the commit before any write", async (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cli-gate-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const names = Object.keys(runners).map((key) => archiveName(env.RELEASE_VERSION, key));
  NodeAssert.equal(names.length, 5);
  const file = NodePath.join(dir, names[0]);
  for (const name of names.slice(1)) NodeFS.writeFileSync(NodePath.join(dir, name), name);
  await NodeAssert.rejects(verifyFiles(dir, env.RELEASE_VERSION, true));
  NodeFS.writeFileSync(file, names[0]);
  const writes = [];
  const execute = (...args) => writes.push(args);
  const api = (path) => (path.includes("/actions/") ? [{ workflow_runs: [green] }] : [[]]);
  const publish = (input = env, read = api) => releaseStep("publish", input, read, execute, dir);
  await releaseStep("assemble", env, api, execute, dir);
  await NodeAssert.rejects(publish({ ...env, PUBLISH: "false" }));
  await NodeAssert.rejects(publish(env, () => [{ workflow_runs: [] }]));
  await NodeAssert.rejects(
    publish(env, (path) =>
      path.startsWith("/tags") ? [[], [{ name: "v" + env.RELEASE_VERSION }]] : api(path),
    ),
    /Choose a stable version/,
  );
  await NodeAssert.rejects(
    publish(env, (path) =>
      path.startsWith("/releases") ? [[{ tag_name: "v" + env.RELEASE_VERSION }]] : api(path),
    ),
    /Choose a stable version/,
  );
  const extra = NodePath.join(dir, "extra");
  NodeFS.writeFileSync(extra, "extra");
  await NodeAssert.rejects(publish());
  NodeFS.unlinkSync(extra);
  NodeFS.writeFileSync(file, "corrupt");
  await NodeAssert.rejects(publish(), /SHA256SUMS/);
  NodeFS.writeFileSync(file, names[0]);
  NodeAssert.equal(writes.length, 0);
  await publish();
  NodeAssert.equal(writes.length, 2);
  NodeAssert.ok(writes[0].includes("sha=" + env.GITHUB_SHA));
  NodeAssert.ok(writes[1].includes("--verify-tag"));
  NodeAssert.deepEqual(
    writes[1].slice(-6),
    [...names.sort(), "SHA256SUMS"].map((name) => NodePath.join(dir, name)),
  );
});

NodeTest.test("workflow is manual, pinned, read-only until explicit same-run publication", () => {
  const read = (path) => NodeFS.readFileSync(new URL(path, import.meta.url), "utf8");
  const yaml = read("../workflows/anduril-release.yml");
  NodeAssert.match(
    read("../anduril/allowed-workflows.txt"),
    /^\.github\/workflows\/anduril-release\.yml$/m,
  );
  NodeAssert.deepEqual(
    yaml
      .split("on:\n")[1]
      .split("\npermissions:")[0]
      .match(/^  \w+:/gm),
    ["  workflow_dispatch:"],
  );
  NodeAssert.match(yaml, /publish:[\s\S]*type: boolean\s+default: false/);
  NodeAssert.equal(yaml.match(/contents: write/g)?.length, 1);
  const publisher = yaml.split("\n  publish:\n")[1];
  NodeAssert.match(
    publisher,
    /github.event_name == 'workflow_dispatch'.*github.ref == 'refs\/heads\/main'.*inputs.publish == true/,
  );
  NodeAssert.match(publisher, /contents: write/);
  NodeAssert.match(publisher, /artifact-ids: .*needs.assemble.outputs.artifact/);
  NodeAssert.doesNotMatch(yaml, /run:.*\$\{\{/);
  for (const [, action] of yaml.matchAll(/uses: (\S+)/g))
    NodeAssert.match(action, /@[a-f0-9]{40}$/);
});
