/**
 * Shared display formatting for dates and clock times.
 *
 * Stored timestamps stay in UTC/ISO. These helpers only turn a stored value
 * into user-facing text, and every screen that shows a timestamp should use
 * them so dates and times look the same everywhere.
 */

const DISPLAY_LOCALE = "en-GB";
const EMPTY = "—";

/** Application display time zone. Stored timestamps remain UTC/ISO. */
export const DEFAULT_DISPLAY_TIME_ZONE = "Africa/Cairo";

export type DisplayFormatOptions = {
  /**
   * Optional IANA time zone override. Defaults to Africa/Cairo so every
   * human-readable date and time display uses the application time zone.
   */
  timeZone?: string;
};

function parseDisplayDate(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime()) ? null : date;
}

/** Stable date-only display for administration screens. */
export function formatAdminDate(
  value: string | null | undefined,
  options: DisplayFormatOptions = {},
): string {
  const date = parseDisplayDate(value);

  if (!date) {
    return EMPTY;
  }

  return new Intl.DateTimeFormat(DISPLAY_LOCALE, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: options.timeZone ?? DEFAULT_DISPLAY_TIME_ZONE,
  }).format(date);
}

/**
 * Date plus a 12-hour clock time, for example `08 Dec 2026, 2:30 PM`.
 *
 * `hour12` is explicit so the output never falls back to a 24-hour clock, and
 * the AM/PM marker is uppercased because en-GB formats it in lower case.
 */
export function formatAdminDateTime(
  value: string | null | undefined,
  options: DisplayFormatOptions = {},
): string {
  const date = parseDisplayDate(value);

  if (!date) {
    return EMPTY;
  }

  return new Intl.DateTimeFormat(DISPLAY_LOCALE, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: options.timeZone ?? DEFAULT_DISPLAY_TIME_ZONE,
  })
    .format(date)
    .replace(/\b(am|pm)\b/gi, (marker) => marker.toUpperCase());
}
