import type { ScreenFrame } from "./VerifierAssertions.ts";

/** One accessibility node as either platform reads it: its text, its place and whether it shows. */
export interface LogBoxNode {
  readonly label: string;
  readonly visible: boolean;
  readonly frame?: ScreenFrame;
  /** Android's resource id, which names React Native's native redbox views. */
  readonly resourceId?: string;
}

/** Android's nodes carry their text in `text` or, for a pressable such as a notice, `contentDesc`. */
export const androidLogBoxNodes = (
  nodes: ReadonlyArray<{
    readonly text: string;
    readonly contentDesc?: string;
    readonly visible: boolean;
    readonly frame?: ScreenFrame;
    readonly resourceId?: string;
  }>,
): ReadonlyArray<LogBoxNode> =>
  nodes.map((node) => ({
    label: node.text || node.contentDesc || "",
    visible: node.visible,
    ...(node.frame ? { frame: node.frame } : {}),
    ...(node.resourceId ? { resourceId: node.resourceId } : {}),
  }));

export interface LogBoxPoint {
  readonly x: number;
  readonly y: number;
}

/** A full-screen LogBox panel, or React Native's native redbox. */
export interface LogBoxPanel {
  readonly title: string;
  readonly message: string;
  /** An uncaught, render or syntax error, or a native redbox: the app cannot go on from here. */
  readonly fatal: boolean;
  readonly dismiss?: LogBoxPoint;
}

export interface LogBoxView {
  readonly panel?: LogBoxPanel;
  /** Collapsed notices along the bottom of the screen, each with its close button. */
  readonly notices: ReadonlyArray<{ readonly message: string; readonly dismiss: LogBoxPoint }>;
  /** Indices of the nodes the notices draw, which are never the app's own text. */
  readonly noticeNodes: ReadonlySet<number>;
}

// LogBoxInspector.js names each log level so; the last three stop the app.
const PANEL_TITLES: Readonly<Record<string, boolean>> = {
  "Console Warning": false,
  "Console Error": false,
  "Uncaught Error": true,
  "Render Error": true,
  "Syntax Error": true,
};
const PANEL_PAGER = /^Log \d+ of \d+$/;
// A notice is one element labelled "<badge>, <message>", where the badge is "!" or the count of
// logs; its close button has no label of its own.
const NOTICE = /^(?:!|[1-9]\d*), ([\s\S]+)$/;
const NATIVE_REDBOX = /:id\/(?:rn_redbox_stack|catalyst_redbox_title|rn_redbox_dismiss_button)$/;

const centre = (frame: ScreenFrame): LogBoxPoint => ({
  x: Math.round(frame.x + frame.width / 2),
  y: Math.round(frame.y + frame.height / 2),
});
const inside = (inner: ScreenFrame, outer: ScreenFrame) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

/**
 * What React Native's dev-build LogBox shows over the app, read from the accessibility tree; absent
 * when it shows nothing. Release builds have no LogBox, so this only ever finds a dev build's.
 */
export const readLogBox = (nodes: ReadonlyArray<LogBoxNode>): LogBoxView | undefined => {
  const shown = nodes.flatMap((node, index) =>
    node.visible ? [{ ...node, label: node.label.trim(), index }] : [],
  );
  const native = shown.find((node) => node.resourceId && NATIVE_REDBOX.test(node.resourceId));
  if (native !== undefined) {
    const title = shown.find((node) => node.resourceId?.endsWith(":id/catalyst_redbox_title"));
    return {
      panel: { title: "Redbox", message: title?.label.split("\n")[0]?.trim() ?? "", fatal: true },
      notices: [],
      noticeNodes: new Set(),
    };
  }
  const titleAt = shown.findIndex((node) => Object.hasOwn(PANEL_TITLES, node.label));
  if (titleAt >= 0 && shown.some((node) => PANEL_PAGER.test(node.label))) {
    const title = shown[titleAt]!.label;
    const dismiss = shown.find((node) => node.label === "Dismiss" && node.frame);
    return {
      panel: {
        title,
        message:
          shown.slice(titleAt + 1).find((node) => node.label && node.label !== title)?.label ?? "",
        fatal: PANEL_TITLES[title]!,
        ...(dismiss?.frame ? { dismiss: centre(dismiss.frame) } : {}),
      },
      notices: [],
      noticeNodes: new Set(),
    };
  }
  // Notices span the screen's width in its lower half; an app row reading "2, Chapter two" does not.
  const screen = nodes.reduce(
    (extent, node) =>
      node.frame
        ? {
            width: Math.max(extent.width, node.frame.x + node.frame.width),
            height: Math.max(extent.height, node.frame.y + node.frame.height),
          }
        : extent,
    { width: 0, height: 0 },
  );
  const notices = shown.flatMap((node) => {
    const message = NOTICE.exec(node.label)?.[1]?.trim();
    const frame = node.frame;
    if (
      message === undefined ||
      frame === undefined ||
      frame.width < screen.width * 0.85 ||
      frame.y < screen.height / 2
    )
      return [];
    // The close button sits at the right end, as far in from the edge as about half its height.
    const dismiss = {
      x: Math.round(frame.x + frame.width - frame.height * 0.45),
      y: Math.round(frame.y + frame.height / 2),
    };
    return [{ message, dismiss, frame }];
  });
  if (notices.length === 0) return undefined;
  const noticeNodes = new Set(
    nodes.flatMap((node, index) =>
      node.frame && notices.some((notice) => inside(node.frame!, notice.frame)) ? [index] : [],
    ),
  );
  return {
    notices: notices.map(({ message, dismiss }) => ({ message, dismiss })),
    noticeNodes,
  };
};

const describeLogBoxPanel = (panel: LogBoxPanel) =>
  panel.message ? `${panel.title} "${panel.message}"` : panel.title;

/** The next thing to tap to clear LogBox from the screen; absent when nothing may be dismissed. */
export const nextLogBoxDismissal = (
  view: LogBoxView | undefined,
): { readonly point: LogBoxPoint; readonly what: string } | undefined => {
  if (view?.panel) {
    // A fatal error is the verdict; dismissing it would only hide what broke the app.
    if (view.panel.fatal || !view.panel.dismiss) return undefined;
    return { point: view.panel.dismiss, what: describeLogBoxPanel(view.panel) };
  }
  // The newest notice is the bottom one, as the screen draws them.
  const notice = view?.notices.at(-1);
  return notice && { point: notice.dismiss, what: `notice "${notice.message}"` };
};

/**
 * A React Native dev build keeps empty full-screen debugging overlays above the app. They draw
 * nothing, but read as a later view covering the whole screen. The indices of nodes whose whole
 * subtree is empty and full-screen; a parser leaves them out of layering only in a dev build.
 */
export const reactNativeDevOverlays = (
  nodes: ReadonlyArray<{
    readonly text: string;
    readonly parent: number;
    readonly frame?: ScreenFrame | undefined;
  }>,
  screen: ScreenFrame | undefined,
): ReadonlySet<number> => {
  const empty = nodes.map(
    (node) =>
      !node.text &&
      screen !== undefined &&
      node.frame !== undefined &&
      node.frame.width >= screen.width &&
      node.frame.height >= screen.height,
  );
  // Children follow their parent, so walking back carries a child's content up to every ancestor.
  for (let index = nodes.length - 1; index >= 0; index--) {
    const parent = nodes[index]!.parent;
    if (!empty[index] && parent >= 0) empty[parent] = false;
  }
  return new Set(empty.flatMap((isEmpty, index) => (isEmpty ? [index] : [])));
};

/** How many LogBox taps one screen read may make: each dismisses one log. */
export const LOGBOX_DISMISS_LIMIT = 6;

/** Evidence for a summary: what LogBox showed that the verifier closed before reading. */
export const logBoxDismissedNote = (dismissed: ReadonlyArray<string> | undefined) =>
  dismissed && dismissed.length > 0
    ? ` Before reading the screen the verifier closed React Native's LogBox, which is not a crash: ${dismissed.join("; ")}.`
    : "";

/**
 * How a judge treats LogBox: a fatal panel fails the run, any other panel left on screen covers
 * the app so nothing is checked, and notices are left out of the app's text.
 */
export const judgeLogBox = (
  nodes: ReadonlyArray<LogBoxNode>,
):
  | { readonly fatal: string }
  | { readonly covered: string }
  | { readonly noticeNodes: ReadonlySet<number> } => {
  const view = readLogBox(nodes);
  if (view?.panel?.fatal)
    return {
      fatal: `the app showed React Native's error screen instead of its own: ${describeLogBoxPanel(view.panel)}`,
    };
  if (view?.panel)
    return {
      covered: `React Native's LogBox panel (${describeLogBoxPanel(view.panel)}) covered the app and could not be closed, so the screen was not checked.`,
    };
  return { noticeNodes: view?.noticeNodes ?? new Set() };
};
