import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, it } from "@effect/vitest";

// Exclude apps/mobile-nitro: this upstream client changes daily and is not shipped here. Revisit before shipping it.
const clientRoots = ["apps/web/src", "apps/mobile/src", "packages/client-runtime/src", "apps/docs"];
const otherRoots = ["apps/server", "packages", "scripts"];
const sources = [
  "**/*.{ts,tsx,js,jsx,cts,ctsx,mts,mtsx,cjs,cjsx,mjs,mjsx,sh,ps1}",
  "!**/{node_modules,dist,coverage,.turbo}/**",
  "!**/*.{test,spec,stories}.*",
];
const attribution = new Map([
  ["apps/web/src/components/thanks/ThanksT3CodePage.tsx", "https://github.com/pingdotgg/t3code"],
]);
const upstreamLink =
  /apps\.apple\.com\/[^\s"']*id6787819824|play\.google\.com\/[^\s"']*com\.t3tools\.t3code|t3\.codes\/download|github\.com\/pingdotgg\/t3code/;
const upstreamPackage =
  /\bt3@|\b(?:npx|bunx|(?:npm|pnpm|bun|yarn)\s+(?:global\s+)?(?:dlx|exec|x|add|i|install))(?:\s+--?[\w=-]+)*\s+["']?t3(?=$|[^\w.-])/;
const upstreamCommand =
  /\bt3 (?:auth|pair|connect|update|install|triage|browser|serve|start|up|doctor)\b/;

function isLegacyLabel(name: string, line: string) {
  // These are reporting subjects and a stored pairing label, not instructions.
  return (
    (name === "apps/server/src/feedback/FeedbackReport.ts" && /^\s*"t3 [\w -]+",$/.test(line)) ||
    (name === "apps/server/src/cli/pair.ts" &&
      line.trim() === 'label: Option.getOrElse(input.label, () => "t3 pair"),')
  );
}

it.effect("keeps upstream downloads and CLI commands out of user instructions", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hits: string[] = [];
    for (const root of [...clientRoots, ...otherRoots]) {
      const client = clientRoots.includes(root);
      const dir = path.resolve(import.meta.dirname, "..", root);
      const files =
        root === "apps/docs"
          ? ["blume.config.ts"]
          : yield* fs.glob(root === "packages" ? [...sources, "!client-runtime/**"] : sources, {
              root: dir,
            });
      yield* Effect.forEach(
        files,
        (file) =>
          Effect.gen(function* () {
            const name = root + "/" + file.replaceAll("\\", "/");
            const source = yield* fs.readFileString(path.join(dir, file));
            source.split("\n").forEach((line, index) => {
              if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return;
              if (
                (client && upstreamLink.test(line.replace(attribution.get(name) ?? "", ""))) ||
                upstreamPackage.test(line) ||
                (upstreamCommand.test(line) && !isLegacyLabel(name, line))
              ) {
                hits.push(name + ":" + (index + 1));
              }
            });
          }),
        { concurrency: 8, discard: true },
      );
    }
    expect(hits.sort()).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
