import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { WsRpcGroup } from "./rpc.ts";

const steeringMethods = [...WsRpcGroup.requests.values()].filter((rpc) =>
  rpc._tag.startsWith("factory.steering."),
);

const malformed = [
  "command one",
  "command]",
  "command\nnext",
  "x".repeat(129),
  "commandé",
  "命令",
  "",
  " command",
  "command\n",
  "\u3000command",
  ` ${"x".repeat(128)}`,
];
const wellFormed = ["8f14e45f-ceea-467d-a9f0-2c3b5e1d7a90", "command:x", "x".repeat(128)];

describe("steering command ids (Fable 19:55)", () => {
  it("every steering method that takes a command id refuses one outside the pattern", () => {
    // Every field that names a command: `commandId`, `resendOf` on Send again, and the Stop a
    // Send or releaseStop lifts.
    const named = steeringMethods.flatMap((rpc) => {
      const fields = (rpc.payloadSchema as { readonly fields?: Record<string, Schema.Top> }).fields;
      return Object.entries(fields ?? {}).flatMap(([name, schema]) =>
        /command|resend|releasesStop/i.test(name)
          ? [{ tag: `${rpc._tag}.${name}`, commandId: schema }]
          : [],
      );
    });
    // The methods known today; one added later is checked the same way without being listed.
    expect(named.map(({ tag }) => tag)).toEqual(
      expect.arrayContaining([
        "factory.steering.send.commandId",
        "factory.steering.send.resendOf",
        "factory.steering.confirm.commandId",
        "factory.steering.withdraw.commandId",
        "factory.steering.clarify.commandId",
        "factory.steering.stop.commandId",
        "factory.steering.escalate.commandId",
        "factory.steering.send.releasesStop",
        "factory.steering.releaseStop.stopCommandId",
      ]),
    );
    for (const { tag, commandId } of named) {
      const decode = Schema.decodeUnknownExit(commandId as Schema.Codec<unknown, unknown>);
      for (const id of malformed) {
        expect(Exit.isFailure(decode(id)), `${tag} took ${JSON.stringify(id)}`).toBe(true);
      }
      for (const id of wellFormed) {
        expect(Exit.isSuccess(decode(id)), `${tag} refused ${id}`).toBe(true);
      }
    }
  });
});
