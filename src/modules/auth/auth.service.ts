import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { UnauthorizedError, ConflictError, NotFoundError } from '../../middleware/error.middleware';
import { JwtPayload } from '../../middleware/auth.middleware';
import { UserRole, Weekday } from '@prisma/client';

const SALT_ROUNDS = 12;

export interface LoginDto {
  email: string;
  password: string;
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

function verifyTelegramWidgetData(data: Record<string, any>, botToken: string): boolean {
  const { hash, ...rest } = data;
  if (!hash) return false;
  // Expire after 24 hours
  if (data.auth_date && Date.now() / 1000 - Number(data.auth_date) > 86400) {
    return false;
  }
  const checkString = Object.keys(rest)
    .filter((k) => rest[k] !== undefined && rest[k] !== null && rest[k] !== '')
    .sort()
    .map((k) => `${k}=${rest[k]}`)
    .join('\n');
  const secretKey = crypto.createHash('sha256').update(botToken).digest();
  const hmac = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');
  return hmac === hash;
}

export class AuthService {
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

  async register(dto: RegisterDto): Promise<AuthResponse> {
    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);
    const user = await prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUnique({ where: { email: dto.email } });
      if (existing) {
        throw new ConflictError(`User with email '${dto.email}' already exists`);
      }

      const accountCount = await tx.user.count();
      return tx.user.create({
        data: {
          email: dto.email,
          passwordHash,
          name: dto.name,
          role: accountCount === 0 ? UserRole.ADMIN : UserRole.VIEWER,
        },
      });
    }, { isolationLevel: 'Serializable' });

    logger.info(`New user registered: ${user.email} (${user.role})`);
    return this.buildAuthResponse(user);
  }

  async login(dto: LoginDto): Promise<AuthResponse> {
    const user = await prisma.user.findUnique({ where: { email: dto.email } });
    if (!user || !user.isActive) {
      throw new UnauthorizedError('Invalid credentials');
    }

    if (!user.passwordHash) {
      throw new UnauthorizedError('Please log in using Telegram for this account');
    }

    const isValidPassword = await bcrypt.compare(dto.password, user.passwordHash);
    if (!isValidPassword) {
      throw new UnauthorizedError('Invalid credentials');
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    logger.info(`User logged in: ${user.email}`);
    return this.buildAuthResponse(user);
  }

  async findOrCreateUserForTelegram(
    telegramId: string,
    profile?: { name?: string; username?: string }
  ): Promise<AuthResponse> {
    const cleanId = String(telegramId).trim();

    // 1. Check if Employee exists with this telegramId
    let employee = await prisma.employee.findUnique({
      where: { telegramId: cleanId },
      include: { workSchedules: true },
    });

    // If no Employee exists for this Telegram ID, IMMEDIATELY CREATE ONE!
    if (!employee) {
      const empCount = await prisma.employee.count();
      const employeeCode = `EMP${String(empCount + 1).padStart(3, '0')}`;
      const defaultName = profile?.name || (profile?.username ? `@${profile.username}` : `Telegram User ${cleanId}`);

      employee = await prisma.employee.create({
        data: {
          name: defaultName,
          employeeCode,
          telegramId: cleanId,
          telegramUsername: profile?.username || undefined,
          email: `tg_${cleanId}@attendance.local`,
          department: 'General',
          position: 'Staff',
          workSchedules: {
            create: [
              { weekday: Weekday.MONDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.TUESDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.WEDNESDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.THURSDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.FRIDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.SATURDAY, isWorkday: false, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.SUNDAY, isWorkday: false, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
            ],
          },
        },
        include: { workSchedules: true },
      });
      logger.info(`Auto-created Employee record for Telegram user ${cleanId}: ${employee.name} (${employee.employeeCode})`);
    }

    // 2. Check if User exists with this telegramId
    let user = await prisma.user.findUnique({
      where: { telegramId: cleanId },
    });

    const email = employee.email || `tg_${cleanId}@attendance.local`;
    const name = employee.name || profile?.name || profile?.username || `Telegram User ${cleanId}`;

    if (!user) {
      const existingByEmail = await prisma.user.findUnique({ where: { email } });
      if (existingByEmail) {
        user = await prisma.user.update({
          where: { id: existingByEmail.id },
          data: {
            telegramId: cleanId,
            employeeId: employee.id,
            role: UserRole.VIEWER,
            usualTimeIn: existingByEmail.usualTimeIn || '09:00',
            usualTimeOut: existingByEmail.usualTimeOut || '18:00',
            lastLoginAt: new Date(),
          },
        });
      } else {
        user = await prisma.user.create({
          data: {
            email,
            name,
            role: UserRole.VIEWER, // Telegram logins are individual user accounts (user-side)
            telegramId: cleanId,
            employeeId: employee.id,
            usualTimeIn: '09:00',
            usualTimeOut: '18:00',
            graceMinutes: 5,
            lastLoginAt: new Date(),
          },
        });
      }
      logger.info(`Auto-created User account for Telegram user ${cleanId}: ${user.name}`);
    } else {
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          employeeId: employee.id,
          name: employee.name || user.name,
          role: user.email === 'admin@attendance.com' ? UserRole.ADMIN : UserRole.VIEWER,
          usualTimeIn: user.usualTimeIn || '09:00',
          usualTimeOut: user.usualTimeOut || '18:00',
          lastLoginAt: new Date(),
        },
      });
    }

    logger.info(`Telegram user authenticated: ${user.name} (Telegram: ${cleanId}, EmployeeId: ${user.employeeId}, Role: ${user.role})`);
    return this.buildAuthResponse(user);
  }

  async telegramWidgetLogin(data: Record<string, any>): Promise<AuthResponse> {
    const { hash, id, first_name, last_name, username } = data;
    if (!hash || !id) {
      throw new UnauthorizedError('Invalid Telegram authentication payload');
    }

    const isValid = verifyTelegramWidgetData(data, config.telegram.botToken);
    if (!isValid) {
      throw new UnauthorizedError('Telegram authentication verification failed (invalid signature)');
    }

    const telegramId = String(id);
    const fullName = [first_name, last_name].filter(Boolean).join(' ');
    return this.findOrCreateUserForTelegram(telegramId, { name: fullName, username });
  }

  async requestTelegramLoginCode(identifier: string): Promise<{
    success: boolean;
    message: string;
    telegramId: string;
    maskedId: string;
    debugCode?: string;
  }> {
    const clean = identifier.trim().replace(/^@/, '');

    let employee = await prisma.employee.findFirst({
      where: {
        OR: [
          { telegramId: clean },
          { telegramUsername: { equals: clean, mode: 'insensitive' } },
        ],
      },
    });

    let targetTelegramId = employee?.telegramId || (/^\d+$/.test(clean) ? clean : null);

    // If identifier is a username or ID and employee doesn't exist yet, immediately create account!
    if (!employee && targetTelegramId) {
      const empCount = await prisma.employee.count();
      const employeeCode = `EMP${String(empCount + 1).padStart(3, '0')}`;
      employee = await prisma.employee.create({
        data: {
          name: `Telegram User ${targetTelegramId}`,
          employeeCode,
          telegramId: targetTelegramId,
          email: `tg_${targetTelegramId}@attendance.local`,
          department: 'General',
          position: 'Staff',
          workSchedules: {
            create: [
              { weekday: Weekday.MONDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.TUESDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.WEDNESDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.THURSDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.FRIDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.SATURDAY, isWorkday: false, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
              { weekday: Weekday.SUNDAY, isWorkday: false, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
            ],
          },
        },
      });

      await prisma.user.upsert({
        where: { telegramId: targetTelegramId },
        create: {
          email: `tg_${targetTelegramId}@attendance.local`,
          name: `Telegram User ${targetTelegramId}`,
          role: UserRole.VIEWER,
          telegramId: targetTelegramId,
          employeeId: employee.id,
          usualTimeIn: '09:00',
          usualTimeOut: '18:00',
          graceMinutes: 5,
        },
        update: {
          employeeId: employee.id,
        },
      });
      logger.info(`Auto-created Employee & User on login code request for Telegram ID ${targetTelegramId}`);
    }

    if (!targetTelegramId) {
      throw new NotFoundError('Telegram User ID or Username', clean);
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

    // Invalidate prior unused codes
    await prisma.telegramLoginCode.updateMany({
      where: { telegramId: targetTelegramId, used: false },
      data: { used: true },
    });

    // Save new code
    await prisma.telegramLoginCode.create({
      data: {
        telegramId: targetTelegramId,
        code,
        expiresAt,
      },
    });

    let delivered = false;
    try {
      const { getTelegramBotService } = await import('../telegram/telegram.service');
      const botService = getTelegramBotService();
      await botService.getBotInstance().telegram.sendMessage(
        targetTelegramId,
        `🔐 *AttendanceAI Login Code*\n\nYour 6-digit verification code is:\n\n*${code}*\n\n⏰ Valid for 5 minutes.\nEnter this code on the web login page to access your attendance dashboard.`,
        { parse_mode: 'Markdown' }
      );
      delivered = true;
      logger.info(`Sent Telegram login code to user ${targetTelegramId}`);
    } catch (err: any) {
      logger.warn(`Could not send direct Telegram message to ${targetTelegramId}: ${err?.message || err}`);
    }

    const maskedId = targetTelegramId.length > 4
      ? targetTelegramId.slice(0, 2) + '••••' + targetTelegramId.slice(-2)
      : targetTelegramId;

    return {
      success: true,
      message: delivered
        ? `A 6-digit login code was sent to your Telegram account (${maskedId}).`
        : `Login code generated for Telegram ID ${maskedId}. Check your Telegram chat with @Chammandhibot or use code in prompt.`,
      telegramId: targetTelegramId,
      maskedId,
      // For ease of development/testing if user hasn't messaged the bot directly yet
      debugCode: config.isDev ? code : undefined,
    };
  }

  async verifyTelegramLoginCode(telegramId: string, code: string): Promise<AuthResponse> {
    const cleanId = String(telegramId).trim();
    const cleanCode = String(code).trim();

    const record = await prisma.telegramLoginCode.findFirst({
      where: {
        telegramId: cleanId,
        code: cleanCode,
        used: false,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!record) {
      throw new UnauthorizedError('Invalid or expired login code. Please request a new code.');
    }

    await prisma.telegramLoginCode.update({
      where: { id: record.id },
      data: { used: true },
    });

    return this.findOrCreateUserForTelegram(cleanId);
  }

  async telegramQuickLogin(telegramId: string): Promise<AuthResponse> {
    const cleanId = String(telegramId).trim();
    return this.findOrCreateUserForTelegram(cleanId);
  }

  async getLinkedTelegramEmployees() {
    return prisma.employee.findMany({
      where: {
        isActive: true,
        telegramId: { not: null },
      },
      select: {
        id: true,
        name: true,
        employeeCode: true,
        telegramId: true,
        telegramUsername: true,
        department: true,
        position: true,
      },
      orderBy: { name: 'asc' },
    });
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
