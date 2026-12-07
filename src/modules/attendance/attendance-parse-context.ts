import { prisma } from '../../config/database';
import { AttendanceEventType } from '../../types/prisma-shim';
import { getWeekday, toDateOnly } from '../../utils/date.utils';
import { ParseContext } from '../ai-parser/ai-parser.service';

export interface ScheduleHint {
  weekday: string;
  isWorkday: boolean;
  scheduledInTime: string;
  scheduledOutTime: string;
  isOvernightShift: boolean;
}

/**
 * Determine open check-in status and weekday shift window for an employee
 * at a given message timestamp so keyword-less logs like "8.58 (+2)" can be
 * classified accurately as CHECK_IN vs CHECK_OUT.
 */
export async function buildAttendanceParseContext(
  employeeId: string,
  messageDate: Date,
  workSchedules?: ScheduleHint[]
): Promise<ParseContext> {
  const eventDate = toDateOnly(messageDate);
  const weekday = getWeekday(eventDate);

  const schedules =
    workSchedules && workSchedules.length > 0
      ? workSchedules
      : await prisma.workSchedule.findMany({
          where: { employeeId },
          select: {
            weekday: true,
            isWorkday: true,
            scheduledInTime: true,
            scheduledOutTime: true,
            isOvernightShift: true,
          },
        });

  const todaySchedule = schedules.find((s) => s.weekday === weekday);

  const latestTodayEvent = await prisma.attendanceEvent.findFirst({
    where: {
      employeeId,
      eventDate,
      isDeleted: false,
      eventType: { in: [AttendanceEventType.CHECK_IN, AttendanceEventType.CHECK_OUT] },
    },
    orderBy: [{ eventTime: 'desc' }, { createdAt: 'desc' }],
    select: { eventType: true },
  });

  let hasOpenCheckInToday = latestTodayEvent?.eventType === AttendanceEventType.CHECK_IN;

  if (!latestTodayEvent) {
    const yesterdayDate = new Date(eventDate);
    yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
    const yesterdaySchedule = schedules.find((s) => s.weekday === getWeekday(yesterdayDate));

    if (yesterdaySchedule?.isWorkday && yesterdaySchedule.isOvernightShift) {
      const latestYesterdayEvent = await prisma.attendanceEvent.findFirst({
        where: {
          employeeId,
          eventDate: yesterdayDate,
          isDeleted: false,
          eventType: { in: [AttendanceEventType.CHECK_IN, AttendanceEventType.CHECK_OUT] },
        },
        orderBy: [{ eventTime: 'desc' }, { createdAt: 'desc' }],
        select: { eventType: true },
      });
      if (latestYesterdayEvent?.eventType === AttendanceEventType.CHECK_IN) {
        hasOpenCheckInToday = true;
        return {
          hasOpenCheckInToday,
          scheduledInTime: yesterdaySchedule.scheduledInTime,
          scheduledOutTime: yesterdaySchedule.scheduledOutTime,
          isOvernightShift: yesterdaySchedule.isOvernightShift,
        };
      }
    }
  }

  return {
    hasOpenCheckInToday,
    scheduledInTime: todaySchedule?.scheduledInTime,
    scheduledOutTime: todaySchedule?.scheduledOutTime,
    isOvernightShift: todaySchedule?.isOvernightShift,
  };
}
