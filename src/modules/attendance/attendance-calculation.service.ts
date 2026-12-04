import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { config } from '../../config/env';
// Use local shim so tests work before `prisma generate`; generated client overrides in production
import {
  AttendanceEventType,
  AttendanceStatus,
  Weekday,
} from '../../types/prisma-shim';
import {
  toDateOnly,
  combineDateAndTime,
  diffMinutes,
  timeStringToMinutes,
  getWeekday,
  toISODateString,
  toBusinessWallClockDate,
} from '../../utils/date.utils';

/**
 * Pure deterministic attendance calculation engine.
 * No AI involved — only DB data and schedule config.
 */
export class AttendanceCalculationService {
  /**
   * Recalculate the attendance_record for one employee on one date.
   * Idempotent — safe to call multiple times.
   */
  async calculateDailyRecord(employeeId: string, date: Date): Promise<void> {
    const normalizedDate = toDateOnly(date);
    const weekday = getWeekday(normalizedDate) as Weekday;

    // ── Load schedule ─────────────────────────────────────────────────────
    const schedule = await prisma.workSchedule.findUnique({
      where: { employeeId_weekday: { employeeId, weekday } },
    });

    // ── Load all events for this day ──────────────────────────────────────
    const events = await prisma.attendanceEvent.findMany({
      where: {
        employeeId,
        eventDate: normalizedDate,
        isDeleted: false,
      },
      orderBy: { eventTime: 'asc' },
    });

    // ── Load leave/permission for this day ────────────────────────────────
    const leaveRecord = await prisma.leavePermission.findFirst({
      where: { employeeId, date: normalizedDate, status: { in: ['APPROVED', 'AUTO_APPROVED'] } },
    });

    // ── Determine status and calculations ─────────────────────────────────
    let status = AttendanceStatus.PENDING;
    let firstCheckIn: Date | null = null;
    let lastCheckOut: Date | null = null;
    let workingMinutes: number | null = null;
    let scheduledMinutes: number | null = null;
    let lateMinutes = 0;
    let earlyDepartureMinutes = 0;
    let overtimeMinutes = 0;
    let hasMissingIn = false;
    let hasMissingOut = false;

    const checkIns = events.filter((e) => e.eventType === AttendanceEventType.CHECK_IN);
    const checkOuts = events.filter((e) => e.eventType === AttendanceEventType.CHECK_OUT);

    firstCheckIn = checkIns.length > 0 ? checkIns[0].eventTime : null;
    lastCheckOut = checkOuts.length > 0 ? checkOuts[checkOuts.length - 1].eventTime : null;

    // Sum completed work intervals so lunch breaks and split shifts are excluded.
    let activeCheckIn: Date | null = null;
    let completedWorkMinutes = 0;
    for (const event of events) {
      if (event.eventType === AttendanceEventType.CHECK_IN && !activeCheckIn) {
        activeCheckIn = event.eventTime;
      } else if (event.eventType === AttendanceEventType.CHECK_OUT && activeCheckIn) {
        completedWorkMinutes += Math.max(0, diffMinutes(event.eventTime, activeCheckIn));
        activeCheckIn = null;
      }
    }
    if (completedWorkMinutes > 0) workingMinutes = completedWorkMinutes;

    // A missing schedule is a configuration gap, not a weekend.
    if (!schedule) {
      status = firstCheckIn ? AttendanceStatus.PRESENT : AttendanceStatus.PENDING;
    } else if (!schedule.isWorkday) {
      if (firstCheckIn) {
        status = AttendanceStatus.PRESENT;
        scheduledMinutes = 0;
        overtimeMinutes = workingMinutes ?? 0;
      } else {
        status = AttendanceStatus.WEEKEND;
      }
    } else if (leaveRecord?.isFullDay) {
      status = AttendanceStatus.LEAVE;
    } else {
      // Scheduled times on this date
      const scheduledIn = combineDateAndTime(normalizedDate, schedule.scheduledInTime);
      let scheduledOut = combineDateAndTime(normalizedDate, schedule.scheduledOutTime);

      // Handle overnight shifts: if OUT < IN, it's next calendar day
      if (schedule.isOvernightShift) {
        scheduledOut.setUTCDate(scheduledOut.getUTCDate() + 1);
      }

      scheduledMinutes = diffMinutes(scheduledOut, scheduledIn);

      const grace = schedule.graceMinutes ?? config.attendance.lateGraceMinutes;

      // Late arrival
      if (firstCheckIn) {
        const rawLate = diffMinutes(firstCheckIn, scheduledIn);
        lateMinutes = Math.max(0, rawLate - grace);
      } else {
        hasMissingIn = this.hasScheduleTimePassed(normalizedDate, schedule.scheduledInTime);
      }

      // Early departure
      if (lastCheckOut) {
        const rawEarly = diffMinutes(scheduledOut, lastCheckOut);
        earlyDepartureMinutes = Math.max(0, rawEarly - grace);
      } else {
        hasMissingOut = this.hasScheduleTimePassed(
          normalizedDate,
          schedule.scheduledOutTime,
          schedule.isOvernightShift
        );
      }

      // Overtime: working time beyond schedule + threshold
      if (workingMinutes !== null && scheduledMinutes !== null) {
        const rawOvertime = workingMinutes - scheduledMinutes;
        overtimeMinutes = Math.max(0, rawOvertime - config.attendance.overtimeThresholdMinutes);
      }

      // Determine overall day status
      const hasLeaveEvent = events.some((e) =>
        e.eventType === AttendanceEventType.LEAVE
      );
      const hasPermission = events.some((e) =>
        [
          AttendanceEventType.PERMISSION_EARLY_OUT,
          AttendanceEventType.PERMISSION_LATE_IN,
          AttendanceEventType.PERMISSION_ABSENCE,
        ].some((eventType) => eventType === e.eventType)
      );

      if (hasLeaveEvent || leaveRecord?.isFullDay) {
        status = AttendanceStatus.LEAVE;
      } else if (hasPermission || leaveRecord) {
        status = AttendanceStatus.PERMISSION;
      } else if (firstCheckIn) {
        status = AttendanceStatus.PRESENT;
      } else {
        // No check-in, no leave — stay PENDING until end of day
        // Business rule: never mark absent because no message arrived yet
        status = AttendanceStatus.PENDING;
      }
    }

    // ── Upsert attendance record ──────────────────────────────────────────
    await prisma.attendanceRecord.upsert({
      where: { employeeId_date: { employeeId, date: normalizedDate } },
      create: {
        employeeId,
        date: normalizedDate,
        status,
        firstCheckIn,
        lastCheckOut,
        workingMinutes,
        scheduledMinutes,
        lateMinutes,
        earlyDepartureMinutes,
        overtimeMinutes,
        hasMissingIn,
        hasMissingOut,
        calculatedAt: new Date(),
      },
      update: {
        status,
        firstCheckIn,
        lastCheckOut,
        workingMinutes,
        scheduledMinutes,
        lateMinutes,
        earlyDepartureMinutes,
        overtimeMinutes,
        hasMissingIn,
        hasMissingOut,
        calculatedAt: new Date(),
      },
    });

    logger.debug(
      `Calculated record for employee ${employeeId} on ${toISODateString(normalizedDate)}: ${status}`
    );
  }

  private hasScheduleTimePassed(date: Date, time: string, overnight = false): boolean {
    const today = toDateOnly(new Date());
    if (date < today) return true;
    if (date > today || overnight) return false;
    const now = toBusinessWallClockDate(new Date());
    const currentMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    return currentMinutes >= timeStringToMinutes(time);
  }

  /** Ensure the dashboard has a row for every active employee without marking anyone absent. */
  async ensureDailyRecords(date: Date): Promise<void> {
    const normalizedDate = toDateOnly(date);
    const employees = await prisma.employee.findMany({
      where: { isActive: true },
      select: { id: true },
    });
    const records = await prisma.attendanceRecord.findMany({
      where: { date: normalizedDate, employeeId: { in: employees.map((employee) => employee.id) } },
      select: { employeeId: true, calculatedAt: true, status: true },
    });
    const [latestEvents, latestLeavePermissions] = await Promise.all([
      prisma.attendanceEvent.groupBy({
        by: ['employeeId'],
        where: { eventDate: normalizedDate },
        _max: { updatedAt: true },
      }),
      prisma.leavePermission.groupBy({
        by: ['employeeId'],
        where: { date: normalizedDate },
        _max: { updatedAt: true },
      }),
    ]);
    const recordByEmployee = new Map(records.map((record) => [record.employeeId, record]));
    const eventUpdateByEmployee = new Map(latestEvents.map((event) => [event.employeeId, event._max.updatedAt]));
    const leaveUpdateByEmployee = new Map(latestLeavePermissions.map((leave) => [leave.employeeId, leave._max.updatedAt]));
    for (const employee of employees) {
      const record = recordByEmployee.get(employee.id);
      const calculatedAt = record?.calculatedAt?.getTime() ?? 0;
      const latestRelevantUpdate = Math.max(
        eventUpdateByEmployee.get(employee.id)?.getTime() ?? 0,
        leaveUpdateByEmployee.get(employee.id)?.getTime() ?? 0
      );
      const hasEventsOrLeave = latestRelevantUpdate > 0;
      if (!record || latestRelevantUpdate >= calculatedAt || (hasEventsOrLeave && (!record.calculatedAt || record.status === AttendanceStatus.PENDING))) {
        await this.calculateDailyRecord(employee.id, normalizedDate);
      }
    }
  }

  /**
   * Recalculate existing attendance records for one employee (e.g. after updating their schedule)
   * while preserving finalized ABSENT status on past workdays.
   */
  async recalculateEmployeeRecords(employeeId: string, limit = 60): Promise<void> {
    const findMany = (prisma as any).attendanceRecord?.findMany;
    if (!findMany) return;

    const existing = await findMany({
      where: { employeeId },
      select: { date: true, status: true },
      orderBy: { date: 'desc' },
      take: limit,
    });

    const today = toDateOnly(new Date());
    for (const row of existing) {
      try {
        await this.calculateDailyRecord(employeeId, new Date(row.date));
        if (row.date < today && row.status === AttendanceStatus.ABSENT) {
          const weekday = getWeekday(row.date) as Weekday;
          const [refreshed, sched] = await Promise.all([
            prisma.attendanceRecord.findUnique({
              where: { employeeId_date: { employeeId, date: row.date } },
              select: { id: true, status: true },
            }),
            prisma.workSchedule.findUnique({
              where: { employeeId_weekday: { employeeId, weekday } },
              select: { isWorkday: true },
            }),
          ]);
          if (refreshed?.status === AttendanceStatus.PENDING && sched?.isWorkday) {
            await prisma.attendanceRecord.update({
              where: { id: refreshed.id },
              data: { status: AttendanceStatus.ABSENT, calculatedAt: new Date() },
            });
          }
        }
      } catch (err) {
        logger.error(
          `Error recalculating record for ${employeeId} on ${toISODateString(row.date)}:`,
          err
        );
      }
    }
  }

  /**
   * Recalculate all employees for a date range (e.g., end-of-day job).
   */
  async recalculateRange(startDate: Date, endDate: Date): Promise<void> {
    const employees = await prisma.employee.findMany({ where: { isActive: true } });
    const current = toDateOnly(startDate);
    const end = toDateOnly(endDate);

    while (current <= end) {
      for (const emp of employees) {
        try {
          await this.calculateDailyRecord(emp.id, new Date(current));
        } catch (err) {
          logger.error(`Error calculating record for ${emp.id} on ${toISODateString(current)}:`, err);
        }
      }
      current.setUTCDate(current.getUTCDate() + 1);
    }
  }

  /**
   * Mark absent employees after the workday ends (called by scheduled job).
   * Only marks ABSENT if: workday, no events, no leave, day has ended.
   */
  async finalizeAbsences(date: Date): Promise<void> {
    const normalizedDate = toDateOnly(date);
    const today = toDateOnly(new Date());
    if (normalizedDate > today) return;
    const employees = await prisma.employee.findMany({ where: { isActive: true } });

    for (const emp of employees) {
      const weekday = getWeekday(normalizedDate) as Weekday;
      const schedule = await prisma.workSchedule.findUnique({
        where: { employeeId_weekday: { employeeId: emp.id, weekday } },
      });
      if (!schedule?.isWorkday) continue;
      if (normalizedDate.getTime() === today.getTime()) {
        if (schedule.isOvernightShift || !this.hasScheduleTimePassed(normalizedDate, schedule.scheduledOutTime)) {
          continue;
        }
      }
      const record = await prisma.attendanceRecord.findUnique({
        where: { employeeId_date: { employeeId: emp.id, date: normalizedDate } },
      });

      if (record?.status === AttendanceStatus.PENDING) {
        // Check if there's any approved leave
        const hasLeave = await prisma.leavePermission.findFirst({
          where: { employeeId: emp.id, date: normalizedDate, status: { in: ['APPROVED', 'AUTO_APPROVED'] } },
        });

        if (!hasLeave) {
          await prisma.attendanceRecord.update({
            where: { id: record.id },
            data: { status: AttendanceStatus.ABSENT, calculatedAt: new Date() },
          });
          logger.info(`Marked ${emp.name} as ABSENT on ${toISODateString(normalizedDate)}`);
        }
      }
    }
  }
}
