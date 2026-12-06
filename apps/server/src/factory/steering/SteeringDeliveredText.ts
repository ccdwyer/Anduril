import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Fable, 2026-12-06 17:50 UTC: every delivered steer starts with one fixed header line naming its
 * command, for every harness. The agent cites that id (Q4's Applied), and the Claude observer
 * ties a delivery to it (Q8). Only the steering delivery path may write it.
 */
const PREFIX = "[Factory correction ";

/** What is bound at delivery: never a revision number that could still change. */
export type HeaderBinding =
  | { readonly kind: "material"; readonly revision: number }
  | { readonly kind: "immaterial" }
  | { readonly kind: "pending" };

/** Safe ids stay readable for the agent to cite; any other is URI-encoded, so it parses back. */
const SAFE_ID = /^[\w:.#-]+$/;
const tokenOf = (commandId: string) =>
  SAFE_ID.test(commandId) ? commandId : encodeURIComponent(commandId);

const steerHeader = (commandId: string, binding: HeaderBinding): string =>
  `${PREFIX}${tokenOf(commandId)}${
    binding.kind === "material"
      ? ` · intent revision ${binding.revision}`
      : binding.kind === "pending"
        ? " · revision pending"
        : ""
  }]`;

/** The header, then the person's text unchanged. */
export const deliveredSteerText = (
  commandId: string,
  binding: HeaderBinding,
  content: string,
): string => `${steerHeader(commandId, binding)}\n${content}`;

/** Characters that render as nothing, so they could hide a header from a plain check. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;
/** Cyrillic and Greek letters that read as the Latin ones in "factory correction". */
const LOOKALIKES: Record<string, string> = {
  "\u0430": "a",
  "\u0441": "c",
  "\u0435": "e",
  "\u0456": "i",
  "\u043E": "o",
  "\u0443": "y",
  "\u03BF": "o",
  "\u03B9": "i",
};
const LOOKALIKE = /[\u0430\u0441\u0435\u0456\u043E\u0443\u03BF\u03B9]/g;
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
const HEADER_LIKE = /^\s*\[\s*factory\s*correction/;

/** Loose on purpose: any line that could pass for a header to the agent reading it. */
export const isHeaderLike = (text: string): boolean =>
  text
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .toLowerCase()
    .replace(LOOKALIKE, (letter) => LOOKALIKES[letter] ?? letter)
    .split(LINE_BREAK)
    .some((line) => HEADER_LIKE.test(line));

/** Any string in a command that could pass for a header; ids never do. */
export const carriesHeader = (value: unknown, depth = 0): boolean => {
  if (typeof value === "string") return isHeaderLike(value);
  if (depth > 6 || value === null || typeof value !== "object") return false;
  const children: ReadonlyArray<unknown> = Array.isArray(value) ? value : Object.values(value);
  return children.some((child) => carriesHeader(child, depth + 1));
};

/** Refused on every thread of a factory request, from a client, an agent or an answer. */
export const HEADER_REFUSED =
  "Messages may not contain a line that reads as a factory correction header; only the factory delivers corrections.";

/** The command's bound revision, or its immaterial verdict, as steering records it now. */
export const makeHeaderBindingOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("SteeringDeliveredText.headerBindingOf")(function* (commandId: string) {
    const [revision] = yield* sql<{ readonly intent_revision: number }>`
      SELECT intent_revision FROM factory_steering_revisions WHERE command_id = ${commandId}
    `;
    if (revision !== undefined) {
      return { kind: "material", revision: revision.intent_revision } satisfies HeaderBinding;
    }
    const [latest] = yield* sql<{ readonly classification: string }>`
      SELECT classification FROM factory_steering_classifications
      WHERE command_id = ${commandId} ORDER BY attempt DESC LIMIT 1
    `;
    const held = yield* sql`
      SELECT 1 AS held FROM factory_steering_holds
      WHERE command_id = ${commandId} AND state = 'held' LIMIT 1
    `;
    return (
      latest?.classification === "immaterial" && held.length === 0
        ? { kind: "immaterial" }
        : { kind: "pending" }
    ) satisfies HeaderBinding;
  });
});
