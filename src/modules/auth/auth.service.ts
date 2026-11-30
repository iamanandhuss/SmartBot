import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { UnauthorizedError, ConflictError, NotFoundError, ValidationError } from '../../middleware/error.middleware';
import { JwtPayload } from '../../middleware/auth.middleware';
import { Employee, UserRole, Weekday } from '@prisma/client';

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

function normalizePhoneDigits(value: string): string {
  return value.replace(/\D/g, '');
}

function phonesMatch(a?: string | null, b?: string | null): boolean {
  const da = a ? normalizePhoneDigits(a) : '';
  const db = b ? normalizePhoneDigits(b) : '';
  if (da.length < 7 || db.length < 7) return false;
  if (da === db) return true;
  return da.length >= 10 && db.length >= 10 && da.slice(-10) === db.slice(-10);
}

function isPlaceholderName(name?: string | null): boolean {
  if (!name || !name.trim()) return true;
  const trimmed = name.trim();
  return /^Telegram User \d+$/i.test(trimmed) || trimmed.startsWith('@');
}

function buildDefaultSchedules() {
  return [
    { weekday: Weekday.MONDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
    { weekday: Weekday.TUESDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
    { weekday: Weekday.WEDNESDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
    { weekday: Weekday.THURSDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
    { weekday: Weekday.FRIDAY, isWorkday: true, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
    { weekday: Weekday.SATURDAY, isWorkday: false, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
    { weekday: Weekday.SUNDAY, isWorkday: false, scheduledInTime: '09:00', scheduledOutTime: '18:00', graceMinutes: 5 },
  ];
}

function isPublicHttpsUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host.includes('.');
  } catch {
    return false;
  }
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

  private async findEmployeeByPhone(
    client: Pick<typeof prisma, 'employee'>,
    rawPhone: string,
    onlyUnlinked = false
  ) {
    if (normalizePhoneDigits(rawPhone).length < 7) return null;
    const candidates = await client.employee.findMany({
      where: {
        phone: { not: null },
        ...(onlyUnlinked ? { telegramId: null } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });

    const matches = candidates.filter((emp) => phonesMatch(emp.phone, rawPhone));
    if (matches.length === 0) return null;
    return matches.find((emp) => Boolean(emp.telegramId)) ?? matches[0];
  }

  private async resolveEmployeeAndTelegramId(identifier: string): Promise<{
    targetTelegramId: string | null;
    matchedUnlinkedEmployee: { id: string; name: string } | null;
  }> {
    const trimmed = identifier.trim();
    const clean = trimmed.replace(/^@/, '');

    // 1. Exact telegramId, @username, or email match on Employee
    const employeesByIdentity = await prisma.employee.findMany({
      where: {
        OR: [
          { telegramId: clean },
          { telegramUsername: { equals: clean, mode: 'insensitive' } },
          { email: { equals: clean, mode: 'insensitive' } },
        ],
      },
      orderBy: { createdAt: 'asc' },
    });

    let matchedEmployee: Employee | null =
      employeesByIdentity.find((e) => Boolean(e.telegramId)) ?? employeesByIdentity[0] ?? null;

    // 2. Normalized phone match on Employee (e.g. +91 9876543210 or 9876543210)
    if (!matchedEmployee && normalizePhoneDigits(trimmed).length >= 7) {
      matchedEmployee = await this.findEmployeeByPhone(prisma as any, trimmed, false);
    }

    if (matchedEmployee?.telegramId) {
      return {
        targetTelegramId: matchedEmployee.telegramId,
        matchedUnlinkedEmployee: null,
      };
    }

    // 3. Fallback: check User table by telegramId or email (prefer user with linked telegramId)
    const matchedUser = await prisma.user.findFirst({
      where: {
        OR: [
          { telegramId: clean },
          { email: { equals: clean, mode: 'insensitive' } },
        ],
        telegramId: { not: null },
      },
    });

    if (matchedUser?.telegramId) {
      return {
        targetTelegramId: matchedUser.telegramId,
        matchedUnlinkedEmployee: null,
      };
    }

    if (matchedEmployee) {
      return {
        targetTelegramId: null,
        matchedUnlinkedEmployee: { id: matchedEmployee.id, name: matchedEmployee.name },
      };
    }

    // 4. Plain digits might be a raw Telegram User ID whose DB row doesn't exist yet
    // (for example, after a DB reset or before /start), OR an unlinked phone number.
    // We NEVER create DB records here; Telegram delivery verification decides validity.
    if (/^\d{5,15}$/.test(trimmed)) {
      return {
        targetTelegramId: trimmed,
        matchedUnlinkedEmployee: null,
      };
    }

    return {
      targetTelegramId: null,
      matchedUnlinkedEmployee: null,
    };
  }

  private async generateNextEmployeeCode(tx: any): Promise<string> {
    const existing = await tx.employee.findMany({
      select: { employeeCode: true },
    });
    let maxNum = 0;
    for (const row of existing) {
      const m = /^EMP(\d+)$/i.exec(row.employeeCode || '');
      if (m) {
        const num = parseInt(m[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }
    return `EMP${String(maxNum + 1).padStart(3, '0')}`;
  }

  async issueTelegramLoginCode(telegramId: string): Promise<{
    id: string;
    code: string;
    expiresAt: Date;
  }> {
    const cleanId = String(telegramId).trim();
    const code = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    await prisma.telegramLoginCode.updateMany({
      where: { telegramId: cleanId, used: false },
      data: { used: true },
    });

    const record = await prisma.telegramLoginCode.create({
      data: {
        telegramId: cleanId,
        code,
        expiresAt,
      },
    });

    return { id: record.id, code, expiresAt };
  }

  async findOrCreateUserForTelegram(
    telegramId: string,
    profile?: { name?: string; username?: string; phone?: string }
  ): Promise<AuthResponse> {
    const cleanId = String(telegramId).trim();
    if (!/^\d+$/.test(cleanId)) {
      throw new ValidationError('Invalid Telegram User ID');
    }

    const cleanUsername = profile?.username?.trim().replace(/^@/, '') || undefined;
    const cleanPhone = profile?.phone?.trim() || undefined;
    const cleanProfileName = profile?.name?.trim() || undefined;
    const displayName = cleanProfileName || (cleanUsername ? `@${cleanUsername}` : undefined);
    const fallbackEmail = `tg_${cleanId}@attendance.local`;

    let authenticatedUser: any = null;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        authenticatedUser = await prisma.$transaction(
          async (tx) => {
            // 1. Check if a User already owns this telegramId
            let user = await tx.user.findUnique({
              where: { telegramId: cleanId },
            });

            // 2. Resolve Employee (at most ONE per Telegram user, prioritizing linked records)
            let employee = user?.employeeId
              ? await tx.employee.findUnique({ where: { id: user.employeeId } })
              : null;

            if (!employee) {
              employee = await tx.employee.findUnique({ where: { telegramId: cleanId } });
            }

            if (!employee && cleanUsername) {
              employee = await tx.employee.findFirst({
                where: {
                  telegramId: null,
                  telegramUsername: { equals: cleanUsername, mode: 'insensitive' },
                },
                orderBy: { createdAt: 'asc' },
              });
            }

            if (!employee && cleanPhone) {
              employee = await this.findEmployeeByPhone(tx as any, cleanPhone, true);
            }

            if (employee) {
              const empUpdates: Record<string, any> = {};
              if (!employee.telegramId) empUpdates.telegramId = cleanId;
              if (cleanUsername && cleanUsername !== employee.telegramUsername) {
                empUpdates.telegramUsername = cleanUsername;
              }
              if (cleanPhone && !employee.phone) {
                empUpdates.phone = cleanPhone;
              }
              if (displayName && !isPlaceholderName(displayName) && isPlaceholderName(employee.name)) {
                empUpdates.name = displayName;
              }

              if (Object.keys(empUpdates).length > 0) {
                employee = await tx.employee.update({
                  where: { id: employee.id },
                  data: empUpdates,
                });
              }
            } else {
              const employeeCode = await this.generateNextEmployeeCode(tx);
              employee = await tx.employee.create({
                data: {
                  name: displayName || `Telegram User ${cleanId}`,
                  employeeCode,
                  telegramId: cleanId,
                  telegramUsername: cleanUsername || null,
                  phone: cleanPhone || null,
                  email: fallbackEmail,
                  department: 'General',
                  position: 'Staff',
                  workSchedules: {
                    create: buildDefaultSchedules(),
                  },
                },
              });
              logger.info(
                `Auto-created Employee record for Telegram user ${cleanId}: ${employee.name} (${employee.employeeCode})`
              );
            }

            // 3. Resolve ONE User for (cleanId, employee) without ever creating duplicates
            if (!user) {
              user = await tx.user.findFirst({
                where: { employeeId: employee.id },
                orderBy: { createdAt: 'asc' },
              });
            }

            if (!user && employee.email) {
              const byEmpEmail = await tx.user.findUnique({ where: { email: employee.email } });
              if (byEmpEmail && (!byEmpEmail.telegramId || byEmpEmail.telegramId === cleanId)) {
                user = byEmpEmail;
              }
            }

            if (!user) {
              const byFallbackEmail = await tx.user.findUnique({ where: { email: fallbackEmail } });
              if (byFallbackEmail && (!byFallbackEmail.telegramId || byFallbackEmail.telegramId === cleanId)) {
                user = byFallbackEmail;
              }
            }

            if (user) {
              const preservedRole =
                user.role === UserRole.ADMIN || user.role === UserRole.MANAGER
                  ? user.role
                  : user.email === 'admin@attendance.com'
                    ? UserRole.ADMIN
                    : UserRole.VIEWER;

              const preferredName =
                !isPlaceholderName(employee.name)
                  ? employee.name
                  : !isPlaceholderName(user.name)
                    ? user.name
                    : employee.name;

              return tx.user.update({
                where: { id: user.id },
                data: {
                  telegramId: cleanId,
                  employeeId: employee.id,
                  name: preferredName,
                  role: preservedRole,
                  usualTimeIn: user.usualTimeIn || '09:00',
                  usualTimeOut: user.usualTimeOut || '18:00',
                  isActive: true,
                  lastLoginAt: new Date(),
                },
              });
            }

            let targetEmail = fallbackEmail;
            if (employee.email && employee.email !== fallbackEmail) {
              const emailTaken = await tx.user.findUnique({ where: { email: employee.email } });
              if (!emailTaken) {
                targetEmail = employee.email;
              }
            }

            const createdUser = await tx.user.create({
              data: {
                email: targetEmail,
                name: employee.name,
                role: UserRole.VIEWER,
                telegramId: cleanId,
                employeeId: employee.id,
                usualTimeIn: '09:00',
                usualTimeOut: '18:00',
                graceMinutes: 5,
                lastLoginAt: new Date(),
              },
            });
            logger.info(`Auto-created User account for Telegram user ${cleanId}: ${createdUser.name}`);
            return createdUser;
          },
          { isolationLevel: 'Serializable' }
        );
        break;
      } catch (err: any) {
        const retryable = err?.code === 'P2034' || err?.code === 'P2002';
        if (retryable && attempt < maxAttempts) {
          continue;
        }
        throw err;
      }
    }

    logger.info(
      `Telegram user authenticated: ${authenticatedUser.name} (Telegram: ${cleanId}, EmployeeId: ${authenticatedUser.employeeId}, Role: ${authenticatedUser.role})`
    );
    return this.buildAuthResponse(authenticatedUser);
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
    delivered: boolean;
    message: string;
    telegramId: string;
    maskedId: string;
  }> {
    const trimmed = identifier.trim();
    if (!trimmed) {
      throw new ValidationError('Telegram User ID, @username, or phone number is required');
    }

    const { targetTelegramId, matchedUnlinkedEmployee } = await this.resolveEmployeeAndTelegramId(trimmed);

    if (matchedUnlinkedEmployee) {
      throw new ValidationError(
        `Employee "${matchedUnlinkedEmployee.name}" is not linked to Telegram yet. Open @Chammandhibot in Telegram, press Start, and send /login (or tap Link Phone).`
      );
    }

    if (!targetTelegramId) {
      const looksLikePhone = /^\+?[\d\s\-().]{6,}$/.test(trimmed);
      if (looksLikePhone) {
        throw new ValidationError(
          'Telegram bots cannot send messages to an unlinked phone number. Open @Chammandhibot in Telegram, tap Start to get your 6-digit login code (or tap Link Phone first).'
        );
      }
      throw new ValidationError(
        `No linked Telegram account found for "${trimmed}". Open @Chammandhibot in Telegram and tap Start (or send /login) to get your 6-digit code.`
      );
    }

    const issued = await this.issueTelegramLoginCode(targetTelegramId);

    try {
      const { getTelegramBotService } = await import('../telegram/telegram.service');
      const botService = getTelegramBotService();
      const frontendUrl = config.frontendUrl.replace(/\/$/, '');
      const loginLink = `${frontendUrl}/login?tgId=${encodeURIComponent(targetTelegramId)}&code=${issued.code}`;
      const extraOptions: Record<string, any> = { parse_mode: 'Markdown' };

      if (isPublicHttpsUrl(frontendUrl)) {
        const { Markup } = await import('telegraf');
        extraOptions.reply_markup = Markup.inlineKeyboard([
          [Markup.button.url('🚀 1-Tap Sign In to Dashboard', loginLink)],
        ]).reply_markup;
      }

      await botService.getBotInstance().telegram.sendMessage(
        targetTelegramId,
        `🔐 *AttendanceAI Login Code*\n\n` +
        `Your 6-digit verification code is:\n\n` +
        `👉 *\`${issued.code}\`*\n\n` +
        `⏰ Valid for 5 minutes.\n` +
        `Enter this code on the web login page (or tap the button below) to log in.`,
        extraOptions
      );
      logger.info(`Sent Telegram login code to user ${targetTelegramId}`);
    } catch (err: any) {
      logger.warn(`Could not deliver Telegram login code to ${targetTelegramId}: ${err?.message || err}`);
      await prisma.telegramLoginCode.delete({ where: { id: issued.id } }).catch(() => {});
      throw new ValidationError(
        `Could not message Telegram ID "${targetTelegramId}" — note that Telegram bots cannot message phone numbers directly or accounts that haven't pressed Start on @Chammandhibot yet. Open @Chammandhibot in Telegram and tap Start / /login to get your code.`
      );
    }

    const maskedId =
      targetTelegramId.length > 4
        ? targetTelegramId.slice(0, 2) + '••••' + targetTelegramId.slice(-2)
        : targetTelegramId;

    return {
      success: true,
      delivered: true,
      message: `A 6-digit login code was sent to your Telegram account (${maskedId}).`,
      telegramId: targetTelegramId,
      maskedId,
    };
  }

  async verifyTelegramLoginCode(
    inputOrTelegramId: string | { telegramId?: string; identifier?: string; code: string },
    legacyCode?: string
  ): Promise<AuthResponse> {
    const params =
      typeof inputOrTelegramId === 'string'
        ? { telegramId: inputOrTelegramId, code: legacyCode || '' }
        : inputOrTelegramId;

    const cleanCode = String(params.code || '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new ValidationError('Valid 6-digit login code is required');
    }

    let resolvedTgId = params.telegramId?.trim() || '';
    if (!resolvedTgId && params.identifier?.trim()) {
      const resolved = await this.resolveEmployeeAndTelegramId(params.identifier.trim());
      resolvedTgId = resolved.targetTelegramId || '';
      if (!resolvedTgId) {
        throw new UnauthorizedError('Invalid or expired login code. Please request a new code.');
      }
    }

    let record: { id: string; telegramId: string } | null = null;
    const now = new Date();

    if (resolvedTgId) {
      record = await prisma.telegramLoginCode.findFirst({
        where: {
          telegramId: resolvedTgId,
          code: cleanCode,
          used: false,
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: 'desc' },
      });
    } else {
      const matches = await prisma.telegramLoginCode.findMany({
        where: {
          code: cleanCode,
          used: false,
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: 'desc' },
        take: 2,
      });

      if (matches.length > 1) {
        throw new ValidationError(
          'Multiple active login codes matched. Please include your Telegram User ID or @username.'
        );
      }
      record = matches[0] ?? null;
    }

    if (!record) {
      throw new UnauthorizedError(
        'Invalid or expired login code. Please get a fresh code from @Chammandhibot.'
      );
    }

    const claimed = await prisma.telegramLoginCode.updateMany({
      where: { id: record.id, used: false },
      data: { used: true },
    });

    if (claimed.count === 0) {
      throw new UnauthorizedError('This login code has already been used. Please get a new code.');
    }

    return this.findOrCreateUserForTelegram(record.telegramId);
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
