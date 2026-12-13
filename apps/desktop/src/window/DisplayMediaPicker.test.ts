import type * as Electron from "electron";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeDisplayMediaPicker } from "./DisplayMediaPicker.ts";

const getSources = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ desktopCapturer: { getSources } }));

const screen = { id: "screen:1:0", name: "Screen 1" };
const editor = { id: "window:2:0", name: "Editor" };

function setup() {
  const origin = "t3code://app";
  const frame = { origin, detached: false };
  const window = {
    isDestroyed: () => false,
    webContents: { mainFrame: frame, isDestroyed: () => false },
  };
  const request = {
    frame: frame as Electron.WebFrameMain,
    securityOrigin: origin + "/",
    videoRequested: true,
    audioRequested: false,
    userGesture: true,
  };
  getSources.mockReset().mockResolvedValue([screen, editor]);
  const choose = vi.fn<() => Promise<string | undefined>>().mockResolvedValue(editor.id);
  const pick = makeDisplayMediaPicker(window as unknown as Electron.BrowserWindow, origin, choose);
  return { frame, request, choose, pick };
}

describe("Factory display sharing", () => {
  it("only grants the selected source without audio or thumbnail capture", async () => {
    const { request, choose, pick } = setup();
    expect(await pick(request)).toEqual({ video: editor });
    expect(getSources).toHaveBeenCalledWith({
      types: ["window", "screen"],
      thumbnailSize: { width: 0, height: 0 },
    });
    expect(choose).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: screen.id, label: "Display (Screen 1)" }),
        expect.objectContaining({ id: editor.id, label: "Window (Editor)" }),
      ]),
    );
  });

  it("rejects untrusted and non-interactive requests before enumeration", async () => {
    const { frame, request, pick } = setup();
    for (const override of [
      { securityOrigin: "t3code://app.example" },
      { securityOrigin: "t3code-dev://app" },
      { frame: null },
      { frame: { ...frame } as Electron.WebFrameMain },
      { userGesture: false },
      { audioRequested: true },
      { videoRequested: false },
    ]) {
      expect(await pick({ ...request, ...override })).toBeNull();
    }
    frame.origin = "https://example.org";
    expect(await pick(request)).toBeNull();
    expect(getSources).not.toHaveBeenCalled();
  });

  it("never defaults to the only source on dismissal or a stale choice", async () => {
    const { request, pick, choose } = setup();
    getSources.mockResolvedValue([screen]);
    for (const selection of [undefined, "cancel", editor.id]) {
      choose.mockResolvedValueOnce(selection);
      expect(await pick(request)).toBeNull();
    }
    expect(choose).toHaveBeenCalledTimes(3);
  });

  it("fails closed on stale frames and concurrent requests", async () => {
    const { request, frame, pick, choose } = setup();
    choose.mockImplementationOnce(async () => {
      expect(await pick(request)).toBeNull();
      frame.detached = true;
      return screen.id;
    });
    expect(await pick(request)).toBeNull();
    expect(choose).toHaveBeenCalledOnce();
  });

  it("releases the picker after an OS refusal or no sources", async () => {
    const { request, pick, choose } = setup();
    getSources.mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce([]);
    await expect(pick(request)).rejects.toThrow("denied");
    expect(await pick(request)).toBeNull();
    expect(choose).not.toHaveBeenCalled();
    expect(await pick(request)).toEqual({ video: editor });
  });
});
