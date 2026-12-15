// A-3 probe: two code steps. Every pass through the body and every step attempt appends
// one line to payload.log, so the log shows what replays and what repeats after a kill.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- workflow globals offer no FileSystem service, and the probe must write outside any step
import * as NodeFS from "node:fs";

import type * as WorkflowApi from "../../../../../../apps/server/src/workflows/api.ts";

declare const T3: typeof WorkflowApi;
declare const Effect: typeof WorkflowApi.Effect;
declare const Schema: typeof WorkflowApi.Schema;

const { workflow, step } = T3;
const VERSION = 1;

const mark = (log: string, what: string) =>
  Effect.sync(() =>
    NodeFS.appendFileSync(
      log,
      // oxlint-disable-next-line effecttsgo/global-date-in-effect -- workflow globals offer no DateTime; the probe log needs wall-clock stamps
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
