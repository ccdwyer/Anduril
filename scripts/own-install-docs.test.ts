import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// Upstream credit, legal references, and the remote used to follow upstream development.
const allowed = new Map([
  [
    "README.md",
    [
      "fork of [T3 Code](https://github.com/pingdotgg/t3code)",
      "Upstream source: [github.com/pingdotgg/t3code](https://github.com/pingdotgg/t3code)",
      "official `t3.codes` sites",
    ],
  ],
  [
    "docs/user/faq.md",
    [
      "https://github.com/pingdotgg/t3code/blob/main/LICENSE",
      "https://github.com/pingdotgg/t3code/blob/main/TRADEMARK.md",
    ],
  ],
  [
    "docs/user/custom-frontends.md",
    [
      "https://github.com/pingdotgg/t3code.git` as the `upstream` remote",
      "https://t3.codes/terms-of-service#liability",
    ],
  ],
]);
const upstreamLink =
  /\bt3\.codes\b|github\.com\/pingdotgg\/t3code\b|id6787819824|play\.google\.com\/[^\s]*com\.t3tools\.t3code|t3code:\/\/(?:pair|new)\b/i;
const upstreamCommand =
  /\b(?:npx|bunx|(?:npm|pnpm|bun|yarn) (?:dlx|exec|x|add|i|install))(?: --?[\w=-]+)* t3\b|\bt3@|\b(?:brew|winget|scoop|yay|nix)\b[^\n`]*\bt3-?code\b|\bT3Tools\.T3Code\b|\bT3-Code-[^\s`]*\.(?:deb|AppImage)\b|(?:^|`)t3 (?:<command> --help|serve|up|auth|install|pair|connect|update|triage|browser|mcp|thread)\b/;

it.effect("keeps install commands and user links on Anduril", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(import.meta.dirname, "..");
    const pages = yield* fs.readDirectory(path.join(root, "docs/user"), { recursive: true });
    const hits: string[] = [];
    for (const file of [
      "README.md",
      ".env.example",
      ...pages.map((page) => "docs/user/" + page.replaceAll("\\", "/")),
    ]) {
      if (file !== ".env.example" && !/\.(?:md|svg)$/.test(file)) continue;
      const source = yield* fs.readFileString(path.join(root, file));
      source.split("\n").forEach((line, i) => {
        const text = (allowed.get(file) ?? []).reduce(
          (rest, exception) => rest.replace(exception, " "),
          line,
        );
        const activeSetting = file === ".env.example" && !/^\s*(?:#|$)/.test(line);
        if (activeSetting || upstreamLink.test(text) || upstreamCommand.test(text))
          hits.push(`${file}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
