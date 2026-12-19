import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { MobileAppSettingsRow } from "./MobileAppSettingsRow";
import { searchSettings } from "./settingsSearch";
import { APP_STORE_URL, GOOGLE_PLAY_URL } from "~/branding";

it("only offers configured phone stores in About and Settings search", async () => {
  await using screen = await render(
    <AppAtomRegistryProvider>
      <MobileAppSettingsRow />
    </AppAtomRegistryProvider>,
  );
  const visible = Boolean(APP_STORE_URL || GOOGLE_PLAY_URL);
  expect(searchSettings("Mobile app").some((entry) => entry.id === "mobile-app")).toBe(visible);
  expect(screen.container.textContent?.includes("Mobile app")).toBe(visible);
  for (const [platform, store, url] of [
    ["iPhone and iPad", "App Store", APP_STORE_URL],
    ["Android", "Google Play", GOOGLE_PLAY_URL],
  ] as const) {
    expect(screen.container.textContent?.includes(platform)).toBe(Boolean(url));
    if (!url) continue;
    const button = page.getByRole("button", { name: platform });
    await userEvent.click(button);
    await expect
      .element(page.getByRole("link", { name: "Open " + store }))
      .toHaveAttribute("href", url);
    await userEvent.keyboard("{Escape}");
  }
});
