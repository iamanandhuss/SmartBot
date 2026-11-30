/**
 * Date and time utilities for attendance calculations.
 * All times are stored in UTC. Schedules use "HH:MM" strings in 24h format.
 */

/**
 * Parse "HH:MM" schedule string to total minutes from midnight.
 */
export function timeStringToMinutes(timeStr: string): number {
  const [h, m] = timeStr.split(':').map(Number);
  if (isNaN(h) || isNaN(m)) {
    throw new Error(`Invalid time string: "${timeStr}"`);
  }
  return h * 60 + m;
}

/**
 * Convert total minutes from midnight to "HH:MM" string.
 */
export function minutesToTimeString(minutes: number): string {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Get a Date object representing the given date at the given "HH:MM" time (UTC).
 */
export function combineDateAndTime(date: Date, timeStr: string): Date {
  const mins = timeStringToMinutes(timeStr);
  const result = new Date(date);
  result.setUTCHours(0, 0, 0, 0);
  result.setUTCMinutes(mins);
  return result;
}

/**
 * Normalize a Date to midnight UTC (date-only comparison anchor).
 */
export function toDateOnly(date: Date): Date {
  const localWallClock = new Date(date.getTime() + 330 * 60_000);
  return new Date(Date.UTC(
    localWallClock.getUTCFullYear(),
    localWallClock.getUTCMonth(),
    localWallClock.getUTCDate()
  ));
}

/** Represent an IST wall-clock timestamp in UTC date components for schedule comparisons. */
export function toBusinessWallClockDate(date: Date): Date {
  return new Date(date.getTime() + 330 * 60_000);
}

/**
 * Difference in minutes between two Date objects (a - b).
 */
export function diffMinutes(a: Date, b: Date): number {
  return Math.round((a.getTime() - b.getTime()) / 60000);
}

/**
 * Get weekday name from a Date (UTC).
 */
export function getWeekday(
  date: Date
): 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY' {
  const days = [
    'SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY',
  ] as const;
  return days[date.getUTCDay()];
}

/**
 * Parse a loose time text like "8.36", "09:45", "9.45(-15)" into a Date.
 * The base date is used for the calendar day; offsetMinutes adjusts the time.
 *
 * Returns { parsedDate, offsetMinutes } or null if unparseable.
 */
export function parseLooseTime(
  text: string,
  baseDate: Date
): { parsedDate: Date; offsetMinutes: number } | null {
  // Extract optional offset like "(-6)" or "(+5)"
  const offsetMatch = text.match(/\(([+-]?\d+)\)/);
  const offsetMinutes = offsetMatch ? parseInt(offsetMatch[1], 10) : 0;

  // Remove offset annotation from text
  const cleanedText = text.replace(/\([+-]?\d+\)/, '').trim();

  // Match patterns: "8.36", "08:36", "836", "8h36"
  const timeMatch = cleanedText.match(/^(\d{1,2})[.:h](\d{2})$/) ||
                    cleanedText.match(/^(\d{3,4})$/);
  if (!timeMatch) return null;

  let hours: number;
  let minutes: number;

  if (timeMatch[0].match(/^\d{3,4}$/)) {
    // e.g., "836" → 8:36 or "1536" → 15:36
    const raw = timeMatch[0];
    if (raw.length === 3) {
      hours = parseInt(raw[0], 10);
      minutes = parseInt(raw.slice(1), 10);
    } else {
      hours = parseInt(raw.slice(0, 2), 10);
      minutes = parseInt(raw.slice(2), 10);
    }
  } else {
    hours = parseInt(timeMatch[1], 10);
    minutes = parseInt(timeMatch[2], 10);
  }

  if (hours > 23 || minutes > 59) return null;

  const parsedDate = new Date(baseDate);
  parsedDate.setUTCHours(0, 0, 0, 0);
  parsedDate.setUTCHours(hours, minutes, 0, 0);

  return { parsedDate, offsetMinutes };
}

/**
 * Format a duration in minutes to human readable string, e.g. "2h 30m".
 */
export function formatDuration(minutes: number): string {
  if (minutes < 0) return `-${formatDuration(-minutes)}`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/**
 * Returns an array of date strings "YYYY-MM-DD" for a range (inclusive).
 */
export function getDateRange(start: Date, end: Date): Date[] {
  const dates: Date[] = [];
  const current = toDateOnly(start);
  const endDate = toDateOnly(end);
  while (current <= endDate) {
    dates.push(new Date(current));
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Format a Date to YYYY-MM-DD string (UTC).
 */
export function toISODateString(date: Date): string {
  return date.toISOString().split('T')[0];
}
