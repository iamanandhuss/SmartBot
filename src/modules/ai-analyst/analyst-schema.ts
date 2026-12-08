import { UserRole } from '../../types/prisma-shim';

export interface TableSchemaMeta {
  table: string;
  description: string;
  columns: string[];
  adminOnly?: boolean;
  /** Column linking rows to employees.id when scoping a VIEWER user cleanly */
  employeeScopeColumn?: string;
  /**
   * VIEWER access mode:
   * - 'self_only' (default): filter strictly WHERE employee_id = $1
   * - 'team_masked': allow non-sensitive team presence/leave columns while NULL-masking
   *   hours, overtime, late/early minutes, punch times, and private notes where employee_id != $1
   */
  viewerPolicy?: 'self_only' | 'team_masked';
  viewerPublicColumns?: string[];
  viewerActiveOnly?: boolean;
}

/**
 * Explicit allowlist of safe public tables and columns exposed to the AI DB Analyst.
 * Security boundaries:
 * - NEVER expose `users.password_hash` or `telegram_login_codes`.
 * - Restrict admin audit, AI queue, raw Telegram logs, and cross-user PII for VIEWER accounts.
 * - For VIEWER accounts, allow team presence/leave availability while masking colleagues'
 *   worked hours, overtime, late/early minutes, exact punch timestamps, and personal notes.
 */
export const ANALYST_TABLE_ALLOWLIST: TableSchemaMeta[] = [
  {
    table: 'employees',
    description: 'Active and inactive staff directory, department, position, annual leave quota, and join date.',
    employeeScopeColumn: 'id',
    viewerPolicy: 'team_masked',
    viewerActiveOnly: true,
    viewerPublicColumns: ['id', 'name', 'employee_code', 'department', 'position', 'is_active'],
    columns: [
      'id',
      'name',
      'employee_code',
      'department',
      'position',
      'annual_leave_quota',
      'is_active',
      'joined_at',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'work_schedules',
    description: 'Configured shift schedule per employee per weekday (scheduled_in_time, scheduled_out_time, is_workday, is_overnight_shift, grace_minutes).',
    employeeScopeColumn: 'employee_id',
    viewerPolicy: 'team_masked',
    viewerPublicColumns: ['id', 'employee_id', 'weekday', 'is_workday', 'scheduled_in_time', 'scheduled_out_time', 'is_overnight_shift'],
    columns: [
      'id',
      'employee_id',
      'weekday',
      'is_workday',
      'scheduled_in_time',
      'scheduled_out_time',
      'is_overnight_shift',
      'grace_minutes',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'attendance_records',
    description: 'Daily calculated attendance summaries per employee per UTC date (status visible across team; working_minutes, overtime_minutes, late_minutes, punch timestamps masked to self for VIEWER).',
    employeeScopeColumn: 'employee_id',
    viewerPolicy: 'team_masked',
    viewerPublicColumns: ['id', 'employee_id', 'date', 'status'],
    columns: [
      'id',
      'employee_id',
      'date',
      'status',
      'first_check_in',
      'last_check_out',
      'working_minutes',
      'scheduled_minutes',
      'late_minutes',
      'early_departure_minutes',
      'overtime_minutes',
      'has_missing_in',
      'has_missing_out',
      'note',
      'calculated_at',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'attendance_events',
    description: 'Granular punch & status events (CHECK_IN, CHECK_OUT, LEAVE, PERMISSION_*, BREAK_START, BREAK_END). Always filter is_deleted = false unless inspecting deletions.',
    employeeScopeColumn: 'employee_id',
    viewerPolicy: 'self_only',
    columns: [
      'id',
      'employee_id',
      'telegram_message_id',
      'event_type',
      'event_time',
      'event_date',
      'raw_time_text',
      'offset_minutes',
      'ai_confidence',
      'is_manual',
      'is_deleted',
      'location_name',
      'note',
      'created_at',
    ],
  },
  {
    table: 'leave_permissions',
    description: 'Leave and partial-day permission records (date, type, is_full_day, is_preallocated, start_time, end_time, status; description/approver masked for colleagues of VIEWER).',
    employeeScopeColumn: 'employee_id',
    viewerPolicy: 'team_masked',
    viewerPublicColumns: [
      'id',
      'employee_id',
      'attendance_record_id',
      'date',
      'type',
      'is_full_day',
      'is_preallocated',
      'start_time',
      'end_time',
      'status',
      'created_at',
    ],
    columns: [
      'id',
      'employee_id',
      'attendance_record_id',
      'date',
      'type',
      'description',
      'is_full_day',
      'is_preallocated',
      'start_time',
      'end_time',
      'status',
      'approved_by',
      'approved_at',
      'created_at',
    ],
  },
  {
    table: 'regularization_requests',
    description: 'Employee regularization requests for missed or corrected punches (date, requested_in, requested_out, reason, status, reviewed_at, review_note).',
    employeeScopeColumn: 'employee_id',
    viewerPolicy: 'self_only',
    columns: [
      'id',
      'employee_id',
      'date',
      'requested_in',
      'requested_out',
      'reason',
      'status',
      'reviewed_by',
      'reviewed_at',
      'review_note',
      'created_at',
    ],
  },
  {
    table: 'users',
    description: 'Portal user accounts (role ADMIN/MANAGER/VIEWER, is_active, created_at, last_login_at, usual hours). Does NOT include credentials.',
    adminOnly: true,
    columns: [
      'id',
      'name',
      'role',
      'employee_id',
      'usual_time_in',
      'usual_time_out',
      'grace_minutes',
      'is_active',
      'last_login_at',
      'created_at',
    ],
  },
  {
    table: 'telegram_messages',
    description: 'Inbound Telegram attendance message processing status log (message_date, parse_status, parse_error, employee_id).',
    adminOnly: true,
    columns: [
      'id',
      'message_id',
      'chat_id',
      'telegram_user_id',
      'username',
      'first_name',
      'last_name',
      'text',
      'message_date',
      'received_at',
      'parse_status',
      'parse_error',
      'employee_id',
    ],
  },
  {
    table: 'ai_review_queue',
    description: 'Low-confidence Telegram messages queued for admin review (ai_confidence, fail_reason, status, review_note, reviewed_at, created_at).',
    adminOnly: true,
    columns: [
      'id',
      'telegram_message_id',
      'raw_text',
      'ai_confidence',
      'fail_reason',
      'status',
      'reviewed_by_id',
      'review_note',
      'reviewed_at',
      'created_at',
    ],
  },
  {
    table: 'attendance_event_audit',
    description: 'Audit trail of edits/deletions on attendance_events.',
    adminOnly: true,
    columns: ['id', 'event_id', 'changed_by', 'change_note', 'created_at'],
  },
];

export const BLOCKED_TABLES = new Set([
  'telegram_login_codes',
]);

export const BLOCKED_COLUMNS = new Set([
  'password_hash',
  'passwordhash',
]);

export interface AnalystActor {
  telegramId: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  role: UserRole;
}

export function isPrivilegedAnalystRole(role: UserRole): boolean {
  return role === UserRole.ADMIN || role === UserRole.MANAGER;
}

export function getAllowedTablesForRole(role: UserRole): TableSchemaMeta[] {
  const isPrivileged = isPrivilegedAnalystRole(role);
  return ANALYST_TABLE_ALLOWLIST.filter((meta) => isPrivileged || !meta.adminOnly);
}

export function describeSchemaForPrompt(actor: AnalystActor): string {
  const isPrivileged = isPrivilegedAnalystRole(actor.role);
  const allowed = getAllowedTablesForRole(actor.role);

  const tableLines = allowed.map(
    (t) => `- ${t.table} (${t.columns.join(', ')}): ${t.description}`
  );

  const enumLines = [
    'Enums:',
    '- AttendanceStatus: PRESENT | ABSENT | LEAVE | PERMISSION | HOLIDAY | WEEKEND | PENDING',
    '- AttendanceEventType: CHECK_IN | CHECK_OUT | LEAVE | PERMISSION_EARLY_OUT | PERMISSION_LATE_IN | PERMISSION_ABSENCE | BREAK_START | BREAK_END | UNKNOWN',
    '- LeaveType: ANNUAL_LEAVE | SICK_LEAVE | EMERGENCY_LEAVE | UNPAID_LEAVE | COMPENSATORY_LEAVE | MATERNITY_LEAVE | PATERNITY_LEAVE | OTHER',
    '- ReviewStatus: PENDING | APPROVED | REJECTED | AUTO_APPROVED',
    '- RegularizationStatus: PENDING | APPROVED | REJECTED',
    '- ParseStatus: PARSED | REVIEW | IGNORED | FAILED | DUPLICATE',
    '- Weekday: MONDAY | TUESDAY | WEDNESDAY | THURSDAY | FRIDAY | SATURDAY | SUNDAY',
  ];

  const scopeNote = isPrivileged
    ? `Scope: Organization-wide READ-ONLY access (${actor.role}).`
    : `Scope: Standard VIEWER access for ${actor.employeeName} (${actor.employeeCode}, employee_id = '${actor.employeeId}'). You MAY answer team presence and leave enquiry questions (whether all users are present on a day, who all are present or on leave, and whether a user is present at a particular time via get_team_presence_and_leaves or get_leave_analytics). You MUST NEVER expose, compute, or share another employee's worked hours, overtime, late/early minutes, detailed punch timestamps, or personal leave reasons — those details are strictly restricted to ${actor.employeeCode}'s own records only.`;

  const timeNote =
    'Timezone & Storage Note: Business timezone is IST (Asia/Kolkata, UTC+5:30). `attendance_records.date`, `attendance_events.event_date`, and `leave_permissions.date` store midnight UTC calendar dates (`YYYY-MM-DDT00:00:00.000Z`). `users.created_at` and `employees.joined_at` are UTC timestamps representing creation time.';

  return [scopeNote, timeNote, '', 'Allowed Tables & Columns:', ...tableLines, '', ...enumLines].join('\n');
}
