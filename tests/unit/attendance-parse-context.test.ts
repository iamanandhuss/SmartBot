jest.mock('../../src/config/database', () => ({
  prisma: {
    workSchedule: { findMany: jest.fn() },
    attendanceEvent: { findFirst: jest.fn() },
  },
}));

import { prisma } from '../../src/config/database';
import { buildAttendanceParseContext } from '../../src/modules/attendance/attendance-parse-context';
import { AttendanceEventType } from '../../src/types/prisma-shim';

const mockDb = prisma as unknown as {
  workSchedule: { findMany: jest.Mock };
  attendanceEvent: { findFirst: jest.Mock };
};

describe('buildAttendanceParseContext', () => {
  const fridayMorning = new Date('2026-12-04T09:00:00+05:30');
  const fridayEvening = new Date('2026-12-04T18:10:00+05:30');

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns hasOpenCheckInToday=false when employee has not punched in today', async () => {
    mockDb.attendanceEvent.findFirst.mockResolvedValue(null);

    const ctx = await buildAttendanceParseContext('emp-1', fridayMorning, [
      {
        weekday: 'FRIDAY',
        isWorkday: true,
        scheduledInTime: '09:00',
        scheduledOutTime: '18:00',
        isOvernightShift: false,
      },
    ]);

    expect(ctx).toEqual({
      hasOpenCheckInToday: false,
      scheduledInTime: '09:00',
      scheduledOutTime: '18:00',
      isOvernightShift: false,
    });
  });

  it('returns hasOpenCheckInToday=true when latest today event is CHECK_IN', async () => {
    mockDb.attendanceEvent.findFirst.mockResolvedValue({
      eventType: AttendanceEventType.CHECK_IN,
    });

    const ctx = await buildAttendanceParseContext('emp-1', fridayEvening, [
      {
        weekday: 'FRIDAY',
        isWorkday: true,
        scheduledInTime: '09:00',
        scheduledOutTime: '18:00',
        isOvernightShift: false,
      },
    ]);

    expect(ctx.hasOpenCheckInToday).toBe(true);
  });

  it('carries over an open overnight CHECK_IN from yesterday', async () => {
    mockDb.attendanceEvent.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ eventType: AttendanceEventType.CHECK_IN });

    const ctx = await buildAttendanceParseContext('emp-1', fridayMorning, [
      {
        weekday: 'THURSDAY',
        isWorkday: true,
        scheduledInTime: '22:00',
        scheduledOutTime: '06:00',
        isOvernightShift: true,
      },
      {
        weekday: 'FRIDAY',
        isWorkday: true,
        scheduledInTime: '22:00',
        scheduledOutTime: '06:00',
        isOvernightShift: true,
      },
    ]);

    expect(ctx).toEqual({
      hasOpenCheckInToday: true,
      scheduledInTime: '22:00',
      scheduledOutTime: '06:00',
      isOvernightShift: true,
    });
  });
});
