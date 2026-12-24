// oxlint-disable-next-line effecttsgo/node-builtin-import -- Distinguish a missing browser from an unsafe installation before desktop fallback.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local HTTP/HTTPS DOM probe adapter for http:// and https:// preview targets.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local HTTPS DOM probe adapter for https:// preview targets.
import * as NodeHttps from "node:https";
import { installedTool, hostToolEnvironment } from "../../../verification/TrustedTools.ts";
import * as NodeModule from "node:module";

import type { CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import {
  parseWebExpectation,
  visibleCriterion,
  webStepSentence,
  type WebCheckStep,
} from "@t3tools/contracts/factoryIdeation";
import type { VerifierLoginConfig } from "@t3tools/contracts/factoryPlugins";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Locator, Page, Request } from "playwright-core";
import { ServerConfig } from "../../../../config.ts";
import { inkIsReadable, isBlank } from "./InkCheck.ts";

import {
  DEFAULT_HTTP_REDACTION,
  describeHttpResponse,
  type HttpRedactionPolicy,
  redactUrlsInText,
} from "../../../evidence/HttpDiagnostics.ts";

import {
  checkVisibleText,
  containsExcludedText,
  parseButtonAction,
  parseVisibleAssertion,
  type ScreenText,
} from "../VerifierAssertions.ts";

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
  readonly generatedLabels?: ReadonlyArray<string>;
  readonly buttonLabels?: ReadonlyArray<string>;
  /** Where each visible text run sits on the full-page screenshot, for review marks. */
  readonly screenText?: ScreenText;
  /** All page text, including text whose readability could not be judged; set only when some was. */
  readonly unjudgedText?: string;
  /** A visible canvas shows drawn content, which may include words no text check can read. */
  readonly drawnCanvas?: boolean;
  readonly consoleErrors: ReadonlyArray<string>;
  readonly networkErrors: ReadonlyArray<string>;
  readonly layoutIssues: ReadonlyArray<string>;
  readonly screenshotPng: Uint8Array | null;
  readonly elements: Readonly<Record<string, WebElementState>>;
  /** Count of concrete assertions/probes executed against the rendered page. */
  readonly assertionsExecuted?: number;
  readonly actionScreenshots?: ReadonlyArray<Uint8Array>;
  readonly sequence?: SequenceReceipt;
  readonly buttonAction?: {
    readonly button: string;
    readonly present: string;
    readonly alreadyVisible: boolean;
    /** The result appeared during the unclicked control run. */
    readonly shownWithoutAction?: boolean;
    /** How long after load the result was awaited, in both the control and the click run. */
    readonly resultWaitMs?: number;
    readonly buttonVisible?: boolean;
    readonly buttonDisabled?: boolean;
    readonly resultVisible: boolean;
    readonly visibleAfterReload?: boolean;
  };
}

export interface WebBrowserInspectInput {
  readonly url: string;
  readonly criterion: CriterionSpec;
  readonly hasReviewMarks?: boolean;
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
  readonly projectRoots?: readonly string[];
  readonly driver: "chromium" | "playwright" | "argent";
  readonly headless: boolean;
  readonly targetUrl: string;
  readonly timeoutMs: number;
  /** How long a clicked action's result may take to appear; the no-click control waits as long. */
  readonly resultTimeoutMs?: number;
  /** Redaction for the HTTP details an observation or failure records. */
  readonly httpRedaction?: HttpRedactionPolicy;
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
// Default post-click wait for a result, which the no-click control run also spends.
const DEFAULT_RESULT_WAIT_MS = 5_000;
// Playwright's own default launch timeout.
const CHROMIUM_LAUNCH_TIMEOUT_MS = 30_000;

export const MINIMAL_PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137, 0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 96, 0, 2, 0, 0, 5, 0, 1, 122, 94,
  171, 63, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

// Without a renderer, only plain, unstyled text markup can support a visibility check.
const requiresRendering =
  /&(?:#|[a-z]{2})|<(?!!doctype html>|\/?(?:html|head|body|main|header|footer|section|article|div|span|h[1-6]|p|ul|ol|li|strong|em|b|i|button|br)\s*>)/i;

const stripHtmlTags = (html: string): string =>
  html
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")
    .replace(/<\/?(?:span|strong|em|b|i)\s*>/gi, "")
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
): Promise<{
  readonly status: number;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}> =>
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
        res.once("error", reject);
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const type = res.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
          const disposition = res.headers["content-disposition"]
            ?.split(";", 1)[0]
            ?.trim()
            .toLowerCase();
          if (type !== "text/html" || (disposition && disposition !== "inline")) {
            reject(new Error("This page or assertion needs a rendering browser."));
            return;
          }
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: Object.fromEntries(
              Object.entries(res.headers).map(([name, value]) => [
                name,
                Array.isArray(value) ? value.join(", ") : (value ?? ""),
              ]),
            ),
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

const validateBuiltinSession = (input: OpenWebBrowserSessionInput) =>
  input.driver === "argent"
    ? Effect.fail(
        new WebBrowserDriverError({
          reason: "launch_failed",
          message: "The test driver was unavailable. Restore the test environment and retry.",
        }),
      )
    : validateWebTargetUrl(input.targetUrl);

/**
 * Lightweight local HTTP/HTTPS DOM inspector adapter for `http://` and `https://` targets.
 * Runs cleanly without requiring an external browser binary download.
 */
export const makeHttpDomWebBrowserDriver = (): WebBrowserDriver["Service"] => ({
  openSession: Effect.fn("WebBrowserDriver.httpDom.openSession")(function* (input) {
    yield* validateBuiltinSession(input);
    const redaction = input.httpRedaction ?? DEFAULT_HTTP_REDACTION;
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
              message: redactUrlsInText(
                `Failed to fetch ${inspectInput.url}: ${String(cause)}`,
                redaction,
              ),
            }),
        });
        const assertion = parseVisibleAssertion(inspectInput.criterion.expectationText);
        const markup = response.body.replace(/<title\s*>[\s\S]*?<\/title\s*>/gi, " ");
        if (!assertion || assertion.health || requiresRendering.test(markup)) {
          return yield* new WebBrowserDriverError({
            reason: "evaluation_failed",
            message: "This page or assertion needs a rendering browser.",
          });
        }
        const visibleText = stripHtmlTags(markup);
        const networkErrors =
          response.status < 200 || response.status >= 300
            ? [describeHttpResponse({ ...response, url: inspectInput.url }, redaction)]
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

// Generated text, form field values and native control labels have no text node to measure.
// They can disprove absence.
const readGeneratedLabels = (locator: Locator) =>
  locator.evaluateAll((elements) => {
    const labels: string[] = [];
    for (const element of elements) {
      const view = element.ownerDocument.defaultView!;
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const content = (pseudo: string, value?: string) => {
        const style = view.getComputedStyle(element, pseudo);
        if (style.display === "none" || style.visibility !== "visible" || style.opacity === "0")
          return "";
        const text = value ?? /^"([^"]*)"/.exec(style.content)?.[1] ?? "";
        if (!text || (style.textTransform !== "uppercase" && style.textTransform !== "lowercase"))
          return text;
        const lang = element.closest("[lang]")?.getAttribute("lang")?.split("-")[0];
        const locale = lang && /^[a-z]{2,3}$/i.test(lang) ? lang : undefined;
        return style.textTransform === "uppercase"
          ? text.toLocaleUpperCase(locale)
          : text.toLocaleLowerCase(locale);
      };
      if (
        element instanceof view.HTMLInputElement &&
        ["button", "submit", "reset"].includes(element.type)
      ) {
        labels.push(content("", element.value));
        continue;
      }
      if (element instanceof view.HTMLTextAreaElement || element instanceof view.HTMLInputElement) {
        const showsValue =
          element instanceof view.HTMLTextAreaElement ||
          !["password", "checkbox", "radio", "file", "range", "color", "image"].includes(
            element.type,
          );
        labels.push(content("", (showsValue ? element.value : "") || element.placeholder));
        continue;
      }
      if (element instanceof view.HTMLSelectElement) {
        // A list box shows every option; a drop-down shows its selection.
        const shown =
          element.multiple || element.size > 1 ? element.options : element.selectedOptions;
        for (const option of shown) labels.push(content("", option.label));
        continue;
      }
      if (element instanceof view.HTMLImageElement) {
        // A broken image paints its alt text.
        if (element.naturalWidth === 0) labels.push(content("", element.alt));
        continue;
      }
      if (view.getComputedStyle(element).display === "list-item") {
        const listStyle = /^"([^"]*)"/.exec(view.getComputedStyle(element).listStyleType)?.[1];
        labels.push(content("::marker") || (listStyle ? content("::marker", listStyle) : ""));
      }
      const before = content("::before");
      const after = content("::after");
      if (before || after) {
        const text = element instanceof view.HTMLElement ? element.innerText : "";
        const label = before + text + after;
        labels.push(label);
        if (view.getComputedStyle(element).display === "inline") {
          const adjacent = (direction: "previousSibling" | "nextSibling") => {
            let gap = "";
            for (let node = element[direction]; node; node = node[direction]) {
              if (node.nodeType === view.Node.COMMENT_NODE) continue;
              if (node.nodeType === view.Node.TEXT_NODE && !node.textContent?.trim()) {
                if (node.textContent) gap = " ";
                continue;
              }
              const text =
                node.nodeType === view.Node.TEXT_NODE
                  ? (node.textContent ?? "")
                  : node instanceof view.HTMLElement &&
                      node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
                    ? node.innerText
                    : "";
              return direction === "previousSibling" ? text + gap : gap + text;
            }
            return gap;
          };
          labels.push(adjacent("previousSibling") + label + adjacent("nextSibling"));
        }
      }
    }
    return labels;
  });

// Page scripts cannot reach into closed shadow roots; the DevTools protocol can.
const readClosedShadowText = async (page: Page) => {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const textIds: number[] = [];
    const walk = (node: typeof root, closed: boolean) => {
      if (node.nodeType === 3 && closed && node.nodeValue.trim()) textIds.push(node.backendNodeId);
      if (["SCRIPT", "STYLE", "TEMPLATE"].includes(node.nodeName)) return;
      for (const child of node.children ?? []) walk(child, closed);
      for (const shadow of node.shadowRoots ?? [])
        walk(shadow, closed || shadow.shadowRootType === "closed");
    };
    walk(root, false);
    const labels: string[] = [];
    for (const backendNodeId of textIds) {
      const { object } = await cdp.send("DOM.resolveNode", { backendNodeId });
      if (!object.objectId) continue;
      const { result } = await cdp.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        returnByValue: true,
        functionDeclaration: `function () {
          const parent = this.parentElement;
          if (!parent || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return "";
          const range = this.ownerDocument.createRange();
          range.selectNodeContents(this);
          const box = range.getBoundingClientRect();
          return box.width && box.height ? this.nodeValue : "";
        }`,
      });
      if (typeof result.value === "string" && result.value) labels.push(result.value);
    }
    return labels;
  } finally {
    await cdp.detach();
  }
};

// Playwright considers transparent and fully clipped elements visible. Use the same
// rendered text for the action receipt, page assertions and button review.
const INK_STORE = "t3code.verifier.ink";

const walkRenderedText = (locator: Locator, fresh: boolean) =>
  locator.evaluateAll(
    (roots, { storeKey, fresh }) => {
      const first = roots[0];
      if (!first) return [];
      const topView = first.ownerDocument.defaultView!;
      type TextNode = InstanceType<typeof topView.Node>;
      // Text the walk cannot judge waits for a pixel check; verdicts carry into the second walk.
      const previous: { verdicts: WeakMap<TextNode, boolean> } | undefined = Reflect.get(
        topView,
        Symbol.for(storeKey),
      );
      const store = {
        verdicts: (!fresh && previous?.verdicts) || new WeakMap<TextNode, boolean>(),
        pending: [] as Array<TextNode>,
      };
      Reflect.set(topView, Symbol.for(storeKey), store);
      // Hit testing skips pointer-events:none boxes, which still paint over text.
      const sheet = new topView.CSSStyleSheet();
      sheet.replaceSync("*,*::before,*::after{pointer-events:auto!important}");
      const scopes = [first.ownerDocument as { adoptedStyleSheets: Array<typeof sheet> }];
      const forced: Array<[{ style: typeof first.ownerDocument.body.style }, string]> = [];
      const pendingScopes: Array<{
        querySelectorAll: typeof first.ownerDocument.querySelectorAll;
      }> = [first.ownerDocument];
      while (pendingScopes.length) {
        for (const element of pendingScopes.pop()!.querySelectorAll("*")) {
          if (element.shadowRoot) {
            scopes.push(element.shadowRoot);
            pendingScopes.push(element.shadowRoot);
          }
          if (
            (element instanceof topView.HTMLElement || element instanceof topView.SVGElement) &&
            element.style.getPropertyPriority("pointer-events") === "important"
          ) {
            forced.push([element, element.style.getPropertyValue("pointer-events")]);
            element.style.setProperty("pointer-events", "auto", "important");
          }
        }
      }
      for (const scope of scopes) scope.adoptedStyleSheets = [...scope.adoptedStyleSheets, sheet];
      try {
        return roots.map((match) => {
          // An exact child match can be only part of a message, e.g. "Not <strong>Saved</strong>".
          const message = match.matches('button,[role="button"]')
            ? match
            : match.closest('output,p,[role="status"],[role="alert"]');
          let root = message ?? match;
          const doc = match.ownerDocument;
          const view = doc.defaultView!;
          if (!message) {
            while (root !== doc.body) {
              const container = root.parentNode;
              if (!(container instanceof view.Element || container instanceof view.ShadowRoot))
                break;
              const parent = container instanceof view.ShadowRoot ? container.host : container;
              const children = [...container.children];
              // Flex and grid turn inline fragments of one label into block boxes.
              const layout = view.getComputedStyle(parent).display;
              const groupedText =
                ["flex", "inline-flex", "grid", "inline-grid"].includes(layout) &&
                children.every((child) =>
                  child.matches("span,strong,em,b,i,small,mark,s,u,del,ins,code"),
                );
              const inline = children.every((child) =>
                ["inline", "contents", "none"].includes(view.getComputedStyle(child).display),
              );
              if (!inline && !groupedText) break;
              root = parent;
            }
          }
          // A component paints its shadow tree with assigned content in slot order.
          type PageNode = InstanceType<typeof view.Node>;
          function* renderedNodes(container: PageNode) {
            const pending = [container];
            while (pending.length) {
              const node = pending.pop()!;
              yield node;
              const children =
                node instanceof view.HTMLSlotElement
                  ? node.assignedNodes({ flatten: true })
                  : ((node instanceof view.Element && node.shadowRoot) || node).childNodes;
              for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
            }
          }
          // Generated words can negate an exact result without appearing in its text nodes.
          const hasGeneratedWords = (container: typeof root) => {
            for (const element of renderedNodes(container)) {
              if (!(element instanceof view.Element)) continue;
              for (const pseudo of ["::before", "::after"]) {
                const style = view.getComputedStyle(element, pseudo);
                if (
                  style.display !== "none" &&
                  style.visibility === "visible" &&
                  style.content.startsWith('"') &&
                  /[\p{L}\p{N}]/u.test(style.content)
                )
                  return true;
              }
            }
            return false;
          };
          if (match !== doc.body && hasGeneratedWords(root))
            return {
              visibleText: "",
              buttonLabels: [],
              generatedWords: true,
              screenText: { width: 0, height: 0, boxes: [] },
            };
          const page = doc.scrollingElement ?? doc.documentElement;
          const pageLeft =
            (view.getComputedStyle(page).direction === "rtl"
              ? page.clientWidth - page.scrollWidth
              : 0) - view.scrollX;
          const composedParent = (node: PageNode) =>
            ((node instanceof view.Text || node instanceof view.Element) && node.assignedSlot) ||
            node.parentElement ||
            (node.parentNode instanceof view.ShadowRoot ? node.parentNode.host : null);
          // A full-screen error or loading layer leaves the page behind it in layout.
          const covers = doc
            .elementsFromPoint(view.innerWidth / 2, view.innerHeight / 2)
            .filter((box: typeof root) => {
              const style = view.getComputedStyle(box);
              if (
                (style.position !== "fixed" && style.position !== "absolute") ||
                style.opacity !== "1" ||
                !style.backgroundColor.startsWith("rgb(") ||
                style.clipPath !== "none" ||
                style.filter !== "none" ||
                !box.checkVisibility({ opacityProperty: true, visibilityProperty: true })
              )
                return false;
              const bounds = box.getBoundingClientRect();
              return (
                bounds.left <= 0 &&
                bounds.top <= 0 &&
                bounds.right >= page.clientWidth &&
                bounds.bottom >= page.clientHeight
              );
            });
          const channels = (color: string) => {
            const match =
              /^rgba?\((\d+(?:\.\d+)?), (\d+(?:\.\d+)?), (\d+(?:\.\d+)?)(?:, (\d*\.?\d+))?\)$/.exec(
                color,
              );
            return match
              ? { rgb: [+match[1]!, +match[2]!, +match[3]!], alpha: match[4] ? +match[4] : 1 }
              : null;
          };
          function* chain(node: typeof root) {
            for (let box: typeof root | null = node; box; box = composedParent(box)) yield box;
          }
          const luminance = (rgb: number[]) =>
            rgb
              .map((value) => value / 255)
              .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
              .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0);
          const holds = (box: typeof root, node: typeof root) => {
            for (let at: typeof root | null = node; at; at = composedParent(at))
              if (at === box) return true;
            return false;
          };
          const replaced = (box: typeof root) =>
            box.matches("img,video,canvas,svg,iframe,embed,object,input[type=image]");
          const contrast = (a: number[], b: number[]) => {
            const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
            return (light! + 0.05) / (dark! + 0.05);
          };
          // Text drawn in its background's colour is not visible. Image backdrops are not judged here.
          const sameAsBackground = (
            beneath: Iterable<typeof root>,
            paint: ReturnType<typeof view.getComputedStyle>,
            fill: string,
            text: typeof root,
          ): boolean | undefined => {
            const ink = channels(fill);
            if (!ink || paint.textShadow !== "none" || parseFloat(paint.webkitTextStrokeWidth) > 0)
              return false;
            const layers: Array<{ rgb: number[]; alpha: number }> = [];
            for (const box of beneath) {
              const style = view.getComputedStyle(box);
              const color = channels(style.backgroundColor);
              if (
                style.backgroundImage !== "none" ||
                !color ||
                (replaced(box) && !holds(box, text))
              )
                return undefined;
              if (color.alpha > 0) layers.push(color);
              if (color.alpha === 1) break;
            }
            const over = (top: { rgb: number[]; alpha: number }, under: number[]) =>
              under.map((c, i) => top.rgb[i]! * top.alpha + c * (1 - top.alpha));
            const backdrop = layers.reduceRight(
              (under, layer) => over(layer, under),
              [255, 255, 255],
            );
            return contrast(over(ink, backdrop), backdrop) < 1.1;
          };
          // Chromium hit-tests in paint order, so an opaque box above the text hides it. A box it
          // may show through leaves the text to the pixel check.
          const coverOf = (box: typeof root, text: typeof root) => {
            if (holds(box, text)) return null;
            if (!box.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
              return null;
            const style = view.getComputedStyle(box);
            const color = channels(style.backgroundColor);
            let seeThrough =
              style.opacity !== "1" ||
              style.filter !== "none" ||
              style.mixBlendMode !== "normal" ||
              style.getPropertyValue("background-clip").includes("text") ||
              !["", "none"].includes(style.getPropertyValue("mask-image"));
            for (let at = composedParent(box); at && !holds(at, text); at = composedParent(at))
              if (view.getComputedStyle(at).opacity !== "1") seeThrough = true;
            if (color?.alpha === 1 && !seeThrough) return "opaque";
            return !color || color.alpha > 0 || style.backgroundImage !== "none" || replaced(box)
              ? "unknown"
              : null;
          };
          const emptyInset = (clipPath: string) => {
            if (!clipPath.startsWith("inset(")) return false;
            // Opposite percentage insets can collapse either axis without affecting layout.
            const [top = 0, right = top, bottom = top, left = right] = clipPath
              .slice(6, -1)
              .split(" round ")[0]!
              .split(" ")
              .map((side) =>
                side === "0px" ? 0 : side.endsWith("%") ? Number(side.slice(0, -1)) : NaN,
              );
            return top + bottom >= 100 || left + right >= 100;
          };
          const range = doc.createRange();
          const runs: Array<{
            text: string;
            rect: ReturnType<typeof range.getBoundingClientRect>;
            unjudged: boolean;
          }> = [];
          const buttons = new Map<typeof root, string>();
          const boxes: Array<{
            text: string;
            x: number;
            y: number;
            width: number;
            height: number;
            button: typeof root | null;
          }> = [];
          for (const node of renderedNodes(root)) {
            if (!(node instanceof view.Text)) continue;
            let parent = composedParent(node);
            if (!parent) continue;
            const source = parent;
            while (parent && view.getComputedStyle(parent).display === "contents")
              parent = composedParent(parent);
            if (!parent?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
              continue;
            const paint = view.getComputedStyle(source);
            const fill = paint.webkitTextFillColor || paint.color;
            if ((fill.startsWith("rgba(") && fill.endsWith(", 0)")) || fill.endsWith(" / 0)"))
              continue;
            range.selectNodeContents(node);
            const rect = range.getBoundingClientRect();
            // Ink under 4 CSS px tall cannot be read.
            if (rect.height < 4) continue;
            // Full-page captures include scrollable content, but never text beyond the document.
            let top = Math.max(rect.top, -view.scrollY);
            let bottom = Math.min(rect.bottom, page.scrollHeight - view.scrollY);
            let left = Math.max(rect.left, pageLeft);
            let right = Math.min(rect.right, pageLeft + page.scrollWidth);
            for (
              let box: ReturnType<typeof composedParent> = parent;
              box;
              box = composedParent(box)
            ) {
              const style = view.getComputedStyle(box);
              if (
                style.position === "fixed" &&
                box instanceof view.HTMLElement &&
                box.offsetParent === null
              ) {
                top = Math.max(top, 0);
                bottom = Math.min(bottom, view.innerHeight);
                left = Math.max(left, 0);
                right = Math.min(right, view.innerWidth);
              }
              // Transparent filters and screen-reader-only clipping retain nonzero layout boxes.
              if (
                style.filter.includes("opacity(0)") ||
                emptyInset(style.clipPath) ||
                ((style.position === "absolute" || style.position === "fixed") &&
                  style.clip === "rect(0px, 0px, 0px, 0px)")
              ) {
                bottom = top;
                break;
              }
              if (
                box === doc.scrollingElement ||
                style.display === "inline" ||
                style.display === "contents" ||
                style.overflow === "visible"
              )
                continue;
              const bounds = box.getBoundingClientRect();
              if (style.overflowX !== "visible") {
                left = Math.max(left, bounds.left);
                right = Math.min(right, bounds.right);
              }
              if (style.overflowY !== "visible") {
                top = Math.max(top, bounds.top);
                bottom = Math.min(bottom, bounds.bottom);
              }
            }
            if (top >= bottom || left >= right) continue;
            let unjudged = false;
            if (bottom <= view.innerHeight && right <= view.innerWidth) {
              const textParent = parent;
              const above = (x: number): Array<typeof root> => {
                const stack: Array<typeof root> = doc.elementsFromPoint(x, (top + bottom) / 2);
                const layer = stack.indexOf(textParent);
                return layer > 0 ? stack.slice(0, layer) : [];
              };
              if (above((left + right) / 2).some((box) => covers.includes(box))) continue;
              const stack: Array<typeof root> = doc.elementsFromPoint(
                (left + right) / 2,
                (top + bottom) / 2,
              );
              const layer = stack.indexOf(parent);
              const blends = sameAsBackground(
                layer >= 0 ? stack.slice(layer) : chain(parent),
                paint,
                fill,
                parent,
              );
              if (blends) continue;
              // Smaller boxes hide a line only where they cover its start, middle and end.
              const cover = [0.1, 0.5, 0.9].map((at) => {
                const kinds = above(left + (right - left) * at).map((box) =>
                  coverOf(box, textParent),
                );
                return kinds.includes("opaque")
                  ? "opaque"
                  : kinds.includes("unknown")
                    ? "unknown"
                    : null;
              });
              if (cover.every((kind) => kind === "opaque")) continue;
              unjudged = blends === undefined || cover.every((kind) => kind !== null);
            } else if (
              covers.some((cover: typeof root) => {
                if (view.getComputedStyle(cover).position !== "fixed") return false;
                for (
                  let box: ReturnType<typeof composedParent> = parent;
                  box;
                  box = composedParent(box)
                )
                  if (box === cover) return false;
                return true;
              })
            )
              continue;
            else {
              const blends = sameAsBackground(chain(parent), paint, fill, parent);
              if (blends) continue;
              unjudged = blends === undefined;
            }
            if (unjudged) {
              const verdict = store.verdicts.get(node);
              if (verdict === false) continue;
              if (verdict === undefined) store.pending.push(node);
              unjudged = verdict === undefined;
            }
            const button = parent.closest('button,[role="button"]');
            let text = node.nodeValue ?? "";
            const clipped =
              rect.left < left || rect.right > right || rect.top < top || rect.bottom > bottom;
            if (clipped) {
              // A single text node can span a clipped line or extend past the edge of a banner.
              // Split only runs crossing the clip boundary, keeping fully visible runs intact.
              const textNode = node;
              const visiblePart = (start: number, end: number): string => {
                range.setStart(textNode, start);
                range.setEnd(textNode, end);
                const box = range.getBoundingClientRect();
                if (
                  box.right <= left ||
                  box.left >= right ||
                  box.bottom <= top ||
                  box.top >= bottom
                )
                  return " ";
                if (box.left >= left && box.right <= right) {
                  if (box.top >= top && box.bottom <= bottom) return text.slice(start, end);
                  // Font boxes can extend beyond a tight line height even when the line is legible.
                  if (range.getClientRects().length === 1) {
                    const center = (box.top + box.bottom) / 2;
                    return center >= top && center < bottom ? text.slice(start, end) : " ";
                  }
                }
                if (end - start <= 1) return " ";
                const middle = Math.floor((start + end) / 2);
                return visiblePart(start, middle) + visiblePart(middle, end);
              };
              text = visiblePart(0, text.length);
            }
            if (
              !clipped &&
              paint.textTransform !== "none" &&
              node.parentElement instanceof view.HTMLElement &&
              node.parentElement.childNodes.length === 1
            ) {
              // Chromium applies the document language and CSS casing to innerText.
              text = node.parentElement.innerText;
            } else if (paint.textTransform === "uppercase" || paint.textTransform === "lowercase") {
              // innerText includes hidden portions of a clipped line and any siblings.
              const lang = parent.closest("[lang]")?.getAttribute("lang")?.split("-")[0];
              const locale = lang && /^[a-z]{2,3}$/i.test(lang) ? lang : undefined;
              text =
                paint.textTransform === "uppercase"
                  ? text.toLocaleUpperCase(locale)
                  : text.toLocaleLowerCase(locale);
            }
            runs.push({ text, rect, unjudged });
            if (unjudged) continue;
            if (button) buttons.set(button, (buttons.get(button) ?? "") + text);
            // Page coordinates, as in a full-page screenshot.
            boxes.push({
              text,
              x: left - pageLeft,
              y: top + view.scrollY,
              width: right - left,
              height: bottom - top,
              button,
            });
          }
          const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
          const join = (shown: typeof runs) => {
            const parts: string[] = [];
            let previous: (typeof runs)[number]["rect"] | undefined;
            for (const { text, rect } of shown) {
              if (
                previous &&
                (rect.top >= previous.bottom ||
                  rect.bottom <= previous.top ||
                  rect.left > previous.right + 1 ||
                  (rect.left <= previous.left && rect.right > previous.left))
              )
                parts.push(" ");
              parts.push(text);
              previous = rect;
            }
            return normalize(parts.join(""));
          };
          const labels = new Map(
            [...buttons].flatMap(([button, label]) =>
              hasGeneratedWords(button) ? [] : [[button, normalize(label)] as const],
            ),
          );
          return {
            visibleText: join(runs.filter((run) => !run.unjudged)),
            ...(runs.some((run) => run.unjudged) ? { unjudgedText: join(runs) } : {}),
            buttonLabels: [...labels.values()],
            screenText: {
              width: page.scrollWidth,
              height: page.scrollHeight,
              boxes: boxes.flatMap(({ button, text, ...box }) =>
                normalize(text)
                  ? [
                      {
                        ...box,
                        text: normalize(text),
                        ...(button && labels.has(button) ? { button: labels.get(button)! } : {}),
                      },
                    ]
                  : [],
              ),
            },
          };
        });
      } finally {
        for (const scope of scopes)
          scope.adoptedStyleSheets = scope.adoptedStyleSheets.filter((added) => added !== sheet);
        for (const [element, value] of forced)
          element.style.setProperty("pointer-events", value, "important");
      }
    },
    { storeKey: INK_STORE, fresh },
  );

// Captures with and without the ink of each unjudged text node show whether a person can read it.
const judgeInk = async (locator: Locator) => {
  const plan = await locator.evaluateAll((roots, storeKey) => {
    const view = roots[0]?.ownerDocument.defaultView;
    const store: { pending: Array<NonNullable<(typeof roots)[number]["firstChild"]>> } | undefined =
      view && Reflect.get(view, Symbol.for(storeKey));
    if (!view || !store?.pending.length) return null;
    // Same-origin frames sit inside the top page; any other frame cannot be placed on it.
    let x = 0;
    let y = 0;
    let frame = view;
    try {
      while (frame !== frame.top) {
        const owner = frame.frameElement;
        if (!owner) return null;
        const bounds = owner.getBoundingClientRect();
        const style = frame.parent.getComputedStyle(owner);
        x += bounds.left + owner.clientLeft + parseFloat(style.paddingLeft);
        y += bounds.top + owner.clientTop + parseFloat(style.paddingTop);
        frame = frame.parent as typeof frame;
      }
    } catch {
      return null;
    }
    x += frame.scrollX;
    y += frame.scrollY;
    const range = view.document.createRange();
    const lines = store.pending.map((node) => {
      range.selectNodeContents(node);
      return [...range.getClientRects()]
        .filter((rect) => rect.width > 0 && rect.height > 0)
        .map((rect) => ({
          x: rect.left + x,
          y: rect.top + y,
          width: rect.width,
          height: rect.height,
        }));
    });
    const all = lines.flat();
    const left = Math.max(0, Math.floor(Math.min(...all.map((line) => line.x))));
    const top = Math.max(0, Math.floor(Math.min(...all.map((line) => line.y))));
    const right = Math.ceil(Math.max(...all.map((line) => line.x + line.width)));
    const bottom = Math.ceil(Math.max(...all.map((line) => line.y + line.height)));
    if (!all.length || right <= left || bottom <= top) return null;
    return {
      clip: { x: left, y: top, width: right - left, height: bottom - top },
      lines: lines.map((own) =>
        own.map((line) => ({ ...line, x: line.x - left, y: line.y - top })),
      ),
    };
  }, INK_STORE);
  if (!plan) return null;
  const page = locator.page();
  const shot = async () =>
    new Uint8Array(
      await page.screenshot({ fullPage: true, clip: plan.clip, scale: "css", type: "png" }),
    );
  const withInk = await shot();
  const hidden = await locator.evaluateAll((roots, storeKey) => {
    const view = roots[0]?.ownerDocument.defaultView;
    const store:
      | {
          pending: Array<NonNullable<(typeof roots)[number]["firstChild"]>>;
          saved?: Array<
            [
              { style: (typeof roots)[number]["ownerDocument"]["body"]["style"] },
              string,
              string,
              string,
            ]
          >;
        }
      | undefined = view && Reflect.get(view, Symbol.for(storeKey));
    if (!view || !store) return [];
    const saved: NonNullable<typeof store.saved> = (store.saved = []);
    const changed = new Set<unknown>();
    const clear = (color: string) => color === "transparent" || /^rgba\(.*, 0\)$/.test(color);
    return store.pending.map((node) => {
      const element =
        ((node instanceof view.Text || node instanceof view.Element) && node.assignedSlot) ||
        node.parentElement;
      if (!element) return false;
      if (!changed.has(element)) {
        changed.add(element);
        for (const [property, value] of [
          ["transition", "none"],
          ["color", "transparent"],
          ["-webkit-text-fill-color", "transparent"],
          ["-webkit-text-stroke-color", "transparent"],
          ["text-decoration-color", "transparent"],
          ["text-emphasis-color", "transparent"],
          ["text-shadow", "none"],
          ["fill", "transparent"],
          ["stroke", "transparent"],
        ] as const) {
          saved.push([
            element,
            property,
            element.style.getPropertyValue(property),
            element.style.getPropertyPriority(property),
          ]);
          element.style.setProperty(property, value, "important");
        }
      }
      // A ::first-line or ::first-letter colour would keep its ink on screen.
      return [undefined, "::first-line", "::first-letter"].every((pseudo) => {
        const style = view.getComputedStyle(element, pseudo);
        return clear(style.color) && clear(style.webkitTextFillColor || style.color);
      });
    });
  }, INK_STORE);
  let withoutInk: Uint8Array;
  try {
    withoutInk = await shot();
  } finally {
    await locator.evaluateAll((roots, storeKey) => {
      const view = roots[0]?.ownerDocument.defaultView;
      const store:
        | {
            saved?: Array<
              [
                { style: (typeof roots)[number]["ownerDocument"]["body"]["style"] },
                string,
                string,
                string,
              ]
            >;
          }
        | undefined = view && Reflect.get(view, Symbol.for(storeKey));
      for (const [element, property, value, priority] of (store?.saved ?? []).reverse()) {
        if (value) element.style.setProperty(property, value, priority);
        else element.style.removeProperty(property);
      }
    }, INK_STORE);
  }
  const again = await shot();
  // Text whose region changes on its own (an animation) is left unjudged.
  return plan.lines.map((lines, index) =>
    hidden[index] && inkIsReadable(withInk, again, lines) === false
      ? (inkIsReadable(withInk, withoutInk, lines) ?? null)
      : null,
  );
};

const CANVAS_LIMIT = 20;

// Canvas pixels are compared, not read through a context: asking for one can claim the canvas.
const readDrawnCanvas = async (page: Page) => {
  const canvases = [];
  for (const frame of page.frames()) canvases.push(...(await frame.locator("canvas").all()));
  if (canvases.length > CANVAS_LIMIT) return true;
  const scroll = await page.evaluate<[number, number]>("[window.scrollX, window.scrollY]");
  for (const canvas of canvases) {
    if (!(await canvas.isVisible().catch(() => false))) continue;
    const box = await canvas.boundingBox().catch(() => null);
    if (!box || box.width < 1 || box.height < 1) continue;
    const png = await page
      .screenshot({
        fullPage: true,
        scale: "css",
        type: "png",
        clip: { x: box.x + scroll[0], y: box.y + scroll[1], width: box.width, height: box.height },
      })
      .catch(() => null);
    if (!png || isBlank(new Uint8Array(png)) !== true) return true;
  }
  return false;
};

const readRenderedLabels = async (locator: Locator) => {
  try {
    const first = await walkRenderedText(locator, true);
    if (!first.some((label) => "unjudgedText" in label)) return first;
    const verdicts = await judgeInk(locator);
    if (!verdicts) return first;
    await locator.evaluateAll(
      (roots, { storeKey, verdicts }) => {
        const view = roots[0]?.ownerDocument.defaultView;
        const store:
          | {
              pending: Array<NonNullable<(typeof roots)[number]["firstChild"]>>;
              verdicts: WeakMap<object, boolean>;
            }
          | undefined = view && Reflect.get(view, Symbol.for(storeKey));
        store?.pending.forEach((node, index) => {
          const verdict = verdicts[index];
          if (typeof verdict === "boolean") store.verdicts.set(node, verdict);
        });
      },
      { storeKey: INK_STORE, verdicts },
    );
    return await walkRenderedText(locator, false);
  } finally {
    await locator
      .evaluateAll((roots, storeKey) => {
        const view = roots[0]?.ownerDocument.defaultView;
        if (view) Reflect.deleteProperty(view, Symbol.for(storeKey));
      }, INK_STORE)
      .catch(() => undefined);
  }
};

const isDriverError = Schema.is(WebBrowserDriverError);
const stepError = (message: string, options?: ErrorOptions) => {
  const error = new WebBrowserDriverError({ reason: "evaluation_failed", message });
  error.cause = options?.cause;
  return error;
};

type WebExpectation = NonNullable<ReturnType<typeof parseWebExpectation>>;

interface SequenceReceipt {
  readonly expectation: string;
  readonly completed: readonly string[];
  readonly controlMs: number;
  readonly matched: boolean;
  readonly failure?: string;
  readonly anchor?: string;
  readonly afterReload?: boolean;
}

async function findControl(page: Page, step: WebCheckStep, timeout: number) {
  const role = {
    button: "button",
    link: "link",
    tick: "checkbox",
    untick: "checkbox",
    type: "textbox",
    select: "combobox",
  } as const;
  const named = { name: step.name, exact: true };
  let target = page.getByRole(role[step.kind], named);
  if (step.kind === "type") {
    const fields = page
      .getByRole("textbox")
      .or(page.getByRole("searchbox"))
      .or(page.getByRole("spinbutton"));
    target = target
      .or(page.getByRole("searchbox", named))
      .or(page.getByRole("spinbutton", named))
      .or(fields.and(page.getByPlaceholder(step.name, { exact: true })));
  }
  const deadline = performance.now() + timeout;
  try {
    await target.waitFor({ state: "visible", timeout });
  } catch (error) {
    if ((await target.count()) > 1)
      throw stepError("Several controls have that name. Give each a different name.", {
        cause: error,
      });
    if (error instanceof Error && error.name === "TimeoutError")
      return "No matching control was found.";
    throw error;
  }
  while (!(await target.isEnabled({ timeout }))) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return "The control is disabled.";
    await page.waitForTimeout(Math.min(50, remaining));
  }
  return target;
}

async function performStep(target: Locator, step: WebCheckStep, timeout: number) {
  const options = { timeout };
  const valid = await target.evaluate(
    (el, kind) => {
      const view = el.ownerDocument.defaultView!;
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      if (el instanceof view.HTMLInputElement && ["file", "password"].includes(el.type))
        return false;
      if (kind === "type")
        return (
          el instanceof view.HTMLTextAreaElement ||
          (el instanceof view.HTMLInputElement &&
            ["text", "email", "tel", "url", "number", "search"].includes(el.type))
        );
      if (kind === "select") return el instanceof view.HTMLSelectElement && !el.multiple;
      return !el.closest("a[download]");
    },
    step.kind,
    options,
  );
  if (!valid)
    throw stepError(
      "This control cannot be used. Passwords, files and downloads are not supported.",
    );
  if (step.kind === "button" || step.kind === "link") {
    const [label] = await readRenderedLabels(target);
    const inputLabel = await target.evaluate((el) =>
      el instanceof el.ownerDocument.defaultView!.HTMLInputElement ? el.value : null,
    );
    if (!label || label.generatedWords || (inputLabel ?? label.visibleText) !== step.name)
      throw stepError("The visible label does not match the requested name.");
    await target.click(options);
  } else {
    const labels = await target.evaluate((el) => {
      const view = el.ownerDocument.defaultView!;
      const native =
        el instanceof view.HTMLInputElement ||
        el instanceof view.HTMLTextAreaElement ||
        el instanceof view.HTMLSelectElement ||
        el instanceof view.HTMLButtonElement;
      const associated = native ? [...(el.labels ?? [])] : [el];
      for (const id of el.getAttribute("aria-labelledby")?.split(/\s+/) ?? []) {
        const label = el.ownerDocument.getElementById(id);
        if (label) associated.push(label);
      }
      const visible = associated
        .filter((label) =>
          label.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        )
        .map((label) => label.innerText.replace(/\s+/g, " ").trim());
      if (
        (el instanceof view.HTMLInputElement || el instanceof view.HTMLTextAreaElement) &&
        !el.value &&
        !visible.length &&
        !el.hasAttribute("aria-label")
      )
        visible.push(el.placeholder);
      return visible;
    });
    if (!labels.includes(step.name)) throw stepError("A matching visible field label is required.");
    if (step.kind === "type") await target.fill(step.value, options);
    else if (step.kind === "select") {
      const option = target.getByRole("option", { name: step.value, exact: true });
      if (
        (await option.count()) !== 1 ||
        !(await option.isEnabled(options)) ||
        (await option.innerText(options)).trim() !== step.value
      )
        throw stepError("Choose one enabled option with that exact label.");
      await target.selectOption({ label: step.value }, options);
    } else {
      const checked = step.kind === "tick";
      if ((await target.isChecked(options)) === checked)
        throw stepError("The checkbox was already in that state.");
      await target.setChecked(checked, options);
    }
  }
}

async function runSequence(
  page: Page,
  check: WebExpectation,
  input: OpenWebBrowserSessionInput,
  screenshots: Uint8Array[],
  guard: () => void,
  networkErrors: string[],
  consoleErrors: string[],
): Promise<SequenceReceipt> {
  const {
    text,
    sequence: { steps, gone, reload },
  } = check;
  const wait = input.resultTimeoutMs ?? Math.min(input.timeoutMs, DEFAULT_RESULT_WAIT_MS);
  const completed: string[] = [];
  const failed = (failure: string): SequenceReceipt => ({
    expectation: visibleCriterion(check).expectedObservations[0]!,
    completed,
    controlMs: 0,
    matched: false,
    failure,
  });
  const writes = new Set<Request>();
  page.on("request", (request) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) writes.add(request);
  });
  page.on("requestfinished", (request) => writes.delete(request));
  page.on("requestfailed", (request) => {
    if (writes.delete(request))
      networkErrors.push(`${request.method()} ${request.failure()?.errorText ?? "failed"}`);
  });
  const settle = async () => {
    const until = performance.now() + input.timeoutMs;
    while (writes.size && performance.now() < until) await page.waitForTimeout(25);
    guard();
    for (const request of writes) networkErrors.push(`${request.method()} timed out`);
  };
  const read = async (deadline: number) => {
    guard();
    const ready = `document.readyState === "complete" && !document.querySelector('[aria-busy="true"]')`;
    while (!(await page.evaluate<boolean>(ready).catch(() => false))) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw stepError("Could not confirm the page finished loading.");
      await page.waitForTimeout(Math.min(50, remaining));
      guard();
    }
    if (gone && page.frames().length !== 1)
      throw stepError("The page has embedded content that cannot be checked for missing text.");
    const [body] = await readRenderedLabels(page.locator("body"));
    if (!body?.visibleText) throw stepError("Could not confirm the page finished loading.");
    const failures: string[] = [];
    const unclear = checkVisibleText({ present: text }, body.visibleText, failures, [], {
      unjudged: "unjudgedText" in body ? body.unjudgedText : undefined,
    });
    if (unclear.length) throw stepError(unclear.join(" "));
    const present = failures.length === 0;
    if (gone && !present) {
      const extra = [
        ...(await readGeneratedLabels(page.locator("body, body *"))),
        ...(await readClosedShadowText(page)),
      ];
      const copy = [...body.visibleText.split(/\s+/), ...extra].find((label) =>
        containsExcludedText(text, label),
      );
      if (copy || containsExcludedText(text, body.visibleText, extra))
        throw stepError(
          `Found "${(copy ?? text).slice(0, 128)}", so "${text}" could not be confirmed gone.`,
        );
      if (await readDrawnCanvas(page))
        throw stepError("The page draws on a canvas that cannot be checked for missing text.");
    }
    return {
      present,
      labels: body.screenText.boxes
        .map((box) => box.text)
        .filter(
          (label) =>
            !containsExcludedText(text, label) &&
            /[\p{L}\p{N}]/u.test(label) &&
            body.visibleText.includes(label),
        ),
    };
  };
  let anchors: string[] = [];
  const observe = async (control: boolean) => {
    const until = performance.now() + wait;
    let state = await read(until);
    let left = until - performance.now();
    while (left > 0 && (control || gone || !state.present)) {
      if (control && state.present !== gone)
        throw stepError(
          `"${text}" was ${gone ? "missing" : "visible"} without the final step. Its effect could not be verified.`,
        );
      await page.waitForTimeout(Math.min(75, left));
      state = await read(until);
      left = until - performance.now();
    }
    if (control && state.present !== gone)
      throw stepError("The result changed without the final step.");
    if (control) anchors = state.labels;
    else if (gone) {
      anchors = anchors.filter((label) => state.labels.includes(label));
      if (!anchors.length)
        throw stepError("No other text from the original page remained visible.");
    }
    return state.present !== gone;
  };
  for (const [index, step] of steps.entries()) {
    try {
      guard();
      if (networkErrors.length || consoleErrors.length)
        return failed("The page reported an error.");
      const control = await findControl(page, step, wait);
      if (typeof control === "string") {
        screenshots.push(await page.screenshot({ fullPage: true }));
        return failed(`Step ${index + 1}: ${webStepSentence(step)} ${control}`);
      }
      if (index === steps.length - 1) {
        await observe(true);
        await settle();
        screenshots.push(await page.screenshot({ fullPage: true }));
        if ((await read(performance.now() + wait)).present !== gone)
          throw stepError("The result changed before the final step.");
      } else screenshots.push(await page.screenshot({ fullPage: true }));
      if (networkErrors.length || consoleErrors.length)
        return failed("The page reported an error.");
      await performStep(control, step, input.timeoutMs);
      await settle();
      completed.push(webStepSentence(step, true));
      if (networkErrors.length || consoleErrors.length)
        return failed("The page reported an error.");
    } catch (error) {
      guard();
      throw stepError(
        `Step ${index + 1}: ${webStepSentence(step)} ${isDriverError(error) ? error.message : "The page changed or the control could not be used. Check its name and try again."}`,
        { cause: error },
      );
    }
  }
  const matched = await observe(false);
  await settle();
  let afterReload: boolean | undefined;
  if (matched && reload) {
    screenshots.push(await page.screenshot({ fullPage: true }));
    const response = await page.reload({ waitUntil: "networkidle", timeout: input.timeoutMs });
    if (!response?.ok()) throw stepError("The page failed to reload.");
    afterReload = await observe(false);
    await settle();
  }
  return {
    expectation: visibleCriterion(check).expectedObservations[0]!,
    completed,
    controlMs: wait,
    matched,
    ...(gone ? { anchor: anchors[0]! } : {}),
    ...(afterReload !== undefined ? { afterReload } : {}),
  };
}

export const makePlaywrightWebBrowserDriver = (): WebBrowserDriver["Service"] => ({
  openSession: Effect.fn("WebBrowserDriver.playwright.openSession")(function* (input) {
    const redaction = input.httpRedaction ?? DEFAULT_HTTP_REDACTION;
    yield* validateBuiltinSession(input);
    const desktop = Option.exists(
      yield* Effect.serviceOption(ServerConfig),
      (config) => config.mode === "desktop",
    );
    const env = yield* HostProcess.Environment;
    const browserPath =
      env.PLAYWRIGHT_BROWSERS_PATH ??
      env.npm_config_playwright_browsers_path ??
      env.npm_package_config_playwright_browsers_path;
    const browser = yield* Effect.tryPromise({
      try: async () => {
        const load = NodeModule.createRequire(import.meta.url);
        const pw = load("playwright-core") as typeof import("playwright-core");
        // chromium.executablePath() names full Chromium even on shell-only installations.
        const { registry } = load("playwright-core/lib/coreBundle") as {
          registry: {
            registry: { findExecutable(name: string): { executablePath(): string | undefined } };
          };
        };
        const browserExecutable = (name: string) => {
          const path = registry.registry.findExecutable(name).executablePath();
          if (!path) return undefined;
          if (!NodeFS.existsSync(path))
            throw new Error(
              "browserType.launch: Executable doesn't exist at the installed location",
            );
          return installedTool(path, input.projectRoots);
        };
        // timeoutMs bounds the page under test. A cold Chromium start on a busy host can
        // take longer than a short page timeout, and blocking then would blame no real fault.
        const options = {
          env: hostToolEnvironment(env, input.projectRoots),
          headless: input.headless,
          timeout: Math.max(input.timeoutMs, CHROMIUM_LAUNCH_TIMEOUT_MS),
        };
        try {
          const executablePath = browserExecutable(
            input.headless ? "chromium-headless-shell" : "chromium",
          );
          if (!executablePath)
            throw new Error("Install Chromium outside the project to run this check.");
          return await pw.chromium.launch({ ...options, executablePath });
        } catch (cause) {
          // Desktop ships Playwright without its browser. Never retry a sandbox or policy failure.
          if (
            !desktop ||
            browserPath ||
            !(cause instanceof Error) ||
            !cause.message.startsWith("browserType.launch: Executable doesn't exist at ")
          )
            throw cause;
        }
        for (const channel of ["chrome", "msedge"]) {
          try {
            const executablePath = browserExecutable(channel);
            if (!executablePath) continue;
            return await pw.chromium.launch({
              ...options,
              executablePath,
              channel,
              chromiumSandbox: true,
            });
          } catch (cause) {
            if (
              !(cause instanceof Error) ||
              !cause.message.startsWith(
                `browserType.launch: Chromium distribution '${channel}' is not found`,
              )
            )
              throw cause;
          }
        }
        return null;
      },
      catch: (cause) =>
        new WebBrowserDriverError({
          reason: "launch_failed",
          message:
            cause instanceof Error &&
            cause.message.startsWith("browserType.launch: Executable doesn't exist at ")
              ? "Install Chromium outside the project to run this check."
              : cause instanceof Error && cause.message.startsWith("Install ")
                ? cause.message
                : `Failed to launch Chromium via playwright-core: ${String(cause)}`,
        }),
    });
    if (!browser)
      return yield* new WebBrowserDriverError({
        reason: "launch_failed",
        message:
          "Install Google Chrome or Microsoft Edge on the computer running Anduril, then retry the browser check.",
      });

    const session: WebBrowserSession = {
      inspect: Effect.fn("WebBrowserDriver.playwright.inspect")(function* (inspectInput) {
        yield* validateWebTargetUrl(inspectInput.url);
        return yield* Effect.tryPromise({
          try: async () => {
            const check = parseWebExpectation(inspectInput.criterion.expectationText);
            const action = parseButtonAction(inspectInput.criterion.expectationText);
            const context = await browser.newContext({
              ...(check ? { acceptDownloads: false, serviceWorkers: "block" as const } : {}),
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
                if (msg.type() !== "error") return;
                const host = URL.parse(msg.location().url)?.host;
                const from = "Couldn't load a file" + (host ? ` from ${host}` : "");
                consoleErrors.push(
                  msg.text().replace(/^Failed to load resource(?=: net::)/, () => from),
                );
              });
              page.on("pageerror", (err) => {
                consoleErrors.push(err.message);
              });
              page.on("response", (res) => {
                if (res.status() >= 400) {
                  networkErrors.push(
                    describeHttpResponse(
                      { status: res.status(), url: res.url(), headers: res.headers() },
                      redaction,
                    ),
                  );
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

              const origin = new URL(inspectInput.url).origin;
              let violation = "";
              const guard = () => {
                if (violation || new URL(page.url()).origin !== origin)
                  throw stepError(violation || "The page left the candidate site.");
              };
              if (check) {
                await context.route("**/*", (route) => {
                  if (
                    route.request().isNavigationRequest() &&
                    route.request().frame() === page.mainFrame() &&
                    new URL(route.request().url()).origin !== origin
                  ) {
                    violation = "Navigation outside the candidate site was blocked.";
                    return route.abort();
                  }
                  return route.continue();
                });
                page.on("framenavigated", (frame) => {
                  if (frame === page.mainFrame() && new URL(frame.url()).origin !== origin)
                    violation = "The page left the candidate site.";
                });
                context.on("page", () => {
                  violation = "Opening another page is not supported.";
                });
                page.on("dialog", (dialog) => {
                  violation = "A dialog interrupted this check.";
                  void dialog.dismiss();
                });
                page.on("filechooser", () => {
                  violation = "File uploads are not supported.";
                });
                page.on("download", (download) => {
                  violation = "Downloads are not supported.";
                  void download.cancel();
                });
                page.on("crash", () => {
                  violation = "The page crashed.";
                });
              }
              const actionScreenshots: Uint8Array[] = [];
              const sequence = check
                ? await runSequence(
                    page,
                    check,
                    input,
                    actionScreenshots,
                    guard,
                    networkErrors,
                    consoleErrors,
                  )
                : undefined;
              let assertionsExecuted = 0;
              let buttonAction: WebBrowserPageObservation["buttonAction"];
              if (action) {
                const result = page
                  .getByText(action.present, { exact: true })
                  .filter({ visible: true });
                const resultIsVisible = async () =>
                  (await readRenderedLabels(result)).some(
                    (label) => label.visibleText === action.present,
                  );
                const isTimeout = (error: unknown) =>
                  error instanceof Error && error.name === "TimeoutError";
                const sinceLoad = () => page.evaluate(() => performance.now());
                // No-click control: a result that also appears unclicked, within the time the click run
                // waits for it after its own load, is not credited to the click.
                const resultWaitMs =
                  input.resultTimeoutMs ?? Math.min(input.timeoutMs, DEFAULT_RESULT_WAIT_MS);
                let alreadyVisible = await resultIsVisible();
                let shownWithoutAction = false;
                let resultDeadline = 0;
                if (!alreadyVisible) {
                  resultDeadline = (await sinceLoad()) + resultWaitMs;
                  try {
                    await result.first().waitFor({ state: "visible", timeout: resultWaitMs });
                  } catch (error) {
                    if (!isTimeout(error)) throw error;
                  }
                  if (!(await resultIsVisible())) {
                    const left = resultDeadline - (await sinceLoad());
                    if (left > 0) await page.waitForTimeout(left);
                  }
                  shownWithoutAction = await resultIsVisible();
                  if (!shownWithoutAction) {
                    const reloaded = await page.reload({
                      waitUntil: "networkidle",
                      timeout: input.timeoutMs,
                    });
                    if (!reloaded?.ok())
                      networkErrors.push(`Reload HTTP status ${reloaded?.status() ?? 0}`);
                    shownWithoutAction = await resultIsVisible();
                  }
                  alreadyVisible = shownWithoutAction;
                }
                assertionsExecuted++;
                let resultVisible = false;
                let buttonVisible: boolean | undefined;
                let buttonDisabled = false;
                let visibleAfterReload: boolean | undefined;
                if (!alreadyVisible) {
                  actionScreenshots.push(await page.screenshot({ fullPage: true, type: "png" }));
                  const button = page.getByRole("button", { name: action.button, exact: true });
                  const matches = await button.count();
                  if (matches > 1)
                    throw stepError(
                      `Step 1: ${matches} buttons are called "${action.button}", so the check cannot tell which one to press. Give them different names or check a different button.`,
                    );
                  try {
                    buttonVisible = await button.evaluate(
                      (element, expected) => {
                        const view = element.ownerDocument.defaultView!;
                        // Native input buttons paint their value without a text node.
                        if (
                          element instanceof view.HTMLInputElement &&
                          ["button", "submit", "reset"].includes(element.type) &&
                          element.value.trim() !== expected
                        )
                          return false;
                        for (
                          let box: typeof element | null = element;
                          box;
                          box = box.parentElement
                        ) {
                          if (view.getComputedStyle(box).filter.includes("opacity(0)"))
                            return false;
                        }
                        return element.checkVisibility({
                          opacityProperty: true,
                          visibilityProperty: true,
                        });
                      },
                      action.button,
                      { timeout: input.timeoutMs },
                    );
                  } catch (error) {
                    if (
                      !(error instanceof Error) ||
                      error.name !== "TimeoutError" ||
                      (await button.count()) !== 0
                    )
                      throw error;
                    buttonVisible = false;
                  }
                  if (buttonVisible) {
                    // An icon may rely on its accessible name, but a conflicting visible label is a different action.
                    const [label] = await readRenderedLabels(button);
                    buttonVisible =
                      !!label &&
                      !label.generatedWords &&
                      (!/[\p{L}\p{N}]/u.test(label.visibleText) ||
                        label.visibleText === action.button);
                  }
                  const writes = new Set<Request>();
                  if (buttonVisible) {
                    page.on("request", (request) => {
                      if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method()))
                        writes.add(request);
                    });
                    page.on("requestfinished", (request) => writes.delete(request));
                    page.on("requestfailed", (request) => {
                      if (writes.delete(request)) {
                        networkErrors.push(
                          `${request.method()} ${request.failure()?.errorText ?? "failed"}`,
                        );
                      }
                    });
                    try {
                      await button.click({ timeout: input.timeoutMs });
                    } catch (error) {
                      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
                      buttonDisabled =
                        (await button.isDisabled({ timeout: input.timeoutMs })) ||
                        (await button.evaluate(
                          (element) =>
                            element.ownerDocument.defaultView!.getComputedStyle(element)
                              .pointerEvents === "none",
                          undefined,
                          { timeout: input.timeoutMs },
                        ));
                      if (!buttonDisabled) throw error;
                    }
                  }
                  if (buttonVisible && !buttonDisabled) {
                    try {
                      await result.first().waitFor({
                        state: "visible",
                        timeout: Math.max(1, resultDeadline - (await sinceLoad())),
                      });
                      resultVisible = await resultIsVisible();
                      // A success label can appear before the server finishes the save.
                      if (resultVisible && writes.size > 0) {
                        const settled = {
                          predicate: () => writes.size === 0,
                          timeout: input.timeoutMs,
                        };
                        await Promise.race([
                          page.waitForEvent("requestfinished", settled),
                          page.waitForEvent("requestfailed", settled),
                        ]);
                        resultVisible = await resultIsVisible();
                      }
                    } catch (error) {
                      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
                      if (resultVisible) {
                        for (const request of writes)
                          networkErrors.push(`${request.method()} timed out`);
                      }
                    }
                  }
                  assertionsExecuted++;
                  if (
                    action.reload &&
                    resultVisible &&
                    new URL(page.url()).origin === new URL(inspectInput.url).origin
                  ) {
                    actionScreenshots.push(await page.screenshot({ fullPage: true, type: "png" }));
                    const reloaded = await page.reload({
                      waitUntil: "networkidle",
                      timeout: input.timeoutMs,
                    });
                    if (!reloaded?.ok())
                      networkErrors.push(`Reload HTTP status ${reloaded?.status() ?? 0}`);
                    visibleAfterReload = await resultIsVisible();
                    assertionsExecuted++;
                  }
                }
                buttonAction = {
                  button: action.button,
                  present: action.present,
                  alreadyVisible,
                  ...(shownWithoutAction ? { shownWithoutAction } : {}),
                  resultWaitMs,
                  ...(buttonVisible !== undefined ? { buttonVisible } : {}),
                  ...(buttonDisabled ? { buttonDisabled } : {}),
                  resultVisible,
                  ...(visibleAfterReload !== undefined ? { visibleAfterReload } : {}),
                };
              }
              const title = await page.title();
              const domHtml = await page.content();
              const generatedLabels: string[] = [];
              let drawnCanvas = false;
              if (
                check?.sequence.gone ||
                inspectInput.hasReviewMarks ||
                parseVisibleAssertion(inspectInput.criterion.expectationText)?.absent
              ) {
                generatedLabels.push(...(await readGeneratedLabels(page.locator("body, body *"))));
                // A frame's text is on screen too, though not in this document.
                for (const frame of page.frames()) {
                  if (frame === page.mainFrame()) continue;
                  const owner = await frame.frameElement().catch(() => null);
                  if (!owner || !(await owner.isVisible())) continue;
                  const [shown] = await readRenderedLabels(frame.locator("body"));
                  const frameText =
                    shown && "unjudgedText" in shown ? shown.unjudgedText : shown?.visibleText;
                  if (frameText) generatedLabels.push(frameText);
                  generatedLabels.push(
                    ...(await readGeneratedLabels(frame.locator("body, body *"))),
                  );
                }
                generatedLabels.push(...(await readClosedShadowText(page)));
                drawnCanvas = await readDrawnCanvas(page);
              }
              const [rendered] = await readRenderedLabels(page.locator("body"));
              const { visibleText, buttonLabels, screenText } = rendered ?? {
                visibleText: "",
                buttonLabels: [],
                screenText: undefined,
              };
              const unjudgedText =
                rendered && "unjudgedText" in rendered ? rendered.unjudgedText : undefined;
              const layoutIssues = await page.evaluate<Array<string>>(
                "(() => { const out = []; if (document.documentElement.scrollWidth > window.innerWidth + 1) { out.push('Horizontal overflow: scrollWidth=' + document.documentElement.scrollWidth + ' > innerWidth=' + window.innerWidth); } return out; })()",
              );
              const httpStatus = response === null ? 0 : response.status();
              if (httpStatus < 200 || httpStatus >= 300) {
                networkErrors.push(
                  describeHttpResponse(
                    {
                      status: httpStatus,
                      url: inspectInput.url,
                      headers: response?.headers() ?? {},
                    },
                    redaction,
                  ),
                );
              }
              const screenshotBuffer = await page.screenshot({ fullPage: true, type: "png" });
              if (check) guard();
              return {
                url: page.url(),
                ...(buttonAction ? { buttonAction, actionScreenshots, assertionsExecuted } : {}),
                ...(sequence
                  ? {
                      sequence,
                      actionScreenshots,
                      assertionsExecuted: actionScreenshots.length + 1,
                    }
                  : {}),
                httpStatus,
                title,
                domHtml,
                visibleText,
                generatedLabels,
                buttonLabels,
                ...(screenText ? { screenText } : {}),
                ...(unjudgedText !== undefined ? { unjudgedText } : {}),
                ...(drawnCanvas ? { drawnCanvas } : {}),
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
            isDriverError(cause)
              ? cause
              : new WebBrowserDriverError({
                  reason: "navigation_failed",
                  message: redactUrlsInText(
                    `Playwright inspection failed for ${inspectInput.url}: ${String(cause)}`,
                    redaction,
                  ),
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
