import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import {
  UnauthorizedError,
  ConflictError,
  NotFoundError,
  ValidationError,
  ForbiddenError,
} from '../../middleware/error.middleware';
import { JwtPayload } from '../../middleware/auth.middleware';
import { UserRole, Weekday } from '@prisma/client';
import { AttendanceCalculationService } from '../attendance/attendance-calculation.service';

const SALT_ROUNDS = 12;

export interface LoginDto {
  email: string;
  password: string;
}

export interface PasskeyLoginDto {
  employeeCode: string;
  passkey: string;
}

export interface RegisterDto {
  email: string;
  password: string;
  name: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
}

export interface AuthResponse {
  user: {
    id: string;
    email: string;
    name: string;
    role: UserRole;
    telegramId?: string | null;
    employeeId?: string | null;
    usualTimeIn?: string | null;
    usualTimeOut?: string | null;
    graceMinutes?: number | null;
    employee?: {
      id: string;
      name: string;
      employeeCode: string;
      telegramId?: string | null;
      telegramUsername?: string | null;
      department?: string | null;
      position?: string | null;
      annualLeaveQuota?: number | null;
      workSchedules?: any[];
    } | null;
  };
  tokens: AuthTokens;
}

function generateTokens(payload: JwtPayload): AuthTokens {
  const accessToken = jwt.sign(payload, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn as any,
  });
  const refreshToken = jwt.sign(payload, config.jwt.refreshSecret, {
    expiresIn: config.jwt.refreshExpiresIn as any,
  });
  return { accessToken, refreshToken, expiresIn: config.jwt.expiresIn };
}

export class AuthService {
  private calculator = new AttendanceCalculationService();

  private async buildAuthResponse(user: {
    id: string;
    email: string;
    name: string;
    role: UserRole;
    telegramId?: string | null;
    employeeId?: string | null;
    usualTimeIn?: string | null;
    usualTimeOut?: string | null;
    graceMinutes?: number | null;
  }): Promise<AuthResponse> {
    const payload: JwtPayload = {
      userId: user.id,
      email: user.email,
      role: user.role,
      employeeId: user.employeeId ?? undefined,
      telegramId: user.telegramId ?? undefined,
    };

    let employeeData = null;
    if (user.employeeId) {
      employeeData = await prisma.employee.findUnique({
        where: { id: user.employeeId },
        select: {
          id: true,
          name: true,
          employeeCode: true,
          telegramId: true,
          telegramUsername: true,
          department: true,
          position: true,
          annualLeaveQuota: true,
          workSchedules: { orderBy: { weekday: 'asc' } },
        },
      });
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        telegramId: user.telegramId,
        employeeId: user.employeeId,
        usualTimeIn: user.usualTimeIn,
        usualTimeOut: user.usualTimeOut,
        graceMinutes: user.graceMinutes,
        employee: employeeData,
      },
      tokens: generateTokens(payload),
    };
  }

  async getSetupStatus(): Promise<{ hasAdmin: boolean }> {
    const adminCount = await prisma.user.count({ where: { role: UserRole.ADMIN } });
    return { hasAdmin: adminCount > 0 };
  }

  async register(dto: RegisterDto): Promise<AuthResponse> {
    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);
    const user = await prisma.$transaction(async (tx) => {
      const adminCount = await tx.user.count({ where: { role: UserRole.ADMIN } });
      if (adminCount > 0) {
        throw new ForbiddenError(
          'Only one administrator account is allowed. Ask your administrator for your Employee Code and Passkey to sign in.'
        );
      }

      const existing = await tx.user.findUnique({ where: { email: dto.email } });
      if (existing) {
        throw new ConflictError(`User with email '${dto.email}' already exists`);
      }

      return tx.user.create({
        data: {
          email: dto.email,
          passwordHash,
          name: dto.name,
          role: UserRole.ADMIN,
        },
      });
    }, { isolationLevel: 'Serializable' });

    logger.info(`Bootstrap administrator registered: ${user.email}`);
    return this.buildAuthResponse(user);
  }

  async login(dto: LoginDto): Promise<AuthResponse> {
    const user = await prisma.user.findFirst({
      where: { email: { equals: dto.email.trim(), mode: 'insensitive' } },
    });
    if (!user || !user.isActive || !user.passwordHash) {
      throw new UnauthorizedError('Invalid credentials');
    }

    if (user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER) {
      throw new UnauthorizedError('Staff members should sign in using their Employee Code and Passkey.');
    }

    const isValidPassword = await bcrypt.compare(dto.password, user.passwordHash);
    if (!isValidPassword) {
      throw new UnauthorizedError('Invalid credentials');
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    logger.info(`Admin logged in: ${user.email}`);
    return this.buildAuthResponse(user);
  }

  async loginWithPasskey(dto: PasskeyLoginDto): Promise<AuthResponse> {
    const cleanCode = dto.employeeCode.trim();
    const cleanPasskey = dto.passkey.trim();

    if (!cleanCode || !cleanPasskey) {
      throw new ValidationError('Employee Code and Passkey are required');
    }

    const employee = await prisma.employee.findFirst({
      where: { employeeCode: { equals: cleanCode, mode: 'insensitive' } },
    });

    if (!employee || !employee.isActive) {
      throw new UnauthorizedError('Invalid Employee Code or Passkey');
    }

    const users = await prisma.user.findMany({
      where: { employeeId: employee.id },
      orderBy: { createdAt: 'asc' },
    });

    if (users.length === 0) {
      throw new UnauthorizedError(
        'No passkey is configured for this Employee Code yet. Ask your administrator to set your passkey.'
      );
    }

    if (users.every((u) => u.role === UserRole.ADMIN)) {
      throw new UnauthorizedError('Administrators must sign in on the Admin Login tab.');
    }

    const staffUsers = users.filter((u) => u.role !== UserRole.ADMIN);
    const activeStaffUsers = staffUsers.filter((u) => u.isActive);
    const user =
      activeStaffUsers.find((u) => Boolean(u.passwordHash)) ??
      activeStaffUsers[0] ??
      staffUsers[0];

    if (!user || !user.isActive) {
      throw new UnauthorizedError('Invalid Employee Code or Passkey');
    }

    if (!user.passwordHash) {
      throw new UnauthorizedError(
        'No passkey is configured for this Employee Code yet. Ask your administrator to set your passkey.'
      );
    }

    const isValidPasskey = await bcrypt.compare(cleanPasskey, user.passwordHash);
    if (!isValidPasskey) {
      throw new UnauthorizedError('Invalid Employee Code or Passkey');
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    logger.info(`Staff logged in with Employee Code: ${employee.employeeCode} (${employee.name})`);
    return this.buildAuthResponse(user);
  }

  async refreshToken(token: string): Promise<AuthTokens> {
    try {
      const payload = jwt.verify(token, config.jwt.refreshSecret) as JwtPayload;
      const user = await prisma.user.findUnique({ where: { id: payload.userId } });
      if (!user || !user.isActive) {
        throw new UnauthorizedError('User not found or inactive');
      }
      const newPayload: JwtPayload = {
        userId: user.id,
        email: user.email,
        role: user.role,
        employeeId: user.employeeId ?? undefined,
        telegramId: user.telegramId ?? undefined,
      };
      return generateTokens(newPayload);
    } catch {
      throw new UnauthorizedError('Invalid or expired refresh token');
    }
  }

  async getMe(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        telegramId: true,
        employeeId: true,
        usualTimeIn: true,
        usualTimeOut: true,
        graceMinutes: true,
        lastLoginAt: true,
        createdAt: true,
        employee: {
          select: {
            id: true,
            name: true,
            employeeCode: true,
            telegramId: true,
            telegramUsername: true,
            department: true,
            position: true,
            annualLeaveQuota: true,
            workSchedules: { orderBy: { weekday: 'asc' } },
          },
        },
      },
    });
    if (!user) throw new NotFoundError('User', userId);
    return user;
  }

  async updateMySchedule(
    userId: string,
    dto: {
      usualTimeIn: string;
      usualTimeOut: string;
      graceMinutes?: number;
      workdays?: Weekday[];
    }
  ) {
    const graceMinutes = dto.graceMinutes ?? 5;
    const defaultWorkdays: Weekday[] = dto.workdays && dto.workdays.length > 0
      ? dto.workdays
      : [Weekday.MONDAY, Weekday.TUESDAY, Weekday.WEDNESDAY, Weekday.THURSDAY, Weekday.FRIDAY];

    // 1. Update User DB record directly
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        usualTimeIn: dto.usualTimeIn,
        usualTimeOut: dto.usualTimeOut,
        graceMinutes,
      },
      include: {
        employee: {
          include: { workSchedules: true },
        },
      },
    });

    // 2. If user has employee linked (or matching employee by telegramId or email), sync work_schedules
    let targetEmployeeId = updatedUser.employeeId;
    if (!targetEmployeeId && updatedUser.telegramId) {
      const emp = await prisma.employee.findUnique({ where: { telegramId: updatedUser.telegramId } });
      if (emp) {
        targetEmployeeId = emp.id;
        await prisma.user.update({
          where: { id: userId },
          data: { employeeId: emp.id },
        });
      }
    }

    if (targetEmployeeId) {
      const allWeekdays = [
        Weekday.MONDAY,
        Weekday.TUESDAY,
        Weekday.WEDNESDAY,
        Weekday.THURSDAY,
        Weekday.FRIDAY,
        Weekday.SATURDAY,
        Weekday.SUNDAY,
      ];

      // Update work schedules in database for this employee
      await prisma.$transaction(async (tx) => {
        await tx.workSchedule.deleteMany({ where: { employeeId: targetEmployeeId! } });
        await tx.workSchedule.createMany({
          data: allWeekdays.map((weekday) => ({
            employeeId: targetEmployeeId!,
            weekday,
            isWorkday: defaultWorkdays.includes(weekday),
            scheduledInTime: dto.usualTimeIn,
            scheduledOutTime: dto.usualTimeOut,
            isOvernightShift: false,
            graceMinutes,
          })),
        });
      });

      await this.calculator.recalculateEmployeeRecords(targetEmployeeId);

      logger.info(
        `User ${updatedUser.name} (${userId}) updated usual schedule in User DB to ${dto.usualTimeIn} - ${dto.usualTimeOut} and synchronized with Employee ${targetEmployeeId}`
      );
    } else {
      logger.info(
        `User ${updatedUser.name} (${userId}) updated usual schedule in User DB to ${dto.usualTimeIn} - ${dto.usualTimeOut}`
      );
    }

    return this.getMe(userId);
  }
}
