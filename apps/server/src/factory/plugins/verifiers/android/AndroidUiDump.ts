import {
  framesOverlap,
  innermostScreenText,
  underLaterLayers,
  type ScreenFrame,
  type ScreenText,
} from "../VerifierAssertions.ts";
import type { AndroidUiNode } from "./AndroidEmulatorDriver.ts";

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

/**
 * Parses `uiautomator dump` XML into UI nodes and the innermost visible texts, in device pixels.
 * Given the app's package, another package's nodes never count as the app's text; they are
 * marked foreign and still cover the app's text under them.
 */
export const parseUiAutomatorDump = (
  xml: string,
  screenSize?: { readonly width: number; readonly height: number },
  packageName?: string,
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
  }> = [];
  const open: Array<number> = [];
  const buttons = new Set<number>();
  for (const tag of xml.matchAll(/<node((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>|<\/node>/g)) {
    if (tag[1] === undefined) {
      open.pop();
      continue;
    }
    const attrs = new Map(
      [...tag[1].matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, key, value]) => [
        key!,
        unescape(value!),
      ]),
    );
    const parent = open.at(-1) ?? -1;
    const frame = boundsOf(attrs.get("bounds"));
    // Older dumps have no visible-to-user attribute; the bounds still say whether it is on screen.
    const shown =
      (parent < 0 || placed[parent]!.shown) &&
      attrs.get("visible-to-user") !== "false" &&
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
    });
    const label = [...new Set([text.trim(), contentDesc?.trim() ?? ""])].filter(Boolean).join(" ");
    const at = placed.push({ text: label, visible, shown, parent, frame }) - 1;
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
  // Another package's view still hides the app's text under it.
  for (const index of underLaterLayers(
    placed.map((node, index) => ({
      parent: node.parent,
      visible: node.shown,
      frame: node.frame,
      text: node.text,
      content: node.text !== "" || CONTENT_CLASS.test(nodes[index]!.className),
    })),
    screen,
  ))
    nodes[index] = { ...nodes[index]!, underLayer: true };
  const screenText = nodes.length > 0 ? innermostScreenText(placed, screen) : undefined;
  return { nodes, ...(screenText ? { screenText } : {}) };
};
