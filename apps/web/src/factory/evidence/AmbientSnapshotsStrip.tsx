import type {
  AmbientSnapshot,
  SnapshotPauseReason,
  SnapshotProjectConfig,
  SnapshotRunUsage,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

type Translate = ReturnType<typeof useGT>;

export interface AmbientSnapshotsStripProps {
  readonly snapshots: ReadonlyArray<AmbientSnapshot>;
  readonly usage: SnapshotRunUsage;
  readonly config: SnapshotProjectConfig;
  readonly onToggleCapture?: (enabled: boolean) => void | Promise<void>;
  readonly formatTimestamp?: (ms: number) => string;
  /** Optional text-first status summary proving text-only mode remains readable when capture is off. */
  readonly textStatusSummary?: string;
}

const BYTES_PER_MIB = 1024 * 1024;

function formatMiB(bytes: number): string {
  const mib = bytes / BYTES_PER_MIB;
  return mib >= 10 ? `${Math.round(mib)} MB` : `${mib.toFixed(1)} MB`;
}

function defaultFormatTimestamp(ms: number): string {
  return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function pauseNoticeText(reason: SnapshotPauseReason, gt: Translate): string {
  switch (reason) {
    case "sensitive_surface":
      return gt`Capture paused: sensitive surface detected.`;
    case "unknown_source":
      return gt`Capture halted: unknown capture source (fail-closed).`;
    case "bounds_reached":
      return gt`Capture paused: run snapshot bounds reached.`;
    case "capture_disabled":
      return gt`Ambient snapshots disabled for this project. Text-only progress remains fully active.`;
  }
}

/**
 * B2-1 PM UI: displays timestamped ambient target-window stills explicitly labeled
 * "Ambient snapshot (not proof)", bounded usage (`frames/200 · MB/50 MB`), sensitive-surface /
 * unknown-source / bounds-reached pause notices, and a per-project capture off-switch.
 */
export function AmbientSnapshotsStrip(props: AmbientSnapshotsStripProps) {
  const gt = useGT();
  const {
    snapshots,
    usage,
    config,
    onToggleCapture,
    formatTimestamp = defaultFormatTimestamp,
    textStatusSummary,
  } = props;

  const effectivePauseReason: SnapshotPauseReason | null = !config.enabled
    ? "capture_disabled"
    : usage.pausedReason;

  const usedMb = formatMiB(usage.bytes);
  const maxMb = formatMiB(config.bounds.maxBytes);

  return (
    <section
      aria-label={gt`Ambient snapshots`}
      data-testid="ambient-snapshots-strip"
      className="space-y-2 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="ambient-not-proof-label"
            className="rounded border border-border bg-muted px-2 py-0.5 font-medium text-foreground"
          >
            {gt`Ambient snapshot: not proof`}
          </span>
          <span data-testid="ambient-usage" className="font-mono text-2xs text-muted-foreground">
            {`${usage.frames}/${config.bounds.maxFrames} · ${usedMb}/${maxMb}`}
          </span>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          data-testid="ambient-capture-toggle"
          disabled={onToggleCapture === undefined}
          onClick={() => void onToggleCapture?.(!config.enabled)}
          className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium hover:bg-muted disabled:opacity-60"
        >
          {config.enabled ? gt`Snapshots: On` : gt`Snapshots: Off`}
        </button>
      </div>

      {effectivePauseReason !== null ? (
        <div
          data-testid="ambient-pause-notice"
          data-pause-reason={effectivePauseReason}
          className="rounded-md border border-warning/35 bg-warning-surface px-2.5 py-1.5 text-2xs text-warning-foreground"
        >
          {pauseNoticeText(effectivePauseReason, gt)}
        </div>
      ) : null}

      {textStatusSummary ? (
        <p
          data-testid="ambient-text-only-summary"
          className="rounded border border-border/70 bg-muted/20 px-2.5 py-1.5 text-2xs text-foreground"
        >
          {textStatusSummary}
        </p>
      ) : null}

      {!config.enabled ? null : snapshots.length === 0 ? (
        <p className="text-muted-foreground">{gt`No ambient stills captured for this run yet.`}</p>
      ) : (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {snapshots.map((snapshot) => (
            <figure
              key={snapshot.snapshotId}
              data-testid={`ambient-still-${snapshot.snapshotId}`}
              className="w-44 shrink-0 space-y-1 rounded-md border border-border/80 bg-muted/20 p-1.5"
            >
              <img
                src={snapshot.contentPath}
                alt={gt`Ambient snapshot (not proof, ${{ time: formatTimestamp(snapshot.capturedAtMs) }})`}
                className="h-24 w-full rounded bg-muted object-cover"
              />
              <figcaption className="space-y-0.5 text-3xs text-muted-foreground">
                <div
                  data-testid={`ambient-still-timestamp-${snapshot.snapshotId}`}
                  className="font-mono text-foreground"
                >
                  {formatTimestamp(snapshot.capturedAtMs)}
                </div>
                <div className="truncate">
                  {snapshot.trigger} · {snapshot.sourceIdentity}
                </div>
              </figcaption>
            </figure>
          ))}
        </div>
      )}
    </section>
  );
}
