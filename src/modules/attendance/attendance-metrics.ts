import { config } from '../../config/env';
import { AttendanceStatus, Weekday } from '../../types/prisma-shim';
import { combineDateAndTime, diffMinutes, formatDuration, getWeekday } from '../../utils/date.utils';

export type InPointStatus = 'EARLY' | 'LATE' | 'ON_TIME' | null;
export type OutPointStatus = 'EARLY' | 'OVERTIME' | 'ON_TIME' | null;

export interface ScheduleWindow {
  weekday: Weekday | string;
  isWorkday: boolean;
  scheduledInTime: string;
  scheduledOutTime: string;
  isOvernightShift: boolean;
  graceMinutes: number;
}

export interface EndpointAttendanceMetrics {
  scheduledInTime: string | null;
  scheduledOutTime: string | null;
  isWorkday: boolean;
  earlyInMinutes: number;
  lateInMinutes: number;
  inStatus: InPointStatus;
  lateOutMinutes: number;
  earlyOutMinutes: number;
  outStatus: OutPointStatus;
  overallNetMinutes: number | null;
  overallLabel: string;
}

function deriveOverallLabel(opts: {
  status: string;
  firstCheckIn?: Date | null;
  lastCheckOut?: Date | null;
  workingMinutes?: number | null;
  scheduledMinutes?: number | null;
  grace: number;
  isWorkday: boolean;
}): { overallNetMinutes: number | null; overallLabel: string } {
  if (opts.status === AttendanceStatus.LEAVE) {
    return { overallNetMinutes: null, overallLabel: 'On Leave' };
  }
  if (opts.status === AttendanceStatus.HOLIDAY) {
    return { overallNetMinutes: null, overallLabel: 'Holiday' };
  }
  if (opts.status === AttendanceStatus.WEEKEND && !opts.firstCheckIn) {
    return { overallNetMinutes: null, overallLabel: 'Weekend / Off' };
  }
  if (opts.status === AttendanceStatus.ABSENT) {
    return { overallNetMinutes: null, overallLabel: 'Absent' };
  }
  if (opts.firstCheckIn && !opts.lastCheckOut) {
    return { overallNetMinutes: null, overallLabel: 'Checked In' };
  }

  if (!opts.isWorkday && opts.firstCheckIn && opts.lastCheckOut) {
    const worked = opts.workingMinutes ?? 0;
    return {
      overallNetMinutes: worked,
      overallLabel: worked > 0 ? `Off-Day Extra (+${formatDuration(worked)})` : 'Off-Day Work',
    };
  }

  if (opts.workingMinutes != null && opts.scheduledMinutes != null) {
    const net = opts.workingMinutes - opts.scheduledMinutes;
    if (net > 0) {
      return { overallNetMinutes: net, overallLabel: `Extra (+${formatDuration(net)})` };
    }
    if (net < -opts.grace) {
      return { overallNetMinutes: net, overallLabel: `Short (-${formatDuration(Math.abs(net))})` };
    }
    return { overallNetMinutes: net, overallLabel: 'Full Shift' };
  }

  if (opts.status === AttendanceStatus.PERMISSION) {
    return { overallNetMinutes: null, overallLabel: 'Permission' };
  }

  return { overallNetMinutes: null, overallLabel: 'Pending' };
}

/**
 * Compute independent Check-In variance (early/late at IN), independent Check-Out variance
 * (early/overtime at OUT), and an Overall summary for one daily attendance record.
 */
export function computeEndpointAttendanceMetrics(
  record: {
    date: Date;
    status: string;
    firstCheckIn?: Date | null;
    lastCheckOut?: Date | null;
    workingMinutes?: number | null;
    scheduledMinutes?: number | null;
    lateMinutes: number;
    earlyDepartureMinutes: number;
    overtimeMinutes?: number;
  },
  schedules: ScheduleWindow[]
): EndpointAttendanceMetrics {
  const weekday = getWeekday(record.date);
  const schedule = schedules.find((s) => s.weekday === weekday);

  if (!schedule) {
    const overall = deriveOverallLabel({
      status: record.status,
      firstCheckIn: record.firstCheckIn,
      lastCheckOut: record.lastCheckOut,
      workingMinutes: record.workingMinutes,
      scheduledMinutes: record.scheduledMinutes,
      grace: config.attendance.lateGraceMinutes,
      isWorkday: true,
    });
    const fallbackLateOut = (record.overtimeMinutes ?? 0) > 0 ? record.overtimeMinutes! : 0;
    return {
      scheduledInTime: null,
      scheduledOutTime: null,
      isWorkday: true,
      earlyInMinutes: 0,
      lateInMinutes: record.lateMinutes > 0 ? record.lateMinutes : 0,
      inStatus: record.lateMinutes > 0 ? 'LATE' : record.firstCheckIn ? 'ON_TIME' : null,
      lateOutMinutes: fallbackLateOut,
      earlyOutMinutes: record.earlyDepartureMinutes > 0 ? record.earlyDepartureMinutes : 0,
      outStatus: record.earlyDepartureMinutes > 0
        ? 'EARLY'
        : fallbackLateOut > 0
        ? 'OVERTIME'
        : record.lastCheckOut
        ? 'ON_TIME'
        : null,
      ...overall,
    };
  }

  const grace = schedule.graceMinutes ?? config.attendance.lateGraceMinutes;

  if (!schedule.isWorkday) {
    const worked = record.workingMinutes ?? 0;
    const overall = deriveOverallLabel({
      status: record.status,
      firstCheckIn: record.firstCheckIn,
      lastCheckOut: record.lastCheckOut,
      workingMinutes: record.workingMinutes,
      scheduledMinutes: 0,
      grace,
      isWorkday: false,
    });
    return {
      scheduledInTime: schedule.scheduledInTime,
      scheduledOutTime: schedule.scheduledOutTime,
      isWorkday: false,
      earlyInMinutes: 0,
      lateInMinutes: 0,
      inStatus: record.firstCheckIn ? 'ON_TIME' : null,
      lateOutMinutes: record.lastCheckOut && worked > 0 ? worked : 0,
      earlyOutMinutes: 0,
      outStatus: record.lastCheckOut && worked > 0 ? 'OVERTIME' : null,
      ...overall,
    };
  }

  const normalizedDate = new Date(Date.UTC(
    record.date.getUTCFullYear(),
    record.date.getUTCMonth(),
    record.date.getUTCDate()
  ));
  const scheduledIn = combineDateAndTime(normalizedDate, schedule.scheduledInTime);
  const scheduledOut = combineDateAndTime(normalizedDate, schedule.scheduledOutTime);
  if (schedule.isOvernightShift) {
    scheduledOut.setUTCDate(scheduledOut.getUTCDate() + 1);
  }

  // Independent Check-In variance (not derived from OUT)
  let earlyInMinutes = 0;
  let lateInMinutes = 0;
  let inStatus: InPointStatus = null;
  if (record.firstCheckIn) {
    const rawInDiff = diffMinutes(record.firstCheckIn, scheduledIn);
    if (rawInDiff < 0) {
      earlyInMinutes = Math.abs(rawInDiff);
      inStatus = 'EARLY';
    } else if (rawInDiff > grace) {
      lateInMinutes = Math.max(record.lateMinutes, rawInDiff - grace);
      inStatus = 'LATE';
    } else {
      inStatus = 'ON_TIME';
    }
  }

  // Independent Check-Out variance (not derived from IN)
  let lateOutMinutes = 0;
  let earlyOutMinutes = 0;
  let outStatus: OutPointStatus = null;
  if (record.lastCheckOut) {
    const rawOutDiff = diffMinutes(record.lastCheckOut, scheduledOut);
    if (rawOutDiff < -grace) {
      earlyOutMinutes = Math.max(record.earlyDepartureMinutes, Math.abs(rawOutDiff) - grace);
      outStatus = 'EARLY';
    } else if (rawOutDiff > 0) {
      lateOutMinutes = rawOutDiff;
      outStatus = 'OVERTIME';
    } else {
      outStatus = 'ON_TIME';
    }
  }

  const overall = deriveOverallLabel({
    status: record.status,
    firstCheckIn: record.firstCheckIn,
    lastCheckOut: record.lastCheckOut,
    workingMinutes: record.workingMinutes,
    scheduledMinutes: record.scheduledMinutes,
    grace,
    isWorkday: true,
  });

  return {
    scheduledInTime: schedule.scheduledInTime,
    scheduledOutTime: schedule.scheduledOutTime,
    isWorkday: true,
    earlyInMinutes,
    lateInMinutes,
    inStatus,
    lateOutMinutes,
    earlyOutMinutes,
    outStatus,
    ...overall,
  };
}
