import * as NodeEvents from "node:events";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { make, type Transport } from "./GitDirectoryWatch.ts";

class Port extends NodeEvents.EventEmitter implements Transport {
  stopped = false;
  readonly commands: Queue.Queue<Parameters<Transport["postMessage"]>[0]>;
  constructor(commands: Port["commands"]) {
    super();
    this.commands = commands;
  }
  postMessage(command: Parameters<Transport["postMessage"]>[0]) {
    Queue.offerUnsafe(this.commands, command);
  }
  async terminate() {
    this.stopped = true;
    return 0;
  }
}

const fixture = Effect.gen(function* () {
  const commands = yield* Queue.unbounded<Parameters<Transport["postMessage"]>[0]>();
  const events = yield* Queue.unbounded<string>();
  const ports: Port[] = [];
  let warnings = 0;
  const pool = make(
    () => warnings++,
    () => {
      const port = new Port(commands);
      ports.push(port);
      return port;
    },
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => pool.close()));
  const fs = FileSystem.makeNoop({
    watch: (_, options) =>
      Stream.never.pipe(Stream.onStart(Effect.sync(() => options?.onReady?.()))),
  });
  const subscribe = (path: string) =>
    Effect.gen(function* () {
      const fiber = yield* pool
        .watch(fs, path, () => Queue.offerUnsafe(events, "ready"), "HEAD")
        .pipe(
          Stream.runForEach((event) => Queue.offer(events, event.path)),
          Effect.forkScoped,
        );
      const { id, directory } = yield* Queue.take(commands);
      assert.equal(directory, path);
      return { id, fiber };
    });
  return { pool, fs, commands, events, ports, subscribe, warnings: () => warnings };
});

it.effect(
  "releases without waiting, ignores stale messages and refreshes survivors once per burst",
  () =>
    Effect.gen(function* () {
      const { pool, ports, commands, events, subscribe, fs } = yield* fixture;
      assert.lengthOf(ports, 0);
      const a = yield* subscribe("a");
      const b = yield* subscribe("b");
      const port = ports[0]!;
      const c = yield* subscribe("c");
      assert.equal(Queue.sizeUnsafe(events), 0);
      port.emit("message", { type: "ready", id: c.id });
      assert.equal(yield* Queue.take(events), "ready");
      for (const sub of [a, b]) {
        yield* Fiber.interrupt(sub.fiber);
        assert.deepEqual(yield* Queue.take(commands), { id: sub.id });
      }
      const transient = yield* pool
        .watch(fs, "transient", () => {}, "HEAD")
        .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
      yield* Fiber.interrupt(transient);
      assert.equal(Queue.sizeUnsafe(commands), 0);
      for (const [type, id] of [
        ["ready", a.id],
        ["closed", a.id],
        ["closed", b.id],
        ["closed", b.id],
      ]) {
        port.emit("message", { type, id });
      }
      port.emit("message", {
        type: "event",
        id: c.id,
        event: { _tag: "Remove", path: "HEAD.lock" },
      });
      assert.deepEqual(yield* Queue.takeN(events, 2), ["HEAD", "HEAD.lock"]);
      assert.equal(Queue.sizeUnsafe(commands), 0);
      pool.close();
      port.emit("exit", 0);
      assert.isTrue(port.stopped);
      assert.lengthOf(ports, 1);
    }),
);

it.effect(
  "isolates a missing path, re-registers survivors once, then warns once and uses local watches",
  () =>
    Effect.gen(function* () {
      const { ports, commands, events, subscribe, warnings } = yield* fixture;
      const { id } = yield* subscribe("keep");
      const bad = yield* subscribe("gone");
      const first = ports[0]!;
      first.emit("message", { type: "error", id: bad.id, missing: true });
      const failure = yield* Fiber.join(bad.fiber).pipe(Effect.flip);
      assert.equal(failure.reason._tag, "NotFound");
      assert.equal(Queue.sizeUnsafe(commands), 0);
      first.emit("message", { type: "ready", id });
      assert.equal(yield* Queue.take(events), "ready");
      first.emit("error", new Error("worker stopped"));
      first.emit("exit", 1);
      assert.deepEqual(yield* Queue.take(commands), { id, directory: "keep" });
      first.emit("message", { type: "ready", id });
      ports[1]!.emit("message", { type: "ready", id });
      assert.equal(yield* Queue.take(events), "HEAD");
      assert.equal(warnings(), 0);
      ports[1]!.emit("exit", 1);
      assert.equal(yield* Queue.take(events), "HEAD");
      assert.equal(warnings(), 1);
      assert.lengthOf(ports, 2);
    }),
);

it.effect("falls back after two startup failures without retrying for later subscriptions", () =>
  Effect.gen(function* () {
    const { fs, events } = yield* fixture;
    let attempts = 0;
    let warnings = 0;
    const pool = make(
      () => warnings++,
      () => {
        attempts++;
        throw new Error("unavailable");
      },
    );
    for (const name of ["a", "b"]) {
      const fiber = yield* pool
        .watch(fs, name, () => Queue.offerUnsafe(events, name), "HEAD")
        .pipe(Stream.runDrain, Effect.forkScoped);
      assert.equal(yield* Queue.take(events), name);
      yield* Fiber.interrupt(fiber);
    }
    assert.equal(attempts, 2);
    assert.equal(warnings, 1);
  }),
);
