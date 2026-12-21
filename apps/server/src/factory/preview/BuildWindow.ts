// oxlint-disable effecttsgo/node-builtin-import -- Playwright uses a private pipe and a disposable browser profile.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import * as NodeTimersPromises from "node:timers/promises";
import type { BrowserContext } from "playwright-core";
import { MIME_TYPES } from "../plugins/verifiers/web/WebVerifierPlugin.ts";

export interface BuildSnapshot {
  files: ReadonlyMap<string, Buffer>;
  route: string;
}

export async function cleanReviewProfiles(base: string) {
  const root = NodePath.join(base, "review-profiles");
  for (const name of await NodeFSP.readdir(root).catch(() => [])) {
    const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        await NodeFSP.rm(NodePath.join(root, name), { force: true, recursive: true });
    }
  }
}

export async function launchReviewBrowser(base: string) {
  const { chromium } = NodeModule.createRequire(import.meta.url)(
    "playwright-core",
  ) as typeof import("playwright-core");
  for (const channel of [undefined, "chrome", "msedge"]) {
    const profile = NodePath.join(
      base,
      "review-profiles",
      process.pid + "-" + NodeCrypto.randomUUID(),
    );
    await NodeFSP.mkdir(profile, { recursive: true, mode: 0o700 });
    const cleanup = () =>
      NodeFSP.rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    try {
      const context = await chromium.launchPersistentContext(NodePath.join(profile, "data"), {
        artifactsDir: NodePath.join(profile, "artifacts"),
        acceptDownloads: false,
        serviceWorkers: "block",
        offline: true,
        viewport: null,
        headless: false,
        chromiumSandbox: true,
        timeout: 15000,
        ...(channel ? { channel } : {}),
        args: [
          "--disable-notifications",
          "--disable-extensions",
          "--deny-permission-prompts",
          "--disable-background-networking",
          "--disable-sync",
          "--disable-quic",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--host-resolver-rules=MAP * ~NOTFOUND",
        ],
      });
      context.once("close", () => {
        void cleanup();
      });
      return context;
    } catch (error) {
      await cleanup();
      if (
        !(error instanceof Error) ||
        !/Executable doesn't exist|distribution .* is not found/.test(error.message)
      )
        throw error;
    }
  }
  throw new Error("Windowed Chromium unavailable");
}

async function installBuildRoutes(context: BrowserContext, build: BuildSnapshot) {
  const origin = "https://" + NodeCrypto.randomUUID() + ".invalid";
  const entry = new URL(build.route, origin);
  if (entry.origin !== origin || entry.username || entry.password)
    throw new Error("Invalid start page");
  await context.routeWebSocket("**/*", (socket) => socket.close());
  await context.addInitScript(() => {
    for (const name of [
      "RTCPeerConnection",
      "webkitRTCPeerConnection",
      "WebTransport",
      "showOpenFilePicker",
      "showSaveFilePicker",
      "showDirectoryPicker",
    ]) {
      Object.defineProperty(globalThis, name, { value: undefined, configurable: false });
    }
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || !["GET", "HEAD"].includes(request.method())) return route.abort();
    let file: string;
    try {
      file = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, "");
    } catch {
      return route.abort();
    }
    const folder = !build.files.has(file);
    if (folder) file = file ? file + "/index.html" : "index.html";
    const body = build.files.get(file);
    if (!body) return route.fulfill({ status: 404, body: "Not found" });
    // A page in a folder finds its files only below the folder's own address. Playwright sends a
    // real redirect to the network, which this window does not have, so the page moves itself.
    if (folder && !url.pathname.endsWith("/") && request.isNavigationRequest())
      return route.fulfill({
        body: '<script>const to = new URL(location.href); to.pathname += "/"; location.replace(to);</script>',
        contentType: "text/html",
        headers: { "Cache-Control": "no-store" },
      });
    return route.fulfill({
      body: request.method() === "HEAD" ? "" : body,
      contentType: MIME_TYPES[NodePath.extname(file).toLowerCase()] ?? "application/octet-stream",
      headers: {
        "Content-Security-Policy":
          "sandbox allow-scripts allow-same-origin allow-forms; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; frame-src 'self' blob: data:; worker-src 'self' blob:; form-action 'self'; base-uri 'self'",
        "Permissions-Policy":
          "camera=(), microphone=(), geolocation=(), usb=(), payment=(), display-capture=(), clipboard-read=(), clipboard-write=()",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
        "X-DNS-Prefetch-Control": "off",
      },
    });
  });
  return entry.href;
}

export async function showBuild(
  context: BrowserContext,
  build: BuildSnapshot,
  active: () => Promise<boolean>,
) {
  const entry = await installBuildRoutes(context, build);
  let lastUse = performance.now();
  const started = lastUse;
  await context.exposeBinding("reviewActivity", () => {
    lastUse = performance.now();
  });
  await context.addInitScript(() => {
    const mark = () => {
      void (
        globalThis as typeof globalThis & { reviewActivity: () => Promise<void> }
      ).reviewActivity();
    };
    const target = globalThis as typeof globalThis & {
      addEventListener: (
        name: string,
        handler: (event: { isTrusted: boolean }) => void,
        capture: boolean,
      ) => void;
    };
    for (const type of ["pointerdown", "keydown", "scroll"])
      target.addEventListener(
        type,
        (event) => {
          if (event.isTrusted) mark();
        },
        true,
      );
  });
  const page = context.pages()[0] ?? (await context.newPage());
  context.on("page", (popup) => {
    void popup.close().catch(() => undefined);
  });
  page.on("filechooser", (chooser) => {
    void chooser.setFiles([]).catch(() => undefined);
  });
  page.on("close", () => {
    void context.close().catch(() => undefined);
  });
  if (!(await active())) return false;
  const response = await page.goto(entry, { waitUntil: "domcontentloaded", timeout: 15000 });
  if (!response?.ok()) throw new Error("Build page unavailable");
  const stop = new AbortController();
  context.once("close", () => stop.abort());
  async function monitor() {
    try {
      for await (const _ of NodeTimersPromises.setInterval(5000, undefined, {
        signal: stop.signal,
        ref: false,
      })) {
        if (performance.now() - lastUse > 10 * 60_000 || performance.now() - started > 30 * 60_000)
          break;
        if (await active()) continue;
        await page.goto("about:blank", { timeout: 3000 });
        await page.setContent("<p>This build is no longer current. Refresh the board.</p>");
        await NodeTimersPromises.setTimeout(5000, undefined, { signal: stop.signal, ref: false });
        break;
      }
    } finally {
      if (!stop.signal.aborted) await context.close();
    }
  }
  void monitor().catch(() => undefined);
  return true;
}
