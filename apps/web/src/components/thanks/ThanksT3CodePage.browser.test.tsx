import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { ThanksT3CodePage } from "./ThanksT3CodePage";

describe("ThanksT3CodePage", () => {
  it("renders the full tribute thanking Theo and the T3 Code team", async () => {
    await using screen = await render(
      <SidebarProvider>
        <ThanksT3CodePage />
      </SidebarProvider>,
      { router: "/thanks" },
    );

    await expect
      .element(screen.getByRole("heading", { name: /Thank you, Theo & the T3 Code team/i }))
      .toBeVisible();
    await expect
      .element(screen.getByText(/Anduril was built with and directly based on t3code/i))
      .toBeVisible();

    const repoLink = screen.getByRole("link", { name: /T3 Code on GitHub/i });
    await expect.element(repoLink).toHaveAttribute("href", "https://github.com/pingdotgg/t3code");

    const licensesLink = screen.getByRole("link", { name: /Open-source licenses/i });
    await expect.element(licensesLink).toHaveAttribute("href", "/settings/open-source-licenses");
  });
});
