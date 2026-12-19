import {
  framesOverlap,
  innermostScreenText,
  underLaterLayers,
  type ScreenFrame,
  type ScreenText,
} from "../VerifierAssertions.ts";
import type { AndroidUiNode } from "./AndroidEmulatorDriver.ts";
import { androidLogBoxNodes, reactNativeDevOverlays, readLogBox } from "../LogBox.ts";

const CONTENT_CLASS = /(?:ImageView|ProgressBar|Image)$/;
// Views that draw pixels the accessibility tree does not describe.
const SURFACE_CLASS = /(?:SurfaceView|TextureView|VideoView|Skia\w*View)$/;

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (value: string) =>
  value.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, name: string) =>
    name[0] === "#"
      ? String.fromCodePoint(
          name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1)),
        )
      : (ENTITY[name] ?? whole),
  );

// `uiautomator dump` writes each node's on-screen rectangle as "[left,top][right,bottom]" pixels.
const boundsOf = (raw: string | undefined): ScreenFrame | undefined => {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw ?? "");
  if (!match) return undefined;
  const [left, top, right, bottom] = match.slice(1).map(Number) as [number, number, number, number];
  return right >= left && bottom >= top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : undefined;
};

// uiautomator quotes a value that holds a double quote with single quotes instead.
const NODE_TAG = /<node((?:\s+[\w:-]+=(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<\/node>/g;
const attrsOf = (raw: string) =>
  new Map(
    [...raw.matchAll(/([\w:-]+)=(?:"([^"]*)"|'([^']*)')/g)].map(([, key, double, single]) => [
      key!,
      unescape(double ?? single!),
    ]),
  );

interface DumpWindow {
  readonly focused: boolean;
  /** Every node says visible-to-user="false": the window draws nothing a person sees. */
  readonly unseen: boolean;
  readonly bounds?: ScreenFrame | undefined;
  readonly body: string;
  readonly packages: ReadonlySet<string>;
}

// A status or navigation bar: a thin full-width strip of system UI on the top or bottom edge
// that does not have focus. Its clock and icons are never the app's text, and the app draws
// under it edge to edge, so it is left out of the screen.
const isSystemBar = (window: DumpWindow, screen: ScreenFrame) => {
  const { bounds } = window;
  if (window.focused || !bounds || window.packages.size === 0) return false;
  if ([...window.packages].some((pkg) => pkg !== "com.android.systemui")) return false;
  return (
    bounds.x === 0 &&
    bounds.width === screen.width &&
    bounds.height <= screen.height * 0.1 &&
    (bounds.y === 0 || bounds.y + bounds.height === screen.height)
  );
};

/**
 * Parses `uiautomator dump` XML into UI nodes and innermost visible texts, in device pixels; another
 * package's nodes are foreign. A `--windows` dump lists windows top first: they are read in drawing
 * order without system bars, and app nodes under a focused app window are covered, never shown.
 */
export const parseUiAutomatorDump = (
  xml: string,
  screenSize?: { readonly width: number; readonly height: number },
  packageName?: string,
  // The driver closed LogBox on this screen, so the app is a React Native dev build.
  options?: { readonly reactNativeDev?: boolean; readonly screenshotPng?: Uint8Array | undefined },
): { readonly nodes: ReadonlyArray<AndroidUiNode>; readonly screenText?: ScreenText } => {
  const windows = [...xml.matchAll(/<window((?:\s+[\w:-]+="[^"]*")*)\s*>([\s\S]*?)<\/window>/g)];
  if (windows.length === 0)
    return parseNodes(
      xml,
      screenSize,
      packageName,
      options?.reactNativeDev,
      options?.screenshotPng,
    );
  const listed: Array<DumpWindow> = windows.map(([, raw, body]) => {
    const attrs = attrsOf(raw!);
    const seen = [...body!.matchAll(/\svisible-to-user="(true|false)"/g)].map((m) => m[1]);
    return {
      focused: attrs.get("focused") === "true",
      unseen: seen.length > 0 && seen.every((flag) => flag === "false"),
      bounds: boundsOf(attrs.get("bounds")),
      body: body!,
      packages: new Set([...body!.matchAll(/\spackage="([^"]*)"/g)].map((m) => m[1]!)),
    };
  });
  // The display spans every window and the screenshot; a dialog alone may not reach its edges.
  const display = [
    ...listed.flatMap((window) => (window.bounds ? [window.bounds] : [])),
    ...(screenSize ? [{ x: 0, y: 0, ...screenSize }] : []),
  ].reduce(
    (extent, bounds) => ({
      x: 0,
      y: 0,
      width: Math.max(extent.width, bounds.x + bounds.width),
      height: Math.max(extent.height, bounds.y + bounds.height),
    }),
    { x: 0, y: 0, width: 0, height: 0 },
  );
  // Listed top first; drawing order is bottom first.
  const drawn = listed
    .filter((window) => !window.unseen && !isSystemBar(window, display))
    .reverse();
  const focusedAt = drawn.findIndex((window) => window.focused);
  const appFocused =
    focusedAt >= 0 && packageName !== undefined && drawn[focusedAt]!.packages.has(packageName);
  const covered = new Set<number>();
  const windowOf: Array<ScreenFrame | undefined> = [];
  let combined = "";
  drawn.forEach((window, at) => {
    const inner = window.body.replace(/<\/?hierarchy[^>]*>/g, "");
    const nodes = [...inner.matchAll(NODE_TAG)].filter((tag) => tag[1] !== undefined).length;
    if (appFocused && at < focusedAt)
      for (let index = windowOf.length; index < windowOf.length + nodes; index++)
        covered.add(index);
    for (let node = 0; node < nodes; node++) windowOf.push(window.bounds);
    combined += inner;
  });
  const parsed = parseNodes(
    `<hierarchy>${combined}</hierarchy>`,
    screenSize ?? (display.width && display.height ? display : undefined),
    packageName,
    options?.reactNativeDev,
    options?.screenshotPng,
    windowOf,
  );
  return {
    ...parsed,
    nodes: parsed.nodes.map((node, index) =>
      covered.has(index) && node.visible ? { ...node, underLayer: true } : node,
    ),
  };
};

/**
 * Node indices in drawing order, parents before children. The dump lists views in accessibility
 * order and hoists the children of views it leaves out (such as a full-screen cover's container)
 * to their nearest listed ancestor; each node's drawing-order still says which sibling is on top.
 */
const drawnFirst = (
  placed: ReadonlyArray<{ readonly parent: number; readonly drawingOrder: number }>,
) => {
  const children = new Map<number, Array<number>>();
  placed.forEach((node, index) => {
    const siblings = children.get(node.parent) ?? [];
    siblings.push(index);
    children.set(node.parent, siblings);
  });
  const order: Array<number> = [];
  const visit = (parent: number) => {
    const siblings = children.get(parent) ?? [];
    const ordered = siblings.every((index) => Number.isFinite(placed[index]!.drawingOrder))
      ? siblings.toSorted((a, b) => placed[a]!.drawingOrder - placed[b]!.drawingOrder || a - b)
      : siblings;
    for (const index of ordered) {
      order.push(index);
      visit(index);
    }
  };
  visit(-1);
  return order;
};

// A window's root node may claim more of the screen than its window, as the keyboard's does
// ([0,63] for a window at [0,1517]); a node draws only inside its window.
const clipTo = (frame: ScreenFrame, bounds: ScreenFrame): ScreenFrame | null => {
  const x = Math.max(frame.x, bounds.x);
  const y = Math.max(frame.y, bounds.y);
  const width = Math.min(frame.x + frame.width, bounds.x + bounds.width) - x;
  const height = Math.min(frame.y + frame.height, bounds.y + bounds.height) - y;
  return width >= 0 && height >= 0 ? { x, y, width, height } : null;
};

const parseNodes = (
  xml: string,
  screenSize?: { readonly width: number; readonly height: number },
  packageName?: string,
  reactNativeDev = false,
  screenshotPng?: Uint8Array,
  // Each node's window bounds, by index, in a --windows dump.
  windowOf: ReadonlyArray<ScreenFrame | undefined> = [],
): { readonly nodes: ReadonlyArray<AndroidUiNode>; readonly screenText?: ScreenText } => {
  const screen = screenSize && { x: 0, y: 0, ...screenSize };
  const nodes: Array<AndroidUiNode> = [];
  const placed: Array<{
    text: string;
    visible: boolean;
    shown: boolean;
    parent: number;
    frame?: ScreenFrame | undefined;
    button?: string | undefined;
    drawingOrder: number;
  }> = [];
  const open: Array<number> = [];
  const buttons = new Set<number>();
  for (const tag of xml.matchAll(NODE_TAG)) {
    if (tag[1] === undefined) {
      open.pop();
      continue;
    }
    const attrs = attrsOf(tag[1]);
    const parent = open.at(-1) ?? -1;
    const listed = boundsOf(attrs.get("bounds"));
    const window = windowOf[nodes.length];
    const clipped = listed && window ? clipTo(listed, window) : listed;
    const frame = clipped ?? undefined;
    // Older dumps have no visible-to-user attribute; the bounds still say whether it is on screen.
    const shown =
      (parent < 0 || placed[parent]!.shown) &&
      attrs.get("visible-to-user") !== "false" &&
      clipped !== null &&
      (!frame || !screen || framesOverlap(frame, screen));
    const own = packageName === undefined || attrs.get("package") === packageName;
    const visible = shown && own && (parent < 0 || placed[parent]!.visible);
    const foreign = shown && !own;
    const text = attrs.get("text") ?? "";
    const contentDesc = attrs.get("content-desc") || undefined;
    const resourceId = attrs.get("resource-id") || undefined;
    const className = attrs.get("class") ?? "";
    nodes.push({
      className,
      text,
      ...(contentDesc !== undefined ? { contentDesc } : {}),
      ...(resourceId !== undefined ? { resourceId } : {}),
      clickable: attrs.get("clickable") === "true",
      enabled: attrs.get("enabled") !== "false",
      visible,
      ...(frame !== undefined ? { frame } : {}),
      ...(foreign ? { foreign } : {}),
      ...(parent < 0 ? { topLevel: true } : {}),
      ...(SURFACE_CLASS.test(className) ? { unreadable: true } : {}),
      ...(attrs.get("password") === "true" ? { password: true } : {}),
    });
    const label = [...new Set([text.trim(), contentDesc?.trim() ?? ""])].filter(Boolean).join(" ");
    const at =
      placed.push({
        text: label,
        visible,
        shown,
        parent,
        frame,
        drawingOrder: Number(attrs.get("drawing-order") ?? Number.NaN),
      }) - 1;
    if (/Button$/.test(className)) buttons.add(at);
    if (tag[2] !== "/") open.push(at);
  }
  const within = (index: number, ancestor: number) => {
    for (let at = index; at >= 0; at = placed[at]!.parent) if (at === ancestor) return true;
    return false;
  };
  // A Compose button often carries no text itself; its label is the visible text inside it.
  const buttonLabel = new Map(
    [...buttons].map((button) => [
      button,
      placed[button]!.text ||
        [
          ...new Set(
            placed.flatMap((node, index) =>
              index !== button && node.visible && node.text && within(index, button)
                ? [node.text]
                : [],
            ),
          ),
        ].join(" "),
    ]),
  );
  placed.forEach((node, index) => {
    for (let at = index; at >= 0; at = placed[at]!.parent) {
      const label = buttonLabel.get(at);
      if (label !== undefined) {
        node.button = label || undefined;
        return;
      }
    }
  });
  // A web view shows its page as text nodes; one with none on screen draws what the dump cannot read.
  placed.forEach((node, index) => {
    if (
      /WebView$/.test(nodes[index]!.className) &&
      !placed.some((inner, at) => at !== index && inner.text && inner.shown && within(at, index))
    )
      nodes[index] = { ...nodes[index]!, unreadable: true };
  });
  // Another package's view still hides the app's text under it. Where LogBox shows a dev build,
  // React Native's empty debugging overlays cover nothing.
  const devOverlays =
    reactNativeDev || readLogBox(androidLogBoxNodes(nodes)) !== undefined
      ? reactNativeDevOverlays(placed, screen)
      : new Set<number>();
  const order = drawnFirst(placed);
  const position = new Map(order.map((index, at) => [index, at]));
  for (const [at, layer] of underLaterLayers(
    order.map((index) => {
      const node = placed[index]!;
      return {
        parent: node.parent < 0 ? -1 : position.get(node.parent)!,
        visible: node.shown,
        foreign: nodes[index]!.foreign,
        devOverlay: devOverlays.has(index),
        frame: node.frame,
        text: node.text,
        spinner: /ProgressBar$/.test(nodes[index]!.className),
        content: node.text !== "" || CONTENT_CLASS.test(nodes[index]!.className),
      };
    }),
    screen ?? placed[0]?.frame,
    screenshotPng,
  )) {
    const index = order[at]!;
    nodes[index] = { ...nodes[index]!, ...layer };
  }
  const screenText = nodes.length > 0 ? innermostScreenText(placed, screen) : undefined;
  return { nodes, ...(screenText ? { screenText } : {}) };
};
