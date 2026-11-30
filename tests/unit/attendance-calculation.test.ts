/**
 * Unit tests for attendance calculation business rules.
 * Uses a mock prisma to avoid DB dependency.
 */

import { AttendanceCalculationService } from '../../src/modules/attendance/attendance-calculation.service';

// Use string literals to avoid @prisma/client not being generated yet
const AttendanceEventType = {
  CHECK_IN: 'CHECK_IN',
  CHECK_OUT: 'CHECK_OUT',
  LEAVE: 'LEAVE',
  PERMISSION_EARLY_OUT: 'PERMISSION_EARLY_OUT',
  PERMISSION_LATE_IN: 'PERMISSION_LATE_IN',
  PERMISSION_ABSENCE: 'PERMISSION_ABSENCE',
} as const;

const AttendanceStatus = {
  PRESENT: 'PRESENT',
  ABSENT: 'ABSENT',
  LEAVE: 'LEAVE',
  PERMISSION: 'PERMISSION',
  WEEKEND: 'WEEKEND',
  PENDING: 'PENDING',
} as const;

// ── Mock Prisma ───────────────────────────────────────────────────────────────
jest.mock('../../src/config/database', () => ({
  prisma: {
    workSchedule: { findUnique: jest.fn() },
    attendanceEvent: { findMany: jest.fn(), groupBy: jest.fn() },
    leavePermission: { findFirst: jest.fn(), groupBy: jest.fn() },
    attendanceRecord: { upsert: jest.fn(), findMany: jest.fn() },
    employee: { findMany: jest.fn() },
  },
}));

jest.mock('../../src/config/env', () => ({
  config: {
    attendance: { lateGraceMinutes: 5, overtimeThresholdMinutes: 30, aiConfidenceThreshold: 0.75 },
    isDev: false,
    isProd: false,
    isTest: true,
  },
}));

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { prisma } from '../../src/config/database';
const mockPrisma = prisma as any;

// Standard Mon–Fri 09:00–18:00 schedule
const standardSchedule = {
  scheduledInTime: '09:00',
  scheduledOutTime: '18:00',
  isWorkday: true,
  isOvernightShift: false,
  graceMinutes: 5,
};

function makeEvent(type: keyof typeof AttendanceEventType, isoTime: string) {
  return {
    id: `evt-${isoTime}`,
    eventType: type,
    eventTime: new Date(isoTime),
    isDeleted: false,
  };
}

describe('AttendanceCalculationService', () => {
  let service: AttendanceCalculationService;
  const employeeId = 'emp-001';
  const testDate = new Date('2024-01-15T00:00:00Z'); // Monday

  beforeEach(() => {
    service = new AttendanceCalculationService();
    jest.clearAllMocks();
    mockPrisma.attendanceRecord.upsert.mockResolvedValue({});
  });

  describe('Standard on-time attendance', () => {
    it('marks PRESENT with 0 late/early when in and out on time', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_IN, '2024-01-15T09:02:00Z'),  // 2 min early — within grace
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T18:03:00Z'), // 3 min late — within grace
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.status).toBe(AttendanceStatus.PRESENT);
      expect(upsertCall.create.lateMinutes).toBe(0);
      expect(upsertCall.create.earlyDepartureMinutes).toBe(0);
      expect(upsertCall.create.hasMissingIn).toBe(false);
      expect(upsertCall.create.hasMissingOut).toBe(false);
    });
  });

  describe('Late arrival', () => {
    it('calculates late minutes correctly (beyond grace period)', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_IN, '2024-01-15T09:20:00Z'), // 20 min late → 15 min after grace
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T18:00:00Z'),
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.lateMinutes).toBe(15); // 20 - 5 grace
      expect(upsertCall.create.status).toBe(AttendanceStatus.PRESENT);
    });

    it('does NOT count late if within grace period', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_IN, '2024-01-15T09:04:00Z'), // 4 min late — within 5-min grace
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T18:00:00Z'),
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.lateMinutes).toBe(0);
    });
  });

  describe('Early departure', () => {
    it('calculates early departure minutes', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_IN, '2024-01-15T09:00:00Z'),
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T17:30:00Z'), // 30 min early → 25 after grace
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.earlyDepartureMinutes).toBe(25); // 30 - 5 grace
    });
  });

  describe('Overtime', () => {
    it('calculates overtime correctly', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_IN, '2024-01-15T09:00:00Z'),
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T19:30:00Z'), // 90 min extra → 60 min overtime (threshold 30)
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.overtimeMinutes).toBe(60); // 90 extra - 30 threshold
    });

    it('does NOT count overtime below threshold', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_IN, '2024-01-15T09:00:00Z'),
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T18:20:00Z'), // 20 min extra — below 30-min threshold
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.overtimeMinutes).toBe(0);
    });
  });

  describe('Missing check-in / check-out', () => {
    it('marks hasMissingIn when no CHECK_IN event', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T18:00:00Z'),
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.hasMissingIn).toBe(true);
      expect(upsertCall.create.hasMissingOut).toBe(false);
    });

    it('marks hasMissingOut when no CHECK_OUT event', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_IN, '2024-01-15T09:00:00Z'),
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.hasMissingOut).toBe(true);
      expect(upsertCall.create.hasMissingIn).toBe(false);
    });
  });

  describe('Leave', () => {
    it('marks LEAVE status when LEAVE event exists', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue({ isFullDay: true });
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.LEAVE, '2024-01-15T09:00:00Z'),
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.status).toBe(AttendanceStatus.LEAVE);
    });
  });

  describe('Non-workdays and missing schedules', () => {
    it('marks WEEKEND when schedule says not a workday', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue({ ...standardSchedule, isWorkday: false });
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.status).toBe(AttendanceStatus.WEEKEND);
    });

    it('does not misclassify a missing schedule as a weekend', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(null); // No schedule at all
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.status).toBe(AttendanceStatus.PENDING);
    });
  });

  describe('Multiple events per day', () => {
    it('uses FIRST check-in and LAST check-out', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([
        makeEvent(AttendanceEventType.CHECK_IN,  '2024-01-15T09:00:00Z'),
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T12:00:00Z'), // lunch
        makeEvent(AttendanceEventType.CHECK_IN,  '2024-01-15T13:00:00Z'), // return
        makeEvent(AttendanceEventType.CHECK_OUT, '2024-01-15T18:00:00Z'),
      ]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.firstCheckIn).toEqual(new Date('2024-01-15T09:00:00Z'));
      expect(upsertCall.create.lastCheckOut).toEqual(new Date('2024-01-15T18:00:00Z'));
    });
  });

  describe('Business rule: never auto-absent', () => {
    it('stays PENDING (not ABSENT) when no events have arrived yet', async () => {
      mockPrisma.workSchedule.findUnique.mockResolvedValue(standardSchedule);
      mockPrisma.leavePermission.findFirst.mockResolvedValue(null);
      mockPrisma.attendanceEvent.findMany.mockResolvedValue([]);

      await service.calculateDailyRecord(employeeId, testDate);

      const upsertCall = mockPrisma.attendanceRecord.upsert.mock.calls[0][0];
      expect(upsertCall.create.status).toBe(AttendanceStatus.PENDING);
    });
  });

  describe('ensureDailyRecords freshness', () => {
    it('recalculates an existing row when Supabase has a newer attendance event', async () => {
      const calculatedAt = new Date('2024-01-15T10:00:00Z');
      mockPrisma.employee.findMany.mockResolvedValue([{ id: employeeId }]);
      mockPrisma.attendanceRecord.findMany.mockResolvedValue([{ employeeId, calculatedAt }]);
      mockPrisma.attendanceEvent.groupBy.mockResolvedValue([{
        employeeId,
        _max: { updatedAt: new Date('2024-01-15T10:05:00Z') },
      }]);
      mockPrisma.leavePermission.groupBy.mockResolvedValue([]);
      const calculate = jest.spyOn(service, 'calculateDailyRecord').mockResolvedValue();

      await service.ensureDailyRecords(testDate);

      expect(calculate).toHaveBeenCalledWith(employeeId, expect.any(Date));
    });

    it('does not rewrite a fresh daily record when no attendance data changed', async () => {
      const calculatedAt = new Date('2024-01-15T10:00:00Z');
      mockPrisma.employee.findMany.mockResolvedValue([{ id: employeeId }]);
      mockPrisma.attendanceRecord.findMany.mockResolvedValue([{ employeeId, calculatedAt }]);
      mockPrisma.attendanceEvent.groupBy.mockResolvedValue([]);
      mockPrisma.leavePermission.groupBy.mockResolvedValue([]);
      const calculate = jest.spyOn(service, 'calculateDailyRecord').mockResolvedValue();

      await service.ensureDailyRecords(testDate);

      expect(calculate).not.toHaveBeenCalled();
    });
  });
});
