import * as NodeWorkerThreads from "node:worker_threads";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

type Command = { id: number; directory?: string };
type Reply =
  | { id: number; type: "ready" | "closed" }
  | { id: number; type: "error"; missing: boolean }
  | { id: number; type: "event"; event: FileSystem.WatchEvent };

export interface Transport {
  postMessage(command: Command, transfer: []): void;
  on(event: "message", listener: (reply: Reply) => void): void;
  on(event: "error" | "exit", listener: () => void): void;
  terminate(): Promise<number>;
}

// Closing a directory can block macOS in FSEventStreamStop for seconds. Keep that work
// off the server thread and inline the worker so it also runs inside the CLI and desktop archive.
const source = `
const { parentPort: port } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const watches = new Map();
let settled;
port.on("message", ({ id, directory }) => {
  if (directory === undefined) {
    watches.get(id)?.close();
    watches.delete(id);
    clearTimeout(settled);
    settled = setTimeout(() => port.postMessage({ id, type: "closed" }), 100);
    return;
  }
  const fail = error => {
    watches.delete(id);
    port.postMessage({ id, type: "error", missing: error.code === "ENOENT" });
  };
  try {
    const handle = fs.watch(directory, (kind, name) => {
      if (!name) return;
      const emit = _tag => port.postMessage({ id, type: "event", event: { _tag, path: name } });
      if (kind === "change") emit("Update");
      else fs.stat(path.join(directory, name), error => emit(error ? "Remove" : "Create"));
    });
    watches.set(id, handle);
    handle.on("error", fail);
    port.postMessage({ id, type: "ready" });
  } catch (error) { fail(error); }
});
`;

const startWorker = (): Transport =>
  new NodeWorkerThreads.Worker(source, { eval: true, env: {}, execArgv: [] });

export function make(warn: () => void, start = startWorker) {
  const active = new Map<
    number,
    {
      directory: string;
      sent: boolean;
      receive: (reply: Reply) => void;
      refresh: () => void;
      fallback: () => void;
    }
  >();
  let nextId = 0;
  let worker: Transport | undefined;
  let restarted = false;
  let disabled = false;
  let lastClose: number | undefined;

  function recover() {
    lastClose = undefined;
    if (!restarted) {
      restarted = true;
      if (active.size > 0) launch();
      return;
    }
    disabled = true;
    warn();
    for (const entry of active.values()) entry.fallback();
    active.clear();
  }

  function launch() {
    let current: Transport;
    try {
      current = start();
    } catch {
      recover();
      return;
    }
    worker = current;
    const failed = () => {
      if (worker !== current) return;
      worker = undefined;
      recover();
    };
    current.on("error", failed);
    current.on("exit", failed);
    current.on("message", (reply) => {
      if (worker !== current) return;
      if (reply.type === "closed") {
        // Reconfiguring FSEvents can swallow changes on unrelated directories.
        if (reply.id !== lastClose) return;
        lastClose = undefined;
        for (const [id, entry] of active) {
          if (entry.sent) entry.refresh();
          else {
            entry.sent = true;
            current.postMessage({ id, directory: entry.directory }, []);
          }
        }
      } else {
        active.get(reply.id)?.receive(reply);
      }
    });
    for (const [id, entry] of active) {
      entry.sent = true;
      current.postMessage({ id, directory: entry.directory }, []);
    }
  }

  const watch = (
    fs: FileSystem.FileSystem,
    directory: string,
    onReady: () => void,
    refreshPath: string,
  ) =>
    Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError | "fallback" | "resume">(
      (queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const id = ++nextId;
            let ready = false;
            const fallback = () =>
              Queue.failCauseUnsafe(
                queue,
                Cause.fail<"resume" | "fallback">(ready ? "resume" : "fallback"),
              );
            if (disabled) {
              fallback();
              return id;
            }
            const refresh = () => Queue.offerUnsafe(queue, { _tag: "Update", path: refreshPath });
            // Don't queue open/close pairs for pages that leave while a native close is stalled.
            const sent = lastClose === undefined;
            active.set(id, {
              sent,
              directory,
              fallback,
              refresh: () => {
                if (ready) refresh();
              },
              receive(reply) {
                if (reply.type === "ready") {
                  if (ready) refresh();
                  else onReady();
                  ready = true;
                } else if (reply.type === "event") {
                  Queue.offerUnsafe(queue, reply.event);
                } else if (reply.type === "error") {
                  active.delete(id);
                  Queue.failCauseUnsafe(
                    queue,
                    Cause.fail(
                      PlatformError.systemError({
                        _tag: reply.missing ? "NotFound" : "Unknown",
                        module: "FileSystem",
                        method: "watch",
                        pathOrDescriptor: directory,
                      }),
                    ),
                  );
                }
              },
            });
            if (!worker) launch();
            else if (sent) worker.postMessage({ id, directory }, []);
            return id;
          }),
          (id) =>
            Effect.sync(() => {
              const entry = active.get(id);
              active.delete(id);
              if (!entry?.sent || !worker) return;
              lastClose = id;
              worker.postMessage({ id }, []);
            }),
        ),
    ).pipe(
      Stream.catchIf(
        (error) => typeof error === "string",
        (mode) =>
          mode === "fallback"
            ? fs.watch(directory, { onReady })
            : Stream.unwrap(
                Effect.gen(function* () {
                  const registered = yield* Deferred.make<void>();
                  const events = fs.watch(directory, {
                    onReady: () => {
                      Deferred.doneUnsafe(registered, Exit.void);
                    },
                  });
                  return Stream.merge(
                    events,
                    Stream.fromEffect(
                      Deferred.await(registered).pipe(
                        Effect.as({ _tag: "Update" as const, path: refreshPath }),
                      ),
                    ),
                    { haltStrategy: "left" },
                  );
                }),
              ),
      ),
    );

  return {
    watch,
    close() {
      const current = worker;
      worker = undefined;
      active.clear();
      void current?.terminate();
    },
  };
}

export class GitDirectoryWatch extends Context.Reference<ReturnType<typeof make> | undefined>(
  "t3/vcs/GitDirectoryWatch",
  { defaultValue: () => undefined },
) {}

export const layerServer = Layer.effect(
  GitDirectoryWatch,
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "darwin") return undefined;
    const run = Effect.runForkWith(yield* Effect.context<never>());
    return yield* Effect.acquireRelease(
      Effect.sync(() =>
        make(() => run(Effect.logWarning("Git watch worker failed twice, using local watches"))),
      ),
      (pool) => Effect.sync(() => pool.close()),
    );
  }),
);
