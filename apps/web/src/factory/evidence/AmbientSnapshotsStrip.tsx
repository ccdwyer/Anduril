import { useState, useEffect } from "react";
import { Button } from "../../components/ui/button";
import type {
  AmbientSnapshot,
  SnapshotPauseReason,
  SnapshotProjectConfig,
  SnapshotRunUsage,
} from "@t3tools/contracts/factorySnapshots";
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

const currentTime = () => Date.now();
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

  const [now, setNow] = useState(currentTime);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const visible = snapshots.filter(
    (snapshot) =>
      snapshot.runId === usage.runId &&
      snapshot.projectId === config.projectId &&
      snapshot.store === "ambient" &&
      snapshot.expiresAtMs > now &&
      snapshot.capturedAtMs < snapshot.expiresAtMs &&
      snapshot.snapshotId !== "." &&
      snapshot.snapshotId !== ".." &&
      snapshot.contentPath ===
        `/api/factory/snapshots/${encodeURIComponent(snapshot.snapshotId)}/content`,
  );
  const nextExpiry = visible.reduce((min, s) => Math.min(min, s.expiresAtMs), Infinity);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remove expired stills even without another server update
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const refresh = () => setNow(currentTime());
    const timer = window.setTimeout(
      refresh,
      Math.min(2147483647, Math.max(0, nextExpiry - Math.max(now, currentTime()))),
    );
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [nextExpiry, now]);
  const toggle = async () => {
    if (!onToggleCapture || pending) return;
    setPending(true);
    setFailed(false);
    try {
      await onToggleCapture(!config.enabled);
    } catch {
      setFailed(true);
    }
    setPending(false);
  };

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
          aria-label={gt`Capture ambient snapshots for this project`}
          aria-busy={pending}
          disabled={pending || onToggleCapture === undefined}
          onClick={() => void toggle()}
          className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium hover:bg-muted disabled:opacity-60"
        >
          {config.enabled ? gt`Snapshots: On` : gt`Snapshots: Off`}
        </button>
      </div>

      {failed && (
        <p role="alert">{gt`Capture change failed. Refresh project settings and try again.`}</p>
      )}
      {config.enabled && visible.length < snapshots.length && (
        <p role="status">{gt`Expired or mismatched snapshots hidden. Refresh the run for current stills.`}</p>
      )}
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

      {!config.enabled || (visible.length === 0 && snapshots.length > 0) ? null : visible.length ===
        0 ? (
        <p className="text-muted-foreground">{gt`No ambient stills captured for this run yet.`}</p>
      ) : (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {visible.map((snapshot) => (
            <figure
              key={snapshot.snapshotId}
              data-testid={`ambient-still-${snapshot.snapshotId}`}
              className={`shrink-0 space-y-1 rounded-md border border-border/80 bg-muted/20 p-1.5 ${expanded === snapshot.snapshotId ? "w-full" : "w-44"}`}
            >
              <Still
                key={snapshot.frameSha256}
                snapshot={snapshot}
                timestamp={formatTimestamp(snapshot.capturedAtMs)}
                expanded={expanded === snapshot.snapshotId}
                onToggle={() =>
                  setExpanded(expanded === snapshot.snapshotId ? null : snapshot.snapshotId)
                }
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

function Still({
  snapshot,
  timestamp,
  expanded,
  onToggle,
}: {
  snapshot: AmbientSnapshot;
  timestamp: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  const [failed, setFailed] = useState(false);
  if (failed)
    return (
      <div className="space-y-1">
        <p role="status">{gt`Still unavailable. It may have expired.`}</p>
        <Button size="sm" variant="outline" onClick={() => setFailed(false)}>{gt`Retry`}</Button>
      </div>
    );
  return (
    <button
      type="button"
      className="block w-full cursor-zoom-in aria-expanded:cursor-zoom-out"
      aria-expanded={expanded}
      aria-label={
        expanded
          ? gt`Collapse snapshot from ${{ timestamp }}`
          : gt`Enlarge snapshot from ${{ timestamp }}`
      }
      onClick={onToggle}
    >
      <img
        src={snapshot.contentPath}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        alt={gt`Ambient snapshot (not proof, ${{ time: timestamp }})`}
        className={`w-full rounded bg-muted object-contain ${expanded ? "max-h-[60vh]" : "h-24"}`}
      />
    </button>
  );
}
