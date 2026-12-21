// oxlint-disable effecttsgo/node-builtin-import -- reads the repository playbook synchronously to compare it with the bundled copy
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { APP_RELEASE_REPOSITORY } from "@t3tools/contracts/appIdentity";

import { RELEASE_REPOSITORY } from "../../../../scripts/lib/release-repository.ts";
import { buildTriageSeedPrompt, TRIAGE_PLAYBOOK } from "./triagePrompt.ts";

it("stays byte-identical to .github/triage/PLAYBOOK.md", () => {
  // Older releases fetch the repository playbook.
  const canonicalPath = NodePath.join(
    import.meta.dirname,
    "../../../../.github/triage/PLAYBOOK.md",
  );
  // The file names our repository; a build names the one it was given.
  assert.equal(
    TRIAGE_PLAYBOOK,
    NodeFS.readFileSync(canonicalPath, "utf8").replaceAll(
      RELEASE_REPOSITORY,
      String(APP_RELEASE_REPOSITORY),
    ),
  );
});

it("keeps CLI triage on the local installation", () => {
  const prompt = buildTriageSeedPrompt({
    contextFilePath: "context.md",
    entry: { kind: "cli", cliVersion: "1.0.0", launchedAs: "anduril triage" },
  });
  assert.include(prompt, "with `anduril triage`");
  assert.include(prompt, "`anduril serve`");
});
