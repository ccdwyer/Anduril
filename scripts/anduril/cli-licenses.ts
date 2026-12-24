import { CliPayloadError } from "./cli-payload.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

const metadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      packages: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          version: Schema.String,
          manifest_path: Schema.String,
          repository: Schema.NullOr(Schema.String),
          source: Schema.NullOr(Schema.String),
          authors: Schema.Array(Schema.String),
          license: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
);

export const stageCliLicenses = Effect.fn("stageCliLicenses")(function* (
  root: string,
  target: string,
  platform: string,
  arch: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const license = yield* fs.readFileString(path.join(root, "LICENSE"));
  yield* fs.writeFileString(path.join(target, "LICENSE"), license);
  const bin = path.dirname(yield* HostProcess.ExecutablePath);
  const nodeDir = (yield* HostProcess.Platform) === "win32" ? bin : path.dirname(bin);
  yield* fs.copyFile(path.join(nodeDir, "LICENSE"), path.join(target, "LICENSE.node"));
  const triple =
    (arch === "arm64" ? "aarch64" : "x86_64") +
    (platform === "mac"
      ? "-apple-darwin"
      : platform === "win"
        ? "-pc-windows-msvc"
        : "-unknown-linux-gnu");
  const crates = yield* metadata(
    yield* spawner.string(
      ChildProcess.make("cargo", [
        "metadata",
        "--format-version",
        "1",
        "--locked",
        "--filter-platform",
        triple,
        "--manifest-path",
        path.join(root, "native/resource-monitor/Cargo.toml"),
      ]),
    ),
  );
  const notices: string[] = [];
  for (const pkg of crates.packages) {
    if (!pkg.source) continue;
    const dir = path.dirname(pkg.manifest_path);
    const files = (yield* fs.readDirectory(dir))
      .filter((name) => /^(license|notice|copying)([.-]|$)/i.test(name))
      .sort();
    notices.push(`${pkg.name} ${pkg.version} (${pkg.license})`);
    for (const file of files) notices.push(yield* fs.readFileString(path.join(dir, file)));
    if (!files.length) {
      // The objc2 crates declare MIT and their authors but omit the workspace license file.
      const authors = pkg.authors.length
        ? pkg.authors
        : crates.packages.find(
            (other) =>
              pkg.repository && other.repository === pkg.repository && other.authors.length,
          )?.authors;
      if (!pkg.license?.split(" OR ").includes("MIT") || !authors?.length)
        return yield* new CliPayloadError({ message: `Missing license for ${pkg.name}` });
      notices.push(
        license.replace(
          /^Copyright .*$/m,
          "Copyright (c) " + authors.map((author) => author.split("<")[0]?.trim()).join(", "),
        ),
      );
    }
  }
  yield* fs.writeFileString(path.join(target, "LICENSE.resource-monitor"), notices.join("\n\n"));
});
