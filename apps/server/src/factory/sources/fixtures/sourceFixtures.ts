// Recorded-shape payloads for GitHub Issues and the Slack Events API. Local only: nothing here is
// fetched from or sent to either service.

const encoder = new TextEncoder();
export const bytes = (payload: unknown): Uint8Array => encoder.encode(JSON.stringify(payload));

const repository = {
  id: 7001,
  full_name: "acme/storefront",
  html_url: "https://github.com/acme/storefront",
};
const alice = { login: "alice", id: 501, type: "User" };
const mallory = { login: "mallory", id: 666, type: "User" };
const factoryBot = { login: "anduril-factory[bot]", id: 9001, type: "Bot" };

export interface GitHubIssueFixtureInput {
  readonly action?: string;
  readonly title?: string;
  readonly body?: string;
  readonly state?: "open" | "closed";
  readonly updatedAt?: string;
  readonly sender?: typeof alice;
  readonly number?: number;
  readonly issueId?: number;
  readonly labels?: ReadonlyArray<string>;
}

export const githubIssueEvent = (input: GitHubIssueFixtureInput = {}) => ({
  action: input.action ?? "opened",
  issue: {
    id: input.issueId ?? 880001,
    number: input.number ?? 42,
    title: input.title ?? "Add a holiday banner to the checkout page",
    body: input.body ?? "Show 'Free shipping through Dec 24' above the cart total.",
    state: input.state ?? "open",
    html_url: `https://github.com/acme/storefront/issues/${input.number ?? 42}`,
    user: alice,
    labels: (input.labels ?? ["factory"]).map((name) => ({ name })),
    created_at: "2026-12-12T09:00:00Z",
    updated_at: input.updatedAt ?? "2026-12-12T09:00:00Z",
  },
  repository,
  sender: input.sender ?? alice,
});

export const githubIssueCommentEvent = (
  input: {
    readonly body?: string;
    readonly commentId?: number;
    readonly updatedAt?: string;
    readonly sender?: typeof alice;
    readonly action?: string;
  } = {},
) => ({
  action: input.action ?? "created",
  issue: githubIssueEvent().issue,
  comment: {
    id: input.commentId ?? 990001,
    body: input.body ?? "Make the banner green, please.",
    html_url: "https://github.com/acme/storefront/issues/42#issuecomment-990001",
    user: input.sender ?? alice,
    created_at: input.updatedAt ?? "2026-12-12T09:05:00Z",
    updated_at: input.updatedAt ?? "2026-12-12T09:05:00Z",
  },
  repository,
  sender: input.sender ?? alice,
});

export const githubUsers = { alice, mallory, factoryBot };

export interface SlackMessageFixtureInput {
  readonly eventId?: string;
  readonly type?: "app_mention" | "message";
  readonly text?: string;
  readonly user?: string;
  readonly ts?: string;
  readonly threadTs?: string;
  readonly botId?: string;
  readonly subtype?: string;
  readonly eventTime?: number;
}

export const slackEvent = (input: SlackMessageFixtureInput = {}) => ({
  token: "unused-verification-token",
  team_id: "T0ACME",
  api_app_id: "A0FACTORY",
  type: "event_callback",
  event_id: input.eventId ?? "Ev0ACME0001",
  event_time: input.eventTime ?? 1_765_530_000,
  event: {
    type: input.type ?? "app_mention",
    user: input.user ?? "U0ALICE",
    text: input.text ?? "<@U0FACTORY> please add a holiday banner to checkout",
    ts: input.ts ?? "1765530000.000100",
    ...(input.threadTs === undefined ? {} : { thread_ts: input.threadTs }),
    ...(input.botId === undefined ? {} : { bot_id: input.botId }),
    ...(input.subtype === undefined ? {} : { subtype: input.subtype }),
    channel: "C0STORE",
    event_ts: input.ts ?? "1765530000.000100",
  },
});

export const slackUrlVerification = {
  token: "unused-verification-token",
  challenge: "challenge-123",
  type: "url_verification",
};

// Local signing keys for fixtures only, joined at runtime so no credential-shaped literal exists.
export const GITHUB_FIXTURE_KEY = ["fixture", "github", "signing"].join("-");
export const SLACK_FIXTURE_KEY = ["fixture", "slack", "signing"].join("-");

const hmacHex = async (key: string, data: Uint8Array): Promise<string> => {
  const subtle = globalThis.crypto.subtle;
  const cryptoKey = await subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await subtle.sign("HMAC", cryptoKey, data));
  return [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** Signs like GitHub: `X-Hub-Signature-256: sha256=<hex HMAC of the body>`. */
export const signGitHub = async (payload: unknown, key = GITHUB_FIXTURE_KEY) => {
  const rawBody = bytes(payload);
  return { rawBody, headers: { "x-hub-signature-256": `sha256=${await hmacHex(key, rawBody)}` } };
};

/** Signs like Slack v0: HMAC of `v0:<timestamp>:<body>`, timestamp in seconds. */
export const signSlack = async (
  payload: unknown,
  timestampSeconds: number,
  key = SLACK_FIXTURE_KEY,
) => {
  const rawBody = bytes(payload);
  const base = new Uint8Array([...encoder.encode(`v0:${timestampSeconds}:`), ...rawBody]);
  return {
    rawBody,
    headers: {
      "x-slack-signature": `v0=${await hmacHex(key, base)}`,
      "x-slack-request-timestamp": String(timestampSeconds),
    },
  };
};
