import {
  BUGSNAG_PLUGIN_NAME,
  BUGSNAG_SOURCE_NAME,
} from "../plugins/intake/bugsnag/BugsnagPlugin.ts";
import { SENTRY_PLUGIN_NAME, SENTRY_SOURCE_NAME } from "../plugins/intake/sentry/SentryPlugin.ts";

/** One vendor error event, reduced to what blame needs. Vendor text (messages, titles) is never kept. */
export interface ErrorWatchObservation {
  readonly source: string;
  readonly incidentKey: string;
  /** Durable per-event key: the vendor event id, or the signed body digest when the vendor sends none. */
  readonly eventKey: string;
  readonly release: string | null;
  readonly environment: string | null;
  /** In-app frame paths, crash frame first. */
  readonly framePaths: ReadonlyArray<string>;
  /** `framePaths` as stored. */
  readonly framesJson: string;
  readonly observedAtMs: number;
  /** False when the vendor sent no event time and observedAtMs is only the delivery time. */
  readonly dated: boolean;
}

const MAX_FRAMES = 10;
const MAX_TEXT = 200;

// Vendor text is untrusted: keep short single-line values only.
const plain = (value: unknown): string | null => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TEXT || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return null;
  }
  return trimmed;
};

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const timestampMs = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value >= 1e12 ? value : value * 1_000);
  }
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const framePaths = (
  frames: ReadonlyArray<unknown>,
  read: (frame: Record<string, unknown>) => { path: unknown; inApp: unknown },
): string[] => {
  const paths: string[] = [];
  for (const raw of frames) {
    const frame = record(raw);
    if (frame === null) continue;
    const { path, inApp } = read(frame);
    const value = plain(path);
    if (inApp === true && value !== null && !paths.includes(value)) paths.push(value);
    if (paths.length === MAX_FRAMES) break;
  }
  return paths;
};

/** A vendor time when there is one; otherwise the delivery time, marked undated. */
const eventTime = (vendorMs: number | null, receivedAtMs: number) =>
  vendorMs === null
    ? { observedAtMs: receivedAtMs, dated: false }
    : { observedAtMs: vendorMs, dated: true };

const withFrames = (paths: ReadonlyArray<string>) => ({
  framePaths: paths,
  framesJson: JSON.stringify(paths),
});

const readSentry = (
  payload: Record<string, unknown>,
  digestKey: string,
  receivedAtMs: number,
): ErrorWatchObservation[] => {
  const event = record(record(payload.data)?.event);
  const incidentKey = plain(event?.issue_id);
  if (event === null || incidentKey === null) return [];
  const eventId = plain(event.event_id);
  const tags = list(event.tags).map((tag) => list(tag));
  const taggedRelease = tags.find((tag) => tag[0] === "sentry:release")?.[1];
  const exceptions = list(record(event.exception)?.values);
  // Sentry lists frames oldest first; the thrown exception is the last value.
  const frames = [...list(record(record(exceptions.at(-1))?.stacktrace)?.frames)].reverse();
  return [
    {
      source: SENTRY_SOURCE_NAME,
      incidentKey,
      eventKey: eventId === null ? digestKey : `event:${eventId}`,
      release: plain(event.release) ?? plain(taggedRelease),
      environment: plain(event.environment),
      ...withFrames(
        framePaths(frames, (frame) => ({
          path: frame.filename ?? frame.abs_path,
          inApp: frame.in_app,
        })),
      ),
      ...eventTime(timestampMs(event.datetime) ?? timestampMs(event.timestamp), receivedAtMs),
    },
  ];
};

// A Bugsnag delivery with one of these triggers reports a state change, not a new event.
const BUGSNAG_STATE_TRIGGERS = new Set([
  "fixed",
  "resolved",
  "ignored",
  "snoozed",
  "comment",
  "errorstatemanualchange",
  "error_state_manual_change",
]);

const readBugsnag = (
  payload: Record<string, unknown>,
  digestKey: string,
  receivedAtMs: number,
): ErrorWatchObservation[] => {
  const error = record(payload.error);
  if (error === null) return [];
  const trigger = plain(record(payload.trigger)?.type)?.toLowerCase();
  if (trigger !== undefined && BUGSNAG_STATE_TRIGGERS.has(trigger)) return [];
  const incidentKey = plain(error.errorId) ?? plain(error.error_id) ?? plain(error.id);
  if (incidentKey === null) return [];
  const eventId = plain(error.eventId) ?? plain(error.event_id);
  const app = record(error.app);
  const stack = list(record(list(error.exceptions)[0])?.stacktrace);
  return [
    {
      source: BUGSNAG_SOURCE_NAME,
      incidentKey,
      eventKey: eventId === null ? digestKey : `event:${eventId}`,
      release: plain(app?.version) ?? plain(error.app_version),
      environment: plain(app?.releaseStage) ?? plain(error.releaseStage),
      ...withFrames(
        framePaths(stack.length > 0 ? stack : list(error.stackTrace), (frame) => ({
          path: frame.file,
          inApp: frame.inProject,
        })),
      ),
      ...eventTime(
        timestampMs(error.receivedAt) ??
          timestampMs(error.received_at) ??
          timestampMs(error.lastSeen) ??
          timestampMs(error.last_seen),
        receivedAtMs,
      ),
    },
  ];
};

/** A vendor saying an error is resolved. Keyed by the signed body, so a replay is a no-op. */
export interface ResolutionNotice {
  readonly source: string;
  readonly incidentKey: string;
  readonly noticeKey: string;
  readonly resolvedAtMs: number;
}

const SENTRY_RESOLVED_ACTIONS = new Set(["resolved"]);
const BUGSNAG_RESOLVED = new Set(["fixed", "resolved"]);

/**
 * A resolution is dated only by the vendor: its status time, else the last event it had seen when
 * it resolved. The delivery time is never used, because a late notice would then beat newer events.
 */
const readSentryResolution = (
  payload: Record<string, unknown>,
  noticeKey: string,
): ResolutionNotice[] => {
  const issue = record(record(payload.data)?.issue);
  const incidentKey = plain(issue?.id);
  const action = plain(payload.action)?.toLowerCase();
  if (issue === null || incidentKey === null || action === undefined) return [];
  if (!SENTRY_RESOLVED_ACTIONS.has(action)) return [];
  const resolvedAtMs =
    timestampMs(issue.statusChangedAt) ??
    timestampMs(issue.status_changed_at) ??
    timestampMs(issue.resolvedAt) ??
    timestampMs(issue.lastSeen) ??
    timestampMs(issue.last_seen);
  if (resolvedAtMs === null) return [];
  return [{ source: SENTRY_SOURCE_NAME, incidentKey, noticeKey, resolvedAtMs }];
};

const readBugsnagResolution = (
  payload: Record<string, unknown>,
  noticeKey: string,
): ResolutionNotice[] => {
  const error = record(payload.error);
  if (error === null) return [];
  const trigger = plain(record(payload.trigger)?.type)?.toLowerCase();
  const status = plain(error.status)?.toLowerCase();
  const resolved =
    (trigger !== undefined && BUGSNAG_RESOLVED.has(trigger)) ||
    ((trigger === "errorstatemanualchange" || trigger === "error_state_manual_change") &&
      status !== undefined &&
      BUGSNAG_RESOLVED.has(status));
  const incidentKey = plain(error.errorId) ?? plain(error.error_id) ?? plain(error.id);
  if (!resolved || incidentKey === null) return [];
  const resolvedAtMs =
    timestampMs(error.updatedAt) ??
    timestampMs(error.updated_at) ??
    timestampMs(error.lastSeen) ??
    timestampMs(error.last_seen);
  if (resolvedAtMs === null) return [];
  return [{ source: BUGSNAG_SOURCE_NAME, incidentKey, noticeKey, resolvedAtMs }];
};

/**
 * Reads error events and resolution notices from a delivery whose signature the entrance has
 * already verified. Returns nothing for other plugins and for bodies it cannot read.
 */
export const readErrorWatchDelivery = (input: {
  readonly pluginName: string;
  readonly rawBody: Uint8Array;
  readonly payloadSha256: string;
  readonly receivedAtMs: number;
}): {
  readonly observations: ReadonlyArray<ErrorWatchObservation>;
  readonly resolutions: ReadonlyArray<ResolutionNotice>;
} => {
  const readers =
    input.pluginName === SENTRY_PLUGIN_NAME
      ? ([readSentry, readSentryResolution] as const)
      : input.pluginName === BUGSNAG_PLUGIN_NAME
        ? ([readBugsnag, readBugsnagResolution] as const)
        : null;
  const nothing = { observations: [], resolutions: [] };
  if (readers === null) return nothing;
  let payload: Record<string, unknown> | null;
  try {
    payload = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody)));
  } catch {
    return nothing;
  }
  if (payload === null) return nothing;
  const digestKey = `delivery:sha256:${input.payloadSha256}`;
  return {
    observations: readers[0](payload, digestKey, input.receivedAtMs),
    resolutions: readers[1](payload, `resolution:sha256:${input.payloadSha256}`),
  };
};
