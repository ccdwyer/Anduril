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

it("tells someone with an expired link the one command that prints a new one", async () => {
  state.urlCredential = "expired-link";
  state.submit.mockReset().mockRejectedValueOnce(new state.Rejected("not accepted"));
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
  await expect
    .element(screen.getByText("anduril pair --first-owner", { exact: false }))
    .toBeVisible();
  const commands = [...screen.container.querySelectorAll(".font-mono")].map((el) => el.textContent);
  expect(commands).toEqual(["$anduril pair", "$anduril pair --first-owner"]);
  await expect.element(screen.getByText(/ask the owner for a new link/)).toBeVisible();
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
      initialErrorMessage="This link or token was not accepted."
      initialCredentialRejected
    />,
  );
  await expect
    .element(screen.getByText("anduril pair --first-owner", { exact: false }))
    .toBeVisible();
  const commands = [...screen.container.querySelectorAll(".font-mono")].map((el) => el.textContent);
  expect(commands).toEqual(["$anduril pair", "$anduril pair --first-owner"]);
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
