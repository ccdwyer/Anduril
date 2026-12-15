// oxlint-disable effecttsgo/node-builtin-import -- Reads captured build output fixtures from disk.
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";

import {
  buildFailureCause,
  buildFailureHighlights,
  makeBuildLog,
  scrubBuildText,
} from "./MobileBuild.ts";

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/build-logs/${name}`, import.meta.url), "utf8");

it("keeps the whole build log, and its start and end when it is too long to keep whole", () => {
  const log = makeBuildLog(64);
  log.push(Buffer.from("first line\n"));
  log.push(Buffer.from("second line\n"));
  assert.strictEqual(log.text(), "first line\nsecond line\n");

  const long = makeBuildLog(64);
  long.push(Buffer.from(`${"a".repeat(30)}\n`));
  for (let i = 0; i < 20; i++) long.push(Buffer.from(`middle ${i}\n`));
  long.push(Buffer.from(`${"z".repeat(30)}\n`));
  const text = long.text();
  assert.isTrue(text.startsWith("a".repeat(16)), text);
  assert.isTrue(text.trimEnd().endsWith("z".repeat(30)), text);
  assert.match(text, /\[\d+ bytes of build output omitted here\]/);
  assert.isAtMost(Buffer.byteLength(text), 64 + 64);
});

it("scrubs the whole log, not only its end", () => {
  const secret = ["s3cr3t", "value", "123456"].join("-");
  const text = [`token=${secret}`, ...Array.from({ length: 400 }, (_, i) => `line ${i}`)].join(
    "\n",
  );
  const scrubbed = scrubBuildText(text, { env: {}, home: "/home/dev", secrets: [] });
  assert.include(scrubbed, "line 0");
  assert.include(scrubbed, "line 399");
  assert.notInclude(scrubbed, secret);
  // A registry token from the secret store is removed even where nothing names it.
  const registryToken = "q".repeat(20);
  assert.notInclude(
    scrubBuildText(`GET https://registry.example.invalid/ ${registryToken}`, {
      env: {},
      home: "/home/dev",
      secrets: [registryToken],
    }),
    registryToken,
  );
});

it("picks xcodebuild's errors and its failed-commands summary out of a real failed build", () => {
  const lines = buildFailureHighlights(fixture("xcodebuild-swift-error.txt"));
  const text = lines.join("\n");
  assert.include(text, "error: cannot find 'missingThing' in scope");
  assert.include(text, "The following build commands failed:");
  assert.match(text, /\(\d+ failures?\)/);
  assert.notMatch(text, /^note: /m);
});

it("picks Gradle's what-went-wrong block out of a real failed build", () => {
  const text = buildFailureHighlights(fixture("gradle-failure.txt")).join("\n");
  assert.include(text, "* What went wrong:");
  assert.notInclude(text, "* Try:");
});

it("picks pnpm and CocoaPods errors out of real failed steps", () => {
  assert.match(buildFailureHighlights(fixture("pnpm-401.txt")).join("\n"), /ERR_PNPM_\w+/);
  assert.match(buildFailureHighlights(fixture("pod-install-failure.txt")).join("\n"), /^\[!\] /m);
});

it("names why a build step failed", () => {
  assert.strictEqual(buildFailureCause("restore", fixture("pnpm-401.txt")), "registry_auth");
  assert.strictEqual(buildFailureCause("restore", "ERR_PNPM_OUTDATED_LOCKFILE"), "restore_failed");
  assert.strictEqual(buildFailureCause("pods", fixture("pod-install-failure.txt")), "pods_failed");
  // A build script that runs pod install itself still fails at the pods.
  assert.strictEqual(buildFailureCause("build", fixture("pod-install-failure.txt")), "pods_failed");
  assert.strictEqual(
    buildFailureCause("build", fixture("xcodebuild-swift-error.txt")),
    "build_failed",
  );
  assert.strictEqual(buildFailureCause("build", fixture("gradle-failure.txt")), "build_failed");
});
