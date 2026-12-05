// A-3 probe: two code steps. Every pass through the body and every step attempt appends
// one line to payload.log, so the log shows what replays and what repeats after a kill.
import * as NodeFS from "node:fs";

const { workflow, step } = T3;
const VERSION = 1;

const mark = (log: string, what: string) =>
  Effect.sync(() =>
    NodeFS.appendFileSync(
      log,
      `${new Date().toISOString()} pid=${process.pid} v${VERSION} ${what}\n`,
    ),
  );

export default workflow(
  "two",
  { version: VERSION, payload: Schema.Struct({ log: Schema.String, sleepSeconds: Schema.Number }) },
  Effect.fn(function* (payload) {
    yield* mark(payload.log, "body");
    const a = yield* step(
      "a",
      { returns: Schema.String },
      mark(payload.log, "a run").pipe(Effect.as("A")),
    );
    const b = yield* step(
      "b",
      { returns: Schema.String },
      Effect.gen(function* () {
        yield* mark(payload.log, "b start");
        yield* Effect.sleep(`${payload.sleepSeconds} seconds`);
        yield* mark(payload.log, "b end");
        return "B";
      }),
    );
    yield* mark(payload.log, "body end");
    return { a, b };
  }),
);
