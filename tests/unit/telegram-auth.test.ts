const mockSendMessage = jest.fn();

jest.mock('../../src/modules/telegram/telegram.service', () => ({
  getTelegramBotService: () => ({
    getBotInstance: () => ({
      telegram: {
        sendMessage: mockSendMessage,
      },
    }),
  }),
}));

jest.mock('../../src/config/database', () => ({
  prisma: {
    $transaction: jest.fn(),
    employee: {
      findMany: jest.fn(),
    },
    user: {
      findFirst: jest.fn(),
    },
    telegramLoginCode: {
      updateMany: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      delete: jest.fn(),
    },
  },
}));

jest.mock('bcryptjs', () => ({ hash: jest.fn(), compare: jest.fn() }));
jest.mock('jsonwebtoken', () => ({ sign: jest.fn().mockReturnValue('mock-jwt-token') }));
jest.mock('../../src/config/env', () => ({
  config: {
    isDev: false,
    frontendUrl: 'https://smart-bot-frontend.vercel.app',
    jwt: {
      secret: 'test-secret',
      expiresIn: '15m',
      refreshSecret: 'test-refresh-secret',
      refreshExpiresIn: '30d',
    },
    telegram: {
      botToken: '123:test-bot-token',
    },
  },
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prisma } from '../../src/config/database';
import { AuthService } from '../../src/modules/auth/auth.service';
import { UserRole } from '@prisma/client';

const mockPrisma = prisma as any;

describe('Telegram authentication flow (AuthService)', () => {
  const service = new AuthService();

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.telegramLoginCode.updateMany.mockResolvedValue({ count: 0 });
  });

  describe('requestTelegramLoginCode', () => {
    it('does not create any Employee/User and rolls back the OTP when Telegram rejects delivery (e.g. unstarted phone/ID)', async () => {
      mockPrisma.employee.findMany.mockResolvedValue([]);
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.telegramLoginCode.create.mockResolvedValue({
        id: 'code-temp-1',
        telegramId: '7356941552',
        code: '123456',
      });
      mockPrisma.telegramLoginCode.delete.mockResolvedValue({ id: 'code-temp-1' });
      mockSendMessage.mockRejectedValue(new Error('400: Bad Request: chat not found'));

      await expect(service.requestTelegramLoginCode('7356941552')).rejects.toThrow(
        /Could not message Telegram ID "7356941552"/
      );

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.telegramLoginCode.delete).toHaveBeenCalledWith({
        where: { id: 'code-temp-1' },
      });
    });

    it('rejects formatted unlinked phone numbers cleanly without creating records', async () => {
      mockPrisma.employee.findMany.mockResolvedValue([]);
      mockPrisma.user.findFirst.mockResolvedValue(null);

      await expect(service.requestTelegramLoginCode('+91 73569-41552')).rejects.toThrow(
        /Telegram bots cannot send messages to an unlinked phone number/
      );

      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockPrisma.telegramLoginCode.create).not.toHaveBeenCalled();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('resolves an employee by normalized phone number and delivers a 1-tap login button', async () => {
      mockPrisma.employee.findMany
        .mockResolvedValueOnce([]) // identity query
        .mockResolvedValueOnce([
          {
            id: 'emp-1',
            name: 'Anandhu',
            telegramId: '7990298975',
            phone: '+91 9876543210',
          },
        ]);
      mockPrisma.telegramLoginCode.create.mockResolvedValue({
        id: 'code-1',
        telegramId: '7990298975',
        code: '654321',
      });
      mockSendMessage.mockResolvedValue({ message_id: 42 });

      const result = await service.requestTelegramLoginCode('9876543210');

      expect(result.delivered).toBe(true);
      expect(result.telegramId).toBe('7990298975');
      expect(mockSendMessage).toHaveBeenCalledTimes(1);
      expect(mockSendMessage.mock.calls[0][0]).toBe('7990298975');
      expect(mockSendMessage.mock.calls[0][2]?.reply_markup?.inline_keyboard?.[0]?.[0]?.url).toContain(
        'https://smart-bot-frontend.vercel.app/login?tgId=7990298975&code='
      );
    });
  });

  describe('verifyTelegramLoginCode & findOrCreateUserForTelegram', () => {
    it('allows verifying a unique 6-digit bot code without passing telegramId', async () => {
      mockPrisma.telegramLoginCode.findMany.mockResolvedValue([
        { id: 'code-bot-1', telegramId: '7990298975', code: '246810' },
      ]);
      mockPrisma.telegramLoginCode.updateMany.mockResolvedValue({ count: 1 });

      const existingEmployee = {
        id: 'emp-1',
        name: 'Anandhu',
        employeeCode: 'EMP001',
        telegramId: '7990298975',
        telegramUsername: 'anandhu',
        phone: null,
        email: 'anandhu@example.com',
        department: 'Eng',
        position: 'Dev',
        workSchedules: [],
      };
      const existingAdminUser = {
        id: 'usr-admin-1',
        email: 'anandhu@example.com',
        name: 'Anandhu',
        role: UserRole.ADMIN,
        telegramId: '7990298975',
        employeeId: 'emp-1',
        usualTimeIn: '09:00',
        usualTimeOut: '18:00',
        graceMinutes: 5,
      };

      const tx = {
        user: {
          findUnique: jest.fn().mockResolvedValue(existingAdminUser),
          findFirst: jest.fn(),
          update: jest.fn().mockResolvedValue(existingAdminUser),
          create: jest.fn(),
        },
        employee: {
          findUnique: jest.fn().mockResolvedValue(existingEmployee),
          findFirst: jest.fn(),
          findMany: jest.fn(),
          update: jest.fn(),
          create: jest.fn(),
        },
      };
      mockPrisma.$transaction.mockImplementation((cb: any) => cb(tx));
      (prisma as any).employee.findUnique = jest.fn().mockResolvedValue(existingEmployee);

      const authRes = await service.verifyTelegramLoginCode({ code: '246810' });

      expect(authRes.user.id).toBe('usr-admin-1');
      expect(authRes.user.role).toBe(UserRole.ADMIN);
      expect(tx.employee.create).not.toHaveBeenCalled();
      expect(tx.user.create).not.toHaveBeenCalled();
    });

    it('creates at most one Employee + User on first verified login and increments max EMP code safely', async () => {
      const tx = {
        user: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest.fn(),
          create: jest.fn().mockImplementation(({ data }) =>
            Promise.resolve({ id: 'usr-new', ...data })
          ),
        },
        employee: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([
            { employeeCode: 'EMP001' },
            { employeeCode: 'EMP004' },
          ]),
          update: jest.fn(),
          create: jest.fn().mockImplementation(({ data }) =>
            Promise.resolve({ id: 'emp-new', ...data })
          ),
        },
      };
      mockPrisma.$transaction.mockImplementation((cb: any) => cb(tx));
      (prisma as any).employee.findUnique = jest.fn().mockResolvedValue({
        id: 'emp-new',
        name: 'Maya Patel',
        employeeCode: 'EMP005',
        telegramId: '888777666',
        telegramUsername: 'mayap',
        workSchedules: [],
      });

      const res = await service.findOrCreateUserForTelegram('888777666', {
        name: 'Maya Patel',
        username: 'mayap',
      });

      expect(tx.employee.create).toHaveBeenCalledTimes(1);
      expect(tx.employee.create.mock.calls[0][0].data.employeeCode).toBe('EMP005');
      expect(tx.user.create).toHaveBeenCalledTimes(1);
      expect(res.user.role).toBe(UserRole.VIEWER);
      expect(res.user.employee?.employeeCode).toBe('EMP005');
    });

    it('links a Telegram login to a pre-existing Employee by username instead of creating a second Employee/User', async () => {
      const preCreatedEmployee = {
        id: 'emp-existing',
        name: 'Ravi Kumar',
        employeeCode: 'EMP002',
        telegramId: null,
        telegramUsername: 'ravikumar',
        phone: null,
        email: 'ravi@company.com',
      };
      const updatedEmployee = { ...preCreatedEmployee, telegramId: '555444333' };
      const preCreatedPortalUser = {
        id: 'usr-existing',
        email: 'ravi@company.com',
        name: 'Ravi Kumar',
        role: UserRole.MANAGER,
        telegramId: null,
        employeeId: 'emp-existing',
        usualTimeIn: '09:30',
        usualTimeOut: '18:30',
        graceMinutes: 10,
      };

      const tx = {
        user: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue(preCreatedPortalUser),
          update: jest.fn().mockImplementation(({ data }) =>
            Promise.resolve({ ...preCreatedPortalUser, ...data })
          ),
          create: jest.fn(),
        },
        employee: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue(preCreatedEmployee),
          findMany: jest.fn(),
          update: jest.fn().mockResolvedValue(updatedEmployee),
          create: jest.fn(),
        },
      };
      mockPrisma.$transaction.mockImplementation((cb: any) => cb(tx));
      (prisma as any).employee.findUnique = jest.fn().mockResolvedValue({
        ...updatedEmployee,
        workSchedules: [],
      });

      const res = await service.findOrCreateUserForTelegram('555444333', {
        name: 'Ravi K',
        username: 'ravikumar',
      });

      expect(tx.employee.create).not.toHaveBeenCalled();
      expect(tx.employee.update).toHaveBeenCalledWith({
        where: { id: 'emp-existing' },
        data: { telegramId: '555444333' },
      });
      expect(tx.user.create).not.toHaveBeenCalled();
      expect(res.user.id).toBe('usr-existing');
      expect(res.user.role).toBe(UserRole.MANAGER);
    });
  });
});
