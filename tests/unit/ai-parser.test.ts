jest.mock('../../src/config/env', () => ({
  config: {
    gemini: { apiKey: 'test-key', model: 'gemini-2.5-flash' },
    attendance: { lateGraceMinutes: 5, overtimeThresholdMinutes: 30, aiConfidenceThreshold: 0.75 },
    isDev: false,
    isProd: false,
    isTest: true,
  },
}));

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  AiParserService,
  ruleBasedParse,
} from '../../src/modules/ai-parser/ai-parser.service';
import { AttendanceEventType, LeaveType } from '../../src/types/prisma-shim';

const MORNING_IST = new Date('2026-12-04T09:15:00+05:30');
const EVENING_IST = new Date('2026-12-04T18:30:00+05:30');
const NIGHT_IST = new Date('2026-12-04T21:15:00+05:30');
const MID_MORNING_IST = new Date('2026-12-07T11:45:00+05:30');
const EARLY_AFTERNOON_IST = new Date('2026-12-07T13:55:00+05:30');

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
    expect(ruleBasedParse('Back in 15 mins', MORNING_IST)).toBeNull();
    expect(ruleBasedParse('It costs 8.5', MORNING_IST)).toBeNull();
    expect(ruleBasedParse('See you at 10', MORNING_IST)).toBeNull();
    expect(ruleBasedParse('No leave today', MORNING_IST)).toBeNull();
    expect(ruleBasedParse('Not taking leave today', MORNING_IST)).toBeNull();
  });

  describe('improper real-world Telegram group formats', () => {
    it.each([
      ['In 8.36(-6)', MORNING_IST, AttendanceEventType.CHECK_IN, '08:36', -6],
      ['Time in 9.45(-15)', MORNING_IST, AttendanceEventType.CHECK_IN, '09:45', -15],
      ['in 11.43(13-)', MID_MORNING_IST, AttendanceEventType.CHECK_IN, '11:43', -13],
      ['in 11.43 ( 13 - )', MID_MORNING_IST, AttendanceEventType.CHECK_IN, '11:43', -13],
      ['out 18.10(10+)', EVENING_IST, AttendanceEventType.CHECK_OUT, '18:10', 10],
      ['in 9.05[-5]', MORNING_IST, AttendanceEventType.CHECK_IN, '09:05', -5],
      ['tym in 9.15(-15)', MORNING_IST, AttendanceEventType.CHECK_IN, '09:15', -15],
      ['tim in 8:45', MORNING_IST, AttendanceEventType.CHECK_IN, '08:45', undefined],
      ['t in 9.00', MORNING_IST, AttendanceEventType.CHECK_IN, '09:00', undefined],
      ['timein 9.05', MORNING_IST, AttendanceEventType.CHECK_IN, '09:05', undefined],
      ['in:8.36(-6)', MORNING_IST, AttendanceEventType.CHECK_IN, '08:36', -6],
      ['in-8.36(-6)', MORNING_IST, AttendanceEventType.CHECK_IN, '08:36', -6],
      ['in.8.36', MORNING_IST, AttendanceEventType.CHECK_IN, '08:36', undefined],
      ['gm 8.50', MORNING_IST, AttendanceEventType.CHECK_IN, '08:50', undefined],
      ['in 836(-6)', MORNING_IST, AttendanceEventType.CHECK_IN, '08:36', -6],
      ['out 1830(+30)', EVENING_IST, AttendanceEventType.CHECK_OUT, '18:30', 30],
      ['tym out 6.30(5+)', EVENING_IST, AttendanceEventType.CHECK_OUT, '18:30', 5],
      ['9.00 in (-5)', MORNING_IST, AttendanceEventType.CHECK_IN, '09:00', -5],
      ['8.58 (+2)', MORNING_IST, AttendanceEventType.CHECK_IN, '08:58', 2],
      ['18:30 (+5)', EVENING_IST, AttendanceEventType.CHECK_OUT, '18:30', 5],
      ['8.58 (+2) reming usr vv srm', MORNING_IST, AttendanceEventType.CHECK_IN, '08:58', 2],
      ['8.58 (+2) 👍', MORNING_IST, AttendanceEventType.CHECK_IN, '08:58', 2],
    ])(
      'parses improper format "%s" accurately',
      (text, refDate, expectedType, expectedTime, expectedOffset) => {
        const result = ruleBasedParse(text, refDate);
        expect(result).not.toBeNull();
        expect(result?.isAttendanceMessage).toBe(true);
        expect(result?.eventType).toBe(expectedType);
        expect(result?.timeText).toBe(expectedTime);
        expect(result?.offsetMinutes).toBe(expectedOffset);
        expect(result?.confidence).toBeGreaterThanOrEqual(0.85);
      }
    );

    it('parses keywordless bare logs like "8.58 (+2)" using open check-in & schedule context', () => {
      const checkIn = ruleBasedParse('8.58 (+2)', MORNING_IST, {
        hasOpenCheckInToday: false,
        scheduledInTime: '09:00',
        scheduledOutTime: '18:00',
      });
      expect(checkIn).toMatchObject({
        eventType: AttendanceEventType.CHECK_IN,
        timeText: '08:58',
        offsetMinutes: 2,
      });

      const checkOut = ruleBasedParse('6.15 (+15)', EVENING_IST, {
        hasOpenCheckInToday: true,
        scheduledInTime: '09:00',
        scheduledOutTime: '18:00',
      });
      expect(checkOut).toMatchObject({
        eventType: AttendanceEventType.CHECK_OUT,
        timeText: '18:15',
        offsetMinutes: 15,
      });

      const afternoonShiftIn = ruleBasedParse('1.55 (-5)', EARLY_AFTERNOON_IST, {
        hasOpenCheckInToday: false,
        scheduledInTime: '14:00',
        scheduledOutTime: '23:00',
      });
      expect(afternoonShiftIn).toMatchObject({
        eventType: AttendanceEventType.CHECK_IN,
        timeText: '13:55',
        offsetMinutes: -5,
      });

      const overnightOut = ruleBasedParse('6.15 (+15)', MORNING_IST, {
        hasOpenCheckInToday: true,
        scheduledInTime: '22:00',
        scheduledOutTime: '06:00',
        isOvernightShift: true,
      });
      expect(overnightOut).toMatchObject({
        eventType: AttendanceEventType.CHECK_OUT,
        timeText: '06:15',
        offsetMinutes: 15,
      });
    });

    it('parses group leave announcement with shift words and abbreviated remaining users suffix', () => {
      const result = ruleBasedParse(
        'Today evening shift leave not as per scrum meeting book reming usr GHA qr mts srm pra',
        EVENING_IST
      );
      expect(result).not.toBeNull();
      expect(result?.eventType).toBe(AttendanceEventType.LEAVE);
      expect(result?.leaveType).toBe(LeaveType.OTHER);
      expect(result?.confidence).toBeGreaterThanOrEqual(0.85);
      expect(result?.permissionNote).toBe(
        'Today evening shift leave not as per scrum meeting book'
      );
    });
  });

  describe('AiParserService resilience when Gemini fails', () => {
    it('logs improper formats cleanly without calling Gemini even if Gemini API errors', async () => {
      const service = new AiParserService();
      (service as any).genAI = {};
      (service as any).model = {
        generateContent: jest.fn().mockRejectedValue(new Error('Gemini offline')),
      };

      const srmResult = await service.parseMessage('in 11.43(13-)', MID_MORNING_IST);
      expect(srmResult.eventType).toBe(AttendanceEventType.CHECK_IN);
      expect(srmResult.timeText).toBe('11:43');
      expect(srmResult.offsetMinutes).toBe(-13);
      expect(srmResult.confidence).toBeGreaterThanOrEqual(0.9);

      const bkResult = await service.parseMessage('8.58 (+2)', MORNING_IST, {
        hasOpenCheckInToday: false,
      });
      expect(bkResult.eventType).toBe(AttendanceEventType.CHECK_IN);
      expect(bkResult.timeText).toBe('08:58');
      expect(bkResult.offsetMinutes).toBe(2);
      expect(bkResult.confidence).toBeGreaterThanOrEqual(0.85);

      expect((service as any).model.generateContent).not.toHaveBeenCalled();
    });
  });
});
