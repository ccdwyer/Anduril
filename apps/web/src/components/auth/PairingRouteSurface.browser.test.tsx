import "../../index.css";
import { page } from "vite-plus/test/browser";
import { OwnerRecoverySurface } from "./OwnerRecoverySurface";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  connect: vi.fn(),
  startup: false,
  session: vi.fn(),
  strip: vi.fn(),
  urlCredential: null as string | null,
  submit: vi.fn((_credential: string) => Promise.resolve()),
  Rejected: class PairingCredentialRejected extends Error {},
}));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", () => ({
  peekPairingTokenFromUrl: () => state.urlCredential,
  stripPairingTokenFromUrl: () => state.strip(),
  isStartupPairing: () => state.startup,
  fetchSessionState: () => state.session(),
  submitServerAuthCredential: (credential: string) => state.submit(credential),
  isPrimaryEnvironmentPairingCredentialRejectedError: (error: unknown) =>
    error instanceof state.Rejected,
}));
vi.mock("../../hostedPairing", () => ({
  readHostedPairingRequest: () => ({ host: "backend.example.com", token: "one-time", label: "" }),
}));

import {
  HostedPairingRouteSurface,
  PairingRouteSurface,
  TeamPairingSurface,
} from "./PairingRouteSurface";

it.each(["continue", "replace", "unavailable"] as const)(
  "asks before replacing a session on startup (%s)",
  async (action) => {
    state.urlCredential = "startup-link";
    state.startup = true;
    state.submit.mockReset().mockResolvedValue(undefined);
    state.strip.mockReset();
    state.session.mockReset().mockImplementation(async () => {
      expect(state.strip).toHaveBeenCalledOnce();
      if (action === "unavailable") throw new Error("offline");
      return { authenticated: true, permissions: ["orchestration:read"] };
    });
    const authenticated = vi.fn();
    try {
      await using screen = await render(
        <PairingRouteSurface auth={undefined} onAuthenticated={authenticated} />,
      );
      await expect
        .element(
          screen.getByText(action === "unavailable" ? /couldn’t check/ : /signed in as a viewer/),
        )
        .toBeVisible();
      await expect.element(screen.getByText(/current access won’t carry over/)).toBeVisible();
      expect(state.submit).not.toHaveBeenCalled();
      await screen
        .getByRole("button", { name: action === "replace" ? "Use this link instead" : "Continue" })
        .click();
      await vi.waitFor(() => expect(authenticated).toHaveBeenCalledOnce());
      if (action === "replace")
        expect(state.submit).toHaveBeenCalledExactlyOnceWith("startup-link");
      else expect(state.submit).not.toHaveBeenCalled();
    } finally {
      state.startup = false;
      state.urlCredential = null;
    }
  },
);

it("uses the startup link when the server confirms the old session was revoked", async () => {
  state.urlCredential = "new-link";
  state.startup = true;
  state.session.mockResolvedValue({
    authenticated: false,
    revocationReason: "first_owner_claimed",
  });
  state.submit.mockReset().mockResolvedValue(undefined);
  const authenticated = vi.fn();
  try {
    await using screen = await render(
      <PairingRouteSurface auth={undefined} onAuthenticated={authenticated} />,
    );
    await vi.waitFor(() => expect(authenticated).toHaveBeenCalledOnce());
    expect(state.submit).toHaveBeenCalledExactlyOnceWith("new-link");
    expect(screen.container.textContent).not.toContain("Use this link instead");
  } finally {
    state.startup = false;
    state.urlCredential = null;
  }
});

it.each(["automatic", "replace", "same tab"])(
  "retries the same link after a network error (%s)",
  async (mode) => {
    state.startup = mode === "replace";
    state.urlCredential = mode === "same tab" ? null : "retry-link";
    state.session.mockResolvedValue({ authenticated: true, permissions: ["orchestration:read"] });
    state.submit
      .mockReset()
      .mockRejectedValueOnce(new Error("Network unavailable"))
      .mockResolvedValue(undefined);
    const authenticated = vi.fn();
    try {
      await using screen = await render(
        <PairingRouteSurface auth={undefined} onAuthenticated={authenticated} />,
      );
      if (mode === "same tab") {
        state.urlCredential = "retry-link";
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      }
      if (mode === "replace")
        await screen.getByRole("button", { name: "Use this link instead" }).click();
      await vi.waitFor(() => expect(state.submit).toHaveBeenCalledExactlyOnceWith("retry-link"));
      await screen.getByRole("button", { name: "Continue" }).click();
      expect(state.submit.mock.calls).toEqual([["retry-link"], ["retry-link"]]);
      await vi.waitFor(() => expect(authenticated).toHaveBeenCalledOnce());
    } finally {
      state.startup = false;
      state.urlCredential = null;
    }
  },
);

it("pairs with a new link opened in the same tab without a reload", async () => {
  state.urlCredential = "first-link";
  state.submit.mockReset().mockRejectedValueOnce(new Error("Invalid pairing token"));
  state.submit.mockResolvedValue(undefined);
  const authenticated = vi.fn();
  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "session",
      }}
      onAuthenticated={authenticated}
    />,
  );
  await vi.waitFor(() => expect(state.submit).toHaveBeenCalledExactlyOnceWith("first-link"));
  state.urlCredential = "second-link";
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  await vi.waitFor(() => expect(state.submit).toHaveBeenLastCalledWith("second-link"));
  await expect.element(screen.getByLabelText("Pairing token")).toHaveValue("second-link");
  await vi.waitFor(() => expect(authenticated).toHaveBeenCalledOnce());
  state.urlCredential = null;
});

it("tells someone with an expired link how to get a fresh link without exposing their token", async () => {
  state.urlCredential = "expired-link";
  state.submit.mockReset().mockRejectedValueOnce(new state.Rejected("expired-link not accepted"));
  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "session",
      }}
      onAuthenticated={() => undefined}
    />,
  );
  await expect.element(screen.getByText(/ask the owner for a new link/)).toBeVisible();
  expect(screen.container.innerHTML).not.toContain("expired-link");
  expect(screen.container.textContent).toContain("If you run Anduril yourself");
  await expect
    .element(screen.getByText("anduril pair --first-owner", { exact: false }))
    .not.toBeVisible();
  await screen.getByText("On the server computer").click();
  await expect
    .element(screen.getByText("anduril pair --first-owner", { exact: false }))
    .toBeVisible();
  const commands = [...screen.container.querySelectorAll(".font-mono")].map((el) => el.textContent);
  expect(commands).toEqual([
    "$anduril pair",
    "$anduril pair --first-owner",
    "$anduril pair --recover-owner",
  ]);
  await expect.element(screen.getByLabelText("Pairing token")).toHaveValue("");
  const buttons = screen.getByRole("button", { name: "Copy command" }).all();
  expect(buttons).toHaveLength(3);
  screen.container.style.width = "390px";
  for (const command of screen.container.querySelectorAll(".font-mono > span")) {
    expect(command.scrollWidth).toBeLessThanOrEqual(command.clientWidth);
  }
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await buttons[2]!.click();
  expect(copy).toHaveBeenCalledExactlyOnceWith("anduril pair --recover-owner");
  state.urlCredential = null;
});

it("shows the same commands when the link was already refused while signing in", async () => {
  state.submit.mockReset();
  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "session",
      }}
      onAuthenticated={() => undefined}
      initialErrorMessage="This link or token was not accepted. expired-link"
      initialCredentialRejected
    />,
  );
  await expect.element(screen.getByText(/ask the owner for a new link/)).toBeVisible();
  expect(screen.container.innerHTML).not.toContain("expired-link");
  expect(screen.container.textContent).toContain("If you run Anduril yourself");
  await expect
    .element(screen.getByText("anduril pair --first-owner", { exact: false }))
    .not.toBeVisible();
  await screen.getByText("On the server computer").click();
  await expect
    .element(screen.getByText("anduril pair --first-owner", { exact: false }))
    .toBeVisible();
  const commands = [...screen.container.querySelectorAll(".font-mono")].map((el) => el.textContent);
  expect(commands).toEqual([
    "$anduril pair",
    "$anduril pair --first-owner",
    "$anduril pair --recover-owner",
  ]);
  expect(state.submit).not.toHaveBeenCalled();
});

it("sends a link's pairing token only after the user confirms the backend", async () => {
  state.connect.mockReset();
  state.connect.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByText("https://backend.example.com")).toBeVisible();
  expect(state.connect).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Add backend" }).click();
  await vi.waitFor(() =>
    expect(state.connect).toHaveBeenCalledExactlyOnceWith({
      host: "backend.example.com",
      pairingCode: "one-time",
    }),
  );
});

it("never exchanges a team link automatically or replaces an existing sign-in", async () => {
  const credential = "factory-connect-" + "c".repeat(43);
  const hash = "factory-connect=" + credential + "&factory-invite=" + "i".repeat(43);
  state.submit.mockReset().mockRejectedValueOnce(new state.Rejected("expired"));
  await using screen = await render(<TeamPairingSurface hash={hash} connected />);
  expect(screen.getByRole("button", { name: "Review invitation" }).query()).toBeNull();
  await screen.rerender(<TeamPairingSurface hash={hash} connected={false} />);
  expect(state.submit).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Review invitation" }).click();
  await expect.element(screen.getByText(/Ask the project owner for a new one/)).toBeVisible();
  expect(state.submit).toHaveBeenCalledExactlyOnceWith(credential);
});

it.each([
  "success",
  "expired",
  "already used",
  "lost response",
  "wrong browser",
  "changed browser",
] as const)(
  "checks owner recovery without spending the link until confirmation (%s)",
  async (outcome) => {
    const authenticated = vi.fn();
    const actions: string[] = [];
    const replace = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
    const original = { width: innerWidth, height: innerHeight };
    const fetch = vi.spyOn(window, "fetch").mockImplementation(async (_url, init) => {
      const { action } = JSON.parse(String(init?.body));
      actions.push(action);
      if (outcome === "expired" || outcome === "already used")
        return new Response(null, { status: 403 });
      if (outcome === "wrong browser" || (outcome === "changed browser" && action === "confirm"))
        return new Response(null, { status: 409 });
      if (action === "preview") return Response.json({ displayName: "Project owner" });
      if (outcome === "lost response") throw new Error("offline");
      return Response.json({ recovered: true });
    });
    try {
      if (outcome === "success") await page.viewport(375, 667);
      await using screen = await render(
        <OwnerRecoverySurface
          hash={"recoverOwner=" + "x".repeat(43)}
          onRecovered={authenticated}
        />,
      );
      const button = screen.getByRole("button", { name: "Recover owner access" });
      if (outcome === "expired" || outcome === "already used") {
        await expect.element(screen.getByText(/This recovery link didn't work/)).toBeVisible();
        expect(button.query()).toBeNull();
      } else if (outcome === "wrong browser") {
        await expect.element(screen.getByText(/Open the link in a private window/)).toBeVisible();
        expect(button.query()).toBeNull();
      } else {
        await expect.element(button).toBeVisible();
        expect(screen.container.textContent).toContain("Project owner");
        expect(screen.container.textContent).toContain("other browsers");
        expect(actions.every((action) => action === "preview")).toBe(true);
        expect(button.element().getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth);
        await button.click();
        if (outcome === "success")
          await vi.waitFor(() => expect(authenticated).toHaveBeenCalledOnce());
        else {
          await expect
            .element(screen.getByText(/If you're still signed out, run the command again/))
            .toBeVisible();
          if (outcome === "changed browser")
            expect(screen.container.textContent).toContain("private window");
        }
      }
      expect(actions.filter((action) => action === "confirm")).toHaveLength(
        ["success", "lost response", "changed browser"].includes(outcome) ? 1 : 0,
      );
      if (outcome !== "success") expect(authenticated).not.toHaveBeenCalled();
    } finally {
      replace.mockRestore();
      fetch.mockRestore();
      if (outcome === "success") await page.viewport(original.width, original.height);
    }
  },
);

it("keeps the preview after hiding the link and accepts a new link in the same tab", async () => {
  const replace = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
  const fetch = vi
    .spyOn(window, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockImplementation(async () => Response.json({ displayName: "Project owner" }));
  const surface = (token: string) => (
    <OwnerRecoverySurface hash={"recoverOwner=" + token} onRecovered={vi.fn()} />
  );
  try {
    await using screen = await render(surface("x".repeat(43)));
    await expect.element(screen.getByText(/This recovery link didn't work/)).toBeVisible();
    await screen.rerender(surface(""));
    await screen.rerender(surface("y".repeat(43)));
    await screen.rerender(surface(""));
    await expect
      .element(screen.getByRole("button", { name: "Recover owner access" }))
      .toBeVisible();
    expect(replace).toHaveBeenLastCalledWith(window.history.state, "", "/pair#recoverOwner=");
  } finally {
    replace.mockRestore();
    fetch.mockRestore();
  }
});

it("warns when this browser could not clear saved chats or drafts", async () => {
  const previous = window.location.href;
  try {
    window.history.replaceState(window.history.state, "", "/pair?cleanup=incomplete");
    await using screen = await render(
      <PairingRouteSurface auth={undefined} onAuthenticated={() => {}} />,
    );
    await expect.element(screen.getByText(/clear this site’s data/i)).toBeVisible();
  } finally {
    window.history.replaceState(window.history.state, "", previous);
  }
});
