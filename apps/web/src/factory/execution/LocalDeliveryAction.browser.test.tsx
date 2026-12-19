import "../../index.css";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { LocalDeliveryAction } from "./LocalDeliveryAction";

it("names the folder and branch before adding the approved files", async () => {
  const add = vi.fn();
  await using screen = await render(
    <LocalDeliveryAction branch="release" folder="Storefront" count={2} busy={false} onAdd={add} />,
  );
  expect(screen.container.textContent).toContain("2 files on release");
  expect(screen.container.textContent).toContain("Storefront");
  await userEvent.click(screen.getByRole("button", { name: "Add to my project" }));
  expect(add).toHaveBeenCalledOnce();
});
it("explains a branch-only update and prevents another click while busy", async () => {
  await using screen = await render(
    <LocalDeliveryAction branch="main" folder={null} count={1} busy onAdd={vi.fn()} />,
  );
  expect(screen.container.textContent).toContain("one file on main");
  expect(screen.container.textContent).toContain("No folder");
  await expect.element(screen.getByRole("button", { name: "Add to my project" })).toBeDisabled();
});
