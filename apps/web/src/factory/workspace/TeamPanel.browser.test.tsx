import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { TeamPanel } from "./TeamPanel";

const http = vi.hoisted(() => vi.fn<typeof import("../factoryHttp").fetchFactoryHttp>());
const roleChanges = vi.hoisted(() => ({ grant: vi.fn(), revoke: vi.fn() }));
vi.mock(import("../fleet/fleetRpc"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    factoryRolesEnvironment: {
      ...actual.factoryRolesEnvironment,
      setProjectRole: { permissionAtom: () => allowed },
      revokeProjectRole: { permissionAtom: () => allowed },
    },
    setFactoryProjectRole: roleChanges.grant,
    revokeFactoryProjectRole: roleChanges.revoke,
  } as never;
});
vi.mock(import("../factoryHttp"), () => ({ fetchFactoryHttp: http }));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { principal: { actorId: "alice", rolesByProject: { example: ["owner"] } } },
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: () => new Map(),
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () => new Map(),
}));
vi.mock(import("../org/OrgOperatorPanels"), () => ({
  OrgOperatorPanels: ({
    projectName,
    onMembersChange,
    defaultOpen,
    defaultTab,
    showRoster,
    reviewRequest,
  }) => (
    <>
      {defaultOpen && defaultTab === "policies" && <div id="factory-submit-access" />}
      <span data-testid="org-project">{projectName}</span>
      <span data-testid="org-roster">{showRoster === false ? "hidden" : "shown"}</span>
      <span data-testid="org-review">{reviewRequest?.actorId ?? ""}</span>
      <button type="button" onClick={onMembersChange}>
        Confirm grant
      </button>
    </>
  ),
}));
const projectId = ProjectId.make("example");
const actorId = SteeringAuthorId.make("alice");
const environmentId = EnvironmentId.make("local");
const requestId = "onboarding";
const members = [
  { actorId, displayName: "Alice", roles: ["pm"], locations: [] },
  {
    actorId: "bob",
    displayName: "Bob",
    roles: ["developer"],
    locations: [{ requestId, runId: "run-b" }],
  },
];
const team = {
  actorId,
  projectId,
  members,
  inbox: [{ requestId, unread: 1, assigned: 1, privateRevision: 0 }],
};
it.each(["factory-submit-access", "factory-request-permissions"])(
  "opens Role Policies for a PM following the %s link",
  async (hash) => {
    http.mockReset().mockResolvedValueOnce(Response.json(team));
    await using screen = await render(
      <TeamPanel
        environmentId={environmentId}
        projectId={projectId}
        actorId={actorId}
        roles={["pm"]}
        onInspect={vi.fn()}
      />,
      { router: "/#" + hash, locale: "es" },
    );
    await expect.element(screen.getByText("Bob")).toBeVisible();
    expect(screen.container.textContent).toContain("Equipo del proyecto");
    expect(screen.container.textContent).toContain("Miembros (2)");
    expect(screen.container.textContent).toContain("Alice (tú)");
    expect(screen.container.querySelector("#factory-submit-access")).not.toBeNull();
  },
);

it("refreshes the Team list immediately when a grant finishes during an older read", async () => {
  const older = Promise.withResolvers<Response>();
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ ...team, members: [members[0]] }))
    .mockReturnValueOnce(older.promise)
    .mockResolvedValueOnce(Response.json(team));
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["owner"]}
      onInspect={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("Members (1)")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await userEvent.click(screen.getByRole("button", { name: "Confirm grant" }));
  older.resolve(Response.json({ ...team, members: [] }));
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(3));
  await expect.element(screen.getByText("Members (2)")).toBeVisible();
});

it.each(["en", "de"] as const)(
  "shows which role ends in the main member directory (%s)",
  async (locale) => {
    const end = 1900000000000;
    const bob = {
      ...members[1],
      roles: ["pm", "developer"],
      expiresAtMsByRole: { developer: end },
    };
    http.mockReset().mockResolvedValueOnce(Response.json({ ...team, members: [bob] }));
    await using screen = await render(
      <TeamPanel
        environmentId={environmentId}
        projectId={projectId}
        actorId={actorId}
        roles={["owner"]}
        onInspect={vi.fn()}
      />,
      { locale },
    );
    await expect.element(screen.getByText("Bob")).toBeVisible();
    const row = screen.getByText("Bob").element().closest("li");
    const until = locale === "de" ? "Zugriff endet am" : "Access ends";
    expect(row?.textContent).toContain(
      "developer · " + until + " " + new Date(end).toLocaleString(),
    );
    expect(row?.textContent).not.toContain("pm · " + until);
    expect(row?.textContent).not.toContain("pm, developer");
    expect(screen.getByText("pm", { exact: true }).query()).not.toBeNull();
  },
);

it("labels an unnamed operator once in Team and once in usage", async () => {
  const operator = {
    actorId: "session:local-operator",
    displayName: "session:local-operator",
    roles: ["operator"],
    locations: [],
  };
  http.mockReset().mockImplementation(async (_, path) =>
    Response.json(
      path === "/api/factory/team"
        ? { ...team, members: [operator] }
        : {
            projectId,
            actorId,
            personal: null,
            shared: null,
            canManage: true,
            members: [{ ...operator, spentUsd: 0, pending: 0, turns: 0, maxCostUsd: null }],
          },
    ),
  );
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["owner"]}
      onInspect={vi.fn()}
    />,
  );
  await userEvent.click(screen.getByText("My setup agent and usage"));
  const input = screen.getByRole("spinbutton");
  await expect.element(input).toBeVisible();
  const usage = input.element().closest("form");
  const member = screen.container.querySelector("li");
  expect([member, usage].map((row) => row?.textContent?.split(operator.actorId).length)).toEqual([
    2, 2,
  ]);
  expect(member?.textContent).toContain("Operator");
  expect(usage?.textContent).toContain("Account");
});

it("updates an open usage panel when membership changes and keeps other limit drafts", async () => {
  let roster = members.slice(0, 1);
  let reads = 0;
  http.mockReset().mockImplementation(async (_, path) => {
    if (path === "/api/factory/team") return Response.json({ ...team, members: roster });
    reads++;
    return Response.json({
      projectId,
      actorId,
      personal: null,
      shared: null,
      canManage: true,
      members: roster.map(({ actorId, displayName }) => ({
        actorId,
        displayName,
        spentUsd: 0,
        pending: 0,
        turns: 0,
        maxCostUsd: null,
      })),
    });
  });
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["owner"]}
      onInspect={vi.fn()}
    />,
  );
  await userEvent.click(screen.getByText("My setup agent and usage"));
  const limit = (actor: string) =>
    screen.getByRole("spinbutton", { name: "Limit for " + actor + " in USD" });
  await userEvent.fill(limit("alice"), "5");
  roster = members;
  const grant = screen.getByRole("button", { name: "Confirm grant" });
  await userEvent.click(grant);
  await expect.element(screen.getByText("Members (2)")).toBeVisible();
  await expect.element(limit("bob")).toBeVisible();
  await userEvent.fill(limit("bob"), "10");
  roster = members.map((m) => ({ ...m, locations: [] }));
  await userEvent.click(grant);
  await vi.waitFor(() => expect(screen.getByText("Active on run run-b").query()).toBeNull());
  expect(reads).toBe(2);
  roster = members.slice(0, 1);
  await userEvent.click(grant);
  await expect.element(screen.getByText("Members (1)")).toBeVisible();
  await expect.element(limit("alice")).toHaveValue(5);
  expect(limit("bob").query()).toBeNull();
  roster = members;
  await userEvent.click(grant);
  await expect.element(limit("bob")).toHaveValue(null);
  expect(reads).toBe(4);
});

it("opens a scoped discussion, keeps it after the inbox clears, and hides it on identity change", async () => {
  const inspect = vi.fn();
  http.mockImplementation(async (_, path) =>
    Response.json(
      path === "/api/factory/team"
        ? team
        : {
            actorId,
            projectId,
            members,
            requestId,
            canEditShared: true,
            revision: 0,
            assigneeId: actorId,
            note: "",
            privateNote: "",
            privateRevision: 0,
            present: [],
            locations: [],
            events: [],
            readThrough: 0,
          },
    ),
  );
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["pm"]}
      onInspect={inspect}
    />,
  );
  await expect.element(screen.getByText("1 unread")).toBeVisible();
  expect(screen.container.textContent).toContain("No project owner");
  await userEvent.click(screen.getByText("Active on run run-b"));
  expect(inspect).toHaveBeenCalledWith(requestId);
  await userEvent.click(screen.getByText("Open discussion"));
  await expect.element(screen.getByText("Signed in as Alice")).toBeVisible();
  await userEvent.click(screen.getByText("Private note"));
  const note = screen.getByRole("textbox", { name: "Your private note" });
  await userEvent.fill(note, "Follow up with Bob");
  http.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await expect.element(screen.getByText(/Team access could not be verified/)).toBeVisible();
  expect(note.query()).toBeNull();
  http.mockResolvedValueOnce(
    Response.json({ ...team, inbox: [], members: [{ ...members[0], roles: ["owner"] }] }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await expect.element(screen.getByText("No requests need your attention.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("No project owner");
  await expect.element(screen.getByText("Signed in as Alice")).toBeVisible();
  expect(note.query()).not.toBeNull();
  expect(note.element()).toHaveValue("Follow up with Bob");
  http.mockResolvedValueOnce(Response.json({ ...team, actorId: "changed" }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await expect.element(screen.getByText(/Team access could not be verified/)).toBeVisible();
  await expect.element(screen.getByText("Signed in as Alice")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await userEvent.click(screen.getByText("Open discussion"));
  await userEvent.click(screen.getByText("Private note"));
  await expect.element(note).toHaveValue("");
  await userEvent.fill(note, "Second draft");
  http.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await expect.element(screen.getByText(/Team access could not be verified/)).toBeVisible();
  expect(screen.container.querySelector("textarea")).toBeNull();
});

it("names overdue holds and removes the alert after another client resolves it", async () => {
  const openChat = vi.fn();
  http.mockReset().mockResolvedValueOnce(
    Response.json({
      ...team,
      inbox: [
        {
          requestId,
          unread: 0,
          assigned: 0,
          privateRevision: 0,
          holdSinceMs: 1731650400000,
          ownerEscalationDueAtMs: 1731650820000,
        },
      ],
    }),
  );
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["owner"]}
      onOpenChat={openChat}
      onInspect={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("Open discussion")).toBeVisible();
  expect(screen.container.textContent).toContain("Hold escalated to you");
  expect(screen.container.textContent).toContain(new Date(1731650400000).toLocaleString());
  expect(screen.container.textContent).toContain("Owner escalation due");
  expect(screen.container.textContent).toContain(new Date(1731650820000).toLocaleString());
  http.mockResolvedValueOnce(
    Response.json({
      ...team,
      inbox: [
        {
          ...team.inbox[0],
          holdSinceMs: 1731650400000,
          quarantined: true,
          additionalEscalations: [
            { kind: "blocked", sinceMs: 1731650460000 },
            { kind: "stop", sinceMs: 1731650520000 },
          ],
        },
      ],
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await expect.element(screen.getByText(/Activity paused/)).toBeVisible();
  expect(screen.container.textContent).not.toContain("Owner escalation due");
  expect(screen.container.textContent).toContain("Blocked command escalated");
  expect(screen.container.textContent).toContain("Work restarted after a Stop");
  expect(screen.container.textContent).toContain(new Date(1731650460000).toLocaleString());
  expect(screen.container.textContent).toContain(new Date(1731650520000).toLocaleString());
  expect(screen.getByRole("button", { name: "Open discussion" }).elements()).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "Open chat" }));
  expect(openChat).toHaveBeenCalledWith(requestId);
  http.mockResolvedValueOnce(
    Response.json({
      ...team,
      inbox: [{ ...team.inbox[0], holdSinceMs: 1731650400000, escalationKind: "stop" }],
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await expect.element(screen.getByText(/Activity paused/)).not.toBeInTheDocument();
  await expect.element(screen.getByText(/Work restarted after a Stop/)).toBeVisible();
  expect(screen.container.textContent).not.toContain("Blocked command escalated");
  http.mockResolvedValueOnce(Response.json({ ...team, inbox: [] }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await expect.element(screen.getByText("No requests need your attention.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Hold escalated to you");
  expect(screen.getByRole("button", { name: "Open chat" }).query()).toBeNull();
});

it("releases the displayed quarantine once and refreshes the owner's inbox", async () => {
  const releases: unknown[] = [];
  const owners = [{ ...members[0], roles: ["owner"] }];
  http.mockReset().mockImplementation(async (_, path, init) => {
    const body = JSON.parse(String(init?.body));
    if (path === "/api/factory/team")
      return Response.json({
        ...team,
        members: owners,
        inbox: releases.length
          ? []
          : [{ ...team.inbox[0], quarantined: true, holdSinceMs: 1700000000123 }],
      });
    if (path !== "/api/factory/collaboration") return new Response(null, { status: 403 });
    if (body.action === "release") releases.push(body);
    return Response.json({
      actorId,
      projectId,
      members: owners,
      requestId,
      canEditShared: true,
      revision: 0,
      assigneeId: null,
      note: "",
      privateNote: "",
      privateRevision: 0,
      present: [],
      locations: [],
      events: [],
      readThrough: 0,
      quarantine: releases.length ? undefined : { failedSequence: 83, canRelease: true },
    });
  });
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["owner"]}
      onInspect={vi.fn()}
      onOpenChat={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("Open discussion")).toBeVisible();
  expect(screen.container.textContent).toContain("Activity paused");
  expect(screen.getByRole("button", { name: "Open chat" }).query()).toBeNull();
  await userEvent.click(screen.getByText("Open discussion"));
  await expect.element(screen.getByText("Repair and release")).toBeVisible();
  http.mockResolvedValueOnce(new Response(null, { status: 423 }));
  await userEvent.click(screen.getByText("Repair and release"));
  expect(screen.container.textContent).toContain("Wait for the freeze or recovery to end");
  http.mockResolvedValueOnce(new Response(null, { status: 422 }));
  await userEvent.click(screen.getByText("Repair and release"));
  expect(screen.container.textContent).toContain(
    "Ask the server operator to verify the event history",
  );
  expect(releases).toEqual([]);
  await userEvent.click(screen.getByRole("button", { name: "Repair and release" }));
  await expect.element(screen.getByText("No requests need your attention.")).toBeVisible();
  expect(releases).toEqual([
    { action: "release", projectId, requestId, expectedActorId: actorId, failedSequence: 83 },
  ]);
  expect(screen.getByRole("button", { name: "Repair and release" }).query()).toBeNull();
});

it("browses older inbox pages, refreshes in place and returns to the newest requests", async () => {
  const next = { requestId, latest: 1, assigned: 1 };
  const older = {
    ...team,
    inbox: [{ requestId: "older", assigned: 0, unread: 0, privateRevision: 2 }],
  };
  const teamReads: unknown[] = [];
  http.mockReset().mockImplementation(async (_, path, init) => {
    if (path !== "/api/factory/team") return new Response(null, { status: 403 });
    const body = JSON.parse(String(init?.body));
    teamReads.push(body);
    return Response.json(body.after ? older : { ...team, next });
  });
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["pm"]}
      onInspect={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("1 unread")).toBeVisible();
  expect(screen.getByText("Next requests").query()).not.toBeNull();
  await userEvent.click(screen.getByText("Next requests"));
  await expect.element(screen.getByText("older")).toBeVisible();
  expect(screen.getByText("Next requests").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }).first());
  await vi.waitFor(() => expect(teamReads).toHaveLength(3));
  expect(teamReads[2]).toEqual({ projectId, expectedActorId: actorId, after: next });
  await userEvent.click(screen.getByText("Previous requests"));
  await expect.element(screen.getByText("1 unread")).toBeVisible();
  expect(teamReads.at(-1)).toEqual({ projectId, expectedActorId: actorId });
});

it.each([200, 409])("syncs the inbox after a snooze response (%i)", async (result) => {
  let through = 0;
  let reads = 0;
  let snoozed = false;
  let deferRevision = 0;
  const commands: unknown[] = [];
  http.mockReset().mockImplementation(async (_, path, init) => {
    const body = JSON.parse(String(init?.body));
    if (path === "/api/factory/team") {
      reads++;
      return Response.json({
        ...team,
        snoozed: !!body.snoozed,
        inbox: through || !!body.snoozed !== snoozed ? [] : team.inbox,
      });
    }
    if (path !== "/api/factory/collaboration") return new Response(null, { status: 403 });
    if (body.action === "read") through = body.through;
    if (body.action === "defer") {
      commands.push(body);
      snoozed = body.snoozed;
      deferRevision++;
    }
    return Response.json(
      {
        actorId,
        deferredUntilMs: snoozed ? Date.now() + 3600000 : null,
        deferRevision,
        projectId,
        members,
        requestId,
        canEditShared: true,
        revision: 0,
        assigneeId: null,
        note: "",
        privateNote: "",
        privateRevision: 0,
        present: [],
        locations: [],
        events: [
          {
            id: 2,
            actorId: "bob",
            kind: "comment",
            text: "Can you review?",
            mentions: [actorId],
            assigneeId: null,
            atMs: 1,
          },
        ],
        readThrough: through,
      },
      { status: body.action === "defer" && body.snoozed ? result : 200 },
    );
  });
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["pm"]}
      onInspect={vi.fn()}
    />,
  );
  await userEvent.click(screen.getByText("Open discussion"));
  await expect.element(screen.getByText("Can you review?")).toBeVisible();
  expect(screen.getByText("Snooze my reminder for 1 hour").query()).not.toBeNull();
  const beforeSnooze = reads;
  await userEvent.click(screen.getByText("Snooze my reminder for 1 hour"));
  await expect.element(screen.getByText("Unsnooze")).toBeVisible();
  expect(reads).toBe(beforeSnooze + 1);
  expect(screen.container.textContent).not.toContain(
    "Review the latest version before saving your draft",
  );
  await expect.element(screen.getByText("No requests need your attention.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Snoozed" }));
  await expect.element(screen.getByText("1 unread")).toBeVisible();
  await userEvent.click(screen.getByText("Unsnooze"));
  await expect.element(screen.getByText("No snoozed requests.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Snoozed" }));
  await expect.element(screen.getByText("1 unread")).toBeVisible();
  expect(commands).toEqual(
    [true, false].map((snoozed, revision) => ({
      action: "defer",
      projectId,
      requestId,
      expectedActorId: actorId,
      through: 2,
      snoozed,
      revision,
    })),
  );
  const beforeRead = reads;
  await userEvent.click(screen.getByText("Mark read"));
  await vi.waitFor(() => expect(reads).toBe(beforeRead + 1));
  await expect.element(screen.getByText("No requests need your attention.")).toBeVisible();
  await expect.element(screen.getByText("Can you review?")).toBeVisible();
});

it("manages members from the one Team list and asks Role Policies to review them", async () => {
  const owner = { ...members[0], roles: ["owner"] };
  http
    .mockReset()
    .mockImplementation(async () => Response.json({ ...team, members: [owner, members[1]] }));
  roleChanges.revoke
    .mockReset()
    .mockResolvedValueOnce({ _tag: "Success", value: { revoked: true, remainingRoles: [] } });
  await using screen = await render(
    <TeamPanel
      projectName="Bakery"
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["owner"]}
      onInspect={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("Bob")).toBeVisible();
  expect(screen.getByTestId("org-project").element().textContent).toBe("Bakery");
  expect(screen.getByTestId("org-roster").element().textContent).toBe("hidden");
  expect(screen.getByRole("button", { name: "Remove Alice from project" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Change role for Bob" }).query()).not.toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Review bob" }));
  expect(screen.getByTestId("org-review").element().textContent).toBe("bob");
  await userEvent.click(screen.getByRole("button", { name: "Remove Bob from project" }));
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog.getByText("Remove Bob from this project?")).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "Remove from project" }));
  expect(roleChanges.revoke).toHaveBeenCalledExactlyOnceWith(expect.anything(), environmentId, {
    projectId,
    actorId: "bob",
    expectedRoles: ["developer"],
  });
  await expect.element(screen.getByText("Bob was removed from the project.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Confirm grant" }));
  await expect
    .element(screen.getByText("Bob was removed from the project."))
    .not.toBeInTheDocument();
});

it("offers a PM review but no member changes on the Team list", async () => {
  http.mockReset().mockImplementation(async () => Response.json(team));
  await using screen = await render(
    <TeamPanel
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      roles={["pm"]}
      onInspect={vi.fn()}
    />,
  );
  await expect.element(screen.getByText("Bob")).toBeVisible();
  expect(screen.getByRole("button", { name: "Review bob" }).query()).not.toBeNull();
  expect(screen.getByRole("button", { name: "Change role for Bob" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Remove Bob from project" }).query()).toBeNull();
});
