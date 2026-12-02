import { prisma } from '../../config/database';
import { ForbiddenError, NotFoundError, ValidationError } from '../../middleware/error.middleware';
import { LeaveType, ReviewStatus, Weekday } from '../../types/prisma-shim';
import { getWeekday, toDateOnly, toISODateString } from '../../utils/date.utils';
import { AttendanceCalculationService } from './attendance-calculation.service';

export interface LeaveBalanceSummary {
  year: number;
  annualLeaveQuota: number | null;
  usedDays: number;
  pastOrTodayDays: number;
  upcomingDays: number;
  remainingDays: number | null;
}

export interface CalendarEmployeeSchedule {
  weekday: Weekday | string;
  isWorkday: boolean;
  scheduledInTime: string;
  scheduledOutTime: string;
}

export interface CalendarEmployeeInput {
  id: string;
  name: string;
  employeeCode: string;
  department: string | null;
  position: string | null;
  workSchedules: CalendarEmployeeSchedule[];
}

export interface CalendarLeaveInput {
  id: string;
  employeeId: string;
  date: Date;
  type: LeaveType | string;
  description: string | null;
  isFullDay: boolean;
  isPreallocated: boolean;
  startTime: string | null;
  endTime: string | null;
  status: ReviewStatus | string;
  leaveDmSentAt: Date | null;
}

export interface CalendarRecordInput {
  employeeId: string;
  date: Date;
  status: string;
}

export interface StrengthCalendarDay {
  date: string;
  dayOfMonth: number;
  weekday: Weekday;
  totalStaff: number;
  scheduledStaff: number;
  activeStrength: number;
  strengthPercent: number | null;
  onLeaveCount: number;
  preallocatedLeaveCount: number;
  pendingLeaveCount: number;
  partialPermissionCount: number;
  presentCount: number;
  availableList: Array<{
    employeeId: string;
    name: string;
    employeeCode: string;
    department: string | null;
    position: string | null;
    scheduledInTime: string;
    scheduledOutTime: string;
  }>;
  onLeaveList: Array<{
    id: string;
    employeeId: string;
    name: string;
    employeeCode: string;
    department: string | null;
    position: string | null;
    type: string;
    description: string | null;
    isFullDay: boolean;
    isPreallocated: boolean;
    startTime: string | null;
    endTime: string | null;
    status: string;
    leaveDmSentAt: Date | null;
  }>;
  offDayList: Array<{
    employeeId: string;
    name: string;
    employeeCode: string;
    department: string | null;
  }>;
}

const MAX_BULK_DAYS = 31;
const YMD_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse YYYY-MM-DD (or ISO string prefix) to midnight UTC without local-TZ drift. */
export function parseYmdToDateOnly(input: string): Date {
  const clean = input.trim().slice(0, 10);
  const match = clean.match(YMD_REGEX);
  if (!match) {
    throw new ValidationError(`Invalid date format "${input}". Expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new ValidationError(`Invalid calendar date "${input}".`);
  }
  return dt;
}

/** Expand either an explicit list of dates or [startDate..endDate] into sorted unique UTC dates. */
export function resolveTargetLeaveDates(opts: {
  dates?: string[];
  startDate?: string;
  endDate?: string;
}): Date[] {
  const uniqueMap = new Map<string, Date>();

  if (opts.dates && opts.dates.length > 0) {
    for (const raw of opts.dates) {
      const dt = parseYmdToDateOnly(raw);
      uniqueMap.set(toISODateString(dt), dt);
    }
  } else if (opts.startDate) {
    const start = parseYmdToDateOnly(opts.startDate);
    const end = opts.endDate ? parseYmdToDateOnly(opts.endDate) : new Date(start);
    if (end < start) {
      throw new ValidationError('End date cannot be earlier than start date.');
    }
    const cursor = new Date(start);
    while (cursor <= end) {
      if (uniqueMap.size >= MAX_BULK_DAYS) {
        throw new ValidationError(`You can preallocate at most ${MAX_BULK_DAYS} days at a time.`);
      }
      const key = toISODateString(cursor);
      uniqueMap.set(key, new Date(cursor));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
  } else {
    throw new ValidationError('Provide either dates or startDate.');
  }

  if (uniqueMap.size > MAX_BULK_DAYS) {
    throw new ValidationError(`You can preallocate at most ${MAX_BULK_DAYS} days at a time.`);
  }

  return Array.from(uniqueMap.values()).sort((a, b) => a.getTime() - b.getTime());
}

/** Calculate annual preallocated leave usage & remaining balance from leave dates in a year. */
export function calculateLeaveBalance(opts: {
  year: number;
  annualLeaveQuota: number | null;
  leaveDates: Date[];
  todayDateOnly: Date;
}): LeaveBalanceSummary {
  const todayMs = opts.todayDateOnly.getTime();
  const uniqueDayKeys = new Set<string>();
  let pastOrTodayDays = 0;
  let upcomingDays = 0;

  for (const d of opts.leaveDates) {
    if (d.getUTCFullYear() !== opts.year) continue;
    const key = toISODateString(d);
    if (uniqueDayKeys.has(key)) continue;
    uniqueDayKeys.add(key);

    if (d.getTime() <= todayMs) {
      pastOrTodayDays++;
    } else {
      upcomingDays++;
    }
  }

  const usedDays = uniqueDayKeys.size;
  const remainingDays =
    opts.annualLeaveQuota !== null ? Math.max(0, opts.annualLeaveQuota - usedDays) : null;

  return {
    year: opts.year,
    annualLeaveQuota: opts.annualLeaveQuota,
    usedDays,
    pastOrTodayDays,
    upcomingDays,
    remainingDays,
  };
}

/** Format private Telegram DM sent on the morning of an employee's preallocated leave. */
export function formatPreallocatedLeaveDm(opts: {
  employeeName: string;
  employeeCode: string;
  dateStr: string;
  leaveType: string;
  description?: string | null;
  balance: LeaveBalanceSummary;
}): string {
  const readableType = opts.leaveType.replace(/_/g, ' ');
  const remainingLine =
    opts.balance.annualLeaveQuota !== null
      ? `🧮 *Remaining Preallocated Balance (${opts.balance.year}):* *${opts.balance.remainingDays}* of ${opts.balance.annualLeaveQuota} day(s) left (${opts.balance.usedDays} allocated, ${opts.balance.upcomingDays} upcoming)`
      : `🧮 *Preallocated Leaves (${opts.balance.year}):* *${opts.balance.usedDays}* day(s) scheduled (${opts.balance.upcomingDays} upcoming after today)`;

  return (
    `🏖 *Preallocated Leave Today — ${opts.dateStr}*\n\n` +
    `Hi *${opts.employeeName}* (\`${opts.employeeCode}\`),\n` +
    `You have a preallocated leave scheduled for today.\n\n` +
    `📌 *Leave Type:* ${readableType}\n` +
    (opts.description ? `📝 *Note:* ${opts.description}\n` : '') +
    `✅ *Attendance:* Marked as *Leave* automatically — no check-in needed today.\n` +
    `${remainingLine}`
  );
}

/** Build deterministic per-day team strength roster across every day of a calendar month. */
export function buildMonthlyStrengthCalendar(opts: {
  year: number;
  month: number; // 1..12
  employees: CalendarEmployeeInput[];
  leaves: CalendarLeaveInput[];
  attendanceRecords: CalendarRecordInput[];
}): {
  year: number;
  month: number;
  totalEmployees: number;
  summary: {
    avgStrengthPercent: number;
    minActiveStrength: number;
    minStrengthDate: string | null;
    peakLeaveDate: string | null;
    peakLeaveCount: number;
    totalPreallocatedLeavesInMonth: number;
  };
  days: StrengthCalendarDay[];
} {
  const daysInMonth = new Date(Date.UTC(opts.year, opts.month, 0)).getUTCDate();
  const employeeMap = new Map(opts.employees.map((e) => [e.id, e]));

  // Index schedules by employeeId + weekday for O(1) lookup per day
  const scheduleByEmp = new Map<string, Map<string, CalendarEmployeeSchedule>>();
  for (const emp of opts.employees) {
    const map = new Map<string, CalendarEmployeeSchedule>();
    for (const s of emp.workSchedules) {
      map.set(s.weekday, s);
    }
    scheduleByEmp.set(emp.id, map);
  }

  // Index leaves by YYYY-MM-DD
  const leavesByDate = new Map<string, CalendarLeaveInput[]>();
  for (const lv of opts.leaves) {
    const key = toISODateString(lv.date);
    const bucket = leavesByDate.get(key) ?? [];
    bucket.push(lv);
    leavesByDate.set(key, bucket);
  }

  // Index present counts by YYYY-MM-DD
  const presentByDate = new Map<string, number>();
  for (const rec of opts.attendanceRecords) {
    if (rec.status === 'PRESENT') {
      const key = toISODateString(rec.date);
      presentByDate.set(key, (presentByDate.get(key) ?? 0) + 1);
    }
  }

  const days: StrengthCalendarDay[] = [];
  let strengthPctSum = 0;
  let strengthPctDays = 0;
  let minActiveStrength = Number.POSITIVE_INFINITY;
  let minStrengthDate: string | null = null;
  let peakLeaveCount = 0;
  let peakLeaveDate: string | null = null;
  let totalPreallocatedLeavesInMonth = 0;

  for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
    const dateObj = new Date(Date.UTC(opts.year, opts.month - 1, dayNum));
    const dateKey = toISODateString(dateObj);
    const weekday = getWeekday(dateObj) as Weekday;
    const dayLeaves = leavesByDate.get(dateKey) ?? [];

    const approvedFullLeaveIds = new Set<string>();
    const preallocatedIds = new Set<string>();
    const pendingIds = new Set<string>();
    const partialPermissionIds = new Set<string>();

    const onLeaveList: StrengthCalendarDay['onLeaveList'] = [];

    for (const lv of dayLeaves) {
      const emp = employeeMap.get(lv.employeeId);
      if (!emp) continue;

      const isApproved = lv.status === 'APPROVED' || lv.status === 'AUTO_APPROVED';
      if (isApproved && lv.isFullDay) {
        approvedFullLeaveIds.add(emp.id);
        if (lv.isPreallocated) {
          preallocatedIds.add(emp.id);
        }
      } else if (isApproved && !lv.isFullDay) {
        partialPermissionIds.add(emp.id);
      } else if (lv.status === 'PENDING') {
        pendingIds.add(emp.id);
      }

      onLeaveList.push({
        id: lv.id,
        employeeId: emp.id,
        name: emp.name,
        employeeCode: emp.employeeCode,
        department: emp.department,
        position: emp.position,
        type: String(lv.type),
        description: lv.description,
        isFullDay: lv.isFullDay,
        isPreallocated: lv.isPreallocated,
        startTime: lv.startTime,
        endTime: lv.endTime,
        status: String(lv.status),
        leaveDmSentAt: lv.leaveDmSentAt,
      });
    }

    const availableList: StrengthCalendarDay['availableList'] = [];
    const offDayList: StrengthCalendarDay['offDayList'] = [];
    let scheduledStaff = 0;
    let scheduledOnLeaveCount = 0;

    for (const emp of opts.employees) {
      const sched = scheduleByEmp.get(emp.id)?.get(weekday);
      if (sched && !sched.isWorkday) {
        offDayList.push({
          employeeId: emp.id,
          name: emp.name,
          employeeCode: emp.employeeCode,
          department: emp.department,
        });
        continue;
      }

      scheduledStaff++;
      if (approvedFullLeaveIds.has(emp.id)) {
        scheduledOnLeaveCount++;
      } else {
        availableList.push({
          employeeId: emp.id,
          name: emp.name,
          employeeCode: emp.employeeCode,
          department: emp.department,
          position: emp.position,
          scheduledInTime: sched?.scheduledInTime ?? '09:00',
          scheduledOutTime: sched?.scheduledOutTime ?? '18:00',
        });
      }
    }

    const activeStrength = Math.max(0, scheduledStaff - scheduledOnLeaveCount);
    const strengthPercent =
      scheduledStaff > 0 ? Math.round((activeStrength / scheduledStaff) * 100) : null;

    totalPreallocatedLeavesInMonth += preallocatedIds.size;

    if (scheduledStaff > 0 && strengthPercent !== null) {
      strengthPctSum += strengthPercent;
      strengthPctDays++;
      if (activeStrength < minActiveStrength) {
        minActiveStrength = activeStrength;
        minStrengthDate = dateKey;
      }
    }

    if (approvedFullLeaveIds.size > peakLeaveCount) {
      peakLeaveCount = approvedFullLeaveIds.size;
      peakLeaveDate = dateKey;
    }

    days.push({
      date: dateKey,
      dayOfMonth: dayNum,
      weekday,
      totalStaff: opts.employees.length,
      scheduledStaff,
      activeStrength,
      strengthPercent,
      onLeaveCount: approvedFullLeaveIds.size,
      preallocatedLeaveCount: preallocatedIds.size,
      pendingLeaveCount: pendingIds.size,
      partialPermissionCount: partialPermissionIds.size,
      presentCount: presentByDate.get(dateKey) ?? 0,
      availableList,
      onLeaveList,
      offDayList,
    });
  }

  return {
    year: opts.year,
    month: opts.month,
    totalEmployees: opts.employees.length,
    summary: {
      avgStrengthPercent: strengthPctDays > 0 ? Math.round(strengthPctSum / strengthPctDays) : 100,
      minActiveStrength: minActiveStrength === Number.POSITIVE_INFINITY ? 0 : minActiveStrength,
      minStrengthDate,
      peakLeaveDate,
      peakLeaveCount,
      totalPreallocatedLeavesInMonth,
    },
    days,
  };
}

export class PreallocatedLeaveService {
  private calculator = new AttendanceCalculationService();

  async getEmployeeLeaveBalance(
    employeeId: string,
    year: number,
    now: Date = new Date()
  ): Promise<LeaveBalanceSummary> {
    const startOfYear = new Date(Date.UTC(year, 0, 1));
    const endOfYear = new Date(Date.UTC(year, 11, 31));
    const todayDateOnly = toDateOnly(now);

    const [employee, yearLeaves] = await Promise.all([
      prisma.employee.findUnique({
        where: { id: employeeId },
        select: { id: true, annualLeaveQuota: true },
      }),
      prisma.leavePermission.findMany({
        where: {
          employeeId,
          isPreallocated: true,
          status: { in: [ReviewStatus.APPROVED, ReviewStatus.AUTO_APPROVED] },
          date: { gte: startOfYear, lte: endOfYear },
        },
        select: { date: true },
      }),
    ]);

    if (!employee) throw new NotFoundError('Employee', employeeId);

    return calculateLeaveBalance({
      year,
      annualLeaveQuota: employee.annualLeaveQuota ?? null,
      leaveDates: yearLeaves.map((l) => l.date),
      todayDateOnly,
    });
  }

  async listForEmployee(employeeId: string, year: number, now: Date = new Date()) {
    const startOfYear = new Date(Date.UTC(year, 0, 1));
    const endOfYear = new Date(Date.UTC(year, 11, 31));

    const [balance, leaves] = await Promise.all([
      this.getEmployeeLeaveBalance(employeeId, year, now),
      prisma.leavePermission.findMany({
        where: {
          employeeId,
          isPreallocated: true,
          date: { gte: startOfYear, lte: endOfYear },
        },
        include: {
          employee: {
            select: {
              id: true,
              name: true,
              employeeCode: true,
              department: true,
              telegramId: true,
              annualLeaveQuota: true,
            },
          },
        },
        orderBy: { date: 'asc' },
      }),
    ]);

    return { balance, leaves };
  }

  async createPreallocatedLeaves(opts: {
    employeeId: string;
    dates?: string[];
    startDate?: string;
    endDate?: string;
    type: LeaveType;
    description?: string;
    skipNonWorkdays?: boolean;
    actorLabel: string;
    isManager: boolean;
    now?: Date;
  }) {
    const now = opts.now ?? new Date();
    const today = toDateOnly(now);
    const targetDates = resolveTargetLeaveDates({
      dates: opts.dates,
      startDate: opts.startDate,
      endDate: opts.endDate,
    });

    if (!opts.isManager && targetDates.some((d) => d.getTime() < today.getTime())) {
      throw new ValidationError('Preallocated leaves can only be set for today or future dates.');
    }

    const employee = await prisma.employee.findUnique({
      where: { id: opts.employeeId },
      include: { workSchedules: true },
    });
    if (!employee) throw new NotFoundError('Employee', opts.employeeId);

    const minDate = targetDates[0];
    const maxDate = targetDates[targetDates.length - 1];

    const existingLeaves = await prisma.leavePermission.findMany({
      where: {
        employeeId: opts.employeeId,
        date: { gte: minDate, lte: maxDate },
        status: { not: ReviewStatus.REJECTED },
      },
      select: { date: true },
    });

    const existingDateKeys = new Set(existingLeaves.map((l) => toISODateString(l.date)));
    const scheduleByWeekday = new Map(employee.workSchedules.map((s) => [s.weekday, s]));
    const skipNonWorkdays = opts.skipNonWorkdays !== false;

    const datesToCreate: Date[] = [];
    const skippedDates: Array<{ date: string; reason: string }> = [];

    for (const dt of targetDates) {
      const key = toISODateString(dt);
      const weekday = getWeekday(dt) as Weekday;
      const sched = scheduleByWeekday.get(weekday);

      if (skipNonWorkdays && sched && !sched.isWorkday) {
        skippedDates.push({ date: key, reason: 'Scheduled off-day / weekend' });
        continue;
      }

      if (existingDateKeys.has(key)) {
        skippedDates.push({ date: key, reason: 'Leave already scheduled on this date' });
        continue;
      }

      datesToCreate.push(dt);
    }

    if (datesToCreate.length === 0) {
      const reasonSummary = skippedDates.map((s) => `${s.date} (${s.reason})`).join(', ');
      throw new ValidationError(
        `No new leave dates could be added${reasonSummary ? `: ${reasonSummary}` : '.'}`
      );
    }

    // Enforce optional per-employee annual leave quota per calendar year touched
    if (employee.annualLeaveQuota !== null && employee.annualLeaveQuota !== undefined) {
      const countByYear = new Map<number, number>();
      for (const dt of datesToCreate) {
        const yr = dt.getUTCFullYear();
        countByYear.set(yr, (countByYear.get(yr) ?? 0) + 1);
      }

      for (const [yr, addingCount] of countByYear.entries()) {
        const balance = await this.getEmployeeLeaveBalance(opts.employeeId, yr, now);
        if (balance.usedDays + addingCount > employee.annualLeaveQuota) {
          throw new ValidationError(
            `Annual preallocated leave quota exceeded for ${yr}: ${balance.remainingDays} of ${employee.annualLeaveQuota} day(s) remaining, but tried to allocate ${addingCount}.`
          );
        }
      }
    }

    const noteText = opts.description?.trim() || 'Preallocated planned leave';
    const created = await prisma.$transaction(async (tx) => {
      const rows = [];
      for (const dt of datesToCreate) {
        const row = await tx.leavePermission.create({
          data: {
            employeeId: opts.employeeId,
            date: dt,
            type: opts.type,
            description: noteText,
            isFullDay: true,
            isPreallocated: true,
            status: ReviewStatus.AUTO_APPROVED,
            approvedBy: opts.actorLabel,
            approvedAt: now,
          },
          include: {
            employee: {
              select: { id: true, name: true, employeeCode: true, department: true },
            },
          },
        });
        rows.push(row);
      }
      return rows;
    });

    for (const dt of datesToCreate) {
      await this.calculator.calculateDailyRecord(opts.employeeId, dt);
    }

    const primaryYear = datesToCreate[0].getUTCFullYear();
    const balance = await this.getEmployeeLeaveBalance(opts.employeeId, primaryYear, now);
    const includesToday = datesToCreate.some((dt) => dt.getTime() === today.getTime());

    return { created, skippedDates, balance, includesToday };
  }

  async deletePreallocatedLeave(opts: {
    id: string;
    requesterEmployeeId?: string;
    isManager: boolean;
    now?: Date;
  }) {
    const leave = await prisma.leavePermission.findUnique({ where: { id: opts.id } });
    if (!leave) throw new NotFoundError('LeavePermission', opts.id);

    if (!leave.isPreallocated) {
      throw new ValidationError('Only preallocated leaves can be removed from this endpoint.');
    }

    if (!opts.isManager) {
      if (!opts.requesterEmployeeId || leave.employeeId !== opts.requesterEmployeeId) {
        throw new ForbiddenError('You can only cancel your own preallocated leaves.');
      }
      const today = toDateOnly(opts.now ?? new Date());
      if (leave.date.getTime() < today.getTime()) {
        throw new ValidationError('Past preallocated leaves cannot be cancelled by staff.');
      }
    }

    await prisma.leavePermission.delete({ where: { id: opts.id } });
    await this.calculator.calculateDailyRecord(leave.employeeId, leave.date);

    return leave;
  }

  async getMonthlyStrengthCalendar(opts: {
    year: number;
    month: number;
    department?: string;
  }) {
    const monthStart = new Date(Date.UTC(opts.year, opts.month - 1, 1));
    const monthEnd = new Date(Date.UTC(opts.year, opts.month, 0));

    const deptFilter =
      opts.department && opts.department !== 'ALL' ? opts.department : undefined;

    const [allDeptsRows, employees] = await Promise.all([
      prisma.employee.findMany({
        where: { isActive: true },
        select: { department: true },
      }),
      prisma.employee.findMany({
        where: {
          isActive: true,
          ...(deptFilter ? { department: deptFilter } : {}),
        },
        select: {
          id: true,
          name: true,
          employeeCode: true,
          department: true,
          position: true,
          workSchedules: {
            select: {
              weekday: true,
              isWorkday: true,
              scheduledInTime: true,
              scheduledOutTime: true,
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
    ]);

    const employeeIds = employees.map((e) => e.id);
    const [leaves, attendanceRecords] =
      employeeIds.length > 0
        ? await Promise.all([
            prisma.leavePermission.findMany({
              where: {
                employeeId: { in: employeeIds },
                date: { gte: monthStart, lte: monthEnd },
                status: {
                  in: [ReviewStatus.APPROVED, ReviewStatus.AUTO_APPROVED, ReviewStatus.PENDING],
                },
              },
              select: {
                id: true,
                employeeId: true,
                date: true,
                type: true,
                description: true,
                isFullDay: true,
                isPreallocated: true,
                startTime: true,
                endTime: true,
                status: true,
                leaveDmSentAt: true,
              },
              orderBy: { date: 'asc' },
            }),
            prisma.attendanceRecord.findMany({
              where: {
                employeeId: { in: employeeIds },
                date: { gte: monthStart, lte: monthEnd },
              },
              select: {
                employeeId: true,
                date: true,
                status: true,
              },
            }),
          ])
        : [[], []];

    const departments = Array.from(
      new Set(allDeptsRows.map((e) => e.department?.trim() || 'General'))
    ).sort((a, b) => a.localeCompare(b));

    const calendar = buildMonthlyStrengthCalendar({
      year: opts.year,
      month: opts.month,
      employees,
      leaves,
      attendanceRecords,
    });

    return {
      ...calendar,
      department: deptFilter ?? 'ALL',
      departments,
    };
  }
}
