import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { readRegularFile } from "./RegularFile.ts";
import { workerInstallFiles as files } from "./WorkerInstallFiles.ts";

declare const __ANDURIL_WORKER_FILES__: Record<WorkerInstallFile, string>;
const packaged =
  typeof __ANDURIL_WORKER_FILES__ === "undefined" ? undefined : __ANDURIL_WORKER_FILES__;
type WorkerInstallFile = keyof typeof files;
export const isWorkerInstallFile = (name: string): name is WorkerInstallFile =>
  Object.hasOwn(files, name);

const workerInstallDirectory = Effect.gen(function* () {
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(fs) || Option.isNone(path)) return null;
  if (!import.meta.dirname.endsWith("/apps/server/src/factory/distributed")) return null;
  return path.value.resolve(import.meta.dirname, "../../../../../scripts/factory/distributed");
});

export const handleWorkerInstallFile = Effect.fn("WorkerInstall.handleWorkerInstallFile")(
  function* (name: WorkerInstallFile, from?: string) {
    const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
    if (!from && packaged) {
      return HttpServerResponse.text(packaged[name], { contentType: files[name], headers });
    }
    const directory = from ?? (yield* workerInstallDirectory);
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    const path = yield* Effect.serviceOption(Path.Path);
    if (!directory || Option.isNone(fs) || Option.isNone(path))
      return HttpServerResponse.text("Not Found", { status: 404, headers });
    const root = yield* fs.value.realPath(directory).pipe(Effect.orElseSucceed(() => directory));
    const filename = Object.keys(files).find((key) => key === name);
    if (!filename) return HttpServerResponse.text("Not Found", { status: 404, headers });
    const file = path.value.join(root, filename);
    const real = yield* fs.value.realPath(file).pipe(Effect.orElseSucceed(() => null));
    // Only the checkout's own regular file is served, never a link, FIFO or device in its place.
    const bytes = real === file ? yield* Effect.promise(() => readRegularFile(file)) : null;
    if (!bytes) return HttpServerResponse.text("Not Found", { status: 404, headers });
    return HttpServerResponse.uint8Array(bytes, { contentType: files[name], headers });
  },
);

export const workerInstallOptions = Effect.gen(function* () {
  if (packaged) return { workerInstallerAvailable: true };
  const directory = yield* workerInstallDirectory;
  if (!directory) return { workerInstallerAvailable: false };
  // Older clients infer support from the local script. Only advertise a complete installation.
  for (const name of Object.keys(files)) {
    if (
      !isWorkerInstallFile(name) ||
      (yield* handleWorkerInstallFile(name, directory)).status !== 200
    )
      return { workerInstallerAvailable: false };
  }
  return { localWorkerScript: directory + "/worker.mjs", workerInstallerAvailable: true };
});
