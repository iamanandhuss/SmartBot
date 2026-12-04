import { ruleBasedParse } from '../../src/modules/ai-parser/ai-parser.service';
import { AttendanceEventType } from '../../src/types/prisma-shim';

const MORNING_IST = new Date('2026-12-04T09:15:00+05:30');
const EVENING_IST = new Date('2026-12-04T18:30:00+05:30');
const NIGHT_IST = new Date('2026-12-04T21:15:00+05:30');

describe('ruleBasedParse', () => {
  it.each([
    ['in 9.00', AttendanceEventType.CHECK_IN, '09:00'],
    ['In 8.36(-6)', AttendanceEventType.CHECK_IN, '08:36'],
    ['In8.33(-3)', AttendanceEventType.CHECK_IN, '08:33'],
    ['Time in 9.07,(-7)', AttendanceEventType.CHECK_IN, '09:07'],
    ['Time in 9.07 (-7(', AttendanceEventType.CHECK_IN, '09:07'],
    ['Time in 9.45(-15)', AttendanceEventType.CHECK_IN, '09:45'],
    ['clock in 9:30', AttendanceEventType.CHECK_IN, '09:30'],
    ['clock in 8.45am', AttendanceEventType.CHECK_IN, '08:45'],
    ['check in 9 early', AttendanceEventType.CHECK_IN, '09:00'],
    ['out 9.00', AttendanceEventType.CHECK_OUT, '09:00'],
    ['time out 9.00', AttendanceEventType.CHECK_OUT, '09:00'],
    ['time out 18:15', AttendanceEventType.CHECK_OUT, '18:15'],
    ['clock out 5.30 pm early', AttendanceEventType.CHECK_OUT, '17:30'],
    ['early out 17:00', AttendanceEventType.CHECK_OUT, '17:00'],
    ['@Chammandhibot time in 09:10', AttendanceEventType.CHECK_IN, '09:10'],
    ['in 9.00\nRemaining users vv srm', AttendanceEventType.CHECK_IN, '09:00'],
  ])('parses %s in AM context without a Gemini call', (text, eventType, timeText) => {
    const result = ruleBasedParse(text, MORNING_IST);
    expect(result?.eventType).toBe(eventType);
    expect(result?.timeText).toBe(timeText);
  });

  it('infers PM when reference time is PM and am/pm is omitted, while respecting explicit am/morning', () => {
    expect(ruleBasedParse('time out 9.00', NIGHT_IST)?.timeText).toBe('21:00');
    expect(ruleBasedParse('out 9.30', NIGHT_IST)?.timeText).toBe('21:30');
    expect(ruleBasedParse('Time out 11.00', NIGHT_IST)?.timeText).toBe('23:00');
    expect(ruleBasedParse('Time in 5.57', EVENING_IST)?.timeText).toBe('17:57');
    expect(
      ruleBasedParse('Time out 6.30(0) remaining user srm qr vv gha mts pra', EVENING_IST)
    ).toMatchObject({
      eventType: AttendanceEventType.CHECK_OUT,
      timeText: '18:30',
    });

    // Explicit am / morning / pm always wins over reference clock period
    expect(ruleBasedParse('in 9.00 am', EVENING_IST)?.timeText).toBe('09:00');
    expect(ruleBasedParse('time out 9.00 morning', EVENING_IST)?.timeText).toBe('09:00');
    expect(ruleBasedParse('time out 9.00 pm', MORNING_IST)?.timeText).toBe('21:00');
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
    const result = ruleBasedParse(text, MORNING_IST);
    expect(result?.eventType).toBe(eventType);
    expect(result?.timeText).toBeUndefined();
  });

  it('recognizes a full-day leave message', () => {
    expect(ruleBasedParse('Today off as per the scrum meeting', MORNING_IST)?.eventType)
      .toBe(AttendanceEventType.LEAVE);
  });

  it('recognizes a permission request without inventing a time', () => {
    const result = ruleBasedParse('Need permission early time out', MORNING_IST);
    expect(result?.eventType).toBe(AttendanceEventType.PERMISSION_EARLY_OUT);
    expect(result?.timeText).toBeUndefined();
  });

  it('ignores non-attendance chat sentences and rejects impossible clock times', () => {
    expect(ruleBasedParse('In 29:75', MORNING_IST)).toBeNull();
    expect(ruleBasedParse('Let us check out the new build', MORNING_IST)).toBeNull();
    expect(ruleBasedParse('Meeting starts in 10 minutes', MORNING_IST)).toBeNull();
  });
});
