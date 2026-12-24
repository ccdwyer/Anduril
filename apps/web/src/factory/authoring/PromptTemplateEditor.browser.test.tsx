import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { PromptTemplateVersionRecord } from "@t3tools/contracts/factoryPromptTemplates";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import { render } from "../../../test/render";
import { PromptTemplateEditor } from "./PromptTemplateEditor";
import { sha256Hex } from "./GraphSerializer";

const projectId = ProjectId.make("demo");
const other = ProjectId.make("other");
const version = (n: number, body: string): PromptTemplateVersionRecord => ({
  projectId,
  templateId: "refiner",
  version: PositiveInt.make(n),
  body: TrimmedNonEmptyString.make(body),
  contentSha256: sha256Hex(body),
  authorId: SteeringAuthorId.make("demo-editor"),
  createdAtMs: NonNegativeInt.make(1_700_000_000_000),
});

it("keeps private edits out of examples and other roles and projects, including after failed saves", async () => {
  const save = vi.fn(async () => undefined);
  const props = {
    projectId,
    templates: [{ ...version(3, "foreign instructions"), projectId: other }],
    pinnedTemplates: {},
    onCreateTemplateVersion: save,
  };
  await using screen = await render(<PromptTemplateEditor {...props} />);
  const body = screen.getByTestId("template-body-textarea");
  const note = screen.getByTestId("template-note-input");
  const button = screen.getByTestId("template-save-version-button");
  await expect.element(button).toHaveTextContent("Save as v2");
  await expect.element(body).toHaveValue("");
  await body.fill("private {{bad name}}");
  await expect.element(button).toBeDisabled();
  await body.fill("private {{request}}");
  await note.fill("private note");
  await userEvent.click(screen.getByText("Example with fictional data"));
  expect(screen.getByTestId("template-example").element().textContent).not.toContain("private");
  await userEvent.click(button);
  await expect.element(screen.getByTestId("template-error")).toBeVisible();
  await userEvent.click(screen.getByTestId("template-tab-builder"));
  await expect.element(note).toHaveValue("");
  await userEvent.click(screen.getByTestId("template-tab-refiner"));
  await expect.element(note).toHaveValue("private note");
  await screen.rerender(<PromptTemplateEditor {...props} projectId={other} />);
  await expect.element(note).toHaveValue("");
  await expect.element(body).toHaveValue("foreign instructions");
});

it("requires stale draft review and pins only the selected saved version", async () => {
  await page.viewport(1000, 720);
  const save = vi.fn(async () => version(5, "Review {{request}} against {{criteria}}."));
  const pin = vi.fn();
  const props = {
    projectId,
    templates: [version(2, "Review {{request}}.")],
    pinnedTemplates: { refiner: 2 },
    onCreateTemplateVersion: save,
    onPinTemplateVersion: pin,
  };
  await using screen = await render(<PromptTemplateEditor {...props} />);
  await screen
    .getByTestId("template-body-textarea")
    .fill("Review {{request}} against {{criteria}}.");
  await screen.rerender(
    <PromptTemplateEditor
      {...props}
      templates={[...props.templates, version(3, "Review changes in {{request}}.")]}
    />,
  );
  const button = screen.getByTestId("template-save-version-button");
  await expect.element(button).toBeDisabled();
  await expect.element(screen.getByText("Review changes in {{request}}.")).toBeVisible();
  await userEvent.click(screen.getByText("Keep my edits after review"));
  await userEvent.click(button);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ expectedBaseVersion: 3 }));
  await expect.element(screen.getByText(/Saved v5 after another edit/)).toBeVisible();
  expect(pin).not.toHaveBeenCalled();
  await userEvent.click(screen.getByTestId("template-pin-refiner-v5"));
  expect(pin).toHaveBeenCalledWith("refiner", 5);
  await userEvent.click(screen.getByTestId("template-pin-refiner-v1"));
  expect(pin).toHaveBeenLastCalledWith("refiner", 1);
});

it("restores a discarded draft and its original review requirement when history advances", async () => {
  const props = {
    projectId,
    templates: [version(2, "Original")],
    pinnedTemplates: {},
    onCreateTemplateVersion: vi.fn(),
  };
  await using screen = await render(<PromptTemplateEditor {...props} />);
  const body = screen.getByTestId("template-body-textarea");
  const note = screen.getByTestId("template-note-input");
  await body.fill("Local edits");
  await note.fill("Local note");
  await userEvent.click(screen.getByText("Discard edits"));
  await expect.element(body).toHaveValue("Original");
  await expect.element(note).toHaveValue("");
  await screen.rerender(
    <PromptTemplateEditor {...props} templates={[...props.templates, version(3, "Remote")]} />,
  );
  await userEvent.click(screen.getByText("Undo discard"));
  await expect.element(body).toHaveValue("Local edits");
  await expect.element(note).toHaveValue("Local note");
  await expect.element(screen.getByTestId("template-save-version-button")).toBeDisabled();
  await expect.element(screen.getByText("Keep my edits after review")).toBeVisible();
  await userEvent.click(screen.getByText("Discard edits"));
  await userEvent.click(screen.getByTestId("template-tab-builder"));
  await expect.element(screen.getByText("Undo discard")).not.toBeInTheDocument();
});

it("retains template edits when the receipt has a mismatched digest or change note", async () => {
  const text = "Review {{requestId}}";
  const note = "Confirm the checkout policy";
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const digest = Sha256Hex.make(
    Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join(""),
  );
  const receipt = { ...version(2, text), note, contentSha256: digest };
  const save = vi
    .fn()
    .mockResolvedValueOnce({ ...receipt, contentSha256: Sha256Hex.make("0".repeat(64)) })
    .mockResolvedValueOnce({ ...receipt, note: "Different change" })
    .mockResolvedValueOnce(receipt);
  const dirty = vi.fn();
  await using screen = await render(
    <PromptTemplateEditor
      projectId={projectId}
      templates={[]}
      pinnedTemplates={{}}
      onCreateTemplateVersion={save}
      onDirtyChange={dirty}
    />,
  );
  const body = screen.getByTestId("template-body-textarea");
  const changeNote = screen.getByTestId("template-note-input");
  const submit = screen.getByTestId("template-save-version-button");
  await body.fill(text);
  await changeNote.fill(note);
  for (let i = 0; i < 2; i++) {
    await userEvent.click(submit);
    expect(dirty).toHaveBeenLastCalledWith(true);
    await expect.element(screen.getByTestId("template-error")).toBeVisible();
    await expect.element(body).toHaveValue(text);
    await expect.element(changeNote).toHaveValue(note);
    expect(screen.getByTestId("template-version-refiner-v2").query()).toBeNull();
  }
  await userEvent.click(submit);
  expect(save).toHaveBeenCalledTimes(3);
  expect(save).toHaveBeenNthCalledWith(3, expect.objectContaining({ expectedBaseVersion: 1 }));
  expect(dirty).toHaveBeenLastCalledWith(false);
  await expect.element(screen.getByTestId("template-version-refiner-v2")).toBeVisible();
});
