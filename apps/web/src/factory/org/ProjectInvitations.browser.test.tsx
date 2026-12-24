import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRolesError } from "@t3tools/contracts/factoryRoles";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import { JoinProject, ManageProjectInvitations, TeamInvitationReview } from "./ProjectInvitations";
const http = vi.hoisted(() => vi.fn<typeof import("../factoryHttp").fetchFactoryHttp>());
vi.mock(import("../factoryHttp"), () => ({ fetchFactoryHttp: http }));
const access = vi.hoisted(() => ({ level: "allowed", primary: false }));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => (access.primary ? environmentId : null),
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => access.level === "allowed",
  useEnvironmentScopeDenied: () => access.level === "denied",
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProject: (ref) =>
    ref?.environmentId === environmentId && ref.projectId === projectId
      ? ({ title: "Storefront" } as never)
      : null,
}));
const caller = vi.hoisted(() => ({ data: null as unknown, failure: null as unknown }));
const roster = vi.hoisted(() => ({ data: null as unknown, input: null as unknown }));
vi.mock(import("../fleet/fleetRpc"), async (original) => ({
  ...(await original()),
  factoryRolesEnvironment: {
    whoami: (args: unknown) => ({ kind: "whoami", args }),
    listProjectMembers: (args: unknown) => ({ kind: "roster", args }),
  } as never,
}));
vi.mock(import("../ideation/StartFactoryRequest"), async (original) => ({
  ...(await original()),
  StartFactoryRequest: ({ project, actorId }) =>
    actorId ? (
      <button type="button">{`New request in ${project.title} as ${actorId}`}</button>
    ) : null,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (atom: unknown) => {
    const query = atom as { kind: string; args: { input: unknown } } | null;
    if (access.primary && query && !query.kind) {
      return {
        data: {
          serverExposureState: {
            mode: "network-accessible",
            endpointUrl: "http://192.168.1.42:3773",
          },
        },
        error: null,
        isPending: false,
      } as never;
    }
    if (query?.kind === "roster") {
      roster.input = query.args.input;
      return { data: roster.data, error: null, isPending: !roster.data } as never;
    }
    return {
      data: caller.data,
      failure: caller.failure,
      error: null,
      isPending: !caller.data && !caller.failure,
    } as never;
  },
}));
const environmentId = EnvironmentId.make("machine-alpha");
const projectId = ProjectId.make("alpha");
const token = "q".repeat(43);
const recipient = "a".repeat(64);

function openInvitationLink(): Disposable {
  const previous = window.location.href;
  window.history.replaceState(window.history.state, "", "#factory-invite=" + token);
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}
async function followInvitationReplacement(screen: Awaited<ReturnType<typeof render>>) {
  expect(window.location.hash).toBe("#factory-join");
  // Memory history does not observe the browser's replaceState.
  await act(async () => {
    screen.router?.history.replace("/settings/access?machine=machine-alpha" + window.location.hash);
  });
}

const invitation = {
  inviteId: "i1",
  projectId,
  role: "developer",
  guestDurationMs: 86400000,
  expiresAtMs: 1765000010000,
  recipientSuffix: recipient.slice(-8),
};
it("waits for access and explains a read-only invitation before the recipient acts", async () => {
  const again = Promise.withResolvers<Response>();
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }))
    .mockReturnValueOnce(again.promise);
  const form = () => <JoinProject environmentId={environmentId} />;
  access.level = "checking";
  try {
    await using screen = await render(form(), {
      router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
    });
    const review = screen.getByRole("button", { name: "Review invitation" });
    expect(review.query()).toBeNull();
    await expect.element(screen.getByText("Checking access…")).toBeVisible();
    access.level = "denied";
    await screen.rerender(form());
    await expect.element(screen.getByText(/read-only connection.*administrator/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy my invitation ID" }).query()).toBeNull();
    expect(review.query()).toBeNull();
    expect(http).not.toHaveBeenCalled();
    access.level = "allowed";
    await screen.rerender(form());
    const accept = screen.getByRole("button", { name: "Accept invitation" });
    await expect.element(accept).toBeEnabled();
    access.level = "denied";
    await screen.rerender(form());
    expect(accept.query()).toBeNull();
    access.level = "allowed";
    await screen.rerender(form());
    expect(accept.query()).toBeNull();
    await expect.element(review).toBeDisabled();
    expect(http).toHaveBeenCalledTimes(2);
    again.resolve(Response.json({ invitation, displayName: "Alice" }));
    await expect.element(accept).toBeEnabled();
  } finally {
    access.level = "allowed";
  }
});

it("opens the correct machine’s join form without fetching an ID until requested", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ recipient, sessionBound: false, actorId: null, displayName: null }),
    );
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-join",
  });
  const panel = screen.container.querySelector("details");
  expect(panel?.open).toBe(true);
  expect(http).not.toHaveBeenCalled();
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await userEvent.click(screen.getByRole("button", { name: "Copy my invitation ID" }));
  await expect.element(screen.getByLabelText("My invitation ID")).toHaveValue(recipient);
  expect(copy).toHaveBeenCalledExactlyOnceWith(recipient);
  await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(http).toHaveBeenCalledTimes(1);
  expect(http.mock.calls[0]?.[0]).toBe(environmentId);
  await screen.rerender(<JoinProject key="beta" environmentId={EnvironmentId.make("beta")} />);
  expect(screen.container.querySelector("details")?.open).toBe(false);
});

it("keeps the invitation ID on screen to copy by hand when the clipboard refuses", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ recipient, sessionBound: false, actorId: null, displayName: null }),
    );
  using _copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-join",
  });
  await userEvent.click(screen.getByRole("button", { name: "Copy my invitation ID" }));
  await expect.element(screen.getByLabelText("My invitation ID")).toHaveValue(recipient);
  await expect.element(screen.getByText("Select the text and copy it manually.")).toBeVisible();
});

it("withdraws a stale invitation ID during a failed lookup and lets the member retry", async () => {
  const pending = Promise.withResolvers<Response>();
  const current = { recipient, sessionBound: true, actorId: "alice", displayName: "Alice" };
  const next = "b".repeat(64);
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json(current))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json({ ...current, recipient: next }));
  using _copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await using screen = await render(<JoinProject environmentId={environmentId} />);
  await userEvent.click(screen.getByText("Join a Factory project"));
  const show = screen.getByRole("button", { name: "Copy my invitation ID" });
  const id = screen.getByLabelText("My invitation ID");
  await userEvent.click(show);
  await expect.element(id).toHaveValue(recipient);
  await userEvent.click(show);
  const copiedWhileChecking = !!screen.getByRole("button", { name: "Copy ID" }).query();
  pending.resolve(new Response(null, { status: 503 }));
  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).not.toContain("expired");
  expect(alert.element().textContent).toContain("load your invitation ID");
  expect(copiedWhileChecking).toBe(false);
  expect(id.query()).toBeNull();
  expect(screen.getByLabelText("Factory display name").query()).toBeNull();
  await userEvent.click(show);
  await expect.element(id).toHaveValue(next);
  expect(alert.query()).toBeNull();
  expect(http).toHaveBeenCalledTimes(3);
});

it("opens an incomplete invitation with recovery guidance and only reviews a complete code", async () => {
  http.mockReset();
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token.slice(0, -1),
  });
  expect(screen.container.querySelector("details")?.open).toBe(true);
  const review = screen.getByRole("button", { name: "Review invitation" });
  const field = screen.getByLabelText("Invitation link or code");
  expect(review.element()).toBeDisabled();
  expect(screen.getByRole("alert").element().textContent).toContain("complete invitation");
  await userEvent.fill(field, recipient);
  expect(field.element()).toHaveAttribute("aria-invalid", "true");
  expect(review.element()).toBeDisabled();
  await userEvent.fill(field, token);
  expect(screen.getByRole("alert").query()).toBeNull();
  expect(review.element()).toBeEnabled();
  expect(http).not.toHaveBeenCalled();
});

it("keeps a pasted invitation on its own machine before review", async () => {
  http.mockReset().mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }));
  await using screen = await render(<JoinProject environmentId={environmentId} />);
  await userEvent.click(screen.getByText("Join a Factory project"));
  const field = screen.getByLabelText("Invitation link or code");
  const review = screen.getByRole("button", { name: "Review invitation" });
  const link = (machine: string) =>
    "https://app.example/settings/access?machine=" + machine + "#factory-invite=" + token;
  await userEvent.fill(field, link("machine-beta"));
  expect(review.element()).toBeDisabled();
  expect(screen.getByRole("alert").element().textContent).toContain("another machine");
  expect(http).not.toHaveBeenCalled();
  await userEvent.fill(field, link(environmentId));
  expect(screen.getByRole("alert").query()).toBeNull();
  await userEvent.click(review);
  expect(http).toHaveBeenCalledExactlyOnceWith(
    environmentId,
    "/api/factory/invitations",
    expect.objectContaining({ body: JSON.stringify({ action: "inspect", token }) }),
  );
});

it("withdraws the previous invitation ID when the next review belongs to a different account", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({
        recipient: "b".repeat(64),
        sessionBound: true,
        actorId: "bob",
        displayName: "Bob",
      }),
    )
    .mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }));
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-join",
  });
  await userEvent.click(screen.getByText("Copy my invitation ID"));
  await userEvent.fill(screen.getByLabelText("Invitation link or code"), token);
  await userEvent.click(screen.getByText("Review invitation"));
  await expect.element(screen.getByLabelText("Display name", { exact: true })).toHaveValue("Alice");
  expect(screen.getByLabelText("My invitation ID").query()).toBeNull();
  expect(screen.getByText("Copy ID").query()).toBeNull();
});

it.each(["review", "receipt", "existing role"])(
  "clears the previous account’s invitation %s when the invitation ID changes",
  async (stage) => {
    const next = "b".repeat(64);
    http
      .mockReset()
      .mockResolvedValueOnce(
        stage === "existing role"
          ? Response.json({ error: "already_member", projectId }, { status: 409 })
          : Response.json({ invitation, displayName: "Alice" }),
      );
    if (stage === "receipt")
      http.mockResolvedValueOnce(
        Response.json({ actorId: "alice", projectId, role: invitation.role, expiresAtMs: null }),
      );
    http.mockResolvedValueOnce(
      Response.json({ recipient: next, sessionBound: true, actorId: "bob", displayName: "Bob" }),
    );
    await using screen = await render(<JoinProject environmentId={environmentId} />, {
      router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
    });
    if (stage === "receipt") {
      await userEvent.click(screen.getByText("Accept invitation"));
      await expect.element(screen.getByText(/Joined Storefront/)).toBeVisible();
    }
    await userEvent.click(screen.getByText("Copy my invitation ID"));
    await expect.element(screen.getByLabelText("My invitation ID")).toHaveValue(next);
    expect(screen.container.textContent).not.toContain("Storefront");
    expect(screen.getByText("Accept invitation").query()).toBeNull();
    expect(screen.getByText("Open Factory workspace").query()).toBeNull();
    await expect.element(screen.getByLabelText("Invitation link or code")).toHaveValue("");
  },
);

it.each(["review", "receipt"])(
  "withdraws the invitation %s when the machine can no longer confirm the account",
  async (stage) => {
    using _link = openInvitationLink();
    http.mockReset().mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }));
    if (stage === "receipt")
      http.mockResolvedValueOnce(
        Response.json({
          actorId: "alice",
          projectId,
          role: invitation.role,
          expiresAtMs: invitation.expiresAtMs,
        }),
      );
    http.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await using screen = await render(<JoinProject environmentId={environmentId} />, {
      router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
    });
    await expect.element(screen.getByText("Accept invitation")).toBeVisible();
    if (stage === "receipt") {
      await userEvent.click(screen.getByText("Accept invitation"));
      await expect.element(screen.getByText(/Joined Storefront/)).toBeVisible();
    }
    await userEvent.click(screen.getByText("Copy my invitation ID"));
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Storefront");
    expect(screen.getByText("Accept invitation").query()).toBeNull();
    expect(screen.getByText("Open Factory workspace").query()).toBeNull();
    expect(window.location.hash).toBe("#factory-join");
    await expect.element(screen.getByLabelText("Invitation link or code")).toHaveValue("");
    expect(http).toHaveBeenCalledTimes(stage === "receipt" ? 3 : 2);
  },
);

it.each(["review", "accept", "profile"])(
  "drops the previous profile when sign-in expires during %s",
  async (step) => {
    using _link = openInvitationLink();
    using _copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
    http
      .mockReset()
      .mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }))
      .mockResolvedValueOnce(
        Response.json({ recipient, sessionBound: true, actorId: "alice", displayName: "Alice" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    await using screen = await render(<JoinProject environmentId={environmentId} />, {
      router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
    });
    await expect.element(screen.getByText("Accept invitation")).toBeVisible();
    await userEvent.click(screen.getByText("Copy my invitation ID"));
    await expect.element(screen.getByText("Copy ID")).toBeVisible();
    if (step === "review") {
      await userEvent.fill(screen.getByLabelText("Invitation link or code"), "b".repeat(43));
      await userEvent.click(screen.getByText("Review invitation"));
    }
    if (step === "accept") await userEvent.click(screen.getByText("Accept invitation"));
    if (step === "profile") {
      await userEvent.fill(screen.getByLabelText("Factory display name"), "Ali");
      await userEvent.click(screen.getByText("Save display name"));
    }
    await vi.waitFor(() =>
      expect(screen.getByText("Copy my invitation ID").element()).toBeEnabled(),
    );
    expect(screen.getByText("Copy ID").query()).toBeNull();
    expect(screen.getByText("Accept invitation").query()).toBeNull();
    expect(screen.getByText("Open Factory workspace").query()).toBeNull();
    expect(screen.getByRole("alert").element().textContent).toContain("Factory sign-in");
    expect(screen.getByRole("alert").element().textContent).toContain("permission to operate");
    expect(window.location.hash).toBe("#factory-join");
    expect(http).toHaveBeenCalledTimes(3);
  },
);

it("requires a fresh review when another invitation opens on the same machine", async () => {
  const fresh = Promise.withResolvers<Response>();
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }))
    .mockReturnValueOnce(fresh.promise);
  const access = "/settings/access?machine=machine-alpha";
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: access + "#factory-invite=" + token,
  });
  const field = screen.getByLabelText("Invitation link or code");
  await expect.element(field).toHaveValue(token);
  const accept = screen.getByRole("button", { name: "Accept invitation" });
  await expect.element(accept).toBeVisible();
  const next = "b".repeat(43);
  screen.router?.history.push(access + "#factory-invite=" + next);
  await vi.waitFor(() => expect(accept.query()).toBeNull());
  await expect.element(field).toHaveValue(next);
  await expect.element(screen.getByRole("button", { name: "Review invitation" })).toBeDisabled();
  expect(http).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(http.mock.calls[1]?.[2]?.body)).token).toBe(next);
  fresh.resolve(Response.json({ invitation, displayName: "Alice" }));
  await expect.element(accept).toBeVisible();
});

it.each(["inspect", "accept"])(
  "discards an unavailable invitation at %s and requires review of a replacement",
  async (step) => {
    using _link = openInvitationLink();
    http.mockReset();
    if (step === "accept") {
      http.mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }));
    }
    http.mockResolvedValueOnce(Response.json({ error: "invitation_unavailable" }, { status: 410 }));
    await using screen = await render(<JoinProject environmentId={environmentId} />, {
      router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
    });
    const review = screen.getByRole("button", { name: "Review invitation" });
    const accept = screen.getByRole("button", { name: "Accept invitation" });
    if (step === "accept") await userEvent.click(accept);
    await followInvitationReplacement(screen);
    const alert = screen.getByRole("alert");
    await expect.element(alert).toBeVisible();
    expect(accept.query()).toBeNull();
    expect(screen.container.textContent).not.toContain("Storefront");
    expect(alert.element().textContent).toContain("ask a project owner for a new invitation");
    await expect.element(review).toBeDisabled();
    await userEvent.fill(screen.getByLabelText("Invitation link or code"), "b".repeat(43));
    expect(alert.query()).toBeNull();
    await expect.element(review).toBeEnabled();
    expect(http).toHaveBeenCalledTimes(step === "accept" ? 2 : 1);
  },
);

it("removes the original link when the recipient replaces the code by hand", async () => {
  using _link = openInvitationLink();
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  const field = screen.getByLabelText("Invitation link or code");
  await userEvent.fill(field, "r".repeat(43));
  await followInvitationReplacement(screen);
  await expect.element(field).toHaveValue("r".repeat(43));
});

it("leaves a newer invitation in the address bar when an old review fails", async () => {
  using _link = openInvitationLink();
  const pending = Promise.withResolvers<Response>();
  http.mockReset().mockReturnValueOnce(pending.promise);
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  const replacement = "#factory-invite=" + "r".repeat(43);
  window.history.replaceState(window.history.state, "", replacement);
  pending.resolve(Response.json({ error: "invitation_unavailable" }, { status: 410 }));
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(window.location.hash).toBe(replacement);
});

it("offers the reviewed Board after a lost acceptance reply without claiming success or replaying", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }))
    .mockRejectedValueOnce(new Error("Lost response"));
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  const open = screen.getByRole("link", { name: "Open Factory workspace" });
  expect(open.query()).toBeNull();
  await userEvent.click(screen.getByText("Accept invitation"));
  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(open.query()?.getAttribute("href")).toBe(
    "/workflows?env=machine-alpha&factoryProject=alpha&section=board",
  );
  expect(alert.element().textContent).toContain("before trying again");
  expect(screen.container.textContent).not.toContain("Joined Storefront");
  await userEvent.fill(screen.getByLabelText("Invitation link or code"), "b".repeat(43));
  expect(alert.query()).toBeNull();
  expect(open.query()).toBeNull();
  expect(http).toHaveBeenCalledTimes(2);
});

it.each(["inspect", "accept"])(
  "opens the existing project for a duplicate role at %s",
  async (step) => {
    using _link = openInvitationLink();
    http.mockReset();
    if (step === "accept") {
      http.mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }));
    }
    http.mockResolvedValueOnce(
      Response.json({ error: "already_member", projectId }, { status: 409 }),
    );
    await using screen = await render(<JoinProject environmentId={environmentId} />, {
      router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
    });
    const accept = screen.getByRole("button", { name: "Accept invitation" });
    if (step === "accept") await userEvent.click(accept);
    await followInvitationReplacement(screen);
    await expect.element(screen.getByText(/You already have this role/)).toBeVisible();
    expect(accept.query()).toBeNull();
    const link = screen.getByRole("link", { name: "Open Factory workspace" });
    expect(link.element().getAttribute("href")).toContain("env=machine-alpha&factoryProject=alpha");
    expect(http).toHaveBeenCalledTimes(step === "accept" ? 2 : 1);
  },
);

it.each([
  ["day", null],
  ["week", 86_400_000],
  ["permanent", 604_800_000],
] as const)(
  "withholds a link that doesn't match the selected %s membership",
  async (term, guestDurationMs) => {
    http
      .mockReset()
      .mockResolvedValueOnce(
        Response.json({ invitation: { ...invitation, guestDurationMs }, token }),
      );
    await using screen = await render(
      <ManageProjectInvitations
        environmentId={environmentId}
        projectId={projectId}
        disabled={false}
      />,
    );
    await userEvent.click(screen.getByText("Invite a teammate"));
    await userEvent.fill(screen.getByLabelText("Invitation ID"), recipient);
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Membership duration" }),
      term,
    );
    await userEvent.click(screen.getByRole("button", { name: "Create invitation" }));
    const copy = screen.getByRole("button", { name: "Copy invitation" });
    const alert = screen.getByRole("alert");
    await vi.waitFor(() => expect(copy.query() ?? alert.query()).not.toBeNull());
    expect(copy.query()).toBeNull();
    expect(alert.element().textContent).toContain("membership duration");
    expect(alert.element().textContent).toContain("Pending invitations");
    await expect.element(screen.getByLabelText("Invitation ID")).toHaveValue(recipient);
    expect(http).toHaveBeenCalledOnce();
  },
);

it("does not label an unknown membership duration as seven days during review", async () => {
  http.mockReset().mockResolvedValueOnce(
    Response.json({
      invitation: { ...invitation, guestDurationMs: 3_600_000 },
      displayName: "Alice",
    }),
  );
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  const accept = screen.getByRole("button", { name: "Accept invitation" });
  const alert = screen.getByRole("alert");
  await vi.waitFor(() => expect(accept.query() ?? alert.query()).not.toBeNull());
  expect(screen.container.textContent).not.toContain("7 days");
  expect(accept.query()).toBeNull();
  expect(alert.element().textContent).toContain("membership duration");
  expect(alert.element().textContent).toContain("ask a project owner");
  expect(http).toHaveBeenCalledOnce();
});

it("lets owners revoke an invitation with an unknown membership duration", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ invitations: [{ ...invitation, guestDurationMs: 3_600_000 }] }),
    )
    .mockResolvedValueOnce(Response.json({ revoked: true }));
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  await userEvent.click(screen.getByRole("button", { name: "Pending invitations" }));
  await expect.element(screen.getByText(/Membership duration · Unknown/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Revoke invitation" }));
  await expect.element(screen.getByText("No pending invitations.")).toBeVisible();
  expect(http).toHaveBeenCalledTimes(2);
});

it.each(["replace", "revoke"])(
  "hides a potentially invalid link if the %s reply is lost",
  async (action) => {
    http
      .mockReset()
      .mockResolvedValueOnce(Response.json({ invitation, token }))
      .mockResolvedValueOnce(Response.json({ invitations: [invitation] }))
      .mockRejectedValueOnce(new Error("Connection interrupted"));
    await using screen = await render(
      <ManageProjectInvitations
        environmentId={environmentId}
        projectId={projectId}
        disabled={false}
      />,
    );
    await userEvent.click(screen.getByText("Invite a teammate"));
    const id = screen.getByLabelText("Invitation ID");
    const create = screen.getByRole("button", { name: "Create invitation" });
    await userEvent.fill(id, recipient);
    await userEvent.click(create);
    await userEvent.click(screen.getByRole("button", { name: "Pending invitations" }));
    const revoke = screen.getByRole("button", { name: "Revoke invitation" });
    await expect.element(revoke).toBeVisible();
    const link = screen.getByLabelText("Invitation link or code");
    await expect.element(link).toBeVisible();
    if (action === "replace") {
      await userEvent.fill(id, recipient);
      const duration = screen.getByRole("combobox", { name: "Membership duration" });
      expect(duration.query()).not.toBeNull();
      await userEvent.selectOptions(duration, "week");
      await userEvent.click(create);
    } else {
      await userEvent.click(revoke);
    }
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(link.query()).toBeNull();
    expect(revoke.query()).toBeNull();
    expect(screen.getByRole("button", { name: "Copy invitation" }).query()).toBeNull();
    await expect.element(screen.getByRole("button", { name: "Pending invitations" })).toBeEnabled();
    expect(http).toHaveBeenCalledTimes(3);
  },
);

it.each([196, 266])(
  "keeps the owner’s invitation ID input usable in a %ipx Team form",
  async (width) => {
    await using screen = await render(
      <div style={{ width }} className="text-xs">
        <ManageProjectInvitations
          environmentId={environmentId}
          projectId={projectId}
          disabled={false}
        />
      </div>,
    );
    await userEvent.click(screen.getByText("Invite a teammate"));
    const field = screen.getByLabelText("Invitation ID");
    const role = screen.getByRole("combobox", { name: "Project role" });
    await userEvent.fill(field, recipient);
    await userEvent.selectOptions(role, "pm");
    const input = field.element().getBoundingClientRect();
    expect(input.width).toBeGreaterThanOrEqual(width - 4);
    expect(role.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(input.bottom);
    await expect.element(field).toHaveValue(recipient);
    await expect.element(screen.getByRole("button", { name: "Create invitation" })).toBeEnabled();
  },
);

it("rejects extra invitation ID characters instead of silently trimming them to another ID", async () => {
  http.mockReset().mockResolvedValueOnce(Response.json({ invitation, token }));
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  const field = screen.getByLabelText("Invitation ID");
  const create = screen.getByRole("button", { name: "Create invitation" });
  await userEvent.fill(field, recipient + "b");
  expect(create.element()).toBeDisabled();
  expect(screen.getByRole("alert").element().textContent).toContain("complete invitation ID");
  expect(http).not.toHaveBeenCalled();
  await userEvent.fill(field, " " + recipient + " ");
  expect(screen.getByRole("alert").query()).toBeNull();
  await userEvent.click(create);
  expect(JSON.parse(String(http.mock.calls[0]?.[2]?.body)).recipient).toBe(recipient);
});

it("offers manual copying for a confirmed invitation without carrying feedback to a replacement", async () => {
  using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
  const oldCopy = Promise.withResolvers<void>();
  using write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Clipboard unavailable"))
    .mockReturnValueOnce(oldCopy.promise)
    .mockResolvedValueOnce(undefined);
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, token }))
    .mockResolvedValueOnce(
      Response.json({ invitation: { ...invitation, inviteId: "i2" }, token: "z".repeat(43) }),
    );
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  await userEvent.fill(screen.getByLabelText("Invitation ID"), recipient);
  const create = screen.getByRole("button", { name: "Create invitation" });
  await userEvent.click(create);
  const copy = screen.getByRole("button", { name: "Copy invitation" });
  const field = screen.getByLabelText("Invitation link or code");
  await userEvent.click(copy);
  const input = field.element() as HTMLInputElement;
  expect(screen.getByRole("alert").element().textContent).toContain("copy it manually");
  expect(screen.container.textContent).not.toContain("Action unconfirmed");
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(input.value.length);
  expect(http).toHaveBeenCalledTimes(1);
  await userEvent.click(copy);
  await userEvent.fill(screen.getByLabelText("Invitation ID"), recipient);
  await userEvent.click(create);
  await expect.element(field).toHaveValue("z".repeat(43));
  oldCopy.resolve();
  await oldCopy.promise;
  await userEvent.click(copy);
  expect(write).toHaveBeenLastCalledWith((field.element() as HTMLInputElement).value);
  await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(screen.getByRole("alert").query()).toBeNull();
  expect(http).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  "clears a completed invitation without a manual refresh (list open %s)",
  async (listed) => {
    http.mockReset().mockResolvedValueOnce(Response.json({ invitation, token }));
    if (listed) http.mockResolvedValueOnce(Response.json({ invitations: [invitation] }));
    http.mockResolvedValueOnce(Response.json({ invitations: [] }));
    await using screen = await render(
      <ManageProjectInvitations
        environmentId={environmentId}
        projectId={projectId}
        disabled={false}
      />,
    );
    await userEvent.click(screen.getByText("Invite a teammate"));
    await userEvent.fill(screen.getByLabelText("Invitation ID"), recipient);
    using _timers = fakeTimers();
    const click = (name: string) =>
      act(() => (screen.getByRole("button", { name }).element() as HTMLButtonElement).click());
    await click("Create invitation");
    if (listed) await click("Pending invitations");
    const copy = screen.getByRole("button", { name: "Copy invitation" });
    expect(copy.query()).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await screen.rerender(
      <ManageProjectInvitations
        environmentId={environmentId}
        projectId={projectId}
        disabled={true}
      />,
    );
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(copy.query()).toBeNull();
    expect(screen.getByRole("button", { name: "Revoke invitation" }).query()).toBeNull();
    expect(screen.getByText("No pending invitations.").query()).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(http).toHaveBeenCalledTimes(listed ? 3 : 2);
  },
);

it("shows another owner's new invitation in an open, initially empty list", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitations: [] }))
    .mockResolvedValueOnce(Response.json({ invitations: [invitation] }));
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  using _timers = fakeTimers();
  await act(() => {
    (
      screen.getByRole("button", { name: "Pending invitations" }).element() as HTMLButtonElement
    ).click();
  });
  const empty = screen.getByText("No pending invitations.");
  expect(empty.query()).not.toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(16_000));
  expect(empty.query()).toBeNull();
  expect(screen.getByRole("button", { name: "Revoke invitation" }).query()).not.toBeNull();
  expect(http).toHaveBeenCalledTimes(2);
});

it("withdraws the empty list claim when the next invitation check fails", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitations: [] }))
    .mockRejectedValueOnce(new Error("Offline"));
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  const list = screen.getByRole("button", { name: "Pending invitations" });
  const empty = screen.getByText("No pending invitations.");
  await userEvent.click(list);
  await expect.element(empty).toBeVisible();
  await userEvent.click(list);
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(empty.query()).toBeNull();
});

it("keeps a link hidden until a failed pending invitation check recovers", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, token }))
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(Response.json({ invitations: [invitation] }));
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  await userEvent.fill(screen.getByLabelText("Invitation ID"), recipient);
  await userEvent.click(screen.getByRole("button", { name: "Create invitation" }));
  const list = screen.getByRole("button", { name: "Pending invitations" });
  const copy = screen.getByRole("button", { name: "Copy invitation" });
  await userEvent.click(list);
  expect(copy.query()).toBeNull();
  expect(screen.getByRole("alert").element().textContent).toContain("Pending invitations");
  await userEvent.click(list);
  await expect.element(copy).toBeVisible();
  expect(screen.getByRole("alert").query()).toBeNull();
});

it("never hides a replacement invitation when an older refresh finishes late", async () => {
  const oldList = Promise.withResolvers<Response>();
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, token }))
    .mockReturnValueOnce(oldList.promise)
    .mockResolvedValueOnce(
      Response.json({ invitation: { ...invitation, inviteId: "i2" }, token: "z".repeat(43) }),
    );
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  const field = screen.getByLabelText("Invitation ID");
  await userEvent.fill(field, recipient);
  using _timers = fakeTimers();
  const create = () =>
    act(() =>
      (
        screen.getByRole("button", { name: "Create invitation" }).element() as HTMLButtonElement
      ).click(),
    );
  await create();
  await act(() => vi.advanceTimersByTimeAsync(16_000));
  expect(http).toHaveBeenCalledTimes(2);
  await userEvent.fill(field, recipient);
  await create();
  await act(async () => {
    oldList.resolve(Response.json({ invitations: [] }));
    await oldList.promise;
  });
  expect(
    (screen.getByLabelText("Invitation link or code").element() as HTMLInputElement).value,
  ).toContain("z".repeat(43));
  const panel = screen.container.querySelector("details")!;
  await act(() => {
    panel.open = false;
  });
  await act(() => vi.advanceTimersByTimeAsync(31_000));
  expect(http).toHaveBeenCalledTimes(3);
});

it("revokes the invitation just created in one action without loading the pending list", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, token }))
    .mockResolvedValueOnce(Response.json({ revoked: true }));
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
    { locale: "es" },
  );
  expect(screen.container.textContent).toContain("Invitar a un compañero");
  await userEvent.click(screen.getByText("Invitar a un compañero"));
  expect(screen.container.textContent).toContain("Ajustes → Acceso");
  const id = screen.getByLabelText("ID de invitación");
  await userEvent.fill(id, recipient.slice(1));
  expect(screen.getByRole("alert").element().textContent).toContain("Ajustes → Acceso");
  await userEvent.fill(id, recipient);
  await userEvent.click(screen.getByRole("button", { name: "Crear invitación" }));
  const copy = screen.getByRole("button", { name: "Copiar invitación" });
  await expect.element(copy).toBeVisible();
  expect(screen.container.textContent).not.toContain("Configuración → Acceso");
  const revoke = screen.getByRole("button", { name: "Revocar invitación" });
  expect(revoke.query()).not.toBeNull();
  await userEvent.click(revoke);
  await expect.element(screen.getByText("Invitación revocada.")).toBeVisible();
  expect(copy.query()).toBeNull();
  expect(revoke.query()).toBeNull();
  expect(screen.getByText("No hay invitaciones pendientes.").query()).toBeNull();
  expect(http).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(http.mock.calls[1]?.[2]?.body))).toEqual({
    action: "revoke",
    projectId,
    inviteId: invitation.inviteId,
  });
});

it("creates a recipient-bound guest link and clears it on revocation", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, token }))
    .mockResolvedValueOnce(Response.json({ invitations: [invitation] }))
    .mockResolvedValueOnce(Response.json({ revoked: true }));
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
  );
  await userEvent.click(screen.getByText("Invite a teammate"));
  await userEvent.fill(screen.getByLabelText("Invitation ID"), recipient);
  await userEvent.click(screen.getByRole("button", { name: "Create invitation" }));
  const field = screen.getByLabelText("Invitation link or code");
  await expect.element(field).toBeVisible();
  // A localhost URL opens the recipient's own computer. Send the portable code instead.
  expect((field.element() as HTMLInputElement).value).toBe(token);
  expect(http).toHaveBeenCalledWith(
    environmentId,
    "/api/factory/invitations",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        action: "create",
        projectId,
        recipient,
        role: "developer",
        duration: "day",
      }),
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Pending invitations" }));
  await userEvent.click(screen.getByRole("button", { name: "Revoke invitation" }));
  await expect.element(screen.getByText("No pending invitations.")).toBeVisible();
  expect(screen.container.innerHTML).not.toContain(token);
});
it.each([true, false])(
  "shows and confirms PM submission access=%s on both sides of an invitation",
  async (submitWork) => {
    const pm = { ...invitation, role: "pm", submitWork };
    http
      .mockReset()
      .mockResolvedValueOnce(Response.json({ invitation: pm, token }))
      .mockResolvedValueOnce(Response.json({ invitation: pm, displayName: "Alice" }))
      .mockResolvedValueOnce(
        Response.json({ actorId: "alice", projectId, role: "pm", submitWork, expiresAtMs: null }),
      );
    await using screen = await render(
      <ManageProjectInvitations
        environmentId={environmentId}
        projectId={projectId}
        disabled={false}
      />,
    );
    await userEvent.click(screen.getByText("Invite a teammate"));
    const permission = screen.getByRole("checkbox", { name: "Can submit work to this project" });
    expect(permission.query()).toBeNull();
    await userEvent.fill(screen.getByLabelText("Invitation ID"), recipient);
    const role = screen.getByRole("combobox", { name: "Project role" });
    expect(role.query()).not.toBeNull();
    await userEvent.selectOptions(role, "pm");
    expect(permission.query()).not.toBeNull();
    await expect.element(permission).toBeChecked();
    if (!submitWork) await userEvent.click(permission);
    await userEvent.click(screen.getByRole("button", { name: "Create invitation" }));
    expect(http).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(http.mock.calls[0]?.[2]?.body))).toEqual({
      action: "create",
      recipient,
      projectId,
      role: "pm",
      duration: "day",
      submitWork,
    });
    await expect.element(screen.getByLabelText("Invitation link or code")).toBeVisible();
    await screen.rerender(<JoinProject environmentId={environmentId} />);
    await userEvent.click(screen.getByText("Join a Factory project"));
    await userEvent.fill(screen.getByLabelText("Invitation link or code"), token);
    await userEvent.click(screen.getByRole("button", { name: "Review invitation" }));
    await expect.element(screen.getByRole("button", { name: "Accept invitation" })).toBeVisible();
    expect(screen.container.textContent).toContain(
      submitWork
        ? "Can submit work to this project"
        : "This invitation does not grant submission access.",
    );
    expect(http).toHaveBeenCalledTimes(2);
    expect(screen.container.textContent).toContain("Storefront");
    const open = screen.getByRole("link", { name: "Open Factory workspace" });
    expect(open.query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Accept invitation" }));
    await expect.element(screen.getByText(/Joined Storefront as Project manager/)).toBeVisible();
    expect(open.element().getAttribute("href")).toBe(
      "/workflows?env=machine-alpha&factoryProject=alpha&section=board",
    );
  },
);

it("shows the recipient the role, duration, acceptance and Board link in Spanish", async () => {
  const pm = { ...invitation, role: "pm", submitWork: true };
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation: pm, displayName: "Alice" }))
    .mockResolvedValueOnce(
      Response.json({
        actorId: "alice",
        projectId,
        role: "pm",
        submitWork: true,
        expiresAtMs: 1900000000000,
      }),
    );
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    locale: "es",
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  const accept = screen.getByText("Aceptar invitación");
  await expect.element(accept).toBeVisible();
  expect(screen.container.textContent).toContain("Responsable de proyecto · 24 horas");
  await userEvent.click(accept);
  const receipt = screen.getByRole("status");
  await expect.element(receipt).toBeVisible();
  expect(receipt.element().textContent).toContain("Te uniste a Storefront");
  expect(receipt.element().textContent).toContain("Responsable de proyecto");
  expect(receipt.element().textContent).toContain("El acceso finaliza");
  expect(
    screen.getByRole("link", { name: "Abrir el espacio de trabajo de Factory" }).query(),
  ).not.toBeNull();
  expect(screen.container.textContent).toContain("Revisar invitación");
  expect(http).toHaveBeenCalledTimes(2);
});

it("requires invitation review and explicit acceptance, clearing stale previews after edits", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ recipient, sessionBound: true, actorId: null, displayName: null }),
    )
    .mockResolvedValueOnce(Response.json({ invitation, displayName: null }))
    .mockResolvedValueOnce(Response.json({ invitation, displayName: null }))
    .mockResolvedValueOnce(
      Response.json({ actorId: "alice", projectId, role: "developer", expiresAtMs: 1765000010000 }),
    );
  await using screen = await render(<JoinProject environmentId={environmentId} />);
  await userEvent.click(screen.getByText("Join a Factory project"));
  await userEvent.click(screen.getByRole("button", { name: "Copy my invitation ID" }));
  await expect.element(screen.getByLabelText("My invitation ID")).toHaveValue(recipient);
  const field = screen.getByLabelText("Invitation link or code");
  await userEvent.fill(field, "https://app.example/settings/access#factory-invite=" + token);
  const review = screen.getByRole("button", { name: "Review invitation" });
  await userEvent.click(review);
  const join = screen.getByRole("button", { name: "Accept invitation" });
  await expect.element(join).toBeDisabled();
  await userEvent.fill(field, "bad");
  await expect.element(review).toBeDisabled();
  await userEvent.fill(field, token);
  await userEvent.click(review);
  const display = screen.getByLabelText("Display name");
  await userEvent.fill(display, "Al\u200Bice");
  await expect.element(join).toBeDisabled();
  await expect.element(display).toHaveAttribute("aria-invalid", "true");
  await expect.element(screen.getByText(/invisible formatting characters/)).toBeVisible();
  await userEvent.fill(display, "Alice");
  expect(screen.getByText(/invisible formatting characters/).query()).toBeNull();
  expect(http).toHaveBeenCalledTimes(3);
  await userEvent.click(join);
  await expect.element(screen.getByText(/Joined Storefront as Developer/)).toBeVisible();
  await expect.element(field).toHaveValue("");
  expect(http).toHaveBeenLastCalledWith(
    environmentId,
    "/api/factory/invitations",
    expect.objectContaining({
      body: JSON.stringify({ action: "accept", token, displayName: "Alice" }),
    }),
  );
});
it("labels a session account without repeating the ID in its profile", async () => {
  const actorId = "session:local-operator";
  http
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ recipient, actorId, displayName: actorId, sessionBound: true }),
    );
  await using screen = await render(<JoinProject environmentId={environmentId} />);
  await userEvent.click(screen.getByText("Join a Factory project"));
  await userEvent.click(screen.getByText("Copy my invitation ID"));
  await expect.element(screen.getByLabelText("Factory display name")).toHaveValue("");
  expect(screen.container.textContent).toContain("Account · " + actorId);
  expect(screen.container.textContent?.split(actorId)).toHaveLength(2);
});

it("keeps the reviewed invitation in sync when the recipient renames their account", async () => {
  using _link = openInvitationLink();
  const profile = { recipient, actorId: "alice", displayName: "Alice", sessionBound: true };
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }))
    .mockResolvedValueOnce(Response.json(profile))
    .mockResolvedValueOnce(Response.json({ ...profile, displayName: "Ali" }))
    .mockResolvedValueOnce(
      Response.json({ actorId: "alice", projectId, role: invitation.role, expiresAtMs: null }),
    );
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  const reviewed = screen.getByLabelText("Display name", { exact: true });
  await expect.element(reviewed).toHaveValue("Alice");
  await userEvent.click(screen.getByText("Copy my invitation ID"));
  await userEvent.fill(screen.getByLabelText("Factory display name"), "Ali");
  await userEvent.click(screen.getByText("Save display name"));
  await expect.element(screen.getByText(/Display name updated/)).toBeVisible();
  expect((reviewed.element() as HTMLInputElement).value).toBe("Ali");
  await expect.element(reviewed).toBeDisabled();
  await userEvent.click(screen.getByText("Accept invitation"));
  await followInvitationReplacement(screen);
  await expect.element(screen.getByText(/Joined Storefront as Developer/)).toBeVisible();
  expect(http.mock.calls.at(-1)?.[2]?.body).toBe(
    JSON.stringify({ action: "accept", token, displayName: "Ali" }),
  );
  expect(http).toHaveBeenCalledTimes(4);
});

it.each([true, false])(
  "refreshes a conflicting display name without resubmitting the draft (same account %s)",
  async (sameAccount) => {
    const profile = { recipient, actorId: "alice", displayName: "Alice", sessionBound: true };
    http
      .mockReset()
      .mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }))
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(Response.json({ error: "profile_changed" }, { status: 409 }))
      .mockResolvedValueOnce(
        Response.json(
          sameAccount
            ? { ...profile, displayName: "Ally" }
            : { ...profile, actorId: "bob", recipient: "b".repeat(64), displayName: "Bob" },
        ),
      );
    using _copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using screen = await render(<JoinProject environmentId={environmentId} />, {
      router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
    });
    await userEvent.click(screen.getByText("Copy my invitation ID"));
    const display = screen.getByLabelText("Factory display name");
    await userEvent.fill(display, "Ali");
    await userEvent.click(screen.getByText("Save display name"));
    await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(4));
    expect(http.mock.calls.at(-1)?.[2]?.body).toBe(JSON.stringify({ action: "identity" }));
    if (!sameAccount) {
      await expect.element(screen.getByRole("alert")).toBeVisible();
      expect(screen.getByText("Accept invitation").query()).toBeNull();
      expect(screen.getByText("Save display name").query()).toBeNull();
      expect(screen.getByLabelText("My invitation ID").query()).toBeNull();
      return;
    }
    await expect.element(screen.getByText(/display name changed elsewhere/)).toBeVisible();
    await expect.element(display).toHaveValue("Ali");
    await expect
      .element(screen.getByLabelText("Display name", { exact: true }))
      .toHaveValue("Ally");
    http.mockResolvedValueOnce(Response.json({ ...profile, displayName: "Ali" }));
    await userEvent.click(screen.getByText("Save display name"));
    expect(http.mock.calls.at(-1)?.[2]?.body).toBe(
      JSON.stringify({
        action: "profile",
        expectedActorId: "alice",
        previousName: "Ally",
        displayName: "Ali",
      }),
    );
    await expect.element(screen.getByText(/Display name updated/)).toBeVisible();
  },
);

it("binds a display name change to the loaded user and previous name", async () => {
  const profile = { recipient, actorId: "alice", displayName: "Alice", sessionBound: true };
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json(profile))
    .mockResolvedValueOnce(Response.json({ ...profile, displayName: "Ali" }));
  await using screen = await render(<JoinProject environmentId={environmentId} />);
  await userEvent.click(screen.getByText("Join a Factory project"));
  await userEvent.click(screen.getByText("Copy my invitation ID"));
  const display = screen.getByLabelText("Factory display name");
  await userEvent.fill(display, "Al\u200Bi");
  await expect.element(screen.getByText("Save display name")).toBeDisabled();
  await expect.element(display).toHaveAttribute("aria-invalid", "true");
  await expect.element(screen.getByText(/invisible formatting characters/)).toBeVisible();
  await userEvent.fill(display, "Ali");
  await userEvent.click(screen.getByText("Save display name"));
  await expect.element(screen.getByText(/Display name updated/)).toBeVisible();
  expect(http.mock.calls.at(-1)?.[2]?.body).toBe(
    JSON.stringify({
      action: "profile",
      expectedActorId: "alice",
      previousName: "Alice",
      displayName: "Ali",
    }),
  );
});

it("reviews a valid invitation link on open without an extra press", async () => {
  using _link = openInvitationLink();
  http.mockReset().mockResolvedValueOnce(Response.json({ invitation, displayName: null }));
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  const accept = screen.getByRole("button", { name: "Accept invitation" });
  await expect.element(accept).toBeVisible();
  expect(screen.container.textContent).toContain("Storefront");
  expect(screen.container.textContent).toContain("Developer");
  expect(screen.getByRole("button", { name: "Review invitation" }).query()).toBeNull();
  expect(http).toHaveBeenCalledExactlyOnceWith(
    environmentId,
    "/api/factory/invitations",
    expect.objectContaining({ body: JSON.stringify({ action: "inspect", token }) }),
  );
});

it.each([
  ["expired", "This invitation expired."],
  ["used", "This invitation was already used."],
  ["revoked", "This invitation was revoked."],
  ["invalid", "This invitation link is incomplete or mistyped."],
])("says why an opened %s invitation link no longer works", async (reason, text) => {
  using _link = openInvitationLink();
  http
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ error: "invitation_unavailable", reason }, { status: 410 }),
    );
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toContain(text);
  expect(screen.getByRole("button", { name: "Accept invitation" }).query()).toBeNull();
});

it("keeps the join card open on the confirmation once a newcomer's role arrives", async () => {
  caller.data = { principal: { actorId: "alice", globalOperator: false, rolesByProject: {} } };
  onTestFinished(() => {
    caller.data = null;
  });
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ invitation, displayName: "Alice" }))
    .mockResolvedValueOnce(
      Response.json({ actorId: "alice", projectId, role: "developer", expiresAtMs: null }),
    );
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha",
  });
  const card = () => screen.container.querySelector("details");
  expect(card()?.open).toBe(true);
  await userEvent.fill(screen.getByLabelText("Invitation link or code"), token);
  await userEvent.click(screen.getByRole("button", { name: "Review invitation" }));
  await userEvent.click(screen.getByRole("button", { name: "Accept invitation" }));
  await expect.element(screen.getByText(/Joined Storefront as Developer/)).toBeVisible();
  caller.data = {
    principal: {
      actorId: "alice",
      globalOperator: false,
      rolesByProject: { [projectId]: ["developer"] },
    },
  };
  await screen.rerender(<JoinProject environmentId={environmentId} />);
  expect(card()?.open).toBe(true);
  await expect.element(screen.getByText(/Joined Storefront as Developer/)).toBeVisible();
});

it("names a project the recipient's client does not know yet instead of showing its ID", async () => {
  using _link = openInvitationLink();
  const unknown = ProjectId.make("project-unknown-to-client");
  http.mockReset().mockResolvedValueOnce(
    Response.json({
      invitation: { ...invitation, projectId: unknown },
      displayName: null,
      projectName: "Checkout",
    }),
  );
  await using screen = await render(<JoinProject environmentId={environmentId} />, {
    router: "/settings/access?machine=machine-alpha#factory-invite=" + token,
  });
  await expect.element(screen.getByRole("button", { name: "Accept invitation" })).toBeVisible();
  expect(screen.container.textContent).toContain("Checkout");
  expect(screen.container.textContent).not.toContain(unknown);
});

it.each([
  ["no principal", null, new FactoryRolesError({ reason: "not_found", message: "" }), true],
  ["no roles", { principal: { rolesByProject: {}, globalOperator: false } }, null, true],
  [
    "a member",
    { principal: { rolesByProject: { [projectId]: ["developer"] }, globalOperator: false } },
    null,
    false,
  ],
  [
    "a first owner to be",
    null,
    new FactoryRolesError({ reason: "not_found", initialOwnerRequired: true, message: "" }),
    false,
  ],
])(
  "opens the join card for someone with no project yet (%s)",
  async (_case, data, failure, open) => {
    caller.data = data;
    caller.failure = failure;
    onTestFinished(() => {
      caller.data = null;
      caller.failure = null;
    });
    http.mockReset();
    await using screen = await render(<JoinProject environmentId={environmentId} />, {
      router: "/settings/access?machine=machine-alpha",
    });
    expect(screen.container.querySelector("details")?.open).toBe(open);
  },
);

it.each([
  { role: "pm", approve: "allowed", starts: true },
  { role: "pm", approve: "role_required", starts: false },
  { role: "developer", approve: "allowed", starts: false },
])(
  "lets a new $role start a request from the receipt when approval is $approve",
  async ({ role, approve, starts }) => {
    const grant = role === "pm" ? { submitWork: true } : {};
    const offered = { ...invitation, role, ...grant };
    roster.data = { members: [], requestAccess: { steer: "allowed", approve } };
    roster.input = null;
    http
      .mockReset()
      .mockResolvedValueOnce(Response.json({ invitation: offered, displayName: "Alice" }))
      .mockResolvedValueOnce(
        Response.json({ actorId: "alice", projectId, role, ...grant, expiresAtMs: null }),
      );
    try {
      await using screen = await render(<JoinProject environmentId={environmentId} />, {
        router: "/settings/access?machine=machine-alpha#factory-join",
      });
      await userEvent.fill(screen.getByLabelText("Invitation link or code"), token);
      await userEvent.click(screen.getByRole("button", { name: "Review invitation" }));
      await userEvent.click(screen.getByRole("button", { name: "Accept invitation" }));
      await expect.element(screen.getByText(/Joined Storefront/)).toBeVisible();
      const start = screen.getByRole("button", { name: "New request in Storefront as alice" });
      if (starts) await expect.element(start).toBeVisible();
      else expect(start.query()).toBeNull();
      if (role !== "developer") expect(roster.input).toEqual({ projectId, submissionFor: "alice" });
      await expect
        .element(screen.getByRole("link", { name: "Open Factory workspace" }))
        .toBeVisible();
    } finally {
      roster.data = null;
    }
  },
);

it("explains the local address without offering a new computer link", async () => {
  access.primary = true;
  onTestFinished(() => {
    access.primary = false;
  });
  http.mockReset().mockResolvedValueOnce(Response.json({ enabled: false }));
  await using screen = await render(
    <ManageProjectInvitations
      environmentId={environmentId}
      projectId={projectId}
      disabled={false}
    />,
    { router: "/workflows#factory-invite" },
  );
  await expect.element(screen.getByText(/Other computers can’t reach this address/)).toBeVisible();
  expect(screen.getByText("New computer").query()).toBeNull();
  await expect.element(screen.getByLabelText("Invitation ID")).toBeVisible();
});

it("sends both secrets only in the link fragment and reviews the same project without exchanging IDs", async () => {
  const credential = "factory-connect-" + "c".repeat(43);
  const expiresAt = "2030-01-01T01:00:00.000Z";
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json({ enabled: false }))
    .mockResolvedValueOnce(
      Response.json({
        invitation: { ...invitation, expiresAtMs: Date.parse(expiresAt) },
        token,
        pairing: { credential, expiresAt },
      }),
    )
    .mockResolvedValueOnce(Response.json({ invitation, displayName: null }))
    .mockResolvedValueOnce(
      Response.json({
        projectId,
        role: "developer",
        actorId: "alex",
        expiresAtMs: Date.parse(expiresAt),
      }),
    );
  access.primary = true;
  vi.stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
  onTestFinished(() => {
    access.primary = false;
    vi.unstubAllGlobals();
  });
  await using screen = await render(
    <div className="mx-auto max-w-3xl p-4 text-sm">
      <ManageProjectInvitations
        environmentId={environmentId}
        projectId={projectId}
        disabled={false}
      />
    </div>,
    { router: "/workflows#factory-invite" },
  );
  await expect.element(screen.getByText("New computer")).toBeVisible();
  expect(screen.getByLabelText("Invitation ID").query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Create invitation" }));
  await expect.element(screen.getByLabelText("Invitation link or code")).toBeVisible();
  const field = screen.getByLabelText("Invitation link or code").element() as HTMLInputElement;
  const url = new URL(field.value);
  expect(url.origin + url.pathname + url.search).toBe("http://192.168.1.42:3773/pair");
  expect(url.hash).toBe("#factory-connect=" + credential + "&factory-invite=" + token);
  expect(JSON.parse(String(http.mock.calls[1]?.[2]?.body))).toEqual({
    action: "connect",
    projectId,
    role: "developer",
    duration: "day",
  });
  const previous = window.location.href;
  onTestFinished(() => window.history.replaceState(window.history.state, "", previous));
  window.history.replaceState(window.history.state, "", "#factory-team=" + token);
  await act(async () => {
    screen.router?.history.replace("/settings/access" + window.location.hash);
  });
  await screen.rerender(<TeamInvitationReview />);
  await expect.element(screen.getByLabelText("Display name")).toBeVisible();
  expect(screen.getByText("Copy my invitation ID").query()).toBeNull();
  expect(screen.getByLabelText("Invitation link or code").query()).toBeNull();
  await userEvent.fill(screen.getByLabelText("Display name"), "Alex");
  await userEvent.click(screen.getByRole("button", { name: "Accept invitation" }));
  expect(window.location.hash).toBe("#factory-team");
  await act(async () => {
    screen.router?.history.replace("/settings/access" + window.location.hash);
  });
  await expect.element(screen.getByRole("link", { name: "Open Factory workspace" })).toBeVisible();
  expect(JSON.parse(String(http.mock.calls[3]?.[2]?.body))).toEqual({
    action: "accept",
    token,
    displayName: "Alex",
  });
});
