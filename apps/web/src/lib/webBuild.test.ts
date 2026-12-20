import { expect, it, vi } from "vite-plus/test";
import { checkWebBuild, dismissWebBuild } from "./webBuild";

const input = {
  origin: "https://app.example",
  primaryUrl: "https://app.example/",
  serverVersion: "1.0.0",
  development: false,
  desktop: false,
  hosted: false,
  current: "/assets/index-old.js",
  signal: new AbortController().signal,
};
const page = (name: string) =>
  new Response(`<script type="module" crossorigin src="/assets/index-${name}.js"></script>`);

it("only checks the web build of the tab's own production server", async () => {
  const request = vi.fn();
  for (const override of [
    { primaryUrl: "https://other.example" },
    { serverVersion: undefined },
    { serverVersion: " " },
    { development: true },
    { desktop: true },
    { hosted: true },
    { current: null },
  ]) {
    expect(await checkWebBuild({ ...input, ...override }, request)).toBeNull();
  }
  expect(request).not.toHaveBeenCalled();
});

it("offers only a changed entry, even across builds sharing a package version", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page("old"))
    .mockResolvedValueOnce(new Response("offline"))
    .mockResolvedValueOnce(page("new"));
  expect(await checkWebBuild(input, request)).toBeNull();
  expect(await checkWebBuild(input, request)).toBeNull();
  expect(await checkWebBuild(input, request)).toBe("/assets/index-new.js");
  expect(request).toHaveBeenCalledWith("/index.html", {
    cache: "no-store",
    mode: "same-origin",
    redirect: "error",
    signal: input.signal,
  });
});

it("remembers each dismissal in this tab and offers later builds", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    setItem: storage.set.bind(storage),
    getItem: storage.get.bind(storage),
  });
  try {
    dismissWebBuild("/assets/index-one.js");
    dismissWebBuild("/assets/index-two.js");
    expect(storage.size).toBe(2);
    storage.set("t3code:dismissed-web-build:/assets/index-previous.js", "1");
    expect(await checkWebBuild(input, async () => page("previous"))).toBeNull();
    expect(await checkWebBuild(input, async () => page("one"))).toBeNull();
    expect(await checkWebBuild(input, async () => page("three"))).toBe("/assets/index-three.js");
  } finally {
    vi.unstubAllGlobals();
  }
});
