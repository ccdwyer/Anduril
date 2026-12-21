import { CLI_RELEASES_PAGE_URL } from "@t3tools/shared/cliRelease";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";

import { InstallT3Commands } from "./InstallT3Commands";

it.each([
  ["a stable release", [{ tag_name: "v1.2.3" }], true],
  ["only a nightly", [{ tag_name: "v1.2.3-nightly.20261221.1" }], false],
  ["no release", [], false],
  ["an unreadable answer", null, false],
])("offers the installers only once they can work: %s", async (_name, releases, installable) => {
  using fetch = vi.spyOn(window, "fetch").mockResolvedValue(Response.json(releases));
  await using screen = await render(
    <InstallT3Commands command="anduril pair" desktopDownloadUrl={CLI_RELEASES_PAGE_URL} />,
  );
  const desktopApp = screen.getByRole("link", { name: "Or download the desktop app" });
  const guide = screen.getByRole("link", { name: "build Anduril from source" });
  if (installable) {
    await expect.element(screen.getByText(/install\.ps1/)).toBeVisible();
    expect(guide.query()).toBeNull();
    await expect.element(desktopApp).toBeVisible();
  } else {
    await expect
      .element(guide)
      .toHaveAttribute(
        "href",
        "https://github.com/example/anduril/blob/main/docs/user/install.md#build-from-source",
      );
    expect(screen.getByText(/install\.(sh|ps1)/).query()).toBeNull();
    expect(desktopApp.query()).toBeNull();
  }
  await expect.element(screen.getByText(/anduril pair$/)).toBeVisible();
  expect(fetch).toHaveBeenCalledOnce();
});

it("keeps a download page chosen by whoever built this copy", async () => {
  using _fetch = vi.spyOn(window, "fetch").mockResolvedValue(Response.json([]));
  await using screen = await render(
    <InstallT3Commands command="anduril pair" desktopDownloadUrl="https://example.com/get" />,
  );
  await expect
    .element(screen.getByRole("link", { name: "Or download the desktop app" }))
    .toHaveAttribute("href", "https://example.com/get");
});
