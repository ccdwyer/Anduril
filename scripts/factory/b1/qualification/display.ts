// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The R3 display client drives a browser from the host.
/**
 * B1-20 R3 (Fable, 16:59 UTC): the real panel in headless Chromium, signed in by a test pairing
 * link. A paint is the animation frame after `data-factory-rendered-seq` rises, on the page's clock,
 * which is calibrated against the server inside the page at the start and the end (D8).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { chromium, type Browser, type Page } from "playwright-core";

/** D8: a session starts only when half the round trip is at most this. */
export const MAX_OFFSET_UNCERTAINTY_MS = 250;
const CALIBRATION_ROUNDS = 10;
const PREFLIGHT_TRIES = 3;
const SETTLE_MS = 2_000;

/** Server clock minus page clock, from the best of several server.probe round trips. */
export interface Calibration {
  readonly offsetMs: number;
  readonly uncertaintyMs: number;
  /** Page clock when the calibration finished, epoch ms. */
  readonly at: number;
}

/** An animation frame in which the rendered sequence had risen to `seq`, on the page clock. */
export interface Paint {
  readonly seq: number;
  readonly at: number;
}

export interface DisplayRecord {
  /** Fable condition 6: where and how the page ran. */
  readonly setting: string;
  /** Preflights refused for uncertainty over 250 ms, before the one that started the session. */
  readonly refusedPreflights: number;
  /** Null when every preflight was refused: no session, no samples. */
  readonly start: Calibration | null;
  readonly end: Calibration | null;
  /** Page clock when the trial's events had all landed: the last event that can be a sample. */
  readonly cutoffAt: number | null;
  /** Page clock when the paint grace ended; a paint after it does not count. */
  readonly paintDeadlineAt: number | null;
  readonly paints: ReadonlyArray<Paint>;
}

/** After the cutoff, paints still count for this long before the end calibration. */
export const PAINT_GRACE_MS = 10_000;

const MARKER = "data-factory-rendered-seq";

/**
 * Installed before any page script. A marker change queues one frame; that frame reads the marker
 * as it is then and, if it rose, records the frame's own timestamp.
 */
const observePaints = (marker: string) => {
  const paints: Array<{ seq: number; at: number }> = [];
  let highest = -1;
  let queued = false;
  (globalThis as unknown as { __factoryPaints: typeof paints }).__factoryPaints = paints;
  const frame = (timestamp: number) => {
    queued = false;
    const seq = Number(document.querySelector(`[${marker}]`)?.getAttribute(marker));
    if (!Number.isFinite(seq) || seq <= highest) return;
    highest = seq;
    paints.push({ seq, at: performance.timeOrigin + timestamp });
  };
  const check = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(frame);
  };
  const start = () =>
    new MutationObserver(check).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [marker],
    });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
};

/** Runs in the page: NTP-style rounds of server.probe over the page's own socket and clock. */
const calibrateInPage = async ({ socketUrl, rounds }: { socketUrl: string; rounds: number }) => {
  const now = () => performance.timeOrigin + performance.now();
  const socket = new WebSocket(socketUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("calibration socket failed")), {
      once: true,
    });
  });
  let best: { offsetMs: number; uncertaintyMs: number } | null = null;
  try {
    for (let round = 1; round <= rounds; round += 1) {
      const id = String(round);
      const sentAt = now();
      const serverTime = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("server.probe timed out")), 5_000);
        const onMessage = (message: MessageEvent) => {
          const parsed: unknown = JSON.parse(String(message.data));
          for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
            const reply = item as {
              _tag?: string;
              requestId?: unknown;
              exit?: { _tag?: string; value?: { serverTime?: string } };
            };
            if (reply._tag !== "Exit" || String(reply.requestId) !== id) continue;
            clearTimeout(timer);
            socket.removeEventListener("message", onMessage);
            const time = reply.exit?._tag === "Success" ? reply.exit.value?.serverTime : undefined;
            if (time === undefined) reject(new Error("server.probe gave no server time"));
            else resolve(time);
          }
        };
        socket.addEventListener("message", onMessage);
        socket.send(
          JSON.stringify({ _tag: "Request", id, tag: "server.probe", payload: {}, headers: [] }),
        );
      });
      const receivedAt = now();
      const uncertaintyMs = (receivedAt - sentAt) / 2;
      const offsetMs = Date.parse(serverTime) - (sentAt + receivedAt) / 2;
      if (best === null || uncertaintyMs < best.uncertaintyMs) best = { offsetMs, uncertaintyMs };
    }
  } finally {
    socket.close();
  }
  if (best === null) throw new Error("no calibration round finished");
  return { ...best, at: now() };
};

export interface DisplaySession {
  /**
   * Call once the trial's events have landed: marks the sample cutoff, lets late paints land for
   * PAINT_GRACE_MS, calibrates again, collects the paints and closes the browser.
   */
  readonly close: () => Promise<DisplayRecord>;
}

async function calibrate(page: Page, origin: string): Promise<Calibration> {
  const socketUrl = new URL("/ws", origin);
  socketUrl.protocol = "ws:";
  socketUrl.searchParams.set(
    ORCHESTRATION_PROTOCOL_QUERY_PARAM,
    String(ORCHESTRATION_PROTOCOL_VERSION),
  );
  return page.evaluate(calibrateInPage, { socketUrl: socketUrl.href, rounds: CALIBRATION_ROUNDS });
}

/**
 * Opens the thread's panel in a fresh headless Chromium and starts a calibrated session.
 * `pairUrl` signs the page in; it is never logged.
 */
export async function openDisplay(options: {
  readonly home: string;
  readonly origin: string;
  readonly pairUrl: string;
  readonly threadId: string;
}): Promise<DisplaySession> {
  const environmentId = NodeFS.readFileSync(
    NodePath.join(options.home, "userdata/environment-id"),
    "utf8",
  ).trim();
  const browser: Browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.addInitScript(observePaints, MARKER);
    // Playwright's errors name the URL, and this one carries the pairing token: report neither.
    try {
      await page.goto(options.pairUrl);
      await page.waitForURL((url) => !url.pathname.startsWith("/pair"), { timeout: 30_000 });
    } catch {
      throw new Error("pairing sign-in did not complete");
    }
    // The thread's page subscribes over the app's socket; give it time to take the snapshot.
    const appSocket = page.waitForEvent("websocket", {
      predicate: (socket) => new URL(socket.url()).pathname === "/ws",
      timeout: 60_000,
    });
    appSocket.catch(() => undefined);
    await page.goto(`${options.origin}/${environmentId}/${options.threadId}`);
    await appSocket;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    let refusedPreflights = 0;
    let start: Calibration | null = null;
    for (let tries = 0; tries < PREFLIGHT_TRIES && start === null; tries += 1) {
      const calibration = await calibrate(page, options.origin);
      if (calibration.uncertaintyMs <= MAX_OFFSET_UNCERTAINTY_MS) start = calibration;
      else refusedPreflights += 1;
    }
    const setting = `headless Chromium ${browser.version()}, page in the foreground, pilot Mac`;
    return {
      close: async () => {
        try {
          const cutoffAt =
            start === null
              ? null
              : await page.evaluate(() => performance.timeOrigin + performance.now());
          if (start !== null) await new Promise((resolve) => setTimeout(resolve, PAINT_GRACE_MS));
          const paintDeadlineAt =
            start === null
              ? null
              : await page.evaluate(() => performance.timeOrigin + performance.now());
          const end = start === null ? null : await calibrate(page, options.origin);
          const paints = await page.evaluate(
            () => (globalThis as unknown as { __factoryPaints: Array<Paint> }).__factoryPaints,
          );
          return { setting, refusedPreflights, start, end, cutoffAt, paintDeadlineAt, paints };
        } finally {
          await browser.close();
        }
      },
    };
  } catch (cause) {
    await browser.close();
    throw cause;
  }
}
