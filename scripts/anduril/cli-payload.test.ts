import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { checkCliPayload } from "./cli-payload.ts";

it.layer(NodeServices.layer)("CLI release repository", (it) => {
  it.effect("refuses an archive whose web app or command was built without it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const check = Effect.fnUntraced(function* (web: string, command: string) {
        const directory = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(directory, "client/assets"), { recursive: true });
        const files = {
          LICENSE: "license",
          "LICENSE.node": "license",
          "LICENSE.resource-monitor": "license",
          // Names the repository in a file no program reads its address from.
          "client/third-party-licenses.json": "https://github.com/owner/app",
          "client/assets/index.js": web,
          [APP_CLI_NAME]: command,
        };
        for (const [name, content] of Object.entries(files))
          yield* fs.writeFileString(path.join(directory, name), content);
        return yield* checkCliPayload(directory, "owner/app").pipe(
          Effect.as("passed"),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
      });

      const named = 'const repository = "owner/app";';
      assert.equal(yield* check(named, named), "passed");
      assert.include(yield* check('"other/app"', named), "owner/app: web app.");
      assert.include(yield* check(named, ""), "owner/app: command.");
      assert.include(yield* check("", ""), "owner/app: web app, command.");
    }),
  );
});
