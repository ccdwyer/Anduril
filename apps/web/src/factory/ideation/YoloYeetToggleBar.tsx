import { useGT } from "gt-react";

export interface YoloYeetToggleBarProps {
  readonly yoloEnabled: boolean;
  readonly yeetEnabled: boolean;
  readonly yoloBuilt: boolean;
  readonly yeetBuilt: boolean;
  readonly clearedSensitivePathsCount?: number;
  readonly canToggleYolo?: boolean;
  readonly canToggleYeet?: boolean;
  readonly busy?: boolean;
  readonly onToggleYolo: (enabled: boolean) => void | Promise<void>;
  readonly onToggleYeet: (enabled: boolean) => void | Promise<void>;
}

/**
 * PM/Engineer toggle bar for YOLO mode (technical/routine auto-answers + partial safe-path
 * clearance) and YEET mode (product question auto-answers), preserving sticky `Built with YOLO`
 * and `Built with YEET` provenance pills and human-override guidance.
 */
export function YoloYeetToggleBar(props: YoloYeetToggleBarProps) {
  const gt = useGT();
  const {
    yoloEnabled,
    yeetEnabled,
    yoloBuilt,
    yeetBuilt,
    clearedSensitivePathsCount = 0,
    canToggleYolo = true,
    canToggleYeet = true,
    busy = false,
    onToggleYolo,
    onToggleYeet,
  } = props;

  return (
    <section
      aria-label={gt`YOLO and YEET automation controls`}
      data-testid="yolo-yeet-toggle-bar"
      className="space-y-2 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={yoloEnabled}
              aria-label={gt`YOLO mode`}
              data-testid="toggle-yolo-mode"
              disabled={busy || !canToggleYolo}
              onClick={() => void onToggleYolo(!yoloEnabled)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-medium transition-colors disabled:opacity-50 ${
                yoloEnabled
                  ? "border-warning/60 bg-warning-surface text-warning-foreground"
                  : "border-border bg-muted/40 text-foreground hover:bg-muted"
              }`}
            >
              <span className="font-mono text-2xs font-semibold">YOLO</span>
              <span>{yoloEnabled ? gt`On` : gt`Off`}</span>
            </button>
            <span className="text-2xs text-muted-foreground">
              {gt`Technical & routine answers + safe-path clearance`}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={yeetEnabled}
              aria-label={gt`YEET mode`}
              data-testid="toggle-yeet-mode"
              disabled={busy || !canToggleYeet}
              onClick={() => void onToggleYeet(!yeetEnabled)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-medium transition-colors disabled:opacity-50 ${
                yeetEnabled
                  ? "border-info/60 bg-info/15 text-info-foreground"
                  : "border-border bg-muted/40 text-foreground hover:bg-muted"
              }`}
            >
              <span className="font-mono text-2xs font-semibold">YEET</span>
              <span>{yeetEnabled ? gt`On` : gt`Off`}</span>
            </button>
            <span className="text-2xs text-muted-foreground">
              {gt`Recommended product answers only`}
            </span>
          </div>
        </div>

        {(yoloBuilt || yeetBuilt || clearedSensitivePathsCount > 0) && (
          <div
            data-testid="yolo-yeet-provenance-pills"
            className="flex flex-wrap items-center gap-1.5"
          >
            {yoloBuilt && (
              <span
                data-testid="pill-built-with-yolo"
                className="rounded border border-warning/50 bg-warning-surface px-2 py-0.5 font-medium text-warning-foreground"
              >
                {gt`Built with YOLO`}
              </span>
            )}
            {yeetBuilt && (
              <span
                data-testid="pill-built-with-yeet"
                className="rounded border border-info/50 bg-info/15 px-2 py-0.5 font-medium text-info-foreground"
              >
                {gt`Built with YEET`}
              </span>
            )}
            {clearedSensitivePathsCount > 0 && (
              <span
                data-testid="pill-yolo-sensitive-count"
                className="rounded border border-border bg-muted px-2 py-0.5 font-mono text-2xs text-foreground"
              >
                {gt`${{ count: clearedSensitivePathsCount }} safe paths cleared`}
              </span>
            )}
          </div>
        )}
      </div>

      <p data-testid="yolo-yeet-override-guidance" className="text-2xs text-muted-foreground">
        {gt`Human answers always win. Reply with "<id>: your answer" or use Override on any auto-answered question (engineers/owner override YOLO; owner-only overrides YEET).`}
      </p>
    </section>
  );
}
