import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, it } from "@effect/vitest";

// Exclude apps/mobile-nitro: this upstream client changes daily and is not shipped here. Revisit before shipping it.
const roots = ["apps/web/src", "apps/mobile/src", "packages/client-runtime/src", "apps/docs"];
const attribution = new Map([
  ["apps/web/src/components/thanks/ThanksT3CodePage.tsx", "https://github.com/pingdotgg/t3code"],
]);
const upstream =
  /apps\.apple\.com\/[^\s"']*id6787819824|play\.google\.com\/[^\s"']*com\.t3tools\.t3code|t3\.codes\/download|github\.com\/pingdotgg\/t3code|\bt3(?:@| (?:auth|pair|connect|update|install|triage|browser|serve|up|doctor)\b)|\bnpx t3\b/;

it.effect("keeps upstream downloads and CLI commands out of client instructions", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hits: string[] = [];
    for (const root of roots) {
      const dir = path.resolve(import.meta.dirname, "..", root);
      const files =
        root === "apps/docs"
          ? ["blume.config.ts"]
          : yield* fs.readDirectory(dir, { recursive: true });
      for (const file of files) {
        if (!/\.tsx?$/.test(file) || /\.(?:test|spec|stories)\./.test(file)) continue;
        const name = root + "/" + file.replaceAll("\\", "/");
        const source = yield* fs.readFileString(path.join(dir, file));
        source.split("\n").forEach((line, index) => {
          if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return;
          if (upstream.test(line.replace(attribution.get(name) ?? "", "")))
            hits.push(name + ":" + (index + 1));
        });
      }
    }
    expect(hits).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
