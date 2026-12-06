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
    const named = steeringMethods.flatMap((rpc) => {
      const fields = (rpc.payloadSchema as { readonly fields?: Record<string, Schema.Top> }).fields;
      const commandId = fields?.commandId;
      return commandId === undefined ? [] : [{ tag: rpc._tag, commandId }];
    });
    // The methods known today; one added later is checked the same way without being listed.
    expect(named.map(({ tag }) => tag)).toEqual(
      expect.arrayContaining([
        "factory.steering.send",
        "factory.steering.confirm",
        "factory.steering.withdraw",
        "factory.steering.clarify",
        "factory.steering.stop",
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
