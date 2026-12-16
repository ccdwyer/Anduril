import { describe, expect, it } from "@effect/vitest";

import {
  normalizeSourceDelivery,
  parseSourceBindingConfig,
  type SourceBindingConfig,
} from "./SourceEvents.ts";
import {
  bytes,
  githubIssueCommentEvent,
  githubIssueEvent,
  githubUsers,
  slackEvent,
  slackUrlVerification,
} from "./fixtures/sourceFixtures.ts";

const binding: SourceBindingConfig = {
  githubBotLogins: ["anduril-factory[bot]"],
  slackBotUserIds: ["U0FACTORY"],
  githubRepositories: ["acme/storefront"],
  githubOpenLabel: "factory",
  githubBugLabel: "bug",
  slackTeamId: "T0ACME",
  slackChannels: ["C0STORE"],
};
// Built at runtime so no credential-shaped literal sits in the source.
const fakeToken = ["ghp", "_", "x".repeat(36)].join("");

describe("normalizeSourceDelivery", () => {
  it("keys a GitHub issue to its repository and number, and its sender to the GitHub account id", () => {
    const result = normalizeSourceDelivery("github_issues", bytes(githubIssueEvent()), binding);
    expect(result).toMatchObject({
      _tag: "Event",
      event: {
        source: "github_issues",
        threadKey: "github:7001:42",
        kind: "opened",
        sender: { provider: "github", externalId: "501", handle: "alice" },
        sourceUrl: "https://github.com/acme/storefront/issues/42",
        sourceOrderMs: Date.parse("2026-12-12T09:00:00Z"),
        snapshot: {
          title: "Add a holiday banner to the checkout page",
          body: "Show 'Free shipping through Dec 24' above the cart total.",
          state: "open",
        },
      },
    });
  });

  it("gives the same event key to a byte-identical redelivery and a different key to a later edit", () => {
    const first = normalizeSourceDelivery("github_issues", bytes(githubIssueEvent()), binding);
    const again = normalizeSourceDelivery("github_issues", bytes(githubIssueEvent()), binding);
    const edited = normalizeSourceDelivery(
      "github_issues",
      bytes(
        githubIssueEvent({
          action: "edited",
          body: "Banner text changed",
          updatedAt: "2026-12-12T09:10:00Z",
        }),
      ),
      binding,
    );
    expect(first._tag).toBe("Event");
    expect(again._tag === "Event" && first._tag === "Event" && again.event.eventKey).toBe(
      first._tag === "Event" && first.event.eventKey,
    );
    expect(edited._tag === "Event" && edited.event.eventKey).not.toBe(
      first._tag === "Event" && first.event.eventKey,
    );
  });

  it("keeps two edits stamped in the same second apart when their content differs", () => {
    const a = normalizeSourceDelivery(
      "github_issues",
      bytes(githubIssueEvent({ action: "edited", body: "one", updatedAt: "2026-12-12T09:10:00Z" })),
      binding,
    );
    const b = normalizeSourceDelivery(
      "github_issues",
      bytes(githubIssueEvent({ action: "edited", body: "two", updatedAt: "2026-12-12T09:10:00Z" })),
      binding,
    );
    expect(a._tag === "Event" && b._tag === "Event" && a.event.eventKey !== b.event.eventKey).toBe(
      true,
    );
  });

  it("reads a closed issue as closed and an issue comment as a comment on the same thread", () => {
    const closed = normalizeSourceDelivery(
      "github_issues",
      bytes(
        githubIssueEvent({ action: "closed", state: "closed", updatedAt: "2026-12-12T10:00:00Z" }),
      ),
      binding,
    );
    const comment = normalizeSourceDelivery(
      "github_issues",
      bytes(githubIssueCommentEvent()),
      binding,
    );
    expect(closed).toMatchObject({
      _tag: "Event",
      event: { kind: "closed", threadKey: "github:7001:42" },
    });
    expect(comment).toMatchObject({
      _tag: "Event",
      event: {
        kind: "comment",
        threadKey: "github:7001:42",
        snapshot: { body: "Make the banner green, please." },
      },
    });
  });

  it("ignores events from our own app and from any bot so a reply never loops back as work", () => {
    expect(
      normalizeSourceDelivery(
        "github_issues",
        bytes(githubIssueCommentEvent({ sender: githubUsers.factoryBot })),
        binding,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "own_or_bot_sender" });
    expect(
      normalizeSourceDelivery(
        "slack",
        bytes(slackEvent({ type: "message", botId: "B0OTHER" })),
        binding,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "own_or_bot_sender" });
    expect(
      normalizeSourceDelivery(
        "slack",
        bytes(slackEvent({ type: "message", user: "U0FACTORY" })),
        binding,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "own_or_bot_sender" });
  });

  it("keys a Slack thread to team, channel and root timestamp, and the event to Slack's event id", () => {
    const root = normalizeSourceDelivery("slack", bytes(slackEvent()), binding);
    const reply = normalizeSourceDelivery(
      "slack",
      bytes(
        slackEvent({
          eventId: "Ev0ACME0002",
          type: "message",
          text: "Actually make it red",
          ts: "1765530100.000200",
          threadTs: "1765530000.000100",
        }),
      ),
      binding,
    );
    expect(root).toMatchObject({
      _tag: "Event",
      event: {
        source: "slack",
        eventKey: "slack:T0ACME:Ev0ACME0001",
        threadKey: "slack:T0ACME:C0STORE:1765530000.000100",
        kind: "opened",
        sender: { provider: "slack", externalId: "T0ACME:U0ALICE" },
        sourceOrderMs: 1_765_530_000_000,
      },
    });
    expect(reply).toMatchObject({
      _tag: "Event",
      event: {
        eventKey: "slack:T0ACME:Ev0ACME0002",
        threadKey: "slack:T0ACME:C0STORE:1765530000.000100",
        kind: "comment",
        sourceOrderMs: 1_765_530_100_000,
      },
    });
  });

  it("does not start a thread from a plain channel message that never mentioned the app", () => {
    expect(
      normalizeSourceDelivery(
        "slack",
        bytes(slackEvent({ type: "message", text: "lunch?" })),
        binding,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "not_addressed_to_factory" });
  });

  it("ignores the message copy of a mention so one mention never makes two events", () => {
    expect(
      normalizeSourceDelivery(
        "slack",
        bytes(slackEvent({ type: "message", eventId: "Ev0ACME0009" })),
        binding,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "covered_by_mention" });
  });

  it("answers Slack's URL check without creating an event, and refuses unreadable bytes", () => {
    expect(normalizeSourceDelivery("slack", bytes(slackUrlVerification), binding)).toEqual({
      _tag: "UrlVerification",
      challenge: "challenge-123",
    });
    expect(
      normalizeSourceDelivery("slack", new TextEncoder().encode("{nope"), binding),
    ).toMatchObject({
      _tag: "Refused",
    });
    expect(
      normalizeSourceDelivery(
        "github_issues",
        bytes({ action: "opened", issue: { id: 1 } }),
        binding,
      ),
    ).toMatchObject({ _tag: "Refused" });
  });

  it("ignores a signed delivery for a repository, team or channel this project did not bind", () => {
    const otherRepo = { ...githubIssueEvent(), repository: { id: 1, full_name: "acme/other" } };
    expect(normalizeSourceDelivery("github_issues", bytes(otherRepo), binding)).toMatchObject({
      _tag: "Ignored",
      reason: "out_of_scope",
    });
    expect(
      normalizeSourceDelivery("slack", bytes({ ...slackEvent(), team_id: "T0OTHER" }), binding),
    ).toMatchObject({ _tag: "Ignored", reason: "out_of_scope" });
    const elsewhere = slackEvent();
    expect(
      normalizeSourceDelivery(
        "slack",
        bytes({ ...elsewhere, event: { ...elsewhere.event, channel: "C0ELSEWHERE" } }),
        binding,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "out_of_scope" });
    expect(
      normalizeSourceDelivery(
        "github_issues",
        bytes(githubIssueEvent()),
        parseSourceBindingConfig({}),
      ),
    ).toMatchObject({
      _tag: "Ignored",
      reason: "out_of_scope",
    });
  });

  it("opens a request only from an open issue carrying the configured label", () => {
    const opens = (payload: unknown, config = binding) => {
      const result = normalizeSourceDelivery("github_issues", bytes(payload), config);
      return result._tag === "Event" ? result.event.opensThread : result._tag;
    };
    expect(opens(githubIssueEvent())).toBe(true);
    expect(opens(githubIssueEvent({ labels: [] }))).toBe(false);
    expect(opens(githubIssueEvent({ state: "closed", action: "edited" }))).toBe(false);
    expect(opens(githubIssueEvent(), { ...binding, githubOpenLabel: undefined })).toBe(false);
    expect(opens(githubIssueCommentEvent())).toBe(false);
    expect(
      normalizeSourceDelivery(
        "github_issues",
        bytes(githubIssueEvent({ action: "labeled", updatedAt: "2026-12-12T09:30:00Z" })),
        binding,
      ),
    ).toMatchObject({ _tag: "Event", event: { kind: "labeled", opensThread: true } });
  });

  it("opens a Slack thread only from a mention, never from a reply", () => {
    const mention = normalizeSourceDelivery("slack", bytes(slackEvent()), binding);
    const reply = normalizeSourceDelivery(
      "slack",
      bytes(
        slackEvent({
          type: "message",
          text: "red",
          ts: "1765530100.000200",
          threadTs: "1765530000.000100",
        }),
      ),
      binding,
    );
    expect(mention).toMatchObject({ _tag: "Event", event: { opensThread: true } });
    expect(reply).toMatchObject({ _tag: "Event", event: { opensThread: false } });
  });

  it("reads a mention inside a Slack thread as conversation that may still open an untracked thread", () => {
    const inThread = normalizeSourceDelivery(
      "slack",
      bytes(
        slackEvent({
          eventId: "Ev0ACME0009",
          text: "<@U0FACTORY> thanks!",
          ts: "1765530200.000300",
          threadTs: "1765530000.000100",
        }),
      ),
      binding,
    );
    expect(inThread).toMatchObject({
      _tag: "Event",
      event: {
        kind: "comment",
        opensThread: true,
        threadKey: "slack:T0ACME:C0STORE:1765530000.000100",
      },
    });
  });

  it("stores snapshot text through the intake redactor, keeping no emails or tokens", () => {
    const result = normalizeSourceDelivery(
      "github_issues",
      bytes(githubIssueEvent({ body: `Contact bob@example.com, token ${fakeToken} for access.` })),
      binding,
    );
    const body = result._tag === "Event" ? result.event.snapshot.body : "not an event";
    expect(body).not.toContain("bob@example.com");
    expect(body).not.toContain(fakeToken);
    expect(body).toContain("for access");
  });

  it("marks an issue carrying the bug label as a bug, and only an issue event", () => {
    const bug = (payload: unknown, config = binding) => {
      const result = normalizeSourceDelivery("github_issues", bytes(payload), config);
      return result._tag === "Event" ? result.event.snapshot.bug : result._tag;
    };
    expect(bug(githubIssueEvent({ labels: ["factory", "bug"] }))).toBe(true);
    expect(bug(githubIssueEvent())).toBeUndefined();
    expect(
      bug(githubIssueEvent({ labels: ["factory", "defect"] }), {
        ...binding,
        githubBugLabel: "defect",
      }),
    ).toBe(true);
    expect(
      bug(githubIssueEvent({ labels: ["factory", "bug"] }), {
        ...binding,
        githubBugLabel: undefined,
      }),
    ).toBeUndefined();
    expect(
      bug(
        githubIssueEvent({
          action: "unlabeled",
          labels: ["factory"],
          updatedAt: "2026-12-12T09:30:00Z",
        }),
      ),
    ).toBeUndefined();
    const commentOnBug = {
      ...githubIssueCommentEvent(),
      issue: githubIssueEvent({ labels: ["factory", "bug"] }).issue,
    };
    expect(bug(commentOnBug)).toBeUndefined();
  });

  it("reads the bug label from the binding config, defaulting to bug, with false turning it off", () => {
    expect(parseSourceBindingConfig({}).githubBugLabel).toBe("bug");
    expect(parseSourceBindingConfig({ githubBugLabel: " defect " }).githubBugLabel).toBe("defect");
    expect(parseSourceBindingConfig({ githubBugLabel: false }).githubBugLabel).toBeUndefined();
  });

  it("reads the binding config, ignoring anything that is not a list of strings", () => {
    expect(
      parseSourceBindingConfig({
        githubRepositories: ["acme/storefront", 7],
        githubOpenLabel: " factory ",
        slackChannels: "C0STORE",
        apiToken: "never-read",
      }),
    ).toEqual({
      githubBotLogins: [],
      slackBotUserIds: [],
      githubRepositories: ["acme/storefront"],
      githubOpenLabel: "factory",
      githubBugLabel: "bug",
      slackTeamId: undefined,
      slackChannels: [],
    });
  });
});
