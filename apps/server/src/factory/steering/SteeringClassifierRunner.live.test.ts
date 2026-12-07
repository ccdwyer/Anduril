import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as SteeringClassifierRunner from "./SteeringClassifierRunner.ts";

/**
 * Calls the machine's real `claude`, so it runs only when asked:
 * T3_STEERING_CLASSIFIER_LIVE=<model ID>. Fable 20:36 condition 4: nothing is left behind.
 */
const model = HostProcess.Environment.defaultValue()["T3_STEERING_CLASSIFIER_LIVE"] ?? "";

const PREFIX = "t3-steering-classify-";

it.live.skipIf(model === "")(
  "a real call leaves nothing under the user's Claude projects, and no temp directory",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const env = yield* HostProcess.Environment;
      const claudeDir = (env["CLAUDE_CONFIG_DIR"] ?? "").trim() || `${env["HOME"]}/.claude`;
      const tempDir = (yield* fileSystem.makeTempDirectoryScoped()).replace(/\/[^/]+$/, "");
      // Claude Code names a project directory after its working directory's path.
      const left = Effect.gen(function* () {
        const projects = yield* fileSystem
          .readDirectory(`${claudeDir}/projects`)
          .pipe(Effect.orElseSucceed(() => []));
        const temps = yield* fileSystem.readDirectory(tempDir);
        return [
          ...projects.filter((name) => name.includes(PREFIX)),
          ...temps.filter((name) => name.startsWith(PREFIX)),
        ];
      });
      const before = yield* left;
      const answer = yield* SteeringClassifierRunner.run({
        model,
        prompt: 'Classify the message "Thanks." as material, immaterial or ambiguous.',
      });
      assert.strictEqual(answer.answeredModel, model);
      assert.deepStrictEqual(yield* left, before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
);
