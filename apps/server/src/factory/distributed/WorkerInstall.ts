import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpServerResponse } from "effect/http";

// The worker is public source. Only a source checkout ships it; a packaged server answers 404,
// and the Workers drawer then shows the command for a worker with its own checkout instead.
const files = {
  "install.sh": "text/x-shellscript; charset=utf-8",
  "worker.mjs": "text/javascript; charset=utf-8",
  "builder.mjs": "text/javascript; charset=utf-8",
  "codex-review.mjs": "text/javascript; charset=utf-8",
} as const;
const maxFileBytes = 16 * 1024 * 1024;
type WorkerInstallFile = keyof typeof files;
export const isWorkerInstallFile = (name: string): name is WorkerInstallFile =>
  Object.hasOwn(files, name);

const workerInstallDirectory = Effect.gen(function* () {
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(fs) || Option.isNone(path)) return null;
  if (!import.meta.dirname.endsWith("/apps/server/src/factory/distributed")) return null;
  const directory = path.value.resolve(
    import.meta.dirname,
    "../../../../../scripts/factory/distributed",
  );
  const present = yield* fs.value
    .exists(path.value.join(directory, "install.sh"))
    .pipe(Effect.orElseSucceed(() => false));
  return present ? directory : null;
});

export const handleWorkerInstallFile = Effect.fn("WorkerInstall.handleWorkerInstallFile")(
  function* (name: WorkerInstallFile) {
    const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
    const directory = yield* workerInstallDirectory;
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    const path = yield* Effect.serviceOption(Path.Path);
    if (!directory || Option.isNone(fs) || Option.isNone(path))
      return HttpServerResponse.text("Not Found", { status: 404, headers });
    const root = yield* fs.value.realPath(directory).pipe(Effect.orElseSucceed(() => directory));
    const file = path.value.join(root, name);
    const info = yield* fs.value.stat(file).pipe(Effect.orElseSucceed(() => null));
    const real = yield* fs.value.realPath(file).pipe(Effect.orElseSucceed(() => null));
    // Only the checkout's own regular file is served, never a link or a device put in its place.
    const bytes =
      info?.type === "File" && Number(info.size) <= maxFileBytes && real === file
        ? yield* fs.value.readFile(file).pipe(Effect.orElseSucceed(() => null))
        : null;
    if (!bytes) return HttpServerResponse.text("Not Found", { status: 404, headers });
    return HttpServerResponse.uint8Array(bytes, { contentType: files[name], headers });
  },
);
