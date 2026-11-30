import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { NotFoundError, ConflictError, ValidationError } from '../../middleware/error.middleware';
import { Weekday } from '../../types/prisma-shim';

export interface CreateEmployeeDto {
  name: string;
  employeeCode: string;
  telegramId?: string;
  telegramUsername?: string;
  email?: string;
  phone?: string;
  department?: string;
  position?: string;
  schedule: Array<{
    weekday: Weekday;
    isWorkday: boolean;
    scheduledInTime: string;  // "HH:MM"
    scheduledOutTime: string; // "HH:MM"
    isOvernightShift?: boolean;
    graceMinutes?: number;
  }>;
}

export interface UpdateEmployeeDto extends Partial<Omit<CreateEmployeeDto, 'employeeCode' | 'schedule'>> {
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

export class EmployeeService {
  async create(dto: CreateEmployeeDto) {
    // Check duplicates
    const existing = await prisma.employee.findFirst({
      where: { OR: [
        { employeeCode: dto.employeeCode },
        ...(dto.telegramId ? [{ telegramId: dto.telegramId }] : []),
        ...(dto.email ? [{ email: dto.email }] : []),
      ]},
    });
    if (existing) {
      throw new ConflictError('An employee with this code, Telegram ID, or email already exists');
    }

    if (dto.schedule) validateSchedule(dto.schedule);

    const employee = await prisma.employee.create({
      data: {
        name: dto.name,
        employeeCode: dto.employeeCode,
        telegramId: dto.telegramId,
        telegramUsername: dto.telegramUsername,
        email: dto.email,
        phone: dto.phone,
        department: dto.department,
        position: dto.position,
        workSchedules: dto.schedule
          ? { create: dto.schedule.map((s) => ({
              weekday: s.weekday,
              isWorkday: s.isWorkday,
              scheduledInTime: s.scheduledInTime,
              scheduledOutTime: s.scheduledOutTime,
              isOvernightShift: s.isOvernightShift ?? false,
              graceMinutes: s.graceMinutes ?? 5,
            }))}
          : undefined,
      },
      include: { workSchedules: true },
    });

    logger.info(`Employee created: ${employee.name} (${employee.employeeCode})`);
    return employee;
  }

  async findAll(opts: EmployeeListOptions = {}) {
    const { page = 1, limit = 20, search, isActive, department } = opts;
    const skip = (page - 1) * limit;

    const where = {
      ...(typeof isActive === 'boolean' ? { isActive } : {}),
      ...(department ? { department } : {}),
      ...(search ? {
        OR: [
          { name: { contains: search, mode: 'insensitive' as const } },
          { employeeCode: { contains: search, mode: 'insensitive' as const } },
          { telegramUsername: { contains: search, mode: 'insensitive' as const } },
        ],
      } : {}),
    };

    const [employees, total] = await Promise.all([
      prisma.employee.findMany({
        where,
        include: { workSchedules: true },
        skip,
        take: limit,
        orderBy: { name: 'asc' },
      }),
      prisma.employee.count({ where }),
    ]);

    return { employees, total, page, limit };
  }

  async findById(id: string) {
    const employee = await prisma.employee.findUnique({
      where: { id },
      include: { workSchedules: { orderBy: { weekday: 'asc' } } },
    });
    if (!employee) throw new NotFoundError('Employee', id);
    return employee;
  }

  async findByTelegramId(telegramId: string) {
    return prisma.employee.findUnique({
      where: { telegramId },
      include: { workSchedules: true },
    });
  }

  async update(id: string, dto: UpdateEmployeeDto) {
    await this.findById(id); // Ensure exists

    if (dto.schedule) validateSchedule(dto.schedule);

    const employee = await prisma.$transaction(async (tx) => {
      // Update schedule: delete existing, recreate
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

      return tx.employee.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.telegramId !== undefined ? { telegramId: dto.telegramId } : {}),
          ...(dto.telegramUsername !== undefined ? { telegramUsername: dto.telegramUsername } : {}),
          ...(dto.email !== undefined ? { email: dto.email } : {}),
          ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
          ...(dto.department !== undefined ? { department: dto.department } : {}),
          ...(dto.position !== undefined ? { position: dto.position } : {}),
        },
        include: { workSchedules: true },
      });
    });

    logger.info(`Employee updated: ${employee.name} (${id})`);
    return employee;
  }

  async deactivate(id: string) {
    await this.findById(id);
    return prisma.employee.update({ where: { id }, data: { isActive: false } });
  }

  async activate(id: string) {
    await this.findById(id);
    return prisma.employee.update({ where: { id }, data: { isActive: true } });
  }

  async getScheduleForDate(employeeId: string, date: Date) {
    const days = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'] as Weekday[];
    const weekday = days[date.getUTCDay()];
    return prisma.workSchedule.findUnique({
      where: { employeeId_weekday: { employeeId, weekday } },
    });
  }
}
