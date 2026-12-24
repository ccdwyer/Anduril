import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { CollaborationSnapshot } from "@t3tools/contracts/factoryCollaboration";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { Discussion, RequestCollaboration } from "./RequestCollaboration";

const http = vi.hoisted(() => vi.fn<typeof import("../factoryHttp").fetchFactoryHttp>());
vi.mock(import("../factoryHttp"), () => ({ fetchFactoryHttp: http }));
const scope = {
  environmentId: EnvironmentId.make("env:test"),
  projectId: ProjectId.make("project"),
  requestId: FactoryRequestId.make("work"),
};
const start: CollaborationSnapshot = {
  projectId: scope.projectId,
  requestId: scope.requestId,
  actorId: "alice",
  canEditShared: true,
  members: [
    { actorId: "alice", displayName: "Alice" },
    { actorId: "bob", displayName: "Bob" },
  ],
  present: ["bob"],
  locations: [{ actorId: "bob", requestId: "work", location: "run", runId: "run-47" }],
  revision: 7,
  assigneeId: null,
  note: "Current",
  privateNote: "Alice only",
  privateRevision: 4,
  events: [
    {
      id: 15,
      kind: "comment",
      actorId: "bob",
      assigneeId: null,
      mentions: ["alice"],
      text: "Question for Alice",
      atMs: 1000,
    },
  ],
  readThrough: 14,
};
const setup = () => {
  const bodies: Record<string, unknown>[] = [];
  let reply = (_body: Record<string, unknown>) => Response.json(start);
  http.mockReset().mockImplementation(async (_id, _path, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.action === "leave") return new Response(null, { status: 204 });
    return reply(body);
  });
  return {
    bodies,
    answer(fn: typeof reply) {
      reply = fn;
    },
  };
};

it("refreshes the inbox when another client clears an alert, ignoring presence-only updates", async () => {
  const { answer } = setup();
  const onInboxChange = vi.fn();
  answer(() => Response.json({ ...start, quarantine: { failedSequence: 9, canRelease: true } }));
  await using screen = await render(<Discussion {...scope} onInboxChange={onInboxChange} />);
  await expect.element(screen.getByText("Repair and release")).toBeVisible();
  const refresh = screen.getByRole("button", { name: "Refresh" });
  answer(() => Response.json(start));
  await userEvent.click(refresh);
  await expect.element(screen.getByText("Repair and release")).not.toBeInTheDocument();
  expect(onInboxChange).toHaveBeenCalledTimes(1);
  answer(() => Response.json({ ...start, readThrough: 15 }));
  await userEvent.click(refresh);
  await expect.element(screen.getByText("Mark read")).not.toBeInTheDocument();
  expect(onInboxChange).toHaveBeenCalledTimes(2);
  answer(() => Response.json({ ...start, readThrough: 15, present: [], locations: [] }));
  await userEvent.click(refresh);
  expect(onInboxChange).toHaveBeenCalledTimes(2);
});

it("says why a request is held: a failing update, or a history that cannot be read", async () => {
  const { answer } = setup();
  const held = (reason?: "repeated_failure" | "unreadable_history" | "unbound_request") =>
    Response.json({
      ...start,
      quarantine: { failedSequence: 9, canRelease: true, ...(reason ? { reason } : {}) },
    });
  answer(() => held("repeated_failure"));
  await using screen = await render(<Discussion {...scope} onInboxChange={vi.fn()} />);
  await expect
    .element(screen.getByText(/kept failing to save, so only this request is paused/))
    .toBeVisible();
  await expect.element(screen.getByText(/activity record is unreadable/)).not.toBeInTheDocument();
  answer(() => held());
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await expect.element(screen.getByText(/activity record is unreadable/)).toBeVisible();
  await expect.element(screen.getByText(/kept failing to save/)).not.toBeInTheDocument();
  // An update held before its request was bound to the project failed to save the same way.
  answer(() => held("unbound_request"));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await expect.element(screen.getByText(/kept failing to save/)).toBeVisible();
  await expect.element(screen.getByText(/activity record is unreadable/)).not.toBeInTheDocument();
});

it("warns that reopen will not run the steps a settle stopped after the pull request", async () => {
  const { answer } = setup();
  answer(() => Response.json({ ...start, settledStepsLeft: "review" }));
  await using screen = await render(<Discussion {...scope} onInboxChange={vi.fn()} />);
  await expect.element(screen.getByText(/settled after it opened its pull request/)).toBeVisible();
  await expect.element(screen.getByText(/back to review/)).toBeVisible();
  // A merged pull request cannot go back to review: the notice says what reopen does instead.
  answer(() => Response.json({ ...start, settledStepsLeft: "merged" }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await expect.element(screen.getByText(/settled after its changes were merged/)).toBeVisible();
  await expect.element(screen.getByText(/keeps the merge as it is/)).toBeVisible();
  await expect.element(screen.getByText(/back to review/)).not.toBeInTheDocument();
  answer(() => Response.json(start));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await expect
    .element(screen.getByText(/settled after its changes were merged/))
    .not.toBeInTheDocument();
});

it("keeps the handoff history but clears an obsolete assignment alert and preserves mentions", async () => {
  const { answer } = setup();
  const assign = {
    ...start.events[0],
    id: 16,
    kind: "assign",
    assigneeId: "alice",
    mentions: [],
    text: "First handoff",
  };
  const clear = { ...assign, id: 17, assigneeId: null, text: "" };
  answer(() => Response.json({ ...start, events: [...start.events, assign, clear] }));
  await using screen = await render(<RequestCollaboration {...scope} />);
  await userEvent.click(screen.getByText("Open workspace"));
  await expect.element(screen.getByText("First handoff")).toBeVisible();
  expect(screen.container.textContent).toContain("Unread for you (1)");
  answer(() =>
    Response.json({
      ...start,
      assigneeId: "alice",
      events: [...start.events, assign, clear, { ...assign, id: 18, text: "Latest handoff" }],
    }),
  );
  await userEvent.click(screen.getByText("Refresh"));
  await expect.element(screen.getByText("Latest handoff")).toBeVisible();
  await userEvent.click(screen.getByText("Unread for you (2)"));
  expect(screen.container.textContent).not.toContain("First handoff");
  expect(screen.container.textContent).toContain("Question for Alice");
});

it("publishes scoped presence only while open, posts mentions and marks notifications read", async () => {
  const { bodies, answer } = setup();
  await using screen = await render(<RequestCollaboration {...scope} runId="run-47" />);
  expect(http).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText("Open workspace"));
  await userEvent.click(screen.getByText("Active in this project (1)"));
  await expect.element(screen.getByText("Run run-47")).toBeVisible();
  expect(bodies.at(-1)).toMatchObject({
    action: "sync",
    clientId: expect.any(String),
    runId: "run-47",
    location: "run",
    projectId: "project",
    requestId: "work",
  });
  await userEvent.click(screen.getByText("Unread for you (1)"));
  await expect.element(screen.getByText("Question for Alice")).toBeVisible();
  answer(() => Response.json({ ...start, readThrough: 15 }));
  await userEvent.click(screen.getByText("Mark read"));
  await expect.element(screen.getByText("Mark read")).not.toBeInTheDocument();
  expect(bodies.at(-1)).toMatchObject({ action: "read", through: 15, expectedActorId: "alice" });
  await userEvent.fill(screen.getByRole("textbox", { name: "Team comment" }), "Ready");
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: "Mention a teammate" }),
    "bob",
  );
  await expect.element(screen.getByText("Notifying Bob", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByText("Post comment"));
  await expect.element(screen.getByRole("textbox", { name: "Team comment" })).toHaveValue("");
  expect(bodies.at(-1)).toMatchObject({
    action: "comment",
    text: "Ready @bob",
    mentions: ["bob"],
    mutationId: expect.any(String),
    expectedActorId: "alice",
  });
  await userEvent.click(screen.getByText("Close workspace"));
  await vi.waitFor(() =>
    expect(bodies.at(-1)).toMatchObject({ action: "leave", clientId: bodies[0]?.clientId }),
  );
});

it("notifies the selected teammate when another member's ID is its first word", async () => {
  const { bodies, answer } = setup();
  answer(() =>
    Response.json({
      ...start,
      members: [...start.members, { actorId: "bob smith", displayName: "Robert" }],
    }),
  );
  await using screen = await render(<Discussion {...scope} />);
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: "Mention a teammate" }),
    "bob smith",
  );
  await userEvent.click(screen.getByText("Post comment"));
  expect(bodies.at(-1)).toMatchObject({
    action: "comment",
    text: "@bob smith",
    mentions: ["bob smith"],
  });
});

it("keeps a conflicting edit until the author reviews and explicitly saves the merge", async () => {
  const { bodies, answer } = setup();
  await using screen = await render(<RequestCollaboration {...scope} />);
  await userEvent.click(screen.getByText("Open workspace"));
  await userEvent.click(screen.getByText("Shared note"));
  const note = screen.getByRole("textbox", { name: "Team note" });
  await userEvent.fill(note, "Alice changes");
  answer(() => Response.json({ ...start, revision: 8, note: "Bob changes" }, { status: 409 }));
  await userEvent.click(screen.getByText("Save team note"));
  await expect.element(screen.getByText("Bob changes")).toBeVisible();
  await expect.element(note).toHaveValue("Alice changes");
  expect(bodies.at(-1)).toMatchObject({ action: "note", revision: 7, text: "Alice changes" });
  await userEvent.fill(note, "Alice and Bob");
  await userEvent.click(screen.getByText("Review merged draft"));
  expect(bodies.filter((b) => b.action === "note")).toHaveLength(1);
  answer(() => Response.json({ ...start, revision: 9, note: "Alice and Bob" }));
  await userEvent.click(screen.getByText("Save team note"));
  await expect.element(screen.getByText("Unsaved")).not.toBeInTheDocument();
  expect(bodies.at(-1)).toMatchObject({ action: "note", revision: 8, text: "Alice and Bob" });
});

it("isolates private notes and drafts on a principal switch, access loss or request switch", async () => {
  const { answer, bodies } = setup();
  await using screen = await render(<RequestCollaboration {...scope} />);
  await userEvent.click(screen.getByText("Open workspace"));
  await userEvent.click(screen.getByText("Private note"));
  const privateNote = screen.getByRole("textbox", { name: "Your private note" });
  await expect.element(privateNote).toHaveValue("Alice only");
  await userEvent.fill(privateNote, "Secret");
  answer(() => Response.json({ ...start, privateNote: "Secret", privateRevision: 5 }));
  await userEvent.click(screen.getByText("Save private note"));
  expect(bodies.at(-1)).toMatchObject({
    action: "private",
    text: "Secret",
    revision: 4,
    expectedActorId: "alice",
  });
  await userEvent.fill(privateNote, "Unsent");
  answer(() => Response.json({ ...start, actorId: "bob", privateNote: "Bob only" }));
  await userEvent.click(screen.getByText("Refresh"));
  await expect.element(screen.getByText("Signed in as Bob")).toBeVisible();
  await userEvent.click(screen.getByText("Private note"));
  await expect.element(privateNote).toHaveValue("Bob only");
  answer(() => new Response(null, { status: 403 }));
  await userEvent.click(screen.getByText("Refresh"));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Access could not be verified. Request data is hidden.");
  await expect.element(privateNote).not.toBeInTheDocument();
  await screen.rerender(
    <RequestCollaboration {...scope} requestId={FactoryRequestId.make("other")} />,
  );
  await expect.element(screen.getByText("Open workspace")).toBeVisible();
});

it("sends a revision-checked handoff and reuses the mutation ID after an uncertain send", async () => {
  const { answer, bodies } = setup();
  await using screen = await render(<RequestCollaboration {...scope} />);
  await userEvent.click(screen.getByText("Open workspace"));
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Assigned to" }), "bob");
  await userEvent.fill(screen.getByRole("textbox", { name: "Handoff message" }), "Please verify");
  answer(() => new Response(null, { status: 503 }));
  await userEvent.click(screen.getByText("Save assignment"));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent(
      "Could not confirm the latest changes. Refresh before retrying. Your draft is kept while this workspace is open.",
    );
  const first = bodies.at(-1);
  expect(first).toMatchObject({
    action: "assign",
    assigneeId: "bob",
    revision: 7,
    text: "Please verify",
    mutationId: expect.any(String),
  });
  answer(() => Response.json({ ...start, readThrough: 15 }));
  await userEvent.click(screen.getByText("Mark read"));
  await expect.element(screen.getByText("Mark read")).not.toBeInTheDocument();
  answer(() => Response.json({ ...start, assigneeId: "bob", revision: 8 }));
  await userEvent.click(screen.getByText("Save assignment"));
  await expect.element(screen.getByText("Save assignment")).not.toBeInTheDocument();
  expect(bodies.at(-1)).toEqual(first);
});

it("keeps shared fields read-only for viewers and rejects a snapshot from another request", async () => {
  const { answer } = setup();
  answer(() => Response.json({ ...start, canEditShared: false, assigneeId: "bob" }));
  await using screen = await render(<RequestCollaboration {...scope} />);
  await userEvent.click(screen.getByText("Open workspace"));
  await expect.element(screen.getByRole("combobox", { name: "Assigned to" })).toBeDisabled();
  await userEvent.click(screen.getByText("Shared note"));
  await expect
    .element(screen.getByRole("textbox", { name: "Team note" }))
    .toHaveAttribute("readonly");
  await expect.element(screen.getByText("Save team note")).not.toBeInTheDocument();
  await userEvent.click(screen.getByText("Private note"));
  await expect.element(screen.getByRole("textbox", { name: "Your private note" })).toBeEnabled();
  answer(() => Response.json({ ...start, requestId: "elsewhere", privateNote: "Foreign content" }));
  await userEvent.click(screen.getByText("Refresh"));
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect
    .element(screen.getByRole("textbox", { name: "Your private note" }))
    .not.toBeInTheDocument();
});

it("surfaces an older mention before acknowledging newer activity", async () => {
  const { answer, bodies } = setup();
  answer(() =>
    Response.json({
      ...start,
      readThrough: 0,
      earlierUnread: [{ ...start.events[0], id: 2, text: "Earlier question" }],
    }),
  );
  await using screen = await render(<RequestCollaboration {...scope} />);
  await userEvent.click(screen.getByText("Open workspace"));
  await expect.element(screen.getByText("Question for Alice")).toBeVisible();
  expect(screen.getByText("Mark read").query()).toBeNull();
  await userEvent.click(screen.getByText("Earlier unread (1)"));
  await expect.element(screen.getByText("Earlier question")).toBeVisible();
  answer(() => Response.json({ ...start, readThrough: 2 }));
  await userEvent.click(screen.getByText("Mark read"));
  expect(bodies.at(-1)).toMatchObject({ action: "read", through: 2 });
  await expect.element(screen.getByText("Question for Alice")).toBeVisible();
});

it.for(["reordered", "joined", "left"])(
  "keeps comment recipients and mutation on retry when the roster changes (%s)",
  async (mode) => {
    const { answer, bodies } = setup();
    const members = [...start.members, { actorId: "carol", displayName: "Carol" }];
    answer(() => Response.json({ ...start, members }));
    await using screen = await render(<RequestCollaboration {...scope} />);
    await userEvent.click(screen.getByText("Open workspace"));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Team comment" }),
      "Review @bob @carol @dan",
    );
    answer(() => new Response(null, { status: 503 }));
    await userEvent.click(screen.getByText("Post comment"));
    await expect.element(screen.getByRole("alert")).toBeVisible();
    const first = bodies.at(-1);
    answer(() =>
      Response.json({
        ...start,
        members:
          mode === "left"
            ? start.members
            : mode === "joined"
              ? [...members, { actorId: "dan", displayName: "Dan" }]
              : [...members].reverse(),
      }),
    );
    await userEvent.click(screen.getByText("Refresh"));
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(screen.getByText("Post comment"));
    await expect.element(screen.getByRole("textbox", { name: "Team comment" })).toHaveValue("");
    expect(bodies.at(-1)).toEqual(first);
  },
);

it("binds presence and private data to the workspace identity, even before the next poll", async () => {
  const { answer, bodies } = setup();
  await using screen = await render(<RequestCollaboration {...scope} expectedActorId="alice" />);
  await userEvent.click(screen.getByText("Open workspace"));
  await userEvent.click(screen.getByText("Private note"));
  const privateNote = screen.getByRole("textbox", { name: "Your private note" });
  await userEvent.fill(privateNote, "Unsent for Alice");
  await screen.rerender(<RequestCollaboration {...scope} expectedActorId="bob" />);
  expect(privateNote.query()).toBeNull();
  expect(bodies[0]).toMatchObject({ action: "sync", expectedActorId: "alice" });
  expect(bodies.at(-1)).toMatchObject({ action: "leave", expectedActorId: "alice" });
  await userEvent.click(screen.getByText("Open workspace"));
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByText("Signed in as Alice").query()).toBeNull();
  expect(bodies.at(-1)).toMatchObject({ action: "sync", expectedActorId: "bob" });
  answer(() => Response.json({ ...start, actorId: "bob", privateNote: "Bob only" }));
  await userEvent.click(screen.getByText("Refresh"));
  await userEvent.click(screen.getByText("Private note"));
  await expect.element(privateNote).toHaveValue("Bob only");
});

it("blocks a pending handoff to a former member and clears it on permission loss", async () => {
  const { answer } = setup();
  await using screen = await render(<RequestCollaboration {...scope} />);
  await userEvent.click(screen.getByText("Open workspace"));
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Assigned to" }), "bob");
  const message = screen.getByRole("textbox", { name: "Handoff message" });
  await userEvent.fill(message, "Please check");
  const save = screen.getByText("Save assignment");
  answer(() =>
    Response.json({ ...start, members: start.members.filter((m) => m.actorId !== "bob") }),
  );
  await userEvent.click(screen.getByText("Refresh"));
  await expect
    .element(screen.getByRole("option", { name: "Former member bob" }))
    .toBeInTheDocument();
  expect(save.element().hasAttribute("disabled")).toBe(true);
  await expect.element(message).toHaveValue("Please check");
  answer(() => Response.json({ ...start, canEditShared: false }));
  await userEvent.click(screen.getByText("Refresh"));
  await expect.element(screen.getByRole("combobox", { name: "Assigned to" })).toBeDisabled();
  expect(message.query()).toBeNull();
});

it("names teammates without their account IDs, adding a short suffix only when names collide", async () => {
  const { answer } = setup();
  const dana = "member-" + "2f".repeat(16);
  const otherDana = "member-" + "9c".repeat(16);
  answer(() =>
    Response.json({
      ...start,
      members: [
        ...start.members,
        { actorId: dana, displayName: "Dana" },
        { actorId: otherDana, displayName: "Dana" },
      ],
    }),
  );
  await using screen = await render(<Discussion {...scope} />);
  await expect.element(screen.getByText("Signed in as Alice")).toBeVisible();
  const options = (name: string) =>
    Array.from(
      screen.getByRole("combobox", { name }).element().querySelectorAll("option"),
      (option) => option.textContent,
    );
  expect(options("Mention a teammate")).toEqual([
    "@ Mention",
    "Bob",
    "Dana (2f2f2f2f)",
    "Dana (9c9c9c9c)",
  ]);
  expect(options("Assigned to")).toEqual([
    "Unassigned",
    "Alice",
    "Bob",
    "Dana (2f2f2f2f)",
    "Dana (9c9c9c9c)",
  ]);
});

it("keeps the member pickers inside the workspace on a phone", async () => {
  const { answer } = setup();
  answer(() =>
    Response.json({
      ...start,
      members: [
        ...start.members,
        { actorId: "carol", displayName: "Carol " + "Longname".repeat(12) },
      ],
    }),
  );
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 844);
  try {
    await using screen = await render(
      <div className="px-3">
        <RequestCollaboration {...scope} />
      </div>,
    );
    await userEvent.click(screen.getByText("Open workspace"));
    const section = screen.getByRole("region", { name: "Team workspace" }).element();
    for (const name of ["Assigned to", "Mention a teammate"]) {
      await expect.element(screen.getByRole("combobox", { name })).toBeVisible();
      const picker = screen.getByRole("combobox", { name }).element();
      expect(picker.getBoundingClientRect().right).toBeLessThanOrEqual(
        section.getBoundingClientRect().right,
      );
    }
  } finally {
    await page.viewport(innerWidth, innerHeight);
  }
});

it("defers the request for everyone with a reason, shows it, and resumes it", async () => {
  const { answer, bodies } = setup();
  answer(() => Response.json({ ...start, canDeferRequest: true }));
  await using screen = await render(<Discussion {...scope} onInboxChange={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Defer request" }));
  await expect.element(screen.getByText(/stops new turns and charges for everyone/)).toBeVisible();
  const submit = screen.getByRole("button", { name: "Defer for everyone" });
  await expect.element(submit).toBeDisabled();
  await userEvent.fill(screen.getByRole("textbox", { name: "Why defer it" }), "Waiting on legal");
  const deferEvent = {
    id: 16,
    kind: "defer" as const,
    actorId: "alice",
    assigneeId: null,
    mentions: [],
    text: "Waiting on legal",
    atMs: 2000,
  };
  const deferred = {
    ...start,
    revision: 8,
    canDeferRequest: true,
    deferral: { reason: "Waiting on legal", untilMs: null, byActorId: "alice", atMs: 2000 },
    events: [...start.events, deferEvent],
  };
  answer(() => Response.json(deferred));
  await userEvent.click(submit);
  const sent = bodies.find((body) => body.action === "defer_request");
  expect(sent).toMatchObject({
    action: "defer_request",
    reason: "Waiting on legal",
    revision: 7,
  });
  expect(sent).not.toHaveProperty("untilMs");
  expect(sent?.mutationId).toEqual(expect.any(String));
  await expect
    .element(
      screen.getByText("Deferred by Alice: Waiting on legal. Held until someone resumes it."),
    )
    .toBeVisible();
  await expect
    .element(screen.getByRole("listitem").filter({ hasText: /Alice\s*deferred the request/ }))
    .toBeVisible();

  answer(() =>
    Response.json({ ...start, revision: 9, canDeferRequest: true, events: [...deferred.events] }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Resume request" }));
  expect(bodies.find((body) => body.action === "resume_request")).toMatchObject({ revision: 8 });
  await expect.element(screen.getByText(/Held until someone resumes it/)).not.toBeInTheDocument();
});

it("defers until a chosen time, and shows a member the deferral without its controls", async () => {
  const { answer, bodies } = setup();
  answer(() => Response.json({ ...start, canDeferRequest: true }));
  await using screen = await render(<Discussion {...scope} onInboxChange={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Defer request" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Why defer it" }), "Release freeze");
  await userEvent.fill(screen.getByLabelText("Until (optional)"), "2026-12-14T09:30");
  const untilMs = new Date("2026-12-14T09:30").getTime();
  answer(() =>
    Response.json({
      ...start,
      revision: 8,
      deferral: { reason: "Release freeze", untilMs, byActorId: "bob", atMs: 2000 },
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Defer for everyone" }));
  expect(bodies.find((body) => body.action === "defer_request")).toMatchObject({ untilMs });
  const when = new Date(untilMs).toLocaleString();
  await expect
    .element(
      screen.getByText(
        `Deferred by Bob until ${when}: Release freeze. It continues by itself then.`,
      ),
    )
    .toBeVisible();
  expect(screen.getByRole("button", { name: /Resume request|Defer request/ }).query()).toBeNull();
});
