import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { UserRole } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { NotFoundError, ConflictError, ValidationError, ForbiddenError } from '../../middleware/error.middleware';
import { Weekday } from '../../types/prisma-shim';
import { AttendanceCalculationService } from '../attendance/attendance-calculation.service';

const PASSKEY_SALT_ROUNDS = 12;

export interface CreateEmployeeDto {
  name: string;
  employeeCode: string;
  passkey?: string;
  telegramId?: string;
  telegramUsername?: string;
  email?: string;
  phone?: string;
  department?: string;
  position?: string;
  annualLeaveQuota?: number | null;
  schedule: Array<{
    weekday: Weekday;
    isWorkday: boolean;
    scheduledInTime: string;  // "HH:MM"
    scheduledOutTime: string; // "HH:MM"
    isOvernightShift?: boolean;
    graceMinutes?: number;
  }>;
}

export interface UpdateEmployeeDto extends Partial<Omit<CreateEmployeeDto, 'schedule'>> {
  schedule?: CreateEmployeeDto['schedule'];
}

export interface EmployeeListOptions {
  page?: number;
  limit?: number;
  search?: string;
  isActive?: boolean;
  department?: string;
}

const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

function validateSchedule(schedule: CreateEmployeeDto['schedule']): void {
  for (const day of schedule) {
    if (!TIME_REGEX.test(day.scheduledInTime)) {
      throw new ValidationError(`Invalid scheduledInTime "${day.scheduledInTime}" for ${day.weekday}. Use HH:MM format.`);
    }
    if (!TIME_REGEX.test(day.scheduledOutTime)) {
      throw new ValidationError(`Invalid scheduledOutTime "${day.scheduledOutTime}" for ${day.weekday}. Use HH:MM format.`);
    }
  }
}

function validatePasskey(passkey: string): string {
  const clean = passkey.trim();
  if (clean.length < 4 || clean.length > 32) {
    throw new ValidationError('Passkey must be between 4 and 32 characters');
  }
  return clean;
}

function extractUsualSchedule(schedule?: CreateEmployeeDto['schedule']) {
  const workday = schedule?.find((s) => s.isWorkday) ?? schedule?.[0];
  return {
    usualTimeIn: workday?.scheduledInTime ?? '09:00',
    usualTimeOut: workday?.scheduledOutTime ?? '18:00',
    graceMinutes: workday?.graceMinutes ?? 5,
  };
}

async function resolveUniqueUserEmail(tx: any, employeeCode: string, explicitEmail?: string | null): Promise<string> {
  if (explicitEmail && explicitEmail.trim()) {
    const cleanEmail = explicitEmail.trim().toLowerCase();
    const existing = await tx.user.findUnique({ where: { email: cleanEmail } });
    if (!existing) return cleanEmail;
  }
  const slug = employeeCode.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'staff';
  const baseEmail = `${slug}@staff.local`;
  const existingBase = await tx.user.findUnique({ where: { email: baseEmail } });
  if (!existingBase) return baseEmail;
  return `${slug}.${crypto.randomBytes(3).toString('hex')}@staff.local`;
}

function serializeEmployee(emp: any) {
  const { users, ...rest } = emp;
  const hasPasskey = Array.isArray(users) ? users.some((u) => Boolean(u.passwordHash)) : Boolean(emp.hasPasskey);
  return {
    ...rest,
    hasPasskey,
  };
}

export class EmployeeService {
  private calculator = new AttendanceCalculationService();

  async create(dto: CreateEmployeeDto) {
    const cleanCode = dto.employeeCode.trim();
    const cleanName = dto.name.trim();
    const cleanTelegramId = dto.telegramId?.trim() || undefined;
    const cleanUsername = dto.telegramUsername?.trim().replace(/^@/, '') || undefined;
    const cleanEmail = dto.email?.trim() ? dto.email.trim().toLowerCase() : undefined;
    const cleanPhone = dto.phone?.trim() || undefined;
    const cleanDepartment = dto.department?.trim() || 'General';
    const cleanPosition = dto.position?.trim() || 'Staff';
    const annualLeaveQuota =
      dto.annualLeaveQuota !== undefined && dto.annualLeaveQuota !== null
        ? Number(dto.annualLeaveQuota)
        : null;

    const existing = await prisma.employee.findFirst({
      where: {
        OR: [
          { employeeCode: { equals: cleanCode, mode: 'insensitive' } },
          ...(cleanTelegramId ? [{ telegramId: cleanTelegramId }] : []),
          ...(cleanEmail ? [{ email: { equals: cleanEmail, mode: 'insensitive' as const } }] : []),
        ],
      },
    });
    if (existing) {
      throw new ConflictError('An employee with this code, Telegram ID, or email already exists');
    }

    if (dto.schedule) validateSchedule(dto.schedule);

    const passwordHash = dto.passkey?.trim()
      ? await bcrypt.hash(validatePasskey(dto.passkey), PASSKEY_SALT_ROUNDS)
      : null;

    const usual = extractUsualSchedule(dto.schedule);

    const employee = await prisma.$transaction(async (tx) => {
      const created = await tx.employee.create({
        data: {
          name: cleanName,
          employeeCode: cleanCode,
          telegramId: cleanTelegramId,
          telegramUsername: cleanUsername,
          email: cleanEmail,
          phone: cleanPhone,
          department: cleanDepartment,
          position: cleanPosition,
          annualLeaveQuota,
          workSchedules: dto.schedule
            ? {
                create: dto.schedule.map((s) => ({
                  weekday: s.weekday,
                  isWorkday: s.isWorkday,
                  scheduledInTime: s.scheduledInTime,
                  scheduledOutTime: s.scheduledOutTime,
                  isOvernightShift: s.isOvernightShift ?? false,
                  graceMinutes: s.graceMinutes ?? 5,
                })),
              }
            : undefined,
        },
        include: { workSchedules: { orderBy: { weekday: 'asc' } } },
      });

      const userEmail = await resolveUniqueUserEmail(tx, cleanCode, cleanEmail);
      await tx.user.create({
        data: {
          email: userEmail,
          name: cleanName,
          passwordHash,
          role: UserRole.VIEWER,
          telegramId: cleanTelegramId ?? null,
          employeeId: created.id,
          usualTimeIn: usual.usualTimeIn,
          usualTimeOut: usual.usualTimeOut,
          graceMinutes: usual.graceMinutes,
        },
      });

      return { ...created, hasPasskey: Boolean(passwordHash) };
    });

    logger.info(`Employee created: ${employee.name} (${employee.employeeCode}, Group: ${cleanDepartment})`);
    return serializeEmployee(employee);
  }

  async findAll(opts: EmployeeListOptions = {}) {
    const { page = 1, limit = 20, search, isActive, department } = opts;
    const skip = (page - 1) * limit;

    const where = {
      ...(typeof isActive === 'boolean' ? { isActive } : {}),
      ...(department ? { department } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' as const } },
              { employeeCode: { contains: search, mode: 'insensitive' as const } },
              { department: { contains: search, mode: 'insensitive' as const } },
              { position: { contains: search, mode: 'insensitive' as const } },
              { telegramUsername: { contains: search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [employees, total] = await Promise.all([
      prisma.employee.findMany({
        where,
        include: {
          workSchedules: { orderBy: { weekday: 'asc' } },
          users: { select: { id: true, passwordHash: true } },
        },
        skip,
        take: limit,
        orderBy: { name: 'asc' },
      }),
      prisma.employee.count({ where }),
    ]);

    return {
      employees: employees.map(serializeEmployee),
      total,
      page,
      limit,
    };
  }

  async findById(id: string) {
    const employee = await prisma.employee.findUnique({
      where: { id },
      include: {
        workSchedules: { orderBy: { weekday: 'asc' } },
        users: { select: { id: true, passwordHash: true } },
      },
    });
    if (!employee) throw new NotFoundError('Employee', id);
    return serializeEmployee(employee);
  }

  async findByTelegramId(telegramId: string) {
    return prisma.employee.findUnique({
      where: { telegramId },
      include: { workSchedules: true },
    });
  }

  async update(id: string, dto: UpdateEmployeeDto) {
    const existing = await this.findById(id);

    if (dto.schedule) validateSchedule(dto.schedule);

    const nextCode = dto.employeeCode !== undefined ? dto.employeeCode.trim() : undefined;
    if (nextCode !== undefined && !nextCode) {
      throw new ValidationError('Employee code cannot be empty');
    }
    if (nextCode && nextCode.toLowerCase() !== existing.employeeCode.toLowerCase()) {
      const codeCollision = await prisma.employee.findFirst({
        where: {
          id: { not: id },
          employeeCode: { equals: nextCode, mode: 'insensitive' },
        },
      });
      if (codeCollision) {
        throw new ConflictError(`Employee code '${nextCode}' is already in use`);
      }
    }

    const passwordHash =
      dto.passkey !== undefined && dto.passkey.trim() !== ''
        ? await bcrypt.hash(validatePasskey(dto.passkey), PASSKEY_SALT_ROUNDS)
        : undefined;

    const cleanTelegramId =
      dto.telegramId !== undefined ? (dto.telegramId.trim() || null) : undefined;
    const cleanUsername =
      dto.telegramUsername !== undefined
        ? (dto.telegramUsername.trim().replace(/^@/, '') || null)
        : undefined;
    const cleanEmail =
      dto.email !== undefined
        ? (dto.email.trim() ? dto.email.trim().toLowerCase() : null)
        : undefined;

    const employee = await prisma.$transaction(async (tx) => {
      if (dto.schedule) {
        await tx.workSchedule.deleteMany({ where: { employeeId: id } });
        await tx.workSchedule.createMany({
          data: dto.schedule.map((s) => ({
            employeeId: id,
            weekday: s.weekday,
            isWorkday: s.isWorkday,
            scheduledInTime: s.scheduledInTime,
            scheduledOutTime: s.scheduledOutTime,
            isOvernightShift: s.isOvernightShift ?? false,
            graceMinutes: s.graceMinutes ?? 5,
          })),
        });
      }

      const updatedEmp = await tx.employee.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(nextCode !== undefined ? { employeeCode: nextCode } : {}),
          ...(cleanTelegramId !== undefined ? { telegramId: cleanTelegramId } : {}),
          ...(cleanUsername !== undefined ? { telegramUsername: cleanUsername } : {}),
          ...(cleanEmail !== undefined ? { email: cleanEmail } : {}),
          ...(dto.phone !== undefined ? { phone: dto.phone.trim() || null } : {}),
          ...(dto.department !== undefined ? { department: dto.department.trim() || 'General' } : {}),
          ...(dto.position !== undefined ? { position: dto.position.trim() || 'Staff' } : {}),
          ...(dto.annualLeaveQuota !== undefined
            ? {
                annualLeaveQuota:
                  dto.annualLeaveQuota === null ? null : Number(dto.annualLeaveQuota),
              }
            : {}),
        },
        include: {
          workSchedules: { orderBy: { weekday: 'asc' } },
          users: { select: { id: true, role: true, passwordHash: true } },
        },
      });

      const linkedUser = updatedEmp.users[0];
      const usual = dto.schedule ? extractUsualSchedule(dto.schedule) : null;

      if (linkedUser) {
        if (passwordHash !== undefined && linkedUser.role === UserRole.ADMIN) {
          throw new ForbiddenError('Administrator password cannot be changed via staff passkey update');
        }
        await tx.user.update({
          where: { id: linkedUser.id },
          data: {
            ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
            ...(cleanTelegramId !== undefined ? { telegramId: cleanTelegramId } : {}),
            ...(passwordHash !== undefined ? { passwordHash } : {}),
            ...(usual ? usual : {}),
          },
        });
      } else if (passwordHash !== undefined) {
        const userEmail = await resolveUniqueUserEmail(tx, updatedEmp.employeeCode, updatedEmp.email);
        await tx.user.create({
          data: {
            email: userEmail,
            name: updatedEmp.name,
            passwordHash,
            role: UserRole.VIEWER,
            telegramId: updatedEmp.telegramId ?? null,
            employeeId: updatedEmp.id,
            ...(usual ?? { usualTimeIn: '09:00', usualTimeOut: '18:00', graceMinutes: 5 }),
          },
        });
      }

      return updatedEmp;
    });

    if (dto.schedule) {
      await this.calculator.recalculateEmployeeRecords(employee.id);
    }

    // Re-fetch serialized state cleanly if passwordHash updated
    const finalEmp = await this.findById(employee.id);
    logger.info(`Employee updated: ${finalEmp.name} (${id})`);
    return finalEmp;
  }

  async setPasskey(id: string, passkey: string) {
    const cleanPasskey = validatePasskey(passkey);
    const passwordHash = await bcrypt.hash(cleanPasskey, PASSKEY_SALT_ROUNDS);

    const emp = await prisma.$transaction(async (tx) => {
      const employee = await tx.employee.findUnique({
        where: { id },
        include: { workSchedules: true },
      });
      if (!employee) throw new NotFoundError('Employee', id);

      const linkedUsers = await tx.user.findMany({
        where: { employeeId: id },
        orderBy: { createdAt: 'asc' },
      });

      if (linkedUsers.length > 0) {
        if (linkedUsers.some((u) => u.role === UserRole.ADMIN) && linkedUsers.every((u) => u.role === UserRole.ADMIN)) {
          throw new ForbiddenError('Administrator password cannot be changed via staff passkey update');
        }
        await tx.user.updateMany({
          where: { employeeId: id, role: { not: UserRole.ADMIN } },
          data: { passwordHash, isActive: true },
        });
      } else {
        const workday = employee.workSchedules.find((s) => s.isWorkday) ?? employee.workSchedules[0];
        const userEmail = await resolveUniqueUserEmail(tx, employee.employeeCode, employee.email);
        await tx.user.create({
          data: {
            email: userEmail,
            name: employee.name,
            passwordHash,
            role: UserRole.VIEWER,
            telegramId: employee.telegramId ?? null,
            employeeId: employee.id,
            usualTimeIn: workday?.scheduledInTime ?? '09:00',
            usualTimeOut: workday?.scheduledOutTime ?? '18:00',
            graceMinutes: workday?.graceMinutes ?? 5,
          },
        });
      }

      return employee;
    });

    logger.info(`Passkey updated for employee ${emp.employeeCode} (${emp.name})`);
    return { id: emp.id, employeeCode: emp.employeeCode, hasPasskey: true };
  }

  async deactivate(id: string) {
    await this.findById(id);
    return prisma.$transaction(async (tx) => {
      await tx.user.updateMany({ where: { employeeId: id, role: { not: UserRole.ADMIN } }, data: { isActive: false } });
      return tx.employee.update({ where: { id }, data: { isActive: false } });
    });
  }

  async activate(id: string) {
    await this.findById(id);
    return prisma.$transaction(async (tx) => {
      await tx.user.updateMany({ where: { employeeId: id }, data: { isActive: true } });
      return tx.employee.update({ where: { id }, data: { isActive: true } });
    });
  }

  async getScheduleForDate(employeeId: string, date: Date) {
    const days = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'] as Weekday[];
    const weekday = days[date.getUTCDay()];
    return prisma.workSchedule.findUnique({
      where: { employeeId_weekday: { employeeId, weekday } },
    });
  }
}
