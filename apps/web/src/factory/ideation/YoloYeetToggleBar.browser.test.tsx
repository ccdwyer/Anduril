import "../../index.css";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { YoloYeetToggleBar } from "./YoloYeetToggleBar";

it("requires explicit consent, discards revoked consent and withdraws in one action", async () => {
  const props = {
    yoloEnabled: false,
    yeetEnabled: true,
    yoloBuilt: true,
    yeetBuilt: true,
    clearedSensitivePathsCount: 2,
    onToggleYolo: vi.fn(),
    onToggleYeet: vi.fn(),
  };
  await using screen = await render(<YoloYeetToggleBar {...props} />);
  const yolo = screen.getByRole("switch", { name: "YOLO mode" });
  const yeet = screen.getByRole("switch", { name: "YEET mode" });
  await yolo.click();
  const dialog = page.getByRole("alertdialog");
  expect(dialog.element().textContent).toMatch(/5 minutes/);
  expect(dialog.element().textContent).toMatch(/1 hour/);
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(props.onToggleYolo).not.toHaveBeenCalled();
  await yolo.click();
  await screen.rerender(<YoloYeetToggleBar {...props} canToggleYolo={false} />);
  await expect.element(dialog).not.toBeInTheDocument();
  await screen.rerender(<YoloYeetToggleBar {...props} />);
  await expect.element(dialog).not.toBeInTheDocument();
  await yolo.click();
  await page.getByRole("button", { name: "Enable YOLO" }).click();
  expect(props.onToggleYolo).toHaveBeenCalledExactlyOnceWith(true);
  await yeet.click();
  expect(props.onToggleYeet).toHaveBeenCalledExactlyOnceWith(false);
  await screen.rerender(<YoloYeetToggleBar {...props} yeetEnabled={false} />);
  await yeet.click();
  expect(dialog.element().textContent).toMatch(/reserved for the owner/);
  await page.getByRole("button", { name: "Enable YEET" }).click();
  expect(props.onToggleYeet).toHaveBeenLastCalledWith(true);
});
