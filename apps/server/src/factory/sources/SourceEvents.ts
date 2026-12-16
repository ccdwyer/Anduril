// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 content digests for durable source event keys.
import * as NodeCrypto from "node:crypto";

import { redactIdentifier } from "../intake/redaction/PayloadRedactor.ts";

/**
 * Normalizes signed GitHub Issues and Slack Events API deliveries into one source event shape.
 * Callers pass bytes that already passed signature verification. Identity is read only from the
 * signed body, never from unsigned transport headers, so a replay keys to the same event.
 */
export type SourceKind = "github_issues" | "slack";

export const GITHUB_ISSUES_PLUGIN_NAME = "factory.intake.github_issues";
export const SLACK_PLUGIN_NAME = "factory.intake.slack";

export const sourceKindForPlugin = (pluginName: string): SourceKind | undefined => {
  if (pluginName === GITHUB_ISSUES_PLUGIN_NAME) return "github_issues";
  if (pluginName === SLACK_PLUGIN_NAME) return "slack";
  return undefined;
};

export type SourceEventKind = "opened" | "edited" | "labeled" | "comment" | "closed" | "reopened";

export interface SourceSender {
  readonly provider: "github" | "slack";
  /** Stable account id (GitHub numeric id, Slack `team:user`). Handles can be renamed. */
  readonly externalId: string;
  readonly handle: string | null;
}

export interface SourceSnapshot {
  readonly title: string | null;
  readonly body: string;
  readonly state: "open" | "closed";
  /** The issue carries the project's bug label, so its fix must prove itself on base and head. */
  readonly bug?: true;
}

export interface SourceEvent {
  readonly source: SourceKind;
  readonly eventKey: string;
  readonly threadKey: string;
  readonly kind: SourceEventKind;
  readonly sender: SourceSender;
  readonly sourceUrl: string | null;
  /** Ordering stamp from the source itself, used to refuse stale out-of-order deliveries. */
  readonly sourceOrderMs: number;
  /** Whether this event may open a request for a thread the factory does not track yet. */
  readonly opensThread: boolean;
  readonly snapshot: SourceSnapshot;
}

/** What a project's plugin binding allows. Anything outside it is ignored, not recorded. */
export interface SourceBindingConfig {
  readonly githubBotLogins: ReadonlyArray<string>;
  readonly slackBotUserIds: ReadonlyArray<string>;
  /** `owner/name`, compared case-insensitively. */
  readonly githubRepositories: ReadonlyArray<string>;
  /** Only open issues carrying this label open a request. Unset means no issue opens one. */
  readonly githubOpenLabel: string | undefined;
  /** Issues carrying this label are bug tickets. Defaults to `bug`; `false` turns it off. */
  readonly githubBugLabel: string | undefined;
  readonly slackTeamId: string | undefined;
  readonly slackChannels: ReadonlyArray<string>;
}

const stringList = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value)
    ? value.flatMap((item) => (typeof item === "string" && item.trim() ? [item.trim()] : []))
    : [];
const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export const parseSourceBindingConfig = (
  config: Readonly<Record<string, unknown>>,
): SourceBindingConfig => ({
  githubBotLogins: stringList(config.githubBotLogins),
  slackBotUserIds: stringList(config.slackBotUserIds),
  githubRepositories: stringList(config.githubRepositories),
  githubOpenLabel: optionalString(config.githubOpenLabel),
  githubBugLabel:
    config.githubBugLabel === false ? undefined : (optionalString(config.githubBugLabel) ?? "bug"),
  slackTeamId: optionalString(config.slackTeamId),
  slackChannels: stringList(config.slackChannels),
});

const MAX_SNAPSHOT_TEXT = 64 * 1024;
// Same scrubber as incident intake: no emails, IPs or credentials are kept.
const scrub = (value: string): string =>
  value.trim() ? redactIdentifier(value, MAX_SNAPSHOT_TEXT).text : "";

export type IgnoredReason =
  | "out_of_scope"
  | "own_or_bot_sender"
  | "not_addressed_to_factory"
  | "covered_by_mention"
  | "unsupported_event";

export type NormalizedDelivery =
  | { readonly _tag: "Event"; readonly event: SourceEvent }
  | { readonly _tag: "Ignored"; readonly reason: IgnoredReason }
  | { readonly _tag: "UrlVerification"; readonly challenge: string }
  | { readonly _tag: "Refused"; readonly message: string };

type Json = Readonly<Record<string, unknown>>;

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;
const id = (value: unknown): string | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? String(value) : text(value);

const digest = (...parts: ReadonlyArray<string>): string =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

const refused = (message: string): NormalizedDelivery => ({ _tag: "Refused", message });
const ignored = (reason: IgnoredReason): NormalizedDelivery => ({ _tag: "Ignored", reason });

const GITHUB_ISSUE_ACTIONS: Readonly<Record<string, SourceEventKind>> = {
  opened: "opened",
  edited: "edited",
  labeled: "labeled",
  unlabeled: "labeled",
  closed: "closed",
  reopened: "reopened",
};

const normalizeGitHub = (payload: Json, own: SourceBindingConfig): NormalizedDelivery => {
  const action = text(payload.action);
  const issue = record(payload.issue);
  const repository = record(payload.repository);
  const sender = record(payload.sender);
  const comment = record(payload.comment);
  const issueId = id(issue?.id);
  const number = id(issue?.number);
  const repoId = id(repository?.id);
  const senderId = id(sender?.id);
  if (!action || !issue || !issueId || !number || !repoId || !sender || !senderId)
    return refused("The GitHub delivery is missing its issue, repository or sender.");
  const repoName = text(repository?.full_name)?.toLowerCase();
  if (!repoName || !own.githubRepositories.some((name) => name.toLowerCase() === repoName))
    return ignored("out_of_scope");
  const login = text(sender.login) ?? null;
  if (sender.type === "Bot" || (login !== null && own.githubBotLogins.includes(login)))
    return ignored("own_or_bot_sender");
  const threadKey = `github:${repoId}:${number}`;
  const rawTitle = text(issue.title) ?? null;
  const title = rawTitle === null ? null : scrub(rawTitle);
  const state = issue.state === "closed" ? "closed" : "open";
  const labels = Array.isArray(issue.labels)
    ? issue.labels.flatMap((label) => {
        const name = text(record(label)?.name);
        return name ? [name] : [];
      })
    : [];

  if (comment) {
    if (action !== "created" && action !== "edited") return ignored("unsupported_event");
    const commentId = id(comment.id);
    const updatedAt = Date.parse(String(comment.updated_at ?? comment.created_at ?? ""));
    if (!commentId || !Number.isFinite(updatedAt))
      return refused("The GitHub comment is missing its id or timestamp.");
    const rawBody = typeof comment.body === "string" ? comment.body : "";
    return {
      _tag: "Event",
      event: {
        source: "github_issues",
        eventKey: `github:comment:${commentId}:${action}:${updatedAt}:${digest(rawBody)}`,
        threadKey,
        kind: "comment",
        sender: { provider: "github", externalId: senderId, handle: login },
        sourceUrl: text(comment.html_url) ?? text(issue.html_url) ?? null,
        sourceOrderMs: updatedAt,
        opensThread: false,
        snapshot: { title, body: scrub(rawBody), state },
      },
    };
  }

  const kind = GITHUB_ISSUE_ACTIONS[action];
  if (!kind) return ignored("unsupported_event");
  const updatedAt = Date.parse(String(issue.updated_at ?? ""));
  if (!Number.isFinite(updatedAt)) return refused("The GitHub issue is missing its update time.");
  const rawBody = typeof issue.body === "string" ? issue.body : "";
  return {
    _tag: "Event",
    event: {
      source: "github_issues",
      // GitHub stamps to the second; the content digest separates two edits in the same second.
      eventKey: `github:issue:${issueId}:${action}:${updatedAt}:${digest(rawTitle ?? "", rawBody, state, ...labels)}`,
      threadKey,
      kind,
      sender: { provider: "github", externalId: senderId, handle: login },
      sourceUrl: text(issue.html_url) ?? null,
      sourceOrderMs: updatedAt,
      opensThread:
        kind !== "closed" &&
        state === "open" &&
        own.githubOpenLabel !== undefined &&
        labels.includes(own.githubOpenLabel),
      snapshot: {
        title,
        body: scrub(rawBody),
        state,
        ...(own.githubBugLabel !== undefined && labels.includes(own.githubBugLabel)
          ? { bug: true as const }
          : {}),
      },
    },
  };
};

const slackTsMs = (ts: string | undefined): number | undefined => {
  if (!ts || !/^\d+(\.\d+)?$/.test(ts)) return undefined;
  return Math.round(Number(ts) * 1000);
};

const normalizeSlack = (payload: Json, own: SourceBindingConfig): NormalizedDelivery => {
  if (payload.type === "url_verification") {
    const challenge = text(payload.challenge);
    return challenge
      ? { _tag: "UrlVerification", challenge }
      : refused("Slack URL check had no challenge.");
  }
  if (payload.type !== "event_callback") return ignored("unsupported_event");
  const teamId = text(payload.team_id);
  const eventId = text(payload.event_id);
  const event = record(payload.event);
  if (!teamId || !eventId || !event)
    return refused("The Slack delivery is missing its team, id or event.");
  if (teamId !== own.slackTeamId) return ignored("out_of_scope");
  const user = text(event.user);
  if (
    event.bot_id !== undefined ||
    event.subtype === "bot_message" ||
    (user !== undefined && own.slackBotUserIds.includes(user))
  )
    return ignored("own_or_bot_sender");
  if (event.subtype !== undefined) return ignored("unsupported_event");
  const channel = text(event.channel);
  const ts = text(event.ts);
  const orderMs = slackTsMs(ts);
  if (!user || !channel || !ts || orderMs === undefined)
    return refused("The Slack message is missing its user, channel or timestamp.");
  if (!own.slackChannels.includes(channel)) return ignored("out_of_scope");
  const body = typeof event.text === "string" ? event.text : "";
  const threadTs = text(event.thread_ts);
  const mentionsUs = own.slackBotUserIds.some((botId) => body.includes(`<@${botId}>`));

  let kind: SourceEventKind;
  const inThread = threadTs !== undefined && threadTs !== ts;
  // A mention inside a thread is conversation: it may open an untracked thread, never re-scope one.
  if (event.type === "app_mention") kind = inThread ? "comment" : "opened";
  else if (event.type !== "message") return ignored("unsupported_event");
  // Slack sends both app_mention and message for one mention; keep only the mention.
  else if (mentionsUs) return ignored("covered_by_mention");
  else if (inThread) kind = "comment";
  else return ignored("not_addressed_to_factory");

  return {
    _tag: "Event",
    event: {
      source: "slack",
      eventKey: `slack:${teamId}:${eventId}`,
      threadKey: `slack:${teamId}:${channel}:${threadTs ?? ts}`,
      kind,
      sender: { provider: "slack", externalId: `${teamId}:${user}`, handle: null },
      sourceUrl: null,
      sourceOrderMs: orderMs,
      opensThread: event.type === "app_mention",
      snapshot: { title: null, body: scrub(body), state: "open" },
    },
  };
};

export const normalizeSourceDelivery = (
  source: SourceKind,
  rawBody: Uint8Array,
  own: SourceBindingConfig,
): NormalizedDelivery => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return refused("The delivery is not readable JSON.");
  }
  const payload = record(parsed);
  if (!payload) return refused("The delivery is not a JSON object.");
  return source === "github_issues" ? normalizeGitHub(payload, own) : normalizeSlack(payload, own);
};
