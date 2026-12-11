import { useGT } from "gt-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

export type Point = { readonly x: number; readonly y: number };
export type Size = { readonly width: number; readonly height: number };
export type View = { readonly scale: number; readonly x: number; readonly y: number };
export type Corner = "nw" | "ne" | "sw" | "se";

export type MarkDispositionResult = "changed" | "unchanged" | "unchecked";

export interface MarkShape {
  readonly kind: "pin" | "box";
  readonly x: number;
  readonly y: number;
  readonly w?: number;
  readonly h?: number;
}

export interface DraftMark extends MarkShape {
  readonly id: string;
  readonly comment: string;
}

export interface ReviewMark extends MarkShape {
  readonly n: number;
  readonly comment: string;
  readonly disposition?: MarkDispositionResult;
  readonly dispositionReason?: string;
}

const MIN_BOX_SCREEN_PX = 8;
const TAP_SLOP_PX = 4;
const FIT_PADDING_PX = 16;
const MAX_FIT_SCALE = 2;
const ZOOM_STEP = 1.25;

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

const clamp01 = (value: number): number => clamp(value, 0, 1);

const pinHitSize = (coarse: boolean): number => (coarse ? 32 : 24);

const fitView = (image: Size, viewport: Size): View => {
  const safeW = Math.max(1, image.width);
  const safeH = Math.max(1, image.height);
  const roomW = Math.max(1, viewport.width - 2 * FIT_PADDING_PX);
  const roomH = Math.max(1, viewport.height - 2 * FIT_PADDING_PX);
  const scale = Math.min(roomW / safeW, roomH / safeH, MAX_FIT_SCALE);
  return {
    scale,
    x: (viewport.width - safeW * scale) / 2,
    y: (viewport.height - safeH * scale) / 2,
  };
};

const scaleLimits = (fit: number): { readonly min: number; readonly max: number } => ({
  min: fit / 2,
  max: fit * 8,
});

const zoomAt = (
  view: View,
  factor: number,
  at: Point,
  limits: { readonly min: number; readonly max: number },
): View => {
  const scale = clamp(view.scale * factor, limits.min, limits.max);
  const k = scale / view.scale;
  return {
    scale,
    x: at.x - (at.x - view.x) * k,
    y: at.y - (at.y - view.y) * k,
  };
};

const panView = (view: View, dx: number, dy: number): View => ({
  scale: view.scale,
  x: view.x + dx,
  y: view.y + dy,
});

const toImage = (p: Point, view: View, image: Size): Point => ({
  x: (p.x - view.x) / (view.scale * image.width),
  y: (p.y - view.y) / (view.scale * image.height),
});

const toScreen = (f: Point, view: View, image: Size): Point => ({
  x: view.x + f.x * image.width * view.scale,
  y: view.y + f.y * image.height * view.scale,
});

const insideImage = (f: Point): boolean => f.x >= 0 && f.x <= 1 && f.y >= 0 && f.y <= 1;

/**
 * Converts a pointer press/release into normalized image-space geometry: a drag of at least
 * `MIN_BOX_SCREEN_PX` in both axes produces a clamped box; smaller presses produce a pin.
 */
export const markFromDrag = (
  start: Point,
  end: Point,
  view: View,
  image: Size,
): MarkShape | null => {
  if (
    Math.abs(end.x - start.x) >= MIN_BOX_SCREEN_PX &&
    Math.abs(end.y - start.y) >= MIN_BOX_SCREEN_PX
  ) {
    const a = toImage(start, view, image);
    const b = toImage(end, view, image);
    const x0 = clamp01(Math.min(a.x, b.x));
    const x1 = clamp01(Math.max(a.x, b.x));
    const y0 = clamp01(Math.min(a.y, b.y));
    const y1 = clamp01(Math.max(a.y, b.y));
    if (x1 - x0 <= 0 || y1 - y0 <= 0) return null;
    return { kind: "box", x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  const f = toImage(start, view, image);
  return insideImage(f) ? { kind: "pin", x: f.x, y: f.y } : null;
};

const moveMark = <T extends MarkShape>(mark: T, dx: number, dy: number): T => {
  if (mark.kind === "pin") {
    return { ...mark, x: clamp01(mark.x + dx), y: clamp01(mark.y + dy) };
  }
  const w = mark.w ?? 0;
  const h = mark.h ?? 0;
  return {
    ...mark,
    x: clamp(mark.x + dx, 0, 1 - w),
    y: clamp(mark.y + dy, 0, 1 - h),
  };
};

const span = (fixed: number, moving: number, min: number): [number, number] => {
  const m = clamp01(moving);
  if (m >= fixed) {
    const hi = Math.min(1, Math.max(m, fixed + min));
    return [Math.max(0, Math.min(fixed, hi - min)), hi];
  }
  const lo = Math.max(0, Math.min(m, fixed - min));
  return [lo, Math.min(1, Math.max(fixed, lo + min))];
};

const resizeBox = <T extends MarkShape>(
  mark: T,
  corner: Corner,
  p: Point,
  min: { readonly w: number; readonly h: number },
): T => {
  const w = mark.w ?? 0;
  const h = mark.h ?? 0;
  const fixedX = corner === "nw" || corner === "sw" ? mark.x + w : mark.x;
  const fixedY = corner === "nw" || corner === "ne" ? mark.y + h : mark.y;
  const [x0, x1] = span(fixedX, p.x, min.w);
  const [y0, y1] = span(fixedY, p.y, min.h);
  return { ...mark, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};

const minBox = (view: View, image: Size): { readonly w: number; readonly h: number } => ({
  w: Math.min(1, MIN_BOX_SCREEN_PX / (view.scale * image.width)),
  h: Math.min(1, MIN_BOX_SCREEN_PX / (view.scale * image.height)),
});

export const withShape = (mark: DraftMark, shape: MarkShape): DraftMark =>
  shape.kind === "box"
    ? {
        id: mark.id,
        kind: "box",
        x: shape.x,
        y: shape.y,
        w: shape.w ?? 0,
        h: shape.h ?? 0,
        comment: mark.comment,
      }
    : {
        id: mark.id,
        kind: "pin",
        x: shape.x,
        y: shape.y,
        comment: mark.comment,
      };

export const toReviewMarks = (marks: ReadonlyArray<DraftMark>): ReadonlyArray<ReviewMark> =>
  marks.map((m, idx) =>
    m.kind === "box"
      ? {
          n: idx + 1,
          kind: "box",
          x: clamp01(m.x),
          y: clamp01(m.y),
          w: clamp01(m.w ?? 0),
          h: clamp01(m.h ?? 0),
          comment: m.comment.trim(),
        }
      : {
          n: idx + 1,
          kind: "pin",
          x: clamp01(m.x),
          y: clamp01(m.y),
          comment: m.comment.trim(),
        },
  );

const markLabel = (
  n: number,
  mark: { readonly kind: "pin" | "box"; readonly comment: string },
): string => {
  const text = mark.comment.trim();
  const summary =
    text.length === 0 ? "#" : text.length <= 40 ? text : `${text.slice(0, 40).trimEnd()}…`;
  return `#${n} (${mark.kind}): ${summary}`;
};

const markStyle = (mark: MarkShape, view: View, image: Size, coarse: boolean): CSSProperties => {
  const a = toScreen({ x: mark.x, y: mark.y }, view, image);
  if (mark.kind === "box") {
    const b = toScreen({ x: mark.x + (mark.w ?? 0), y: mark.y + (mark.h ?? 0) }, view, image);
    return { left: a.x, top: a.y, width: b.x - a.x, height: b.y - a.y };
  }
  const side = pinHitSize(coarse);
  return { left: a.x - side / 2, top: a.y - side / 2, width: side, height: side };
};

export interface AnnotateStageProps {
  readonly src: string;
  readonly alt: string;
  readonly image: Size;
  readonly marks: ReadonlyArray<DraftMark>;
  readonly earlier?: ReadonlyArray<ReviewMark>;
  readonly selectedId: string | null;
  readonly disabled?: boolean;
  readonly coarse?: boolean;
  readonly tools?: ReactNode;
  readonly onAdd: (shape: MarkShape) => void;
  readonly onChange: (id: string, shape: MarkShape) => void;
  readonly onSelect: (id: string) => void;
  readonly onOpen: (id: string) => void;
  readonly onRemove: (id: string) => void;
}

type Gesture =
  | { readonly kind: "draw"; readonly start: Point }
  | {
      readonly kind: "move";
      readonly id: string;
      readonly start: Point;
      readonly from: DraftMark;
      moved: boolean;
    }
  | {
      readonly kind: "resize";
      readonly id: string;
      readonly corner: Corner;
      readonly from: DraftMark;
    }
  | { readonly kind: "pan"; readonly start: Point; readonly from: View };

const CORNERS: ReadonlyArray<Corner> = ["nw", "ne", "sw", "se"];

const CORNER_POS: Readonly<Record<Corner, string>> = {
  nw: "-top-1.5 -left-1.5 cursor-nwse-resize",
  ne: "-top-1.5 -right-1.5 cursor-nesw-resize",
  sw: "-bottom-1.5 -left-1.5 cursor-nesw-resize",
  se: "-bottom-1.5 -right-1.5 cursor-nwse-resize",
};

/**
 * Port of `damage-control/web/src/review/AnnotateStage.tsx`: normalized image-space pin & box
 * drawing surface over verification screenshots with zoom/fit controls and keyboard accessibility.
 */
export function AnnotateStage(props: AnnotateStageProps) {
  const gt = useGT();
  const {
    src,
    alt,
    image,
    marks,
    earlier = [],
    selectedId,
    disabled = false,
    coarse = false,
    tools,
    onAdd,
    onChange,
    onSelect,
    onOpen,
    onRemove,
  } = props;

  const boxRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const activePointerRef = useRef<number | null>(null);
  const [fit, setFit] = useState<View>(() => fitView(image, { width: 640, height: 420 }));
  const [view, setView] = useState<View>(() => fitView(image, { width: 640, height: 420 }));
  const [drawing, setDrawing] = useState<{ readonly a: Point; readonly b: Point } | null>(null);

  const refit = () => {
    const el = boxRef.current;
    if (el === null) return;
    const rect = el.getBoundingClientRect();
    const viewport: Size = {
      width: rect.width > 0 ? rect.width : 640,
      height: rect.height > 0 ? rect.height : 420,
    };
    const next = fitView(image, viewport);
    setFit(next);
    setView(next);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures canvas DOM rect on mount and subscribes to window resize to refit viewport
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (el === null) return;
    const measureAndFit = () => {
      const rect = el.getBoundingClientRect();
      const viewport: Size = {
        width: rect.width > 0 ? rect.width : 640,
        height: rect.height > 0 ? rect.height : 420,
      };
      const next = fitView(image, viewport);
      setFit(next);
      setView(next);
    };
    measureAndFit();
    window.addEventListener("resize", measureAndFit);
    return () => window.removeEventListener("resize", measureAndFit);
  }, [image]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches a non-passive DOM wheel listener for ctrl/meta zoom and pan
  useEffect(() => {
    const el = boxRef.current;
    if (el === null) return;
    const limits = scaleLimits(fit.scale);
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      setView((current) =>
        event.ctrlKey || event.metaKey
          ? zoomAt(current, event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, point, limits)
          : panView(current, -event.deltaX, -event.deltaY),
      );
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [fit]);

  const localPoint = (event: { readonly clientX: number; readonly clientY: number }): Point => {
    const rect = boxRef.current?.getBoundingClientRect();
    return rect === undefined
      ? { x: event.clientX, y: event.clientY }
      : { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const zoomBy = (factor: number) => {
    const rect = boxRef.current?.getBoundingClientRect();
    const center = rect
      ? { x: (rect.width || 640) / 2, y: (rect.height || 420) / 2 }
      : { x: 320, y: 210 };
    setView((current) => zoomAt(current, factor, center, scaleLimits(fit.scale)));
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (event.pointerType === "mouse" && event.button !== 0 && event.button !== 1) return;
    const p = localPoint(event);
    activePointerRef.current = event.pointerId;
    try {
      boxRef.current?.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic pointer events in tests that have no native pointer capture
    }

    if (event.pointerType === "mouse" && event.button === 1) {
      gestureRef.current = { kind: "pan", start: p, from: view };
      return;
    }

    const target = event.target as HTMLElement;
    const markEl = target.closest<HTMLElement>("[data-mark-id]");
    const mark = markEl ? marks.find((m) => m.id === markEl.dataset.markId) : undefined;
    const cornerEl = target.closest<HTMLElement>("[data-corner]");

    if (mark !== undefined && markEl !== null) {
      event.preventDefault();
      markEl.focus();
      onSelect(mark.id);
      gestureRef.current =
        cornerEl !== null && mark.kind === "box"
          ? {
              kind: "resize",
              id: mark.id,
              corner: cornerEl.dataset.corner as Corner,
              from: mark,
            }
          : { kind: "move", id: mark.id, start: p, from: mark, moved: false };
      return;
    }

    gestureRef.current = { kind: "draw", start: p };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerRef.current !== event.pointerId) return;
    const g = gestureRef.current;
    if (g === null) return;
    const p = localPoint(event);

    switch (g.kind) {
      case "pan":
        setView(panView(g.from, p.x - g.start.x, p.y - g.start.y));
        return;
      case "draw":
        setDrawing({ a: g.start, b: p });
        return;
      case "move": {
        if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < TAP_SLOP_PX) return;
        g.moved = true;
        const dx = (p.x - g.start.x) / (view.scale * image.width);
        const dy = (p.y - g.start.y) / (view.scale * image.height);
        onChange(g.id, moveMark(g.from, dx, dy));
        return;
      }
      case "resize":
        onChange(g.id, resizeBox(g.from, g.corner, toImage(p, view, image), minBox(view, image)));
        return;
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerRef.current !== event.pointerId) return;
    const p = localPoint(event);
    const g = gestureRef.current;
    activePointerRef.current = null;
    gestureRef.current = null;
    if (g === null) return;

    if (g.kind === "draw") {
      setDrawing(null);
      const shape = markFromDrag(g.start, p, view, image);
      if (shape !== null) onAdd(shape);
    } else if (g.kind === "move" && !g.moved) {
      onOpen(g.id);
    }
  };

  const onPointerCancel = () => {
    activePointerRef.current = null;
    gestureRef.current = null;
    setDrawing(null);
  };

  const onMarkKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpen(id);
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      onRemove(id);
    }
  };

  const drawPreviewStyle: CSSProperties | null =
    drawing !== null &&
    Math.abs(drawing.b.x - drawing.a.x) >= MIN_BOX_SCREEN_PX &&
    Math.abs(drawing.b.y - drawing.a.y) >= MIN_BOX_SCREEN_PX
      ? {
          left: Math.min(drawing.a.x, drawing.b.x),
          top: Math.min(drawing.a.y, drawing.b.y),
          width: Math.abs(drawing.b.x - drawing.a.x),
          height: Math.abs(drawing.b.y - drawing.a.y),
        }
      : null;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="stage-zoom-out"
            onClick={() => zoomBy(1 / ZOOM_STEP)}
            className="rounded border border-border bg-background px-2 py-0.5 hover:bg-muted"
          >
            {gt`Zoom out`}
          </button>
          <button
            type="button"
            data-testid="stage-zoom-fit"
            onClick={refit}
            className="rounded border border-border bg-background px-2 py-0.5 hover:bg-muted"
          >
            {gt`Fit`}
          </button>
          <button
            type="button"
            data-testid="stage-zoom-in"
            onClick={() => zoomBy(ZOOM_STEP)}
            className="rounded border border-border bg-background px-2 py-0.5 hover:bg-muted"
          >
            {gt`Zoom in`}
          </button>
        </div>
        {tools && <div className="flex items-center gap-2">{tools}</div>}
      </div>

      <div
        ref={boxRef}
        data-testid="annotate-stage-canvas"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        className="relative h-[380px] w-full touch-none select-none overflow-hidden rounded-md border border-border bg-muted/40"
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          style={{
            position: "absolute",
            left: view.x,
            top: view.y,
            width: image.width * view.scale,
            height: image.height * view.scale,
            maxWidth: "none",
          }}
          className="pointer-events-none"
        />

        {/* Earlier/historical marks rendered subtly */}
        {earlier.map((em) => (
          <div
            key={`earlier-${em.n}-${em.kind}-${em.x}-${em.y}`}
            data-testid={`earlier-mark-${em.n}`}
            style={{ position: "absolute", ...markStyle(em, view, image, coarse) }}
            className={`pointer-events-none ${
              em.kind === "box"
                ? "border border-dashed border-muted-foreground/70 bg-muted-foreground/10"
                : "flex items-center justify-center rounded-full border border-muted-foreground/70 bg-muted/80 text-3xs font-semibold text-muted-foreground"
            }`}
          >
            <span className="rounded bg-background/90 px-1 text-3xs">{em.n}</span>
          </div>
        ))}

        {/* Active draft marks */}
        {marks.map((mark, idx) => {
          const n = idx + 1;
          const isSelected = mark.id === selectedId;
          return (
            <button
              key={mark.id}
              id={`mark-${mark.id}`}
              type="button"
              data-mark-id={mark.id}
              data-testid={`draft-mark-${n}`}
              aria-label={markLabel(n, mark)}
              disabled={disabled}
              onKeyDown={(event) => onMarkKeyDown(event, mark.id)}
              style={{ position: "absolute", ...markStyle(mark, view, image, coarse) }}
              className={
                mark.kind === "box"
                  ? `border-2 bg-destructive/15 text-left ${
                      isSelected ? "border-primary ring-2 ring-primary/40" : "border-destructive"
                    }`
                  : `flex items-center justify-center rounded-full border-2 font-mono text-2xs font-bold shadow ${
                      isSelected
                        ? "border-background bg-primary text-primary-foreground ring-2 ring-primary/40"
                        : "border-background bg-destructive text-destructive-foreground"
                    }`
              }
            >
              <span
                className={
                  mark.kind === "box"
                    ? "inline-block bg-destructive px-1 font-mono text-3xs font-bold text-destructive-foreground"
                    : ""
                }
              >
                {n}
              </span>
              {mark.kind === "box" &&
                isSelected &&
                CORNERS.map((corner) => (
                  <span
                    key={corner}
                    data-corner={corner}
                    className={`absolute h-3 w-3 rounded-sm border border-background bg-primary ${CORNER_POS[corner]}`}
                  />
                ))}
            </button>
          );
        })}

        {drawPreviewStyle !== null && (
          <div
            style={{ position: "absolute", ...drawPreviewStyle }}
            className="pointer-events-none border-2 border-dashed border-destructive bg-destructive/10"
          />
        )}
      </div>
    </div>
  );
}
