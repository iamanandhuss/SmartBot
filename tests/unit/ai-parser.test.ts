import { ruleBasedParse } from '../../src/modules/ai-parser/ai-parser.service';
import { AttendanceEventType } from '../../src/types/prisma-shim';

describe('ruleBasedParse', () => {
  it.each([
    ['In 8.36(-6)', AttendanceEventType.CHECK_IN, '08:36'],
    ['Time in 9.45(-15)', AttendanceEventType.CHECK_IN, '09:45'],
    ['clock in 9:30', AttendanceEventType.CHECK_IN, '09:30'],
    ['clock in 8.45am', AttendanceEventType.CHECK_IN, '08:45'],
    ['check in 9 early', AttendanceEventType.CHECK_IN, '09:00'],
    ['out 9.00', AttendanceEventType.CHECK_OUT, '09:00'],
    ['time out 18:15', AttendanceEventType.CHECK_OUT, '18:15'],
    ['clock out 5.30 pm early', AttendanceEventType.CHECK_OUT, '17:30'],
    ['early out 17:00', AttendanceEventType.CHECK_OUT, '17:00'],
    ['@Chammandhibot time in 09:10', AttendanceEventType.CHECK_IN, '09:10'],
  ])('parses %s without a Gemini call', (text, eventType, timeText) => {
    const result = ruleBasedParse(text);
    expect(result?.eventType).toBe(eventType);
    expect(result?.timeText).toBe(timeText);
  });

  it.each([
    ['time in', AttendanceEventType.CHECK_IN],
    ['clock in', AttendanceEventType.CHECK_IN],
    ['clock in early', AttendanceEventType.CHECK_IN],
    ['time out', AttendanceEventType.CHECK_OUT],
    ['clock out', AttendanceEventType.CHECK_OUT],
    ['clock out early', AttendanceEventType.CHECK_OUT],
    ['out early', AttendanceEventType.CHECK_OUT],
  ])('parses bare "%s" as %s using message timestamp fallback', (text, eventType) => {
    const result = ruleBasedParse(text);
    expect(result?.eventType).toBe(eventType);
    expect(result?.timeText).toBeUndefined();
  });

  it('recognizes a full-day leave message', () => {
    expect(ruleBasedParse('Today off as per the scrum meeting')?.eventType)
      .toBe(AttendanceEventType.LEAVE);
  });

  it('recognizes a permission request without inventing a time', () => {
    const result = ruleBasedParse('Need permission early time out');
    expect(result?.eventType).toBe(AttendanceEventType.PERMISSION_EARLY_OUT);
    expect(result?.timeText).toBeUndefined();
  });

  it('ignores non-attendance chat sentences and rejects impossible clock times', () => {
    expect(ruleBasedParse('In 29:75')).toBeNull();
    expect(ruleBasedParse('Let us check out the new build')).toBeNull();
    expect(ruleBasedParse('Meeting starts in 10 minutes')).toBeNull();
  });
});
