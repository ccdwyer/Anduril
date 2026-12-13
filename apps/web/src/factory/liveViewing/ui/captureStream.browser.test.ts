import { expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../../../test/render";
import { startDisplayCapture } from "./captureStream";

function source() {
  const canvas = document.createElement("canvas");
  canvas.width = 1600;
  canvas.height = 800;
  const stream = canvas.captureStream(2);
  canvas.getContext("2d")?.fillRect(0, 0, canvas.width, canvas.height);
  const picker = vi.spyOn(navigator.mediaDevices, "getDisplayMedia").mockResolvedValue(stream);
  const controller = new AbortController();
  const onEnded = vi.fn();
  const onFrame = vi
    .fn<Parameters<typeof startDisplayCapture>[0]["onFrame"]>()
    .mockResolvedValue(undefined);
  return {
    [Symbol.dispose]() {
      controller.abort();
      for (const track of stream.getTracks()) track.stop();
      picker.mockRestore();
    },
    stream,
    picker,
    controller,
    options: { signal: controller.signal, onEnded, onFrame },
  };
}

it("opens the picker synchronously and publishes bounded JPEGs without queuing another upload", async () => {
  using fixture = source();
  const { stream, picker, controller, options } = fixture;
  const pending = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  options.onFrame.mockImplementation(() => {
    received.resolve();
    return pending.promise;
  });
  using _timers = fakeTimers();
  const opening = startDisplayCapture(options);
  expect(picker).toHaveBeenCalledWith(
    expect.objectContaining({
      audio: false,
      surfaceSwitching: "exclude",
      video: { frameRate: { ideal: 2, max: 2 } },
    }),
  );
  const capture = await opening;
  await vi.advanceTimersByTimeAsync(0);
  await received.promise;
  await vi.advanceTimersByTimeAsync(5000);
  expect(vi.getTimerCount()).toBe(0);
  const frame = options.onFrame.mock.calls[0]?.[0];
  expect(frame).toMatchObject({ width: 1280, height: 640, mimeType: "image/jpeg" });
  expect(frame?.bytes.slice(0, 3)).toEqual(new Uint8Array([255, 216, 255]));
  expect(frame?.bytes.length).toBeLessThanOrEqual(512 * 1024);
  controller.abort();
  pending.resolve();
  await pending.promise;
  capture.stop();
  expect(stream.active).toBe(false);
  expect(options.onFrame).toHaveBeenCalledOnce();
  expect(options.onEnded).not.toHaveBeenCalled();
});

it("releases every track if the run closed while the picker was open", async () => {
  using fixture = source();
  const { stream, controller, options } = fixture;
  stream.addTrack(stream.getTracks()[0]!.clone());
  const opening = startDisplayCapture(options);
  controller.abort();
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(stream.active).toBe(false);
  expect(options.onFrame).not.toHaveBeenCalled();
});

it.each([
  ["mute", "muted"],
  ["ended", "ended"],
  ["capturehandlechange", "ended"],
])("stops on %s without requesting a replacement", async (event, reason) => {
  using fixture = source();
  const { stream, picker, options } = fixture;
  const capture = await startDisplayCapture(options);
  const track = stream.getTracks()[0]!;
  track.dispatchEvent(new Event(event));
  track.dispatchEvent(new Event("ended"));
  capture.stop();
  expect(stream.active).toBe(false);
  expect(options.onEnded).toHaveBeenCalledExactlyOnceWith(reason);
  expect(options.onFrame).not.toHaveBeenCalled();
  expect(picker).toHaveBeenCalledOnce();
});

it("stops when the publisher rejects a frame", async () => {
  using fixture = source();
  const { stream, options } = fixture;
  const ended = Promise.withResolvers<string>();
  options.onFrame.mockRejectedValue(new Error("revoked"));
  await startDisplayCapture({ ...options, onEnded: ended.resolve });
  expect(await ended.promise).toBe("error");
  expect(stream.active).toBe(false);
  expect(options.onFrame).toHaveBeenCalledOnce();
});

it("ends on page exit even if the picker resolves later", async () => {
  using fixture = source();
  const { stream, options } = fixture;
  const opening = startDisplayCapture(options);
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(stream.active).toBe(false);
  expect(options.onEnded).toHaveBeenCalledExactlyOnceWith("ended");
  expect(options.onFrame).not.toHaveBeenCalled();
});

it("does not publish a changed display source", async () => {
  using fixture = source();
  const { stream, options } = fixture;
  const ended = Promise.withResolvers<string>();
  await startDisplayCapture({ ...options, onEnded: ended.resolve });
  using _settings = vi
    .spyOn(stream.getTracks()[0]!, "getSettings")
    .mockReturnValue({ displaySurface: "window" });
  expect(await ended.promise).toBe("ended");
  expect(stream.active).toBe(false);
  expect(options.onFrame).not.toHaveBeenCalled();
});
