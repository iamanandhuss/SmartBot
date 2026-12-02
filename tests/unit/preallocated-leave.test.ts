jest.mock('../../src/config/database', () => ({
  prisma: {
    employee: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
    leavePermission: {
      findMany: jest.fn(),
      update: jest.fn(),
    },
    attendanceRecord: {
      findMany: jest.fn(),
    },
  },
}));

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prisma } from '../../src/config/database';
import {
  buildMonthlyStrengthCalendar,
  calculateLeaveBalance,
  formatPreallocatedLeaveDm,
  parseYmdToDateOnly,
  resolveTargetLeaveDates,
} from '../../src/modules/attendance/preallocated-leave.service';
import { ScheduledAlertsService } from '../../src/modules/telegram/scheduled-alerts.service';
import { LeaveType, ReviewStatus, Weekday } from '../../src/types/prisma-shim';

const mockPrisma = prisma as any;

describe('Preallocated Leaves, Strength Calendar & Bot Leave DM', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('resolveTargetLeaveDates', () => {
    it('expands a date range inclusively in sorted UTC order', () => {
      const dates = resolveTargetLeaveDates({
        startDate: '2026-12-10',
        endDate: '2026-12-12',
      });
      expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual([
        '2026-12-10',
        '2026-12-11',
        '2026-12-12',
      ]);
    });

    it('deduplicates and sorts explicit multi-date selections', () => {
      const dates = resolveTargetLeaveDates({
        dates: ['2026-12-20', '2026-12-05', '2026-12-20'],
      });
      expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual([
        '2026-12-05',
        '2026-12-20',
      ]);
    });

    it('rejects reversed date ranges and invalid calendar dates', () => {
      expect(() =>
        resolveTargetLeaveDates({ startDate: '2026-12-15', endDate: '2026-12-10' })
      ).toThrow(/End date/);
      expect(() => parseYmdToDateOnly('2026-02-30')).toThrow(/Invalid calendar date/);
    });
  });

  describe('calculateLeaveBalance & formatPreallocatedLeaveDm', () => {
    it('tracks remaining quota accurately across past, today, and upcoming dates', () => {
      const balance = calculateLeaveBalance({
        year: 2026,
        annualLeaveQuota: 12,
        leaveDates: [
          new Date(Date.UTC(2026, 11, 1)),
          new Date(Date.UTC(2026, 11, 2)), // today
          new Date(Date.UTC(2026, 11, 15)),
          new Date(Date.UTC(2027, 0, 3)), // different year ignored
        ],
        todayDateOnly: new Date(Date.UTC(2026, 11, 2)),
      });

      expect(balance).toEqual({
        year: 2026,
        annualLeaveQuota: 12,
        usedDays: 3,
        pastOrTodayDays: 2,
        upcomingDays: 1,
        remainingDays: 9,
      });

      const dmText = formatPreallocatedLeaveDm({
        employeeName: 'Anandhu Ss',
        employeeCode: 'EMP001',
        dateStr: '2026-12-02',
        leaveType: LeaveType.ANNUAL_LEAVE,
        description: 'Family trip',
        balance,
      });
      expect(dmText).toContain('2026-12-02');
      expect(dmText).toContain('ANNUAL LEAVE');
      expect(dmText).toContain('9* of 12 day(s) left');
    });

    it('supports optional null quota without capping remaining days', () => {
      const balance = calculateLeaveBalance({
        year: 2026,
        annualLeaveQuota: null,
        leaveDates: [new Date(Date.UTC(2026, 11, 2)), new Date(Date.UTC(2026, 11, 10))],
        todayDateOnly: new Date(Date.UTC(2026, 11, 2)),
      });

      expect(balance.remainingDays).toBeNull();
      expect(balance.usedDays).toBe(2);
      expect(balance.upcomingDays).toBe(1);
    });
  });

  describe('buildMonthlyStrengthCalendar', () => {
    it('calculates active strength, off-days, and leave roster per calendar day', () => {
      // Dec 2026: Dec 5 is Saturday, Dec 6 is Sunday
      const monFriSchedules = [
        Weekday.MONDAY,
        Weekday.TUESDAY,
        Weekday.WEDNESDAY,
        Weekday.THURSDAY,
        Weekday.FRIDAY,
      ].map((weekday) => ({
        weekday,
        isWorkday: true,
        scheduledInTime: '09:00',
        scheduledOutTime: '18:00',
      }));
      const weekendSchedules = [Weekday.SATURDAY, Weekday.SUNDAY].map((weekday) => ({
        weekday,
        isWorkday: false,
        scheduledInTime: '09:00',
        scheduledOutTime: '18:00',
      }));

      const employees = [
        {
          id: 'emp-1',
          name: 'Alice',
          employeeCode: 'EMP001',
          department: 'Engineering',
          position: 'Dev',
          workSchedules: [...monFriSchedules, ...weekendSchedules],
        },
        {
          id: 'emp-2',
          name: 'Bob',
          employeeCode: 'EMP002',
          department: 'Engineering',
          position: 'QA',
          workSchedules: [...monFriSchedules, ...weekendSchedules],
        },
        {
          id: 'emp-3',
          name: 'Charlie',
          employeeCode: 'EMP003',
          department: 'Operations',
          position: 'Lead',
          workSchedules: [
            ...monFriSchedules,
            { weekday: Weekday.SATURDAY, isWorkday: true, scheduledInTime: '10:00', scheduledOutTime: '17:00' },
            { weekday: Weekday.SUNDAY, isWorkday: false, scheduledInTime: '10:00', scheduledOutTime: '17:00' },
          ],
        },
      ];

      const leaves = [
        {
          id: 'lv-1',
          employeeId: 'emp-1',
          date: new Date(Date.UTC(2026, 11, 4)), // Friday Dec 4
          type: LeaveType.ANNUAL_LEAVE,
          description: 'Preplanned personal leave',
          isFullDay: true,
          isPreallocated: true,
          startTime: null,
          endTime: null,
          status: ReviewStatus.AUTO_APPROVED,
          leaveDmSentAt: null,
        },
        {
          id: 'lv-2',
          employeeId: 'emp-2',
          date: new Date(Date.UTC(2026, 11, 4)), // Partial permission shouldn't reduce active strength
          type: LeaveType.OTHER,
          description: 'Dentist 2h',
          isFullDay: false,
          isPreallocated: false,
          startTime: '14:00',
          endTime: '16:00',
          status: ReviewStatus.APPROVED,
          leaveDmSentAt: null,
        },
      ];

      const calendar = buildMonthlyStrengthCalendar({
        year: 2026,
        month: 12,
        employees,
        leaves,
        attendanceRecords: [
          { employeeId: 'emp-2', date: new Date(Date.UTC(2026, 11, 4)), status: 'PRESENT' },
        ],
      });

      const dec4 = calendar.days.find((d) => d.date === '2026-12-04')!;
      expect(dec4.scheduledStaff).toBe(3);
      expect(dec4.activeStrength).toBe(2);
      expect(dec4.strengthPercent).toBe(67);
      expect(dec4.onLeaveCount).toBe(1);
      expect(dec4.preallocatedLeaveCount).toBe(1);
      expect(dec4.partialPermissionCount).toBe(1);
      expect(dec4.presentCount).toBe(1);
      expect(dec4.availableList.map((e) => e.name)).toEqual(['Bob', 'Charlie']);

      const dec5Sat = calendar.days.find((d) => d.date === '2026-12-05')!;
      expect(dec5Sat.scheduledStaff).toBe(1); // Only Charlie works Saturday
      expect(dec5Sat.offDayList).toHaveLength(2);
      expect(dec5Sat.activeStrength).toBe(1);

      const dec6Sun = calendar.days.find((d) => d.date === '2026-12-06')!;
      expect(dec6Sun.scheduledStaff).toBe(0);
      expect(dec6Sun.strengthPercent).toBeNull();
    });
  });

  describe('ScheduledAlertsService.checkPreallocatedLeaveReminders', () => {
    it('waits until 08:00 IST and then DMs only the user on preallocated leave with remaining balance', async () => {
      const sendMessage = jest.fn().mockResolvedValue({ message_id: 99 });
      const mockBot = { telegram: { sendMessage } } as any;
      const alertsService = new ScheduledAlertsService(mockBot);

      // 02:00 UTC = 07:30 IST -> too early, sends nothing
      const earlyMorning = new Date('2026-12-02T02:00:00.000Z');
      const earlySent = await alertsService.checkPreallocatedLeaveReminders(earlyMorning);
      expect(earlySent).toBe(0);
      expect(sendMessage).not.toHaveBeenCalled();

      // 03:30 UTC = 09:00 IST -> triggers DM
      const morning = new Date('2026-12-02T03:30:00.000Z');
      const leaveDate = new Date(Date.UTC(2026, 11, 2));

      mockPrisma.leavePermission.findMany
        // First call from checkPreallocatedLeaveReminders
        .mockResolvedValueOnce([
          {
            id: 'lv-pre-1',
            employeeId: 'emp-1',
            date: leaveDate,
            type: LeaveType.ANNUAL_LEAVE,
            description: 'Scheduled day off',
            isPreallocated: true,
            leaveDmSentAt: null,
            employee: {
              id: 'emp-1',
              name: 'Anandhu Ss',
              employeeCode: 'EMP001',
              telegramId: '7990298975',
            },
          },
        ])
        // Second call inside getEmployeeLeaveBalance
        .mockResolvedValueOnce([
          { date: leaveDate },
          { date: new Date(Date.UTC(2026, 11, 18)) },
        ]);

      mockPrisma.employee.findUnique.mockResolvedValue({
        id: 'emp-1',
        annualLeaveQuota: 10,
      });
      mockPrisma.leavePermission.update.mockResolvedValue({});

      const sent = await alertsService.checkPreallocatedLeaveReminders(morning);
      expect(sent).toBe(1);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(
        '7990298975',
        expect.stringContaining('Preallocated Leave Today — 2026-12-02'),
        { parse_mode: 'Markdown' }
      );
      expect(sendMessage.mock.calls[0][1]).toContain('8* of 10 day(s) left');
      expect(mockPrisma.leavePermission.update).toHaveBeenCalledWith({
        where: { id: 'lv-pre-1' },
        data: { leaveDmSentAt: expect.any(Date) },
      });
    });
  });
});
