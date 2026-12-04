const mockCalculateDailyRecord = jest.fn().mockResolvedValue(undefined);

jest.mock('../../src/modules/attendance/attendance-calculation.service', () => ({
  AttendanceCalculationService: jest.fn().mockImplementation(() => ({
    calculateDailyRecord: mockCalculateDailyRecord,
  })),
}));

jest.mock('../../src/config/database', () => ({
  prisma: {
    $transaction: jest.fn(),
    employee: { findUnique: jest.fn() },
    workSchedule: { findUnique: jest.fn() },
    attendanceRecord: { findUnique: jest.fn(), update: jest.fn() },
    attendanceEvent: { findUnique: jest.fn() },
  },
}));

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prisma } from '../../src/config/database';
import {
  AttendanceEditService,
  buildEventTimestamp,
  normalizeOptionalTimeInput,
  normalizeRequiredTimeInput,
} from '../../src/modules/attendance/attendance-edit.service';
import { AttendanceEventType, AttendanceStatus } from '../../src/types/prisma-shim';

const mockPrisma = prisma as any;

describe('AttendanceEditService & Helpers', () => {
  const service = new AttendanceEditService();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('time validation & timestamp construction', () => {
    it('validates HH:MM inputs and handles null/empty clearing', () => {
      expect(normalizeOptionalTimeInput('09:15', 'Check-in')).toBe('09:15');
      expect(normalizeOptionalTimeInput('', 'Check-in')).toBeNull();
      expect(normalizeOptionalTimeInput(null, 'Check-in')).toBeNull();
      expect(normalizeOptionalTimeInput(undefined, 'Check-in')).toBeUndefined();
      expect(() => normalizeRequiredTimeInput('25:99', 'Event time')).toThrow(/HH:MM/);
    });

    it('rejects check-out earlier than check-in on non-overnight shifts and shifts +1 day for overnight', () => {
      const date = new Date(Date.UTC(2026, 11, 4));
      expect(() =>
        buildEventTimestamp(date, '08:00', { isOvernightShift: false, checkInTimeStr: '09:00' })
      ).toThrow(/earlier than check-in/);

      const overnightOut = buildEventTimestamp(date, '06:00', {
        isOvernightShift: true,
        checkInTimeStr: '22:00',
      });
      expect(overnightOut.toISOString()).toBe('2026-12-05T06:00:00.000Z');
    });
  });

  describe('updateRecord', () => {
    it('updates check-in, clears check-out with audit log, recalculates, and applies status override', async () => {
      const date = new Date(Date.UTC(2026, 11, 4));
      const existingIn = {
        id: 'ev-in-1',
        employeeId: 'emp-1',
        eventType: AttendanceEventType.CHECK_IN,
        eventTime: new Date('2026-12-04T09:30:00.000Z'),
        eventDate: date,
        note: null,
      };
      const existingOut = {
        id: 'ev-out-1',
        employeeId: 'emp-1',
        eventType: AttendanceEventType.CHECK_OUT,
        eventTime: new Date('2026-12-04T18:00:00.000Z'),
        eventDate: date,
        note: null,
      };

      mockPrisma.employee.findUnique.mockResolvedValue({ id: 'emp-1', name: 'Asha', employeeCode: 'EMP001' });
      mockPrisma.workSchedule.findUnique.mockResolvedValue({ isOvernightShift: false });

      const tx = {
        attendanceEvent: {
          findMany: jest.fn().mockResolvedValue([existingIn, existingOut]),
          update: jest.fn().mockImplementation(async ({ data }) => ({ ...existingIn, ...data })),
          create: jest.fn(),
        },
        attendanceEventAudit: {
          create: jest.fn().mockResolvedValue({ id: 'aud-1' }),
        },
      };
      mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
      mockPrisma.attendanceRecord.update.mockResolvedValue({});
      mockPrisma.attendanceRecord.findUnique.mockResolvedValue({
        id: 'rec-1',
        employeeId: 'emp-1',
        date,
        status: AttendanceStatus.PERMISSION,
        note: 'Left early',
      });

      const updated = await service.updateRecord({
        employeeId: 'emp-1',
        date,
        checkInTime: '09:05',
        checkOutTime: null,
        status: AttendanceStatus.PERMISSION,
        note: 'Left early',
        changedBy: 'admin@company.com',
      });

      expect(tx.attendanceEvent.update).toHaveBeenCalledTimes(2);
      expect(tx.attendanceEventAudit.create).toHaveBeenCalledTimes(2);
      expect(mockCalculateDailyRecord).toHaveBeenCalledWith('emp-1', date);
      expect(mockPrisma.attendanceRecord.update).toHaveBeenCalledWith({
        where: { employeeId_date: { employeeId: 'emp-1', date } },
        data: expect.objectContaining({
          status: AttendanceStatus.PERMISSION,
          note: 'Left early',
        }),
      });
      expect(updated?.status).toBe(AttendanceStatus.PERMISSION);
    });
  });

  describe('deleteEvent', () => {
    it('soft-deletes an active event, writes audit entry, and recalculates daily record', async () => {
      const date = new Date(Date.UTC(2026, 11, 4));
      const existing = {
        id: 'ev-9',
        employeeId: 'emp-1',
        eventType: AttendanceEventType.CHECK_OUT,
        eventTime: new Date('2026-12-04T15:00:00.000Z'),
        eventDate: date,
        isDeleted: false,
      };

      mockPrisma.attendanceEvent.findUnique.mockResolvedValue(existing);
      const tx = {
        attendanceEvent: {
          update: jest.fn().mockResolvedValue({ ...existing, isDeleted: true }),
        },
        attendanceEventAudit: {
          create: jest.fn().mockResolvedValue({ id: 'aud-9' }),
        },
      };
      mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

      const removed = await service.deleteEvent({
        eventId: 'ev-9',
        reason: 'Wrong punch',
        changedBy: 'admin@company.com',
      });

      expect(removed.isDeleted).toBe(true);
      expect(tx.attendanceEventAudit.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            eventId: 'ev-9',
            changedBy: 'admin@company.com',
            changeNote: 'Wrong punch',
          }),
        })
      );
      expect(mockCalculateDailyRecord).toHaveBeenCalledWith('emp-1', date);
    });
  });
});
