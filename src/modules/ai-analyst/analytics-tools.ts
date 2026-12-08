import { Type, FunctionDeclaration } from '@google/genai';
import { logger } from '../../config/logger';
import { executeReadOnlyQuery, ReadOnlyDatabaseError } from '../../config/readonly-database';
import { getWeekday, toBusinessWallClockDate, toISODateString } from '../../utils/date.utils';
import {
  AnalystActor,
  describeSchemaForPrompt,
  isPrivilegedAnalystRole,
} from './analyst-schema';
import { SqlValidationError, validateAndScopeSelectSql } from './sql-validator';

export const ANALYST_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_database_schema',
    description:
      'Inspect the allowlisted Supabase PostgreSQL tables, columns, enums, relationships, and role access boundaries available for the current user.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'get_database_overview',
    description:
      'Get a complete overview of the database: employee headcount, portal users registered today/this month, today attendance snapshot (present, absent, leave, late, working now), and pending queues.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'get_registration_stats',
    description:
      'Get counts of users registered and employees joined within a period or custom date range (today, yesterday, this_week, this_month, last_month, custom).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        period: {
          type: Type.STRING,
          description:
            'Preset period: today, yesterday, this_week, last_week, this_month, last_month, last_7_days, last_30_days, or custom',
        },
        startDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD start date' },
        endDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD end date' },
      },
    },
  },
  {
    name: 'get_attendance_summary',
    description:
      'Get attendance analytics (present, absent, leave, permission, late, early out, overtime, total/avg working minutes, department breakdown) for a period or date range, with optional comparison to the previous period.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        period: {
          type: Type.STRING,
          description:
            'today, yesterday, this_week, last_week, this_month, last_month, last_7_days, last_30_days, or custom',
        },
        startDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD start date' },
        endDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD end date' },
        department: { type: Type.STRING, description: 'Optional department name filter (Admin/Manager only)' },
        compareWithPrevious: {
          type: Type.BOOLEAN,
          description: 'If true, also compute the previous equal/prior period for comparison.',
        },
      },
    },
  },
  {
    name: 'get_employee_rankings',
    description:
      'Get top or bottom employees ranked by working_hours, overtime, late_minutes, early_departures, present_days, or absent_days over a period.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        metric: {
          type: Type.STRING,
          description:
            'One of: working_hours, overtime, late_minutes, early_departures, present_days, absent_days',
        },
        period: {
          type: Type.STRING,
          description:
            'today, yesterday, this_week, last_week, this_month, last_month, last_7_days, last_30_days',
        },
        startDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD start date' },
        endDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD end date' },
        order: { type: Type.STRING, description: 'desc (highest first, default) or asc (lowest first)' },
        limit: { type: Type.INTEGER, description: 'Number of employees to return (default 10, max 25)' },
      },
      required: ['metric'],
    },
  },
  {
    name: 'get_pending_and_missing',
    description:
      'List employees who have not checked in or have missing check-out for a date, plus pending regularization requests, leave requests, and AI review items.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        date: { type: Type.STRING, description: 'Optional YYYY-MM-DD date (defaults to today IST)' },
        focus: {
          type: Type.STRING,
          description: 'all (default), missing_punches, regularizations, leaves, ai_review',
        },
      },
    },
  },
  {
    name: 'get_team_presence_and_leaves',
    description:
      'Check team presence and leave status for a date (today, yesterday, tomorrow, YYYY-MM-DD): whether all users are present, who all are present, absent, or on leave, and optionally whether a user (or all users) is present at a particular time (e.g. "10:00", "14:30", or "now"). Does NOT return colleagues worked hours or overtime.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        date: {
          type: Type.STRING,
          description: 'Optional YYYY-MM-DD date, or "today", "yesterday", "tomorrow" (defaults to today IST).',
        },
        time: {
          type: Type.STRING,
          description: 'Optional IST clock time ("10:00", "14:30", "10 AM", or "now") to verify who is present at that particular time.',
        },
        employeeQuery: {
          type: Type.STRING,
          description: 'Optional employee name, employee code, or department filter.',
        },
      },
    },
  },
  {
    name: 'get_leave_analytics',
    description:
      'Get team leave and permission enquiry data: who is on leave for a date/period, counts by leave type, preallocated vs ad-hoc leaves, and approval status breakdown (private leave reasons are masked for non-admin colleagues).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        period: { type: Type.STRING, description: 'today, tomorrow, this_month, last_month, last_30_days, this_year, custom' },
        startDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD start date' },
        endDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD end date' },
      },
    },
  },
  {
    name: 'detect_attendance_anomalies',
    description:
      'Detect unusual shifts or anomalies in attendance (late spikes, absence spikes, missing punch surges, or overtime outliers) comparing recent days against a 14-day historical baseline.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        date: { type: Type.STRING, description: 'Optional target date YYYY-MM-DD (defaults to today IST)' },
      },
    },
  },
  {
    name: 'execute_readonly_analysis',
    description:
      'Execute a custom read-only PostgreSQL SELECT query (validated for security and row-limited) when a question cannot be answered by the predefined tools.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sql: {
          type: Type.STRING,
          description:
            'Single PostgreSQL SELECT or WITH...SELECT query referencing only allowlisted table names without schema prefixes, comments, or semicolons.',
        },
        limit: {
          type: Type.INTEGER,
          description: 'Maximum rows to return (default 50, max 100).',
        },
      },
      required: ['sql'],
    },
  },
];

interface ResolvedDateWindow {
  label: string;
  startYmd: string;
  endYmd: string;
  prevLabel: string;
  prevStartYmd: string;
  prevEndYmd: string;
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return toISODateString(dt);
}

export function resolveDateWindow(
  period?: string,
  startDate?: string,
  endDate?: string,
  now: Date = new Date()
): ResolvedDateWindow {
  const wallNow = toBusinessWallClockDate(now);
  const todayYmd = toISODateString(wallNow);
  const [y, m, d] = todayYmd.split('-').map(Number);

  const isYmd = (v?: string): v is string => Boolean(v && /^\d{4}-\d{2}-\d{2}$/.test(v));
  if (isYmd(startDate) || isYmd(endDate)) {
    const start = isYmd(startDate) ? startDate : endDate!;
    const end = isYmd(endDate) ? endDate : todayYmd;
    const safeStart = start <= end ? start : end;
    const safeEnd = start <= end ? end : start;
    const spanDays =
      Math.round(
        (Date.parse(`${safeEnd}T00:00:00Z`) - Date.parse(`${safeStart}T00:00:00Z`)) / 86_400_000
      ) + 1;
    const prevEnd = addDaysYmd(safeStart, -1);
    const prevStart = addDaysYmd(prevEnd, -(spanDays - 1));
    return {
      label: `${safeStart} to ${safeEnd}`,
      startYmd: safeStart,
      endYmd: safeEnd,
      prevLabel: `${prevStart} to ${prevEnd}`,
      prevStartYmd: prevStart,
      prevEndYmd: prevEnd,
    };
  }

  const p = (period || 'today').toLowerCase().trim();
  if (p === 'tomorrow') {
    const tmr = addDaysYmd(todayYmd, 1);
    return {
      label: 'tomorrow',
      startYmd: tmr,
      endYmd: tmr,
      prevLabel: 'today',
      prevStartYmd: todayYmd,
      prevEndYmd: todayYmd,
    };
  }
  if (p === 'yesterday') {
    const yest = addDaysYmd(todayYmd, -1);
    const dayBefore = addDaysYmd(todayYmd, -2);
    return {
      label: 'yesterday',
      startYmd: yest,
      endYmd: yest,
      prevLabel: 'day before yesterday',
      prevStartYmd: dayBefore,
      prevEndYmd: dayBefore,
    };
  }

  if (p === 'this_week') {
    const utcDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
    const mondayOffset = utcDay === 0 ? -6 : 1 - utcDay;
    const start = addDaysYmd(todayYmd, mondayOffset);
    const prevStart = addDaysYmd(start, -7);
    const prevEnd = addDaysYmd(todayYmd, -7);
    return {
      label: 'this_week',
      startYmd: start,
      endYmd: todayYmd,
      prevLabel: 'same days last week',
      prevStartYmd: prevStart,
      prevEndYmd: prevEnd,
    };
  }

  if (p === 'last_week') {
    const utcDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const mondayOffset = utcDay === 0 ? -6 : 1 - utcDay;
    const thisMon = addDaysYmd(todayYmd, mondayOffset);
    const start = addDaysYmd(thisMon, -7);
    const end = addDaysYmd(thisMon, -1);
    return {
      label: 'last_week',
      startYmd: start,
      endYmd: end,
      prevLabel: 'week prior to last week',
      prevStartYmd: addDaysYmd(start, -7),
      prevEndYmd: addDaysYmd(end, -7),
    };
  }

  if (p === 'this_month') {
    const start = toISODateString(new Date(Date.UTC(y, m - 1, 1)));
    const prevMonthStartDt = new Date(Date.UTC(y, m - 2, 1));
    const prevMonthEndDt = new Date(Date.UTC(y, m - 1, 0));
    return {
      label: 'this_month',
      startYmd: start,
      endYmd: todayYmd,
      prevLabel: 'last_month (full month)',
      prevStartYmd: toISODateString(prevMonthStartDt),
      prevEndYmd: toISODateString(prevMonthEndDt),
    };
  }

  if (p === 'last_month') {
    const start = toISODateString(new Date(Date.UTC(y, m - 2, 1)));
    const end = toISODateString(new Date(Date.UTC(y, m - 1, 0)));
    const prevStart = toISODateString(new Date(Date.UTC(y, m - 3, 1)));
    const prevEnd = toISODateString(new Date(Date.UTC(y, m - 2, 0)));
    return {
      label: 'last_month',
      startYmd: start,
      endYmd: end,
      prevLabel: 'two_months_ago',
      prevStartYmd: prevStart,
      prevEndYmd: prevEnd,
    };
  }

  if (p === 'last_7_days') {
    const start = addDaysYmd(todayYmd, -6);
    return {
      label: 'last_7_days',
      startYmd: start,
      endYmd: todayYmd,
      prevLabel: 'prior_7_days',
      prevStartYmd: addDaysYmd(start, -7),
      prevEndYmd: addDaysYmd(start, -1),
    };
  }

  if (p === 'last_30_days') {
    const start = addDaysYmd(todayYmd, -29);
    return {
      label: 'last_30_days',
      startYmd: start,
      endYmd: todayYmd,
      prevLabel: 'prior_30_days',
      prevStartYmd: addDaysYmd(start, -30),
      prevEndYmd: addDaysYmd(start, -1),
    };
  }

  if (p === 'this_year') {
    const start = `${y}-01-01`;
    return {
      label: 'this_year',
      startYmd: start,
      endYmd: todayYmd,
      prevLabel: 'last_year',
      prevStartYmd: `${y - 1}-01-01`,
      prevEndYmd: `${y - 1}-12-31`,
    };
  }

  // Default: today
  const yesterday = addDaysYmd(todayYmd, -1);
  return {
    label: 'today',
    startYmd: todayYmd,
    endYmd: todayYmd,
    prevLabel: 'yesterday',
    prevStartYmd: yesterday,
    prevEndYmd: yesterday,
  };
}

/** Convert an IST calendar YYYY-MM-DD boundary to UTC timestamptz ISO string */
function istBoundaryToUtcRange(startYmd: string, endYmd: string): { startUtc: string; endExclusiveUtc: string } {
  const startUtc = new Date(`${startYmd}T00:00:00+05:30`).toISOString();
  const nextYmd = addDaysYmd(endYmd, 1);
  const endExclusiveUtc = new Date(`${nextYmd}T00:00:00+05:30`).toISOString();
  return { startUtc, endExclusiveUtc };
}

async function fetchAttendanceSummaryBlock(
  actor: AnalystActor,
  startYmd: string,
  endYmd: string,
  department?: string
) {
  const isPrivileged = isPrivilegedAnalystRole(actor.role);
  const params: unknown[] = [`${startYmd}T00:00:00.000Z`, `${endYmd}T23:59:59.999Z`];
  const filters: string[] = ['ar.date >= $1::timestamp', 'ar.date <= $2::timestamp', 'e.is_active = true'];

  if (!isPrivileged) {
    params.push(actor.employeeId);
    filters.push(`ar.employee_id = $${params.length}`);
  } else if (department) {
    params.push(department);
    filters.push(`LOWER(COALESCE(e.department, '')) = LOWER($${params.length})`);
  }

  const whereSql = filters.join(' AND ');

  const summaryRes = await executeReadOnlyQuery<Record<string, unknown>>(
    `SELECT
       COUNT(*)::int AS total_records,
       COUNT(*) FILTER (WHERE ar.status = 'PRESENT')::int AS present_days,
       COUNT(*) FILTER (WHERE ar.status = 'ABSENT')::int AS absent_days,
       COUNT(*) FILTER (WHERE ar.status = 'LEAVE')::int AS leave_days,
       COUNT(*) FILTER (WHERE ar.status = 'PERMISSION')::int AS permission_days,
       COUNT(*) FILTER (WHERE ar.status = 'PENDING')::int AS pending_days,
       COUNT(*) FILTER (WHERE ar.late_minutes > 0)::int AS late_count,
       COALESCE(SUM(ar.late_minutes), 0)::int AS total_late_minutes,
       COUNT(*) FILTER (WHERE ar.early_departure_minutes > 0)::int AS early_out_count,
       COALESCE(SUM(ar.early_departure_minutes), 0)::int AS total_early_minutes,
       COUNT(*) FILTER (WHERE ar.overtime_minutes > 0)::int AS overtime_count,
       COALESCE(SUM(ar.overtime_minutes), 0)::int AS total_overtime_minutes,
       COALESCE(SUM(ar.working_minutes), 0)::int AS total_working_minutes,
       ROUND(AVG(ar.working_minutes) FILTER (WHERE ar.working_minutes IS NOT NULL), 1)::float8 AS avg_working_minutes,
       COUNT(*) FILTER (WHERE ar.has_missing_in)::int AS missing_in_count,
       COUNT(*) FILTER (WHERE ar.has_missing_out)::int AS missing_out_count,
       COUNT(*) FILTER (WHERE ar.first_check_in IS NOT NULL AND ar.last_check_out IS NULL)::int AS active_open_sessions
     FROM public.attendance_records ar
     JOIN public.employees e ON e.id = ar.employee_id
     WHERE ${whereSql}`,
    params
  );

  let byDepartment: Record<string, unknown>[] = [];
  if (isPrivileged && !department) {
    const deptRes = await executeReadOnlyQuery<Record<string, unknown>>(
      `SELECT
         COALESCE(e.department, 'Unassigned') AS department,
         COUNT(*) FILTER (WHERE ar.status = 'PRESENT')::int AS present_days,
         COUNT(*) FILTER (WHERE ar.status = 'ABSENT')::int AS absent_days,
         COUNT(*) FILTER (WHERE ar.status = 'LEAVE')::int AS leave_days,
         COUNT(*) FILTER (WHERE ar.late_minutes > 0)::int AS late_count,
         COALESCE(SUM(ar.overtime_minutes), 0)::int AS overtime_minutes,
         COALESCE(SUM(ar.working_minutes), 0)::int AS working_minutes
       FROM public.attendance_records ar
       JOIN public.employees e ON e.id = ar.employee_id
       WHERE ${whereSql}
       GROUP BY COALESCE(e.department, 'Unassigned')
       ORDER BY present_days DESC`,
      params
    );
    byDepartment = deptRes.rows;
  }

  return {
    range: `${startYmd} to ${endYmd}`,
    summary: summaryRes.rows[0] ?? {},
    ...(isPrivileged && !department ? { byDepartment } : {}),
  };
}

function resolveSingleTargetDateYmd(dateArg?: unknown, now: Date = new Date()): string {
  const wallNow = toBusinessWallClockDate(now);
  const todayYmd = toISODateString(wallNow);
  if (typeof dateArg !== 'string' || !dateArg.trim()) return todayYmd;

  const trimmed = dateArg.trim().toLowerCase();
  if (trimmed === 'today') return todayYmd;
  if (trimmed === 'yesterday') return addDaysYmd(todayYmd, -1);
  if (trimmed === 'tomorrow') return addDaysYmd(todayYmd, 1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  return todayYmd;
}

function parseTargetClockTimeHhMm(timeArg: unknown, now: Date = new Date()): string | null {
  if (typeof timeArg !== 'string' || !timeArg.trim()) return null;
  const trimmed = timeArg.trim().toLowerCase();
  if (trimmed === 'now' || trimmed === 'current') {
    const wallNow = toBusinessWallClockDate(now);
    return `${String(wallNow.getUTCHours()).padStart(2, '0')}:${String(
      wallNow.getUTCMinutes()
    ).padStart(2, '0')}`;
  }

  const m = trimmed.match(/^(\d{1,2})(?:[.:](\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let hours = parseInt(m[1], 10);
  const mins = m[2] ? parseInt(m[2], 10) : 0;
  const mer = m[3]?.toLowerCase();
  if (Number.isNaN(hours) || Number.isNaN(mins) || mins < 0 || mins > 59) return null;

  if (mer) {
    if (hours < 1 || hours > 12) return null;
    if (mer === 'pm' && hours < 12) hours += 12;
    if (mer === 'am' && hours === 12) hours = 0;
  } else if (hours < 0 || hours > 23) {
    return null;
  }

  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

function evaluateEmployeePresenceAtTime(opts: {
  targetDateYmd: string;
  targetHhMm: string;
  todayYmd: string;
  nowIstMs: number;
  dayStatus: string;
  firstCheckIn: unknown;
  lastCheckOut: unknown;
  leave?: {
    status: string;
    is_full_day: boolean;
    start_time?: string | null;
    end_time?: string | null;
  } | null;
}): { isPresent: boolean | null; reason: string } {
  if (
    opts.dayStatus === 'LEAVE' ||
    (opts.leave &&
      opts.leave.is_full_day &&
      (opts.leave.status === 'APPROVED' || opts.leave.status === 'AUTO_APPROVED'))
  ) {
    return { isPresent: false, reason: 'On leave' };
  }

  if (opts.dayStatus === 'ABSENT') {
    return { isPresent: false, reason: 'Absent' };
  }

  if ((opts.dayStatus === 'WEEKEND' || opts.dayStatus === 'HOLIDAY') && !opts.firstCheckIn) {
    return { isPresent: false, reason: opts.dayStatus === 'WEEKEND' ? 'Weekend / off-day' : 'Holiday' };
  }

  if (
    opts.leave &&
    !opts.leave.is_full_day &&
    opts.leave.start_time &&
    opts.leave.end_time &&
    (opts.leave.status === 'APPROVED' || opts.leave.status === 'AUTO_APPROVED') &&
    opts.targetHhMm >= opts.leave.start_time &&
    opts.targetHhMm <= opts.leave.end_time
  ) {
    return { isPresent: false, reason: 'On partial-day permission' };
  }

  if (!opts.firstCheckIn) {
    return {
      isPresent: opts.targetDateYmd > opts.todayYmd ? null : false,
      reason: opts.targetDateYmd > opts.todayYmd ? 'Future date (no punches yet)' : 'Not checked in',
    };
  }

  const targetMs = Date.parse(`${opts.targetDateYmd}T${opts.targetHhMm}:00.000Z`);
  const inMs = new Date(opts.firstCheckIn as string | Date).getTime();
  if (Number.isNaN(inMs) || Number.isNaN(targetMs)) {
    return { isPresent: null, reason: 'Unable to determine check-in time' };
  }

  if (targetMs < inMs) {
    return { isPresent: false, reason: `Not checked in at ${opts.targetHhMm}` };
  }

  if (opts.lastCheckOut) {
    const outMs = new Date(opts.lastCheckOut as string | Date).getTime();
    if (!Number.isNaN(outMs) && targetMs > outMs) {
      return { isPresent: false, reason: `Checked out before ${opts.targetHhMm}` };
    }
    return { isPresent: true, reason: `Present at ${opts.targetHhMm}` };
  }

  if (opts.targetDateYmd === opts.todayYmd) {
    if (targetMs <= opts.nowIstMs + 5 * 60_000) {
      return { isPresent: true, reason: `Present at ${opts.targetHhMm} (checked in)` };
    }
    return { isPresent: null, reason: `${opts.targetHhMm} has not arrived yet today` };
  }

  return { isPresent: null, reason: 'Checked in earlier, check-out missing' };
}

export async function executeAnalystTool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  actor: AnalystActor
): Promise<Record<string, unknown>> {
  const started = Date.now();
  const isPrivileged = isPrivilegedAnalystRole(actor.role);

  try {
    let payload: Record<string, unknown>;

    switch (toolName) {
      case 'get_database_schema': {
        payload = {
          role: actor.role,
          schemaDescription: describeSchemaForPrompt(actor),
        };
        break;
      }

      case 'get_database_overview': {
        const todayWin = resolveDateWindow('today');
        const monthWin = resolveDateWindow('this_month');
        const todayRange = istBoundaryToUtcRange(todayWin.startYmd, todayWin.endYmd);
        const monthRange = istBoundaryToUtcRange(monthWin.startYmd, monthWin.endYmd);

        if (!isPrivileged) {
          const [empRes, recToday, recMonth, pendingLeaves, teamPresenceRes] = await Promise.all([
            executeReadOnlyQuery(
              `SELECT name, employee_code, department, position, annual_leave_quota, is_active, joined_at
               FROM public.employees WHERE id = $1`,
              [actor.employeeId]
            ),
            executeReadOnlyQuery(
              `SELECT status, first_check_in, last_check_out, working_minutes, late_minutes, overtime_minutes
               FROM public.attendance_records WHERE employee_id = $1 AND date = $2::timestamp`,
              [actor.employeeId, `${todayWin.startYmd}T00:00:00.000Z`]
            ),
            fetchAttendanceSummaryBlock(actor, monthWin.startYmd, monthWin.endYmd),
            executeReadOnlyQuery(
              `SELECT COUNT(*)::int AS count FROM public.leave_permissions WHERE employee_id = $1 AND status = 'PENDING'`,
              [actor.employeeId]
            ),
            executeReadOnlyQuery<Record<string, unknown>>(
              `SELECT
                 COUNT(*)::int AS total_active_employees,
                 COUNT(*) FILTER (WHERE ar.status = 'PRESENT')::int AS present_count,
                 COUNT(*) FILTER (WHERE ar.status = 'LEAVE')::int AS on_leave_count,
                 COUNT(*) FILTER (WHERE ar.status = 'ABSENT')::int AS absent_count,
                 COUNT(*) FILTER (WHERE ar.status = 'PENDING' OR ar.id IS NULL)::int AS pending_count
               FROM public.employees e
               LEFT JOIN public.attendance_records ar ON ar.employee_id = e.id AND ar.date = $1::timestamp
               WHERE e.is_active = true`,
              [`${todayWin.startYmd}T00:00:00.000Z`]
            ),
          ]);

          const teamRow = (teamPresenceRes.rows[0] ?? {}) as any;
          payload = {
            scope: 'SELF_METRICS_PLUS_TEAM_PRESENCE',
            todayDateIst: todayWin.startYmd,
            profile: empRes.rows[0] ?? null,
            todayAttendance: recToday.rows[0] ?? null,
            thisMonthSummary: recMonth.summary,
            myPendingLeaveRequests: (pendingLeaves.rows[0] as any)?.count ?? 0,
            teamTodayPresenceSummary: {
              totalActiveEmployees: teamRow.total_active_employees ?? 0,
              presentCount: teamRow.present_count ?? 0,
              onLeaveCount: teamRow.on_leave_count ?? 0,
              absentCount: teamRow.absent_count ?? 0,
              pendingCount: teamRow.pending_count ?? 0,
              allEmployeesPresent:
                (teamRow.total_active_employees ?? 0) > 0 &&
                teamRow.present_count === teamRow.total_active_employees,
            },
          };
          break;
        }

        const [countsRes, userRegRes, todayAtt, queueRes] = await Promise.all([
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               (SELECT COUNT(*)::int FROM public.employees WHERE is_active = true) AS active_employees,
               (SELECT COUNT(*)::int FROM public.employees WHERE is_active = false) AS inactive_employees,
               (SELECT COUNT(*)::int FROM public.users WHERE is_active = true) AS active_portal_users,
               (SELECT COUNT(*)::int FROM public.attendance_records) AS total_attendance_records,
               (SELECT COUNT(*)::int FROM public.attendance_events WHERE is_deleted = false) AS total_attendance_events,
               (SELECT COUNT(*)::int FROM public.telegram_messages) AS total_telegram_messages`
          ),
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               COUNT(*) FILTER (WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz)::int AS users_registered_today,
               COUNT(*) FILTER (WHERE created_at >= $3::timestamptz AND created_at < $4::timestamptz)::int AS users_registered_this_month
             FROM public.users`,
            [todayRange.startUtc, todayRange.endExclusiveUtc, monthRange.startUtc, monthRange.endExclusiveUtc]
          ),
          fetchAttendanceSummaryBlock(actor, todayWin.startYmd, todayWin.endYmd),
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               (SELECT COUNT(*)::int FROM public.regularization_requests WHERE status = 'PENDING') AS pending_regularizations,
               (SELECT COUNT(*)::int FROM public.leave_permissions WHERE status = 'PENDING') AS pending_leaves,
               (SELECT COUNT(*)::int FROM public.ai_review_queue WHERE status = 'PENDING') AS pending_ai_review_items`
          ),
        ]);

        payload = {
          scope: 'ORGANIZATION',
          todayDateIst: todayWin.startYmd,
          counts: countsRes.rows[0] ?? {},
          registrations: userRegRes.rows[0] ?? {},
          todayAttendance: todayAtt.summary,
          todayByDepartment: todayAtt.byDepartment ?? [],
          pendingQueues: queueRes.rows[0] ?? {},
        };
        break;
      }

      case 'get_registration_stats': {
        const win = resolveDateWindow(
          rawArgs.period as string | undefined,
          rawArgs.startDate as string | undefined,
          rawArgs.endDate as string | undefined
        );
        const utc = istBoundaryToUtcRange(win.startYmd, win.endYmd);
        const prevUtc = istBoundaryToUtcRange(win.prevStartYmd, win.prevEndYmd);

        if (!isPrivileged) {
          const selfRes = await executeReadOnlyQuery(
            `SELECT name, employee_code, joined_at, created_at FROM public.employees WHERE id = $1`,
            [actor.employeeId]
          );
          payload = {
            scope: 'SELF_ONLY',
            note: 'Non-admin accounts can only view their own join date; organization-wide user counts require Admin/Manager role.',
            employee: selfRes.rows[0] ?? null,
          };
          break;
        }

        const [currRes, prevRes] = await Promise.all([
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               (SELECT COUNT(*)::int FROM public.users WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz) AS portal_users_registered,
               (SELECT COUNT(*)::int FROM public.users WHERE is_active = true) AS total_active_portal_users,
               (SELECT COUNT(*)::int FROM public.employees WHERE joined_at >= $1::timestamptz AND joined_at < $2::timestamptz) AS employees_joined,
               (SELECT COUNT(*)::int FROM public.employees WHERE is_active = true) AS total_active_employees`,
            [utc.startUtc, utc.endExclusiveUtc]
          ),
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               (SELECT COUNT(*)::int FROM public.users WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz) AS portal_users_registered,
               (SELECT COUNT(*)::int FROM public.employees WHERE joined_at >= $1::timestamptz AND joined_at < $2::timestamptz) AS employees_joined`,
            [prevUtc.startUtc, prevUtc.endExclusiveUtc]
          ),
        ]);

        payload = {
          period: win.label,
          istDateRange: `${win.startYmd} to ${win.endYmd}`,
          current: currRes.rows[0] ?? {},
          previousPeriod: {
            label: win.prevLabel,
            istDateRange: `${win.prevStartYmd} to ${win.prevEndYmd}`,
            ...(prevRes.rows[0] ?? {}),
          },
        };
        break;
      }

      case 'get_attendance_summary': {
        const win = resolveDateWindow(
          rawArgs.period as string | undefined,
          rawArgs.startDate as string | undefined,
          rawArgs.endDate as string | undefined
        );
        const dept = typeof rawArgs.department === 'string' ? rawArgs.department.trim() : undefined;
        const current = await fetchAttendanceSummaryBlock(actor, win.startYmd, win.endYmd, dept);

        let previous: Record<string, unknown> | undefined;
        if (rawArgs.compareWithPrevious) {
          previous = await fetchAttendanceSummaryBlock(actor, win.prevStartYmd, win.prevEndYmd, dept);
        }

        payload = {
          scope: isPrivileged ? 'ORGANIZATION' : 'SELF_ONLY',
          period: win.label,
          current,
          ...(previous ? { previousPeriodLabel: win.prevLabel, previous } : {}),
        };
        break;
      }

      case 'get_employee_rankings': {
        const win = resolveDateWindow(
          (rawArgs.period as string | undefined) || 'this_month',
          rawArgs.startDate as string | undefined,
          rawArgs.endDate as string | undefined
        );
        const metricKey = String(rawArgs.metric || 'working_hours');
        const orderDir = String(rawArgs.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
        const limitNum = Math.max(1, Math.min(25, Number(rawArgs.limit || 10)));

        const metricExprMap: Record<string, string> = {
          working_hours: 'COALESCE(SUM(ar.working_minutes), 0)',
          overtime: 'COALESCE(SUM(ar.overtime_minutes), 0)',
          late_minutes: 'COALESCE(SUM(ar.late_minutes), 0)',
          early_departures: 'COALESCE(SUM(ar.early_departure_minutes), 0)',
          present_days: "COUNT(*) FILTER (WHERE ar.status = 'PRESENT')",
          absent_days: "COUNT(*) FILTER (WHERE ar.status = 'ABSENT')",
        };
        const orderExpr = metricExprMap[metricKey] ?? metricExprMap.working_hours;

        const params: unknown[] = [`${win.startYmd}T00:00:00.000Z`, `${win.endYmd}T23:59:59.999Z`];
        let scopeClause = '';
        if (!isPrivileged) {
          params.push(actor.employeeId);
          scopeClause = `AND e.id = $${params.length}`;
        }
        params.push(limitNum);

        const rankRes = await executeReadOnlyQuery(
          `SELECT
             e.name,
             e.employee_code,
             e.department,
             COUNT(*) FILTER (WHERE ar.status = 'PRESENT')::int AS present_days,
             COUNT(*) FILTER (WHERE ar.status = 'ABSENT')::int AS absent_days,
             COUNT(*) FILTER (WHERE ar.status = 'LEAVE')::int AS leave_days,
             COALESCE(SUM(ar.working_minutes), 0)::int AS working_minutes,
             COALESCE(SUM(ar.late_minutes), 0)::int AS late_minutes,
             COALESCE(SUM(ar.early_departure_minutes), 0)::int AS early_departure_minutes,
             COALESCE(SUM(ar.overtime_minutes), 0)::int AS overtime_minutes
           FROM public.employees e
           LEFT JOIN public.attendance_records ar
             ON ar.employee_id = e.id AND ar.date >= $1::timestamp AND ar.date <= $2::timestamp
           WHERE e.is_active = true ${scopeClause}
           GROUP BY e.id, e.name, e.employee_code, e.department
           ORDER BY ${orderExpr} ${orderDir}, e.name ASC
           LIMIT $${params.length}`,
          params
        );

        payload = {
          scope: isPrivileged ? 'ORGANIZATION' : 'SELF_ONLY',
          metric: metricKey,
          order: orderDir,
          period: `${win.startYmd} to ${win.endYmd}`,
          rankings: rankRes.rows,
        };
        break;
      }

      case 'get_pending_and_missing': {
        const targetYmd =
          typeof rawArgs.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawArgs.date)
            ? rawArgs.date
            : resolveDateWindow('today').startYmd;
        const focus = String(rawArgs.focus || 'all');

        const scopeFilter = isPrivileged ? '' : 'AND e.id = $2';
        const dateParams = isPrivileged
          ? [`${targetYmd}T00:00:00.000Z`]
          : [`${targetYmd}T00:00:00.000Z`, actor.employeeId];

        const [missingInRes, missingOutRes, pendingRegRes, pendingLeaveRes, aiReviewRes] =
          await Promise.all([
            focus === 'all' || focus === 'missing_punches'
              ? executeReadOnlyQuery(
                  `SELECT e.name, e.employee_code, e.department, COALESCE(ar.status::text, 'NO_RECORD') AS status
                   FROM public.employees e
                   LEFT JOIN public.attendance_records ar ON ar.employee_id = e.id AND ar.date = $1::timestamp
                   WHERE e.is_active = true ${scopeFilter}
                     AND (ar.id IS NULL OR ar.status IN ('PENDING', 'ABSENT') OR ar.has_missing_in = true)
                   ORDER BY e.name ASC LIMIT 30`,
                  dateParams
                )
              : Promise.resolve({ rows: [] }),
            focus === 'all' || focus === 'missing_punches'
              ? executeReadOnlyQuery(
                  `SELECT e.name, e.employee_code, ar.first_check_in, ar.has_missing_out
                   FROM public.attendance_records ar
                   JOIN public.employees e ON e.id = ar.employee_id
                   WHERE e.is_active = true AND ar.date = $1::timestamp
                     AND ar.first_check_in IS NOT NULL AND ar.last_check_out IS NULL
                     ${isPrivileged ? '' : 'AND e.id = $2'}
                   ORDER BY ar.first_check_in ASC LIMIT 30`,
                  dateParams
                )
              : Promise.resolve({ rows: [] }),
            focus === 'all' || focus === 'regularizations'
              ? executeReadOnlyQuery(
                  `SELECT e.name, e.employee_code, rr.date, rr.reason, rr.status, rr.created_at
                   FROM public.regularization_requests rr
                   JOIN public.employees e ON e.id = rr.employee_id
                   WHERE rr.status = 'PENDING' ${isPrivileged ? '' : 'AND e.id = $1'}
                   ORDER BY rr.created_at DESC LIMIT 20`,
                  isPrivileged ? [] : [actor.employeeId]
                )
              : Promise.resolve({ rows: [] }),
            focus === 'all' || focus === 'leaves'
              ? executeReadOnlyQuery(
                  `SELECT e.name, e.employee_code, lp.date, lp.type, lp.is_preallocated, lp.status, lp.description
                   FROM public.leave_permissions lp
                   JOIN public.employees e ON e.id = lp.employee_id
                   WHERE lp.status = 'PENDING' ${isPrivileged ? '' : 'AND e.id = $1'}
                   ORDER BY lp.date ASC LIMIT 20`,
                  isPrivileged ? [] : [actor.employeeId]
                )
              : Promise.resolve({ rows: [] }),
            isPrivileged && (focus === 'all' || focus === 'ai_review')
              ? executeReadOnlyQuery(
                  `SELECT arq.raw_text, arq.ai_confidence, arq.fail_reason, arq.created_at,
                          tm.first_name, tm.username, e.name AS employee_name
                   FROM public.ai_review_queue arq
                   JOIN public.telegram_messages tm ON tm.id = arq.telegram_message_id
                   LEFT JOIN public.employees e ON e.id = tm.employee_id
                   WHERE arq.status = 'PENDING'
                   ORDER BY arq.created_at DESC LIMIT 20`
                )
              : Promise.resolve({ rows: [] }),
          ]);

        payload = {
          dateIst: targetYmd,
          scope: isPrivileged ? 'ORGANIZATION' : 'SELF_ONLY',
          notCheckedInOrPending: missingInRes.rows,
          checkedInWithoutCheckOut: missingOutRes.rows,
          pendingRegularizations: pendingRegRes.rows,
          pendingLeaveRequests: pendingLeaveRes.rows,
          ...(isPrivileged ? { pendingAiReviewItems: aiReviewRes.rows } : {}),
        };
        break;
      }

      case 'get_team_presence_and_leaves': {
        const now = new Date();
        const wallNow = toBusinessWallClockDate(now);
        const todayYmd = toISODateString(wallNow);
        const targetDateYmd = resolveSingleTargetDateYmd(rawArgs.date, now);
        const targetTimeHhMm = parseTargetClockTimeHhMm(rawArgs.time, now);
        const targetDateMidnightUtc = `${targetDateYmd}T00:00:00.000Z`;
        const weekday = getWeekday(new Date(targetDateMidnightUtc));
        const empQuery =
          typeof rawArgs.employeeQuery === 'string' && rawArgs.employeeQuery.trim()
            ? rawArgs.employeeQuery.trim()
            : null;

        const params: unknown[] = [targetDateMidnightUtc, weekday];
        let empFilterSql = '';
        if (empQuery) {
          params.push(`%${empQuery}%`);
          empFilterSql = `AND (e.name ILIKE $3 OR e.employee_code ILIKE $3 OR COALESCE(e.department, '') ILIKE $3)`;
        }

        const [rowsRes, leaveRes] = await Promise.all([
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               e.id AS employee_id,
               e.name,
               e.employee_code,
               e.department,
               ar.status AS record_status,
               ar.first_check_in,
               ar.last_check_out,
               ws.is_workday
             FROM public.employees e
             LEFT JOIN public.attendance_records ar
               ON ar.employee_id = e.id AND ar.date = $1::timestamp
             LEFT JOIN public.work_schedules ws
               ON ws.employee_id = e.id AND ws.weekday = $2::"Weekday"
             WHERE e.is_active = true ${empFilterSql}
             ORDER BY e.name ASC`,
            params
          ),
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               lp.employee_id,
               lp.type,
               lp.status,
               lp.is_full_day,
               lp.is_preallocated,
               lp.start_time,
               lp.end_time
             FROM public.leave_permissions lp
             WHERE lp.date = $1::timestamp
               AND lp.status <> 'REJECTED'`,
            [targetDateMidnightUtc]
          ),
        ]);

        const leavesByEmp = new Map<string, any>();
        for (const lr of leaveRes.rows as any[]) {
          if (!leavesByEmp.has(lr.employee_id)) {
            leavesByEmp.set(lr.employee_id, lr);
          }
        }

        let presentCount = 0;
        let absentCount = 0;
        let onLeaveCount = 0;
        let onPermissionCount = 0;
        let weekendOrHolidayCount = 0;
        let pendingCount = 0;
        let presentAtTimeCount = 0;
        let notPresentAtTimeCount = 0;
        let unknownAtTimeCount = 0;

        const employeesList = (rowsRes.rows as any[]).map((r) => {
          const leaveRow = leavesByEmp.get(r.employee_id) ?? null;
          let dayStatus: string = r.record_status || 'PENDING';
          if (!r.record_status) {
            if (
              leaveRow &&
              leaveRow.is_full_day &&
              (leaveRow.status === 'APPROVED' || leaveRow.status === 'AUTO_APPROVED')
            ) {
              dayStatus = 'LEAVE';
            } else if (r.is_workday === false) {
              dayStatus = 'WEEKEND';
            }
          }

          if (dayStatus === 'PRESENT') presentCount++;
          else if (dayStatus === 'ABSENT') absentCount++;
          else if (dayStatus === 'LEAVE') onLeaveCount++;
          else if (dayStatus === 'PERMISSION') onPermissionCount++;
          else if (dayStatus === 'WEEKEND' || dayStatus === 'HOLIDAY') weekendOrHolidayCount++;
          else pendingCount++;

          const timeCheck = targetTimeHhMm
            ? evaluateEmployeePresenceAtTime({
                targetDateYmd,
                targetHhMm: targetTimeHhMm,
                todayYmd,
                nowIstMs: wallNow.getTime(),
                dayStatus,
                firstCheckIn: r.first_check_in,
                lastCheckOut: r.last_check_out,
                leave: leaveRow,
              })
            : null;

          if (timeCheck) {
            if (timeCheck.isPresent === true) presentAtTimeCount++;
            else if (timeCheck.isPresent === false) notPresentAtTimeCount++;
            else unknownAtTimeCount++;
          }

          return {
            name: r.name,
            employeeCode: r.employee_code,
            department: r.department,
            dayStatus,
            isScheduledWorkday: r.is_workday ?? true,
            ...(targetDateYmd === todayYmd && !targetTimeHhMm
              ? { isCurrentlyCheckedIn: Boolean(r.first_check_in && !r.last_check_out) }
              : {}),
            ...(timeCheck
              ? {
                  isPresentAtRequestedTime: timeCheck.isPresent,
                  timePresenceReason: timeCheck.reason,
                }
              : {}),
            ...(leaveRow
              ? {
                  leave: {
                    type: leaveRow.type,
                    status: leaveRow.status,
                    isFullDay: leaveRow.is_full_day,
                    isPreallocated: leaveRow.is_preallocated,
                    startTime: leaveRow.start_time,
                    endTime: leaveRow.end_time,
                  },
                }
              : {}),
          };
        });

        const totalMatched = employeesList.length;
        payload = {
          scope: 'TEAM_PRESENCE_AND_LEAVES',
          privacyNote:
            'Team presence, leave status, and presence at a requested time are shown without exposing colleagues working hours, overtime, late minutes, or punch timestamps.',
          dateIst: targetDateYmd,
          weekday,
          ...(targetTimeHhMm ? { requestedTimeIst: targetTimeHhMm } : {}),
          summary: {
            totalEmployeesMatched: totalMatched,
            presentCount,
            onLeaveCount,
            onPermissionCount,
            absentCount,
            weekendOrHolidayCount,
            pendingOrNotCheckedInCount: pendingCount,
            allUsersPresent: totalMatched > 0 && presentCount === totalMatched,
            ...(targetTimeHhMm
              ? {
                  presentAtTimeCount,
                  notPresentAtTimeCount,
                  unknownAtTimeCount,
                  allPresentAtRequestedTime:
                    totalMatched > 0 && presentAtTimeCount === totalMatched,
                }
              : {}),
          },
          employees: employeesList,
        };
        break;
      }

      case 'get_leave_analytics': {
        const win = resolveDateWindow(
          (rawArgs.period as string | undefined) || 'this_month',
          rawArgs.startDate as string | undefined,
          rawArgs.endDate as string | undefined
        );
        const startParam = `${win.startYmd}T00:00:00.000Z`;
        const endParam = `${win.endYmd}T23:59:59.999Z`;

        const [byTypeRes, listRes] = await Promise.all([
          executeReadOnlyQuery(
            `SELECT lp.type, lp.status, lp.is_preallocated, COUNT(*)::int AS count
             FROM public.leave_permissions lp
             JOIN public.employees e ON e.id = lp.employee_id
             WHERE e.is_active = true
               AND lp.date >= $1::timestamp AND lp.date <= $2::timestamp
             GROUP BY lp.type, lp.status, lp.is_preallocated
             ORDER BY count DESC`,
            [startParam, endParam]
          ),
          executeReadOnlyQuery(
            isPrivileged
              ? `SELECT e.name, e.employee_code, e.department, lp.date, lp.type, lp.status, lp.is_full_day, lp.is_preallocated, lp.start_time, lp.end_time, lp.description
                 FROM public.leave_permissions lp
                 JOIN public.employees e ON e.id = lp.employee_id
                 WHERE e.is_active = true
                   AND lp.date >= $1::timestamp AND lp.date <= $2::timestamp
                 ORDER BY lp.date DESC
                 LIMIT 40`
              : `SELECT
                   e.name,
                   e.employee_code,
                   e.department,
                   lp.date,
                   lp.type,
                   lp.status,
                   lp.is_full_day,
                   lp.is_preallocated,
                   lp.start_time,
                   lp.end_time,
                   CASE WHEN lp.employee_id = $3 THEN lp.description ELSE NULL END AS description
                 FROM public.leave_permissions lp
                 JOIN public.employees e ON e.id = lp.employee_id
                 WHERE e.is_active = true
                   AND lp.date >= $1::timestamp AND lp.date <= $2::timestamp
                 ORDER BY lp.date DESC
                 LIMIT 40`,
            isPrivileged ? [startParam, endParam] : [startParam, endParam, actor.employeeId]
          ),
        ]);

        payload = {
          scope: 'TEAM_LEAVE_ENQUIRY',
          period: `${win.startYmd} to ${win.endYmd}`,
          breakdown: byTypeRes.rows,
          leaveEntries: listRes.rows,
        };
        break;
      }

      case 'detect_attendance_anomalies': {
        const targetYmd =
          typeof rawArgs.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawArgs.date)
            ? rawArgs.date
            : resolveDateWindow('today').startYmd;
        const baselineStart = addDaysYmd(targetYmd, -14);
        const baselineEnd = addDaysYmd(targetYmd, -1);

        const baseParams: unknown[] = [`${baselineStart}T00:00:00.000Z`, `${baselineEnd}T23:59:59.999Z`];
        const currParams: unknown[] = [`${targetYmd}T00:00:00.000Z`];
        let scopeSql = '';
        if (!isPrivileged) {
          baseParams.push(actor.employeeId);
          currParams.push(actor.employeeId);
          scopeSql = `AND ar.employee_id = $${baseParams.length}`;
        }

        const [baselineRes, currentRes, outliersRes] = await Promise.all([
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               COUNT(DISTINCT ar.date)::int AS days_observed,
               ROUND(COUNT(*) FILTER (WHERE ar.late_minutes > 0)::numeric / GREATEST(COUNT(*), 1) * 100, 1)::float8 AS late_rate_pct,
               ROUND(COUNT(*) FILTER (WHERE ar.status = 'ABSENT')::numeric / GREATEST(COUNT(*), 1) * 100, 1)::float8 AS absent_rate_pct,
               ROUND(AVG(ar.overtime_minutes), 1)::float8 AS avg_overtime_minutes,
               ROUND(AVG(ar.working_minutes) FILTER (WHERE ar.working_minutes IS NOT NULL), 1)::float8 AS avg_working_minutes
             FROM public.attendance_records ar
             WHERE ar.date >= $1::timestamp AND ar.date <= $2::timestamp ${scopeSql}`,
            baseParams
          ),
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT
               COUNT(*)::int AS total_records,
               ROUND(COUNT(*) FILTER (WHERE ar.late_minutes > 0)::numeric / GREATEST(COUNT(*), 1) * 100, 1)::float8 AS late_rate_pct,
               ROUND(COUNT(*) FILTER (WHERE ar.status = 'ABSENT')::numeric / GREATEST(COUNT(*), 1) * 100, 1)::float8 AS absent_rate_pct,
               ROUND(AVG(ar.overtime_minutes), 1)::float8 AS avg_overtime_minutes,
               ROUND(AVG(ar.working_minutes) FILTER (WHERE ar.working_minutes IS NOT NULL), 1)::float8 AS avg_working_minutes
             FROM public.attendance_records ar
             WHERE ar.date = $1::timestamp ${isPrivileged ? '' : 'AND ar.employee_id = $2'}`,
            currParams
          ),
          executeReadOnlyQuery<Record<string, unknown>>(
            `SELECT e.name, e.employee_code, ar.status, ar.late_minutes, ar.early_departure_minutes, ar.overtime_minutes, ar.has_missing_in, ar.has_missing_out
             FROM public.attendance_records ar
             JOIN public.employees e ON e.id = ar.employee_id
             WHERE ar.date = $1::timestamp
               ${isPrivileged ? '' : 'AND e.id = $2'}
               AND (ar.late_minutes >= 30 OR ar.overtime_minutes >= 120 OR ar.early_departure_minutes >= 60 OR ar.status = 'ABSENT')
             ORDER BY (ar.late_minutes + ar.overtime_minutes + ar.early_departure_minutes) DESC
             LIMIT 15`,
            currParams
          ),
        ]);

        const base = (baselineRes.rows[0] ?? {}) as any;
        const curr = (currentRes.rows[0] ?? {}) as any;
        const flags: string[] = [];
        if ((curr.late_rate_pct ?? 0) > (base.late_rate_pct ?? 0) + 15) {
          flags.push(`Late arrival rate spiked (${curr.late_rate_pct}% vs ${base.late_rate_pct}% 14-day baseline)`);
        }
        if ((curr.absent_rate_pct ?? 0) > (base.absent_rate_pct ?? 0) + 15) {
          flags.push(`Absence rate elevated (${curr.absent_rate_pct}% vs ${base.absent_rate_pct}% baseline)`);
        }
        if ((curr.avg_overtime_minutes ?? 0) > (base.avg_overtime_minutes ?? 0) + 30) {
          flags.push(`Average overtime increased (${curr.avg_overtime_minutes}m vs ${base.avg_overtime_minutes}m baseline)`);
        }

        payload = {
          targetDateIst: targetYmd,
          baselineRange: `${baselineStart} to ${baselineEnd}`,
          baselineStats: base,
          targetDayStats: curr,
          anomalyFlags: flags,
          notableOutliers: outliersRes.rows,
        };
        break;
      }

      case 'execute_readonly_analysis': {
        const sqlText = typeof rawArgs.sql === 'string' ? rawArgs.sql : '';
        const reqLimit = typeof rawArgs.limit === 'number' ? rawArgs.limit : undefined;
        const validated = validateAndScopeSelectSql(sqlText, actor, reqLimit);
        const result = await executeReadOnlyQuery(validated.scopedSql, validated.params);
        payload = {
          rowCount: result.rowCount,
          limitApplied: validated.limitApplied,
          tablesAccessed: validated.tablesAccessed,
          rows: result.rows,
        };
        break;
      }

      default: {
        payload = { error: `Unknown analytics tool "${toolName}"` };
      }
    }

    logger.info(
      `[AI-Analyst Tool] tool=${toolName} actorRole=${actor.role} employee=${actor.employeeCode} durationMs=${Date.now() - started}`
    );
    return payload;
  } catch (err) {
    if (err instanceof SqlValidationError) {
      logger.warn(
        `[AI-Analyst SQL Rejected] employee=${actor.employeeCode} role=${actor.role} reason="${err.message}"`
      );
      return { error: err.message };
    }
    if (err instanceof ReadOnlyDatabaseError) {
      logger.error(`[AI-Analyst DB Error] tool=${toolName} code=${err.code} msg="${err.message}"`);
      return { error: err.message, errorCode: err.code };
    }
    logger.error(`[AI-Analyst Tool Error] tool=${toolName}`, err);
    return { error: 'Failed to execute database analysis tool cleanly' };
  }
}
