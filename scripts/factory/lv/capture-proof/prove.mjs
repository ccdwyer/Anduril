// Run with node scripts/factory/lv/capture-proof/prove.mjs using apps/web's Playwright Chromium.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";

const web = new URL("../../../../apps/web/", import.meta.url);
const { chromium } = NodeModule.createRequire(new URL("package.json", web))("playwright");
const capture = NodeModule.stripTypeScriptTypes(
  await NodeFSP.readFile(new URL("src/factory/liveViewing/ui/captureStream.ts", web), "utf8"),
);
const title = "lv-synthetic-" + NodeCrypto.randomUUID();
const browser = await chromium.launch({
  channel: "chromium",
  headless: true,
  args: [
    "--auto-select-tab-capture-source-by-title=" + title,
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--disable-background-networking",
  ],
});
try {
  const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
  // Fulfill every resource in memory. There is no server, upload or saved frame.
  const origin = "http://127.0.0.1";
  const pages = new Map([
    [
      origin + "/source",
      `<title>${title}</title>
      <style>html { background: red }</style>
      <body><output></output>
      <script>
        // A changing corner forces compositor updates while Chromium starts capturing.
        let tick = 0;
        setInterval(() => { document.querySelector("output").textContent = String(++tick); }, 150);
      </script>
`,
    ],
    [origin + "/publisher", "<button>Share</button>"],
  ]);
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (url === origin + "/capture.js") {
      return route.fulfill({ contentType: "text/javascript", body: capture });
    }
    const body = pages.get(url);
    return body ? route.fulfill({ contentType: "text/html", body }) : route.abort();
  });
  const source = await context.newPage();
  await source.goto(origin + "/source");
  NodeAssert.equal(await source.title(), title);
  const publisher = await context.newPage();
  await publisher.goto(origin + "/publisher");
  // Switch only after the encoder has delivered the first color.
  await publisher.exposeFunction("showBlue", () =>
    source.evaluate(() => {
      document.documentElement.style.backgroundColor = "blue";
    }),
  );
  await publisher.evaluate(async () => {
    const { startDisplayCapture } = await import("/capture.js");
    const getDisplayMedia = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    let stream;
    navigator.mediaDevices.getDisplayMedia = async (options) => {
      stream = await getDisplayMedia(options);
      if (stream.getVideoTracks()[0]?.getSettings().displaySurface !== "browser") {
        for (const track of stream.getTracks()) track.stop();
        throw new Error("Expected synthetic browser tab");
      }
      return stream;
    };
    const { promise, resolve, reject } = Promise.withResolvers();
    window.result = promise;
    const samples = [];
    const colors = new Map();
    document.querySelector("button").onclick = async () => {
      const timer = setTimeout(
        () => reject(new Error("Capture timed out " + JSON.stringify(samples))),
        15000,
      );
      try {
        const handle = await startDisplayCapture({
          signal: new AbortController().signal,
          onEnded: (reason) => reject(new Error("Unexpected capture end " + reason)),
          async onFrame({ bytes, width, height, mimeType }) {
            if (
              mimeType !== "image/jpeg" ||
              bytes[0] !== 255 ||
              bytes[1] !== 216 ||
              bytes.length > 524288
            ) {
              throw new Error("Invalid JPEG");
            }
            const image = await createImageBitmap(new Blob([bytes], { type: mimeType }));
            if (width !== image.width || height !== image.height || width > 1280 || height > 720) {
              throw new Error("Invalid dimensions");
            }
            const ctx = new OffscreenCanvas(1, 1).getContext("2d");
            ctx.drawImage(image, Math.floor(width / 2), Math.floor(height / 2), 1, 1, 0, 0, 1, 1);
            image.close();
            const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
            samples.push({ width, height, bytes: bytes.length, rgb: [r, g, b] });
            if (r > 220 && g < 30 && b < 30 && !colors.has("red")) {
              colors.set("red", {
                width,
                height,
                base64: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")),
              });
              await window.showBlue();
            }
            if (b > 220 && g < 30 && r < 30)
              colors.set("blue", {
                width,
                height,
                base64: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")),
              });
            if (colors.size !== 2) return;
            handle.stop();
            clearTimeout(timer);
            resolve({
              frames: [...colors.values()],
              samples,
              surface: handle.surface,
              active: stream.active,
              tracks: stream.getTracks().map((track) => track.readyState),
            });
          },
        });
      } catch (error) {
        reject(error);
      }
    };
  });
  await publisher.getByRole("button").click();
  const result = await publisher.evaluate(() => window.result);
  NodeAssert.equal(result.surface, "browser");
  NodeAssert.equal(result.active, false);
  NodeAssert.deepEqual(result.tracks, ["ended"]);
  const { frames, ...summary } = result;
  console.log(
    JSON.stringify(
      process.argv.includes("--frames") ? frames : { chromium: browser.version(), ...summary },
    ),
  );
} finally {
  await browser.close();
}
