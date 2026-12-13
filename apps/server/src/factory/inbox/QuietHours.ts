import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// The same shape as a notification destination's quiet hours, kept per person.
const localTime = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));
const QuietHours = Schema.Struct({
  start: localTime,
  end: localTime,
  timeZone: Schema.NonEmptyString,
});
export type QuietHours = typeof QuietHours.Type;
const isQuietHours = Schema.is(QuietHours);
const parseByActor = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/**
 * M5-1: while `nowMs` falls in the window, the time it ends; otherwise null. A window that cannot
 * be read never holds anything, so a bad setting can delay no alert.
 */
export function quietUntil(hours: QuietHours | undefined, nowMs: number): number | null {
  if (!hours || !isQuietHours(hours) || hours.start === hours.end) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: hours.timeZone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(nowMs);
  } catch {
    return null;
  }
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  const now = part("hour") * 60 + part("minute");
  const [start, end] = [minutesOf(hours.start), minutesOf(hours.end)];
  const quiet = start < end ? now >= start && now < end : now >= start || now < end;
  if (!quiet) return null;
  // A daylight-saving change inside the window moves its end by the shift; every read recomputes.
  const minuteStartMs = nowMs - part("second") * 1000 - (((nowMs % 1000) + 1000) % 1000);
  return minuteStartMs + ((end - now + 1440) % 1440) * 60_000;
}

/** Each person's quiet hours from server config, by actor id. */
export const readQuietHours = Config.String("T3CODE_FACTORY_INBOX_QUIET_HOURS_JSON").pipe(
  Effect.map((raw) => Option.getOrElse(parseByActor(raw), () => ({}))),
  Effect.orElseSucceed(() => ({})),
  Effect.map(
    (byActor) =>
      new Map(
        Object.entries(byActor).flatMap(([actor, hours]): Array<[string, QuietHours]> =>
          isQuietHours(hours) && hours.start !== hours.end ? [[actor, hours]] : [],
        ),
      ),
  ),
);
