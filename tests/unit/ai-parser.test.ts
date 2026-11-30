import { ruleBasedParse } from '../../src/modules/ai-parser/ai-parser.service';
import { AttendanceEventType } from '../../src/types/prisma-shim';

describe('ruleBasedParse', () => {
  it.each([
    ['In 8.36(-6)', AttendanceEventType.CHECK_IN, '08:36'],
    ['Time in 9.45(-15)', AttendanceEventType.CHECK_IN, '09:45'],
    ['out 9.00', AttendanceEventType.CHECK_OUT, '09:00'],
  ])('parses %s without a Gemini call', (text, eventType, timeText) => {
    const result = ruleBasedParse(text);
    expect(result?.eventType).toBe(eventType);
    expect(result?.timeText).toBe(timeText);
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

  it('does not accept impossible clock times', () => {
    expect(ruleBasedParse('In 29:75')).toBeNull();
  });
});
