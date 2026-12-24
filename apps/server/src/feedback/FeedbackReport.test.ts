import { describe, expect, it } from "@effect/vitest";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as Effect from "effect/Effect";
import type * as Command from "effect/cli/Command";

import { makeCli } from "../binCli.ts";
import { FeedbackToolkit } from "../mcp/toolkits/feedback/tools.ts";
import { FeedbackInput, resolveFeedbackSubject } from "./FeedbackReport.ts";
import * as Schema from "effect/Schema";

const listedPaths = (command: Command.Command.Any, prefix: string): ReadonlyArray<string> => {
  const path = prefix === "" ? command.name : `${prefix} ${command.name}`;
  return [
    path,
    ...command.subcommands.flatMap((group) =>
      group.commands
        .filter((child) => !child.unlisted)
        .flatMap((child) => listedPaths(child, path)),
    ),
  ];
};

describe("resolveFeedbackSubject", () => {
  it("names the installed CLI in both feedback instructions", () => {
    const command = "`" + APP_CLI_NAME + "` command";
    expect(FeedbackToolkit.tools.t3_feedback.description).toContain(command);
    expect(Schema.resolveAnnotations(FeedbackInput.fields.subject)?.description).toContain(command);
  });

  it.effect("keeps every listed CLI command as the subject", () =>
    Effect.gen(function* () {
      const paths = listedPaths(yield* makeCli({ cloudEnabled: true }), "");
      expect(paths).toContain(`${APP_CLI_NAME} thread send`);
      expect(paths.filter((path) => resolveFeedbackSubject(path, []) !== path)).toEqual([]);
    }),
  );

  it("resolves an unlisted T3 tool under single- or double-underscore prefixes", () => {
    const tools = ["t3_feedback", "tool_search", "tool_call"];
    for (const [name, subject] of [
      ["mcp_t3-code_tool_search", "tool_search"],
      ["t3-code_t3_feedback", "t3_feedback"],
      ["t3-code-direct.tool_call", "tool_call"],
      ["mcp_t3-code_not_a_tool", "general"],
      ["t3-code-thread_1_not_a_tool", "general"],
    ] as const) {
      expect(resolveFeedbackSubject(name, tools), name).toBe(subject);
    }
  });
});
