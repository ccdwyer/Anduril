// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local HTTP/HTTPS DOM probe adapter for http:// and https:// preview targets.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local HTTPS DOM probe adapter for https:// preview targets.
import * as NodeHttps from "node:https";

import type { CriterionSpec, VerifierLoginConfig } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class WebBrowserDriverError extends Schema.TaggedError<WebBrowserDriverError>()(
  "WebBrowserDriverError",
  {
    reason: Schema.Literals([
      "invalid_url",
      "launch_failed",
      "navigation_failed",
      "evaluation_failed",
      "timeout",
    ]),
    message: Schema.String,
  },
) {}

export interface WebElementState {
  readonly text: string;
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly ariaLabel?: string;
}

export interface WebBrowserPageObservation {
  readonly url: string;
  readonly httpStatus: number;
  readonly title: string;
  readonly domHtml: string;
  readonly visibleText: string;
  readonly consoleErrors: ReadonlyArray<string>;
  readonly networkErrors: ReadonlyArray<string>;
  readonly layoutIssues: ReadonlyArray<string>;
  readonly screenshotPng: Uint8Array | null;
  readonly elements: Readonly<Record<string, WebElementState>>;
  /** Count of concrete assertions/probes executed against the rendered page. */
  readonly assertionsExecuted?: number;
}

export interface WebBrowserInspectInput {
  readonly url: string;
  readonly criterion: CriterionSpec;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly headers?: Readonly<Record<string, string>>;
  readonly cookies?: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly url?: string;
  }>;
  readonly login?: VerifierLoginConfig;
  readonly credentials?: { readonly username: string; readonly password: string };
}

export interface WebBrowserSession {
  readonly inspect: (
    input: WebBrowserInspectInput,
  ) => Effect.Effect<WebBrowserPageObservation, WebBrowserDriverError>;
  readonly close: () => Effect.Effect<void>;
}

export interface OpenWebBrowserSessionInput {
  readonly driver: "chromium" | "playwright" | "argent";
  readonly headless: boolean;
  readonly targetUrl: string;
  readonly timeoutMs: number;
}

/**
 * B2-5 pluggable web browser driver supporting Chromium/Playwright and local HTTP-DOM inspection
 * over both `http://` and `https://` target URLs (resolving A-10 X4/X5).
 */
export class WebBrowserDriver extends Context.Service<
  WebBrowserDriver,
  {
    readonly openSession: (
      input: OpenWebBrowserSessionInput,
    ) => Effect.Effect<WebBrowserSession, WebBrowserDriverError>;
  }
>()("t3/factory/plugins/verifiers/web/WebBrowserDriver") {}

/** Validates that a web verifier target URL uses http:// or https:// (A-10 X4). */
export const validateWebTargetUrl = (rawUrl: string): Effect.Effect<URL, WebBrowserDriverError> =>
  Effect.try({
    try: () => {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Unsupported protocol ${parsed.protocol}`);
      }
      return parsed;
    },
    catch: (cause) =>
      new WebBrowserDriverError({
        reason: "invalid_url",
        message: `Target URL "${rawUrl}" must use http:// or https://: ${String(cause)}`,
      }),
  });

// Minimal valid 1x1 transparent PNG bytes for deterministic HTTP-DOM or fake screenshots.
export const MINIMAL_PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 96, 0, 0, 0, 2, 0, 1, 226, 33,
  188, 51, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

const stripHtmlTags = (html: string): string =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const extractHtmlTitle = (html: string): string => {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match?.[1]?.trim() ?? "";
};

const fetchHttpDocument = (
  targetUrl: string,
  headers: Readonly<Record<string, string>> | undefined,
  timeoutMs: number,
): Promise<{ readonly status: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const client = parsed.protocol === "https:" ? NodeHttps : NodeHttp;
    const req = client.request(
      parsed,
      {
        method: "GET",
        headers: headers ? { ...headers } : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });

/**
 * Lightweight local HTTP/HTTPS DOM inspector adapter for `http://` and `https://` targets.
 * Runs cleanly without requiring an external browser binary download.
 */
export const makeHttpDomWebBrowserDriver = (): WebBrowserDriver["Service"] => ({
  openSession: Effect.fn("WebBrowserDriver.httpDom.openSession")(function* (input) {
    yield* validateWebTargetUrl(input.targetUrl);
    const session: WebBrowserSession = {
      inspect: Effect.fn("WebBrowserDriver.httpDom.inspect")(function* (inspectInput) {
        yield* validateWebTargetUrl(inspectInput.url);
        const cookieHeader =
          inspectInput.cookies && inspectInput.cookies.length > 0
            ? {
                Cookie: inspectInput.cookies.map((c) => `${c.name}=${c.value}`).join("; "),
              }
            : {};
        const mergedHeaders: Record<string, string> = {
          ...inspectInput.headers,
          ...cookieHeader,
        };
        const response = yield* Effect.tryPromise({
          try: () => fetchHttpDocument(inspectInput.url, mergedHeaders, input.timeoutMs),
          catch: (cause) =>
            new WebBrowserDriverError({
              reason: "navigation_failed",
              message: `Failed to fetch ${inspectInput.url}: ${String(cause)}`,
            }),
        });
        const visibleText = stripHtmlTags(response.body);
        const networkErrors =
          response.status < 200 || response.status >= 300
            ? [`HTTP ${response.status} for ${inspectInput.url}`]
            : [];
        return {
          url: inspectInput.url,
          httpStatus: response.status,
          title: extractHtmlTitle(response.body),
          domHtml: response.body,
          visibleText,
          consoleErrors: [],
          networkErrors,
          layoutIssues: [],
          screenshotPng: null,
          elements: {},
        };
      }),
      close: () => Effect.void,
    };
    return session;
  }),
});

/**
 * Real local Playwright Chromium browser driver adapter (`playwright-core`).
 * Supports `http://` and `https://` URLs and falls back cleanly with typed errors if Chromium
 * is not installed on the host.
 */
export const makePlaywrightWebBrowserDriver = (): WebBrowserDriver["Service"] => ({
  openSession: Effect.fn("WebBrowserDriver.playwright.openSession")(function* (input) {
    yield* validateWebTargetUrl(input.targetUrl);
    const browser = yield* Effect.tryPromise({
      try: async () => {
        const pw = await import("playwright-core");
        return await pw.chromium.launch({
          headless: input.headless,
          timeout: input.timeoutMs,
        });
      },
      catch: (cause) =>
        new WebBrowserDriverError({
          reason: "launch_failed",
          message: `Failed to launch Chromium via playwright-core: ${String(cause)}`,
        }),
    });

    const session: WebBrowserSession = {
      inspect: Effect.fn("WebBrowserDriver.playwright.inspect")(function* (inspectInput) {
        yield* validateWebTargetUrl(inspectInput.url);
        return yield* Effect.tryPromise({
          try: async () => {
            const context = await browser.newContext({
              viewport: inspectInput.viewport,
              ...(inspectInput.headers !== undefined
                ? { extraHTTPHeaders: { ...inspectInput.headers } }
                : {}),
            });
            try {
              if (inspectInput.cookies && inspectInput.cookies.length > 0) {
                await context.addCookies(
                  inspectInput.cookies.map((cookie) => ({
                    name: cookie.name,
                    value: cookie.value,
                    url: cookie.url ?? inspectInput.url,
                  })),
                );
              }
              const page = await context.newPage();
              const consoleErrors: Array<string> = [];
              const networkErrors: Array<string> = [];
              page.on("console", (msg) => {
                if (msg.type() === "error") consoleErrors.push(msg.text());
              });
              page.on("pageerror", (err) => {
                consoleErrors.push(err.message);
              });
              page.on("response", (res) => {
                if (res.status() >= 400) {
                  networkErrors.push(`HTTP ${res.status()} ${res.url()}`);
                }
              });

              const response = await page.goto(inspectInput.url, {
                waitUntil: "networkidle",
                timeout: input.timeoutMs,
              });

              if (
                inspectInput.login?.mode === "credentials" &&
                inspectInput.credentials !== undefined
              ) {
                if (inspectInput.login.usernameSelector) {
                  await page.fill(
                    inspectInput.login.usernameSelector,
                    inspectInput.credentials.username,
                  );
                }
                if (inspectInput.login.passwordSelector) {
                  await page.fill(
                    inspectInput.login.passwordSelector,
                    inspectInput.credentials.password,
                  );
                }
                if (inspectInput.login.submitSelector) {
                  await page.click(inspectInput.login.submitSelector);
                  await page.waitForLoadState("networkidle", { timeout: input.timeoutMs });
                }
              }

              const title = await page.title();
              const domHtml = await page.content();
              const visibleText = await page.evaluate<string>(
                "document.body ? document.body.innerText : ''",
              );
              const layoutIssues = await page.evaluate<Array<string>>(
                "(() => { const out = []; if (document.documentElement.scrollWidth > window.innerWidth + 1) { out.push('Horizontal overflow: scrollWidth=' + document.documentElement.scrollWidth + ' > innerWidth=' + window.innerWidth); } return out; })()",
              );
              const httpStatus = response === null ? 0 : response.status();
              if (httpStatus < 200 || httpStatus >= 300) {
                networkErrors.push(`HTTP ${httpStatus} ${inspectInput.url}`);
              }
              const screenshotBuffer = await page.screenshot({ fullPage: true, type: "png" });
              return {
                url: page.url(),
                httpStatus,
                title,
                domHtml,
                visibleText,
                consoleErrors,
                networkErrors,
                layoutIssues,
                screenshotPng: new Uint8Array(screenshotBuffer),
                elements: {},
              };
            } finally {
              await context.close();
            }
          },
          catch: (cause) =>
            new WebBrowserDriverError({
              reason: "navigation_failed",
              message: `Playwright inspection failed for ${inspectInput.url}: ${String(cause)}`,
            }),
        });
      }),
      close: () =>
        Effect.tryPromise({
          try: () => browser.close(),
          catch: () => undefined,
        }).pipe(Effect.ignore),
    };
    return session;
  }),
});

export const layerHttpDomWebBrowserDriver = Layer.succeed(
  WebBrowserDriver,
  makeHttpDomWebBrowserDriver(),
);

export const layerPlaywrightWebBrowserDriver = Layer.succeed(
  WebBrowserDriver,
  makePlaywrightWebBrowserDriver(),
);

export interface FakeWebBrowserDriverOptions {
  readonly failLaunchWith?: string;
  readonly inspect?: (
    input: WebBrowserInspectInput,
  ) => WebBrowserPageObservation | Effect.Effect<WebBrowserPageObservation, WebBrowserDriverError>;
}

export interface FakeWebBrowserDriverHandle {
  readonly service: WebBrowserDriver["Service"];
  readonly layer: Layer.Layer<WebBrowserDriver>;
  readonly stats: () => {
    readonly openedSessions: number;
    readonly closedSessions: number;
    readonly inspectedUrls: ReadonlyArray<string>;
  };
}

/** Deterministic fake browser driver for unit tests with open/close lifecycle tracking. */
export const makeFakeWebBrowserDriver = (
  options?: FakeWebBrowserDriverOptions,
): FakeWebBrowserDriverHandle => {
  let openedSessions = 0;
  let closedSessions = 0;
  const inspectedUrls: Array<string> = [];

  const service: WebBrowserDriver["Service"] = {
    openSession: Effect.fn("WebBrowserDriver.fake.openSession")(function* (input) {
      yield* validateWebTargetUrl(input.targetUrl);
      if (options?.failLaunchWith !== undefined) {
        return yield* new WebBrowserDriverError({
          reason: "launch_failed",
          message: options.failLaunchWith,
        });
      }
      openedSessions += 1;
      let closed = false;
      const session: WebBrowserSession = {
        inspect: Effect.fn("WebBrowserDriver.fake.inspect")(function* (inspectInput) {
          yield* validateWebTargetUrl(inspectInput.url);
          inspectedUrls.push(inspectInput.url);
          if (options?.inspect !== undefined) {
            const result = options.inspect(inspectInput);
            if (Effect.isEffect(result)) {
              return yield* result;
            }
            return result;
          }
          return {
            url: inspectInput.url,
            httpStatus: 200,
            title: "Vite + React + TS",
            domHtml: "<html><body><main><h1>Vite + React</h1></main></body></html>",
            visibleText: "Vite + React",
            consoleErrors: [],
            networkErrors: [],
            layoutIssues: [],
            screenshotPng: MINIMAL_PNG_BYTES,
            elements: {},
            assertionsExecuted: 1,
          };
        }),
        close: () =>
          Effect.sync(() => {
            if (!closed) {
              closed = true;
              closedSessions += 1;
            }
          }),
      };
      return session;
    }),
  };

  return {
    service,
    layer: Layer.succeed(WebBrowserDriver, service),
    stats: () => ({
      openedSessions,
      closedSessions,
      inspectedUrls: [...inspectedUrls],
    }),
  };
};
