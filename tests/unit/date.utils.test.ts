/**
 * Unit tests for date utilities and attendance calculation logic.
 * These tests run without a database connection.
 */

import {
  timeStringToMinutes,
  minutesToTimeString,
  combineDateAndTime,
  toDateOnly,
  diffMinutes,
  getWeekday,
  parseLooseTime,
  formatDuration,
  toISODateString,
} from '../../src/utils/date.utils';

describe('timeStringToMinutes', () => {
  it('converts "09:00" to 540', () => expect(timeStringToMinutes('09:00')).toBe(540));
  it('converts "08:30" to 510', () => expect(timeStringToMinutes('08:30')).toBe(510));
  it('converts "17:30" to 1050', () => expect(timeStringToMinutes('17:30')).toBe(1050));
  it('converts "00:00" to 0', () => expect(timeStringToMinutes('00:00')).toBe(0));
  it('converts "23:59" to 1439', () => expect(timeStringToMinutes('23:59')).toBe(1439));
  it('throws on invalid format', () => expect(() => timeStringToMinutes('9')).toThrow());
});

describe('minutesToTimeString', () => {
  it('converts 540 to "09:00"', () => expect(minutesToTimeString(540)).toBe('09:00'));
  it('converts 510 to "08:30"', () => expect(minutesToTimeString(510)).toBe('08:30'));
  it('converts 0 to "00:00"', () => expect(minutesToTimeString(0)).toBe('00:00'));
});

describe('diffMinutes', () => {
  it('returns positive when a > b', () => {
    const a = new Date('2024-01-15T09:00:00Z');
    const b = new Date('2024-01-15T08:30:00Z');
    expect(diffMinutes(a, b)).toBe(30);
  });
  it('returns negative when a < b', () => {
    const a = new Date('2024-01-15T08:00:00Z');
    const b = new Date('2024-01-15T08:30:00Z');
    expect(diffMinutes(a, b)).toBe(-30);
  });
  it('returns 0 for same time', () => {
    const t = new Date('2024-01-15T09:00:00Z');
    expect(diffMinutes(t, t)).toBe(0);
  });
});

describe('getWeekday', () => {
  it('returns MONDAY for a Monday date', () => {
    // 2024-01-15 is a Monday
    expect(getWeekday(new Date('2024-01-15T00:00:00Z'))).toBe('MONDAY');
  });
  it('returns FRIDAY for a Friday', () => {
    // 2024-01-19 is a Friday
    expect(getWeekday(new Date('2024-01-19T00:00:00Z'))).toBe('FRIDAY');
  });
  it('returns SUNDAY', () => {
    // 2024-01-21 is a Sunday
    expect(getWeekday(new Date('2024-01-21T00:00:00Z'))).toBe('SUNDAY');
  });
});

describe('parseLooseTime', () => {
  const baseDate = new Date('2024-01-15T00:00:00Z'); // UTC midnight

  it('parses "8.36" to 08:36 UTC', () => {
    const result = parseLooseTime('8.36', baseDate);
    expect(result).not.toBeNull();
    expect(result!.parsedDate.getUTCHours()).toBe(8);
    expect(result!.parsedDate.getUTCMinutes()).toBe(36);
    expect(result!.offsetMinutes).toBe(0);
  });

  it('parses "8.36(-6)" with offset -6', () => {
    const result = parseLooseTime('8.36(-6)', baseDate);
    expect(result).not.toBeNull();
    expect(result!.parsedDate.getUTCHours()).toBe(8);
    expect(result!.parsedDate.getUTCMinutes()).toBe(36);
    expect(result!.offsetMinutes).toBe(-6);
  });

  it('parses "9.45(-15)"', () => {
    const result = parseLooseTime('9.45(-15)', baseDate);
    expect(result).not.toBeNull();
    expect(result!.parsedDate.getUTCHours()).toBe(9);
    expect(result!.parsedDate.getUTCMinutes()).toBe(45);
    expect(result!.offsetMinutes).toBe(-15);
  });

  it('parses "09:30" colon format', () => {
    const result = parseLooseTime('09:30', baseDate);
    expect(result).not.toBeNull();
    expect(result!.parsedDate.getUTCHours()).toBe(9);
    expect(result!.parsedDate.getUTCMinutes()).toBe(30);
  });

  it('returns null for invalid text', () => {
    expect(parseLooseTime('hello', baseDate)).toBeNull();
    expect(parseLooseTime('99:99', baseDate)).toBeNull();
  });

  it('returns null for out-of-range hours', () => {
    expect(parseLooseTime('25.00', baseDate)).toBeNull();
  });

  it('uses the IST calendar date for Telegram timestamps near UTC midnight', () => {
    const telegramTimestamp = new Date('2024-01-15T20:00:00Z'); // 01:30 on Jan 16 in IST
    expect(toISODateString(toDateOnly(telegramTimestamp))).toBe('2024-01-16');
  });

  it('keeps explicit business-date anchors stable', () => {
    expect(toISODateString(toDateOnly(new Date('2024-01-15T00:00:00Z')))).toBe('2024-01-15');
  });
});

describe('formatDuration', () => {
  it('formats 90 minutes as "1h 30m"', () => expect(formatDuration(90)).toBe('1h 30m'));
  it('formats 60 minutes as "1h"', () => expect(formatDuration(60)).toBe('1h'));
  it('formats 45 minutes as "45m"', () => expect(formatDuration(45)).toBe('45m'));
  it('formats 0 as "0m"', () => expect(formatDuration(0)).toBe('0m'));
  it('handles negative durations', () => expect(formatDuration(-30)).toBe('-30m'));
});

describe('toISODateString', () => {
  it('formats date as YYYY-MM-DD', () => {
    expect(toISODateString(new Date('2024-01-15T10:30:00Z'))).toBe('2024-01-15');
  });
});
