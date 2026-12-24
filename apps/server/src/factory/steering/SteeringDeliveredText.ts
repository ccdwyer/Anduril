import { CommandId } from "@t3tools/contracts/baseSchemas";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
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

export const steerHeader = (commandId: string, binding: HeaderBinding): string =>
  `${PREFIX}${tokenOf(commandId)}${
    binding.kind === "material"
      ? ` · intent revision ${binding.revision}`
      : binding.kind === "pending"
        ? " · revision pending"
        : ""
  }]`;

/**
 * Fable Q4, 20:45 UTC: one fixed factory line after the person's words asks the agent to cite the
 * command (and a bound revision) before acting on it. The receipt and composer never show it.
 */
const citationLine = (token: string, revision: number | null): string =>
  `When you act on this correction, first say "Acting on ${token}${
    revision === null ? "" : ` at intent revision ${revision}`
  }".`;

/** The header, the person's text unchanged, then the citation line. */
export const deliveredSteerText = (
  commandId: string,
  binding: HeaderBinding,
  content: string,
): string =>
  `${steerHeader(commandId, binding)}\n${content}\n\n${citationLine(
    tokenOf(commandId),
    binding.kind === "material" ? binding.revision : null,
  )}`;

/**
 * B1-14 (Fable 15:39 UTC, section 4): one fixed line, then the hand-offs as delivered. The
 * conversation so far is the pending work, so nothing else is restated. The line comes first so
 * the prompt never opens as a steer, which the Claude observer would hold to an open turn.
 */
export const continuationText = (deliveries: ReadonlyArray<string>): string =>
  `Your last turn ended before you read ${
    deliveries.length === 1 ? "this correction" : "these corrections"
  }. Carry on with the work in progress in this conversation, with ${
    deliveries.length === 1 ? "it" : "them"
  } applied.\n\n${deliveries.join("\n\n")}`;

/**
 * Q4 slice 4b (Fable 20:45 UTC): a revision bound after delivery reaches the agent by one
 * follow-up into the same turn: the header naming the revision, this fixed line, and the citation
 * line. Its hand-off id keeps the command's, so receipts map back (`<commandId>#r<revision>`).
 */
export const revisionFollowUpBody = (revision: number): string =>
  `The correction above is now bound to intent revision ${revision}.`;

export const revisionFollowUpText = (commandId: string, revision: number): string =>
  deliveredSteerText(commandId, { kind: "material", revision }, revisionFollowUpBody(revision));

export const revisionFollowUpId = (commandId: string, revision: number): string =>
  `${commandId}#r${revision}`;

/** The revision a follow-up's hand-off id names, or null for any other hand-off. */
export const followUpRevisionOf = (commandId: string, deliveryId: string): number | null => {
  const match = /^#r([1-9][0-9]*)$/.exec(deliveryId.slice(commandId.length));
  return deliveryId.startsWith(commandId) && match !== null ? Number(match[1]) : null;
};

/**
 * The header only where the factory writes it: the whole first line of a text block, after at
 * most the adapter's effort line. App context comes in blocks of its own (Fable, 19:32 UTC).
 */
const BLOCK_HEADER =
  /^(Ultrathink:\n)?(\[Factory correction ([^\s\]]+)(?: · (?:intent revision \d+|revision pending))?\])(?:\n|$)/;

/** A text block that opens as a delivered steer: its command, its header, and its text. */
export const deliveredSteerOf = (
  block: string,
): {
  readonly commandId: CommandId;
  readonly header: string;
  /** The block without the adapter's effort line. */
  readonly text: string;
} | null => {
  const match = BLOCK_HEADER.exec(block);
  if (match === null) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[3] ?? "");
  } catch {
    // Not one the factory wrote: it encodes every id it cannot write as is.
    return null;
  }
  return id.length === 0
    ? null
    : {
        commandId: CommandId.make(id),
        header: match[2] ?? "",
        text: block.slice(match[1]?.length ?? 0),
      };
};

/**
 * Fable Q4, 20:45 UTC: an agent's own message cites a command when it names the command's id as a
 * whole token, the one its header shows; for a material command, the same message also names the
 * intent revision. Returns null when the message does not name the command.
 */
export const citationOf = (
  text: string,
  commandId: string,
): { readonly revisions: ReadonlyArray<number> } | null => {
  const token = tokenOf(commandId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A whole id: not inside a longer one, though a sentence may end after it.
  if (!new RegExp(`(?<![\\w:.#%-])${token}(?![\\w:#%-]|\\.[\\w:#%-])`).test(text)) return null;
  return {
    revisions: [...text.matchAll(/intent revision (\d+)(?!\w|\.\d)/g)].map((match) =>
      Number(match[1]),
    ),
  };
};

/** The id token and any bound revision a header carries. */
const HEADER_PARTS = /^\[Factory correction ([^\s\]]+)(?: · intent revision (\d+))?/;

/**
 * What Claude is handed for a steer delivered with this header and the person's words: the turn
 * path expands references and citations as for any server message (ProviderTurnControlService),
 * and the adapter trims the text before its effort line.
 */
export const providerSteerText = (header: string, content: string): string => {
  const [, token = "", revision] = HEADER_PARTS.exec(header) ?? [];
  const line = citationLine(token, revision === undefined ? null : Number(revision));
  return projectComposerContextForProvider({
    text: `${header}\n${content}\n\n${line}`,
    records: [],
  }).trim();
};

/** Marks and characters that render as nothing, so they could hide a header from a plain check. */
const INVISIBLE = /[\p{M}\p{Default_Ignorable_Code_Point}]/gu;
/** Letters from other scripts that read as the Latin ones in "factory correction", lower case. */
const LOOKALIKES = new Map<string, string>(
  (
    [
      ["a", [0x0430, 0x0251, 0x03b1]],
      ["c", [0x0441, 0x03f2, 0x1d04]],
      ["e", [0x0435, 0x04bd, 0x212e]],
      ["f", [0x0493, 0xa799]],
      ["i", [0x0456, 0x0131, 0x0269, 0x03b9, 0x04cf]],
      ["n", [0x0578, 0x057c, 0x043f]],
      ["o", [0x043e, 0x03bf, 0x0585, 0x03c3, 0x1d0f]],
      ["r", [0x0433, 0x1d26, 0xab47, 0x2c85]],
      ["t", [0x0442, 0x03c4]],
      ["y", [0x0443, 0x04af, 0x03b3, 0x028f, 0x10e7, 0x03c5]],
    ] as const
  ).flatMap(([latin, codes]) => codes.map((code) => [String.fromCodePoint(code), latin] as const)),
);
const NON_ASCII = /[^\x00-\x7F]/gu;
const LINE_BREAK = /\r\n|[\n\r\v\f\x85\u2028\u2029]/;
/**
 * An opening bracket, after any bullet, quote or emphasis, then "factory correction" as a word.
 * One greedy run, then a separate check, so a long line of punctuation costs linear time.
 */
const LEAD = /^[\s\p{P}\p{S}]*/u;
const OPENING = /[\p{Ps}<]/u;
const WORDS = /^factory\s*correction/;
const WORD_CHAR = /\w/;
/** A real header is far shorter; the match must end within this much of its line (Fable). */
const LINE_PREFIX = 512;
/** Raw text read per line, so normalization's cost is bounded per line, not per message. */
const RAW_PREFIX = 4 * LINE_PREFIX;

const headerLikeLine = (raw: string): boolean => {
  const line = raw
    .slice(0, RAW_PREFIX)
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(INVISIBLE, "")
    .replace(NON_ASCII, (letter) => LOOKALIKES.get(letter) ?? letter);
  const lead = LEAD.exec(line.slice(0, LINE_PREFIX))?.[0] ?? "";
  if (!OPENING.test(lead)) return false;
  const words = WORDS.exec(line.slice(lead.length, LINE_PREFIX))?.[0];
  if (words === undefined) return false;
  // The word ends where the line's next character says, even past the prefix.
  const after = line[lead.length + words.length];
  return after === undefined || !WORD_CHAR.test(after);
};

/**
 * Loose on purpose: any line that could pass for a header to the agent reading it. Marks and
 * invisible characters go first, in linear time, so no line holds a run that is slow to normalize.
 */
export const isHeaderLike = (text: string): boolean =>
  text.replace(INVISIBLE, "").split(LINE_BREAK).some(headerLikeLine);

/** Any string in a command, key or value, at any depth, that could pass for a header. */
export const carriesHeader = (value: unknown): boolean => {
  const seen = new Set<object>();
  const pending: Array<unknown> = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === "string") {
      if (isHeaderLike(next)) return true;
    } else if (typeof next === "object" && next !== null && !seen.has(next)) {
      seen.add(next);
      // One at a time: spreading a wide array overflows the argument limit.
      if (Array.isArray(next)) for (const child of next) pending.push(child);
      else
        for (const [key, child] of Object.entries(next)) {
          if (isHeaderLike(key)) return true;
          pending.push(child);
        }
    }
  }
  return false;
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
