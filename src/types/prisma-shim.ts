/**
 * Local Prisma type shim for environments where `prisma generate` has not been run.
 * These mirror the enums declared in schema.prisma exactly.
 * When Prisma is generated, the generated client types take precedence.
 */

export enum UserRole {
  ADMIN = 'ADMIN',
  MANAGER = 'MANAGER',
  VIEWER = 'VIEWER',
}

export enum Weekday {
  MONDAY = 'MONDAY',
  TUESDAY = 'TUESDAY',
  WEDNESDAY = 'WEDNESDAY',
  THURSDAY = 'THURSDAY',
  FRIDAY = 'FRIDAY',
  SATURDAY = 'SATURDAY',
  SUNDAY = 'SUNDAY',
}

export enum AttendanceEventType {
  CHECK_IN = 'CHECK_IN',
  CHECK_OUT = 'CHECK_OUT',
  LEAVE = 'LEAVE',
  PERMISSION_EARLY_OUT = 'PERMISSION_EARLY_OUT',
  PERMISSION_LATE_IN = 'PERMISSION_LATE_IN',
  PERMISSION_ABSENCE = 'PERMISSION_ABSENCE',
  BREAK_START = 'BREAK_START',
  BREAK_END = 'BREAK_END',
  UNKNOWN = 'UNKNOWN',
}

export enum AttendanceStatus {
  PRESENT = 'PRESENT',
  ABSENT = 'ABSENT',
  LEAVE = 'LEAVE',
  PERMISSION = 'PERMISSION',
  HOLIDAY = 'HOLIDAY',
  WEEKEND = 'WEEKEND',
  PENDING = 'PENDING',
}

export enum LeaveType {
  ANNUAL_LEAVE = 'ANNUAL_LEAVE',
  SICK_LEAVE = 'SICK_LEAVE',
  EMERGENCY_LEAVE = 'EMERGENCY_LEAVE',
  UNPAID_LEAVE = 'UNPAID_LEAVE',
  COMPENSATORY_LEAVE = 'COMPENSATORY_LEAVE',
  MATERNITY_LEAVE = 'MATERNITY_LEAVE',
  PATERNITY_LEAVE = 'PATERNITY_LEAVE',
  OTHER = 'OTHER',
}

export enum ReviewStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  AUTO_APPROVED = 'AUTO_APPROVED',
}

export enum RegularizationStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

export enum ParseStatus {
  PARSED = 'PARSED',
  REVIEW = 'REVIEW',
  IGNORED = 'IGNORED',
  FAILED = 'FAILED',
  DUPLICATE = 'DUPLICATE',
}

// Re-export a stub Employee type for use in services
export interface Employee {
  id: string;
  name: string;
  employeeCode: string;
  telegramId: string | null;
  telegramUsername: string | null;
  email: string | null;
  phone: string | null;
  department: string | null;
  position: string | null;
  annualLeaveQuota?: number | null;
  isActive: boolean;
  joinedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
