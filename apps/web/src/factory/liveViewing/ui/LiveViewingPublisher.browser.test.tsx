import "../../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { FACTORY_LIVE_VIEWING_HTTP_PREFIX as prefix } from "@t3tools/contracts/factoryLiveViewing";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../../test/render";
import { LiveViewingPublisher } from "./LiveViewingPublisher";

const { http, capture } = vi.hoisted(() => ({
  http: vi.fn<typeof import("./liveViewingHttp").fetchLiveViewing>(),
  capture: vi.fn<typeof import("./captureStream").startDisplayCapture>(),
}));
vi.mock(import("./liveViewingHttp"), () => ({ fetchLiveViewing: http }));
vi.mock(import("./captureStream"), () => ({ startDisplayCapture: capture }));

const props = {
  environmentId: EnvironmentId.make("env:publisher"),
  projectId: ProjectId.make("project-a"),
  runId: FactoryRunId.make("run-a"),
};
const target = {
  projectId: props.projectId,
  runId: props.runId,
  sessionId: "session-1",
  authorizedCaptureSourceId: "source-a",
  viewerId: "viewer-a",
  networkPath: "relayed",
};
const second = {
  ...target,
  sessionId: "session-2",
  viewerId: "viewer-b",
  authorizedCaptureSourceId: "source-b",
  networkPath: "local",
};
const sample = {
  bytes: new Uint8Array([255, 216, 255]),
  capturedAtMs: 1200,
  sampledAt: 1,
  width: 160,
  height: 90,
  mimeType: "image/jpeg",
};
const afterJoin = { ...sample, sampledAt: Number.MAX_SAFE_INTEGER };
const hash = "6e568e1f67fba258184c78181539e5e8fdee447e49bb706fc0ea34fbf12336a5";
const sessionView = (destination = target) => ({
  ...destination,
  grantId: "grant-1",
  viewerOnly: true,
  state: "active",
  stateLabel: "active",
  pendingCaptureSourceId: null,
  isFrozen: false,
  repeatedFrameCount: 0,
  lastFrame: {
    frameSeq: 1,
    contentSha256: hash,
    capturedAtMs: 1200,
    receivedAtMs: 1201,
    captureSourceId: destination.authorizedCaptureSourceId,
    mimeType: sample.mimeType,
    byteLength: 3,
    width: 160,
    height: 90,
    isFallbackFrame: false,
    label: null,
  },
  lastChangedFrameAtMs: 1200,
  activityPanelPreserved: true,
  startedAtMs: 1100,
  updatedAtMs: 1201,
  endedAtMs: null,
  endReason: null,
});
const receipt = (changes: Record<string, unknown> = {}) =>
  Response.json({ session: { ...sessionView(), ...changes } });

async function discover(screen: Screen, ...destinations: (typeof target)[]) {
  capture.mockReset().mockResolvedValue({ stop: vi.fn(), surface: "window" });
  http
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ sessions: destinations.length ? destinations : [target] }),
    )
    .mockImplementation(async () => Response.json({}));
  await userEvent.click(screen.getByRole("button", { name: "Find viewers" }));
  expect(http).toHaveBeenCalledExactlyOnceWith(
    props.environmentId,
    prefix + "/publishable?projectId=project-a&runId=run-a",
    expect.objectContaining({ cache: "no-store" }),
  );
  expect(capture).not.toHaveBeenCalled();
}

async function choose(screen: Screen) {
  await discover(screen);
  await userEvent.click(screen.getByRole("button", { name: "Choose source for viewer-a" }));
  expect(capture).toHaveBeenCalledOnce();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Starting capture for viewer-a…");
  return capture.mock.calls[0]![0];
}

it("requests consent only on selection, confirms a matching receipt and stops the same publisher", async () => {
  await using screen = await render(<LiveViewingPublisher {...props} />);
  const source = await choose(screen);
  http.mockResolvedValueOnce(receipt());
  await act(() => source.onFrame(sample));
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sharing with viewer-a");
  const [environment, path, init] = http.mock.calls[1]!;
  expect(environment).toBe(props.environmentId);
  expect(path).toBe(prefix + "/sessions/session-1/frames");
  expect(init?.method).toBe("POST");
  const body = JSON.parse(String(init?.body));
  expect(body).toMatchObject({
    publisherId: expect.any(String),
    frame: { frameSeq: 1, captureSourceId: "source-a", contentSha256: hash, byteLength: 3 },
    payloadBase64: "/9j/",
    networkPath: "relayed",
  });
  await userEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
  expect(source.signal.aborted).toBe(true);
  expect(http).toHaveBeenLastCalledWith(
    props.environmentId,
    prefix + "/sessions/session-1/stop",
    expect.objectContaining({
      method: "POST",
      keepalive: true,
      body: JSON.stringify({ publisherId: body.publisherId }),
    }),
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sharing stopped.");
  await screen.unmount();
  expect(http).toHaveBeenCalledTimes(3);
});

it("rejects discovery for another run before offering capture", async () => {
  await using screen = await render(<LiveViewingPublisher {...props} />);
  await discover(screen, { ...target, runId: FactoryRunId.make("run-b") });
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent(
      "Could not check viewers. Verify your project access and connection, then retry.",
    );
  await expect
    .element(screen.getByRole("button", { name: /Choose source/ }))
    .not.toBeInTheDocument();
});

it.each([{ viewerId: "other" }, { authorizedCaptureSourceId: "changed" }, { sessionId: "stale" }])(
  "rejects an unrelated receipt %o and closes the attempted session",
  async (changes) => {
    await using screen = await render(<LiveViewingPublisher {...props} />);
    const source = await choose(screen);
    http.mockResolvedValueOnce(receipt(changes));
    await expect(source.onFrame(sample)).rejects.toThrow();
    await act(() => source.onEnded("error"));
    expect(source.signal.aborted).toBe(true);
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(
        "Sharing interrupted. Check viewer access and your connection before starting again.",
      );
    expect(http.mock.calls.at(-1)?.[1]).toBe(prefix + "/sessions/session-1/stop");
  },
);

it("aborts an unpublished capture on run change and ignores its late callbacks", async () => {
  await using screen = await render(<LiveViewingPublisher {...props} />);
  const source = await choose(screen);
  await screen.rerender(<LiveViewingPublisher {...props} runId={FactoryRunId.make("run-b")} />);
  expect(source.signal.aborted).toBe(true);
  await expect(source.onFrame(sample)).rejects.toMatchObject({ name: "AbortError" });
  await act(() => source.onEnded("muted"));
  expect(http).toHaveBeenCalledOnce();
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
});

it("closes an in-flight upload on run change and refuses its late receipt", async () => {
  await using screen = await render(<LiveViewingPublisher {...props} />);
  const source = await choose(screen);
  const uploaded = Promise.withResolvers<RequestInit | undefined>();
  const reply = Promise.withResolvers<Response>();
  http.mockImplementationOnce((_env, _path, init) => {
    uploaded.resolve(init);
    return reply.promise;
  });
  const sending = source.onFrame(sample);
  const request = await uploaded.promise;
  await screen.rerender(<LiveViewingPublisher {...props} runId={FactoryRunId.make("run-b")} />);
  expect(request?.signal?.aborted).toBe(true);
  expect(http.mock.calls.at(-1)?.[1]).toBe(prefix + "/sessions/session-1/stop");
  reply.resolve(receipt());
  await expect(sending).rejects.toMatchObject({ name: "AbortError" });
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
});

async function chooseBoth(screen: Screen) {
  await discover(screen, target, second);
  await expect.element(screen.getByRole("button", { name: /Choose source/ })).toBeDisabled();
  await userEvent.click(screen.getByRole("checkbox", { name: /viewer-a/ }));
  await userEvent.click(screen.getByRole("checkbox", { name: /viewer-b/ }));
  expect(capture).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Choose source for 2 viewers" }));
  expect(capture).toHaveBeenCalledOnce();
  return capture.mock.calls[0]![0];
}

it("uploads once for selected routes, retains the second viewer when the first is revoked and stops each session", async () => {
  await using screen = await render(<LiveViewingPublisher {...props} />);
  const source = await chooseBoth(screen);
  http.mockResolvedValueOnce(
    Response.json({ sessions: [sessionView(second), sessionView()], rejectedSessionIds: [] }),
  );
  await act(() => source.onFrame(sample));
  expect(http).toHaveBeenCalledTimes(2);
  const body = JSON.parse(String(http.mock.calls[1]![2]?.body));
  expect(body).toMatchObject({
    targets: [target, second],
    payloadBase64: "/9j/",
    networkPath: "relayed",
    frame: { captureSourceId: "source-a" },
  });
  await expect.element(screen.getByText("Sharing with viewer-a")).toBeVisible();
  await expect.element(screen.getByText("Sharing with viewer-b")).toBeVisible();
  http.mockResolvedValueOnce(
    Response.json({ sessions: [sessionView(second)], rejectedSessionIds: ["session-1"] }),
  );
  await act(() => source.onFrame(sample));
  expect(http.mock.calls.at(-1)?.[1]).toBe(prefix + "/sessions/session-1/stop");
  expect(source.signal.aborted).toBe(false);
  await expect.element(screen.getByText("Sharing with viewer-a")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Sharing with viewer-b")).toBeVisible();
  http.mockResolvedValueOnce(Response.json({ session: sessionView(second) }));
  await act(() => source.onFrame(sample));
  expect(http.mock.calls.at(-1)?.[1]).toBe(prefix + "/sessions/session-2/frames");
  expect(JSON.parse(String(http.mock.calls.at(-1)?.[2]?.body))).toMatchObject({
    publisherId: body.publisherId,
    networkPath: "local",
    frame: { captureSourceId: "source-b" },
  });
  await userEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
  expect(http.mock.calls.at(-1)?.[1]).toBe(prefix + "/sessions/session-2/stop");
  expect(source.signal.aborted).toBe(true);
});

it("adds only after explicit selection, excludes earlier images, and ignores a late receipt for a removed viewer", async () => {
  await using screen = await render(<LiveViewingPublisher {...props} />);
  const source = await choose(screen);
  http.mockResolvedValueOnce(receipt());
  await act(() => source.onFrame(sample));
  http.mockResolvedValueOnce(Response.json({ sessions: [second] }));
  await userEvent.click(screen.getByRole("button", { name: "Find more viewers" }));
  await userEvent.click(screen.getByRole("button", { name: "Add viewer-b" }));
  expect(capture).toHaveBeenCalledOnce();
  // A clock correction can give an image sampled before consent a later wall timestamp.
  http.mockImplementationOnce(async (_env, _path, init) =>
    JSON.parse(String(init?.body)).targets
      ? Response.json({ sessions: [sessionView(), sessionView(second)], rejectedSessionIds: [] })
      : receipt(),
  );
  await act(() => source.onFrame({ ...sample, capturedAtMs: 4102444800000 }));
  expect(JSON.parse(String(http.mock.calls.at(-1)?.[2]?.body))).not.toHaveProperty("targets");
  const uploaded = Promise.withResolvers<RequestInit | undefined>();
  const reply = Promise.withResolvers<Response>();
  http.mockImplementationOnce((_env, _path, init) => {
    uploaded.resolve(init);
    return reply.promise;
  });
  const sending = source.onFrame(afterJoin);
  expect(JSON.parse(String((await uploaded.promise)?.body)).targets).toEqual([target, second]);
  await userEvent.click(screen.getByRole("button", { name: /Remove viewer-b/ }));
  expect(http.mock.calls.at(-1)?.[1]).toBe(prefix + "/sessions/session-2/stop");
  reply.resolve(
    Response.json({ sessions: [sessionView(), sessionView(second)], rejectedSessionIds: [] }),
  );
  await act(() => sending);
  await expect.element(screen.getByText("Sharing with viewer-b")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Sharing with viewer-a")).toBeVisible();
  expect(source.signal.aborted).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: /Remove viewer-a/ }));
  expect(source.signal.aborted).toBe(true);
});

it.each(["upload", "receipt"])(
  "keeps the next viewer when a removed viewer's %s fails late",
  async (stage) => {
    await using screen = await render(<LiveViewingPublisher {...props} />);
    const source = await choose(screen);
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<never>();
    const failLater = () => {
      started.resolve();
      return pending.promise;
    };
    if (stage === "upload") http.mockImplementationOnce(failLater);
    else {
      const response = receipt();
      vi.spyOn(response, "json").mockImplementationOnce(failLater);
      http.mockResolvedValueOnce(response);
    }
    const sending = source.onFrame(sample);
    await started.promise;
    http.mockResolvedValueOnce(Response.json({ sessions: [second] }));
    await userEvent.click(screen.getByRole("button", { name: "Find more viewers" }));
    await userEvent.click(screen.getByRole("button", { name: "Add viewer-b" }));
    await userEvent.click(screen.getByRole("button", { name: /Remove viewer-a/ }));
    pending.reject(new TypeError("connection lost"));
    await expect(sending).resolves.toBeUndefined();
    http.mockResolvedValueOnce(Response.json({ session: sessionView(second) }));
    await act(() => source.onFrame(afterJoin));
    await expect.element(screen.getByText("Sharing with viewer-b")).toBeVisible();
    expect(http.mock.calls.at(-1)?.[1]).toBe(prefix + "/sessions/session-2/frames");
    expect(source.signal.aborted).toBe(false);
  },
);

it("rejects duplicate fanout acknowledgements and retires every attempted session", async () => {
  await using screen = await render(<LiveViewingPublisher {...props} />);
  const source = await chooseBoth(screen);
  http.mockResolvedValueOnce(
    Response.json({ sessions: [sessionView(), sessionView()], rejectedSessionIds: [] }),
  );
  await expect(source.onFrame(sample)).rejects.toThrow();
  await act(() => source.onEnded("error"));
  expect(http.mock.calls.slice(-2).map((call) => call[1])).toEqual([
    prefix + "/sessions/session-1/stop",
    prefix + "/sessions/session-2/stop",
  ]);
  expect(source.signal.aborted).toBe(true);
});

it("starts video only with consent and a matching receipt and keeps JPEGs after negotiation fails", async () => {
  await using screen = await render(<LiveViewingPublisher {...props} />);
  capture.mockReset().mockResolvedValue({ stop: vi.fn(), surface: "window" });
  const signaled = Promise.withResolvers<void>();
  const actions: string[] = [];
  http.mockReset().mockImplementation(async (_environment, path, init) => {
    if (path.includes("/publishable")) return Response.json({ sessions: [target], webRtc: true });
    const body = JSON.parse(String(init?.body));
    if (path.endsWith("/frames")) {
      expect(body.video).toBe(true);
      actions.push("frame");
      return Response.json({ session: sessionView(), videoRoom: "a".repeat(32) });
    }
    if (path.endsWith("/rtc")) {
      actions.push(body.action);
      if (body.action === "publish") signaled.resolve();
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 204 });
  });
  await userEvent.click(screen.getByRole("button", { name: "Find viewers" }));
  const consent = screen.getByRole("checkbox", { name: /smoother video/ });
  await expect.element(consent).not.toBeChecked();
  await userEvent.click(consent);
  await userEvent.click(screen.getByRole("button", { name: "Choose source for viewer-a" }));
  const source = capture.mock.calls[0]![0];
  const track = document.createElement("canvas").captureStream(12).getVideoTracks()[0]!;
  try {
    source.onVideoTrack?.(track);
    expect(actions).toEqual([]);
    await act(() => source.onFrame(sample));
    await signaled.promise;
    await act(() => source.onFrame(sample));
    expect(actions.filter((a) => a !== "close")).toEqual(["frame", "publish", "frame"]);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Sharing with viewer-a");
    await userEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
    expect(source.signal.aborted).toBe(true);
  } finally {
    track.stop();
  }
});
