jest.mock('../../src/config/database', () => ({
  prisma: {
    attendanceEvent: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    leavePermission: { findFirst: jest.fn(), create: jest.fn() },
    workSchedule: { findUnique: jest.fn() },
  },
}));
jest.mock('../../src/config/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/config/env', () => ({ config: { attendance: { lateGraceMinutes: 5, overtimeThresholdMinutes: 30 } } }));
jest.mock('../../src/modules/attendance/attendance-calculation.service', () => ({
  AttendanceCalculationService: jest.fn().mockImplementation(() => ({ calculateDailyRecord: jest.fn() })),
}));

import { prisma } from '../../src/config/database';
import { AttendanceIngestionService } from '../../src/modules/attendance/attendance-ingestion.service';
import { AttendanceEventType, Employee } from '../../src/types/prisma-shim';

const db = prisma as unknown as {
  attendanceEvent: { findFirst: jest.Mock; create: jest.Mock; update: jest.Mock };
  leavePermission: { findFirst: jest.Mock; create: jest.Mock };
  workSchedule: { findUnique: jest.Mock };
};

describe('AttendanceIngestionService', () => {
  const service = new AttendanceIngestionService();
  const employee = { id: 'employee-1', name: 'Test Employee' } as Employee;
  const messageDate = new Date('2024-01-15T03:30:00Z'); // 09:00 IST

  beforeEach(() => {
    jest.clearAllMocks();
    db.attendanceEvent.findFirst.mockResolvedValue(null);
    db.attendanceEvent.create.mockResolvedValue({ id: 'event-1' });
    db.leavePermission.findFirst.mockResolvedValue(null);
    db.leavePermission.create.mockResolvedValue({ id: 'leave-1' });
    db.workSchedule.findUnique.mockResolvedValue(null);
  });

  it.each([
    [AttendanceEventType.CHECK_IN, false],
    [AttendanceEventType.CHECK_OUT, false],
    [AttendanceEventType.LEAVE, true],
    [AttendanceEventType.PERMISSION_EARLY_OUT, true],
    [AttendanceEventType.PERMISSION_LATE_IN, true],
    [AttendanceEventType.PERMISSION_ABSENCE, true],
  ])('stores %s as an event and links applicable leave/permission data', async (eventType, createsLeave) => {
    await service.ingestFromAiResult({
      employee,
      telegramMessageId: 'telegram-message-1',
      messageDate,
      aiResult: {
        isAttendanceMessage: true,
        eventType,
        timeText: '09:00',
        confidence: 0.95,
        reasoning: 'test parse',
        rawMessage: 'attendance',
      },
    });

    expect(db.attendanceEvent.create).toHaveBeenCalledTimes(1);
    expect(db.attendanceEvent.create.mock.calls[0][0].data.eventDate.toISOString())
      .toBe('2024-01-15T00:00:00.000Z');
    expect(db.leavePermission.create).toHaveBeenCalledTimes(createsLeave ? 1 : 0);
  });

  it('updates an existing event on redelivery rather than duplicating it', async () => {
    db.attendanceEvent.findFirst.mockResolvedValue({ id: 'existing-event' });

    await service.ingestFromAiResult({
      employee,
      telegramMessageId: 'telegram-message-1',
      messageDate,
      aiResult: {
        isAttendanceMessage: true,
        eventType: AttendanceEventType.CHECK_IN,
        confidence: 0.95,
        reasoning: 'test parse',
        rawMessage: 'in',
      },
    });

    expect(db.attendanceEvent.create).not.toHaveBeenCalled();
    expect(db.attendanceEvent.update).toHaveBeenCalledTimes(1);
  });
});
