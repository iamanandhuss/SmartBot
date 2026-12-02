jest.mock('../../src/config/database', () => ({
  prisma: {
    $transaction: jest.fn(),
    employee: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    user: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
  },
}));

const mockBcryptHash = jest.fn().mockResolvedValue('hashed-passkey');
const mockBcryptCompare = jest.fn();
jest.mock('bcryptjs', () => ({
  hash: (...args: any[]) => mockBcryptHash(...args),
  compare: (...args: any[]) => mockBcryptCompare(...args),
}));
jest.mock('jsonwebtoken', () => ({ sign: jest.fn().mockReturnValue('mock-jwt-token') }));
jest.mock('../../src/config/env', () => ({
  config: {
    jwt: {
      secret: 'test-secret',
      expiresIn: '15m',
      refreshSecret: 'test-refresh-secret',
      refreshExpiresIn: '30d',
    },
  },
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prisma } from '../../src/config/database';
import { AuthService } from '../../src/modules/auth/auth.service';
import { EmployeeService } from '../../src/modules/employees/employee.service';
import { UserRole } from '@prisma/client';
import { Weekday } from '../../src/types/prisma-shim';

const mockPrisma = prisma as any;

describe('Employee Code + Passkey Authentication & Classification', () => {
  const authService = new AuthService();
  const employeeService = new EmployeeService();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('AuthService.loginWithPasskey', () => {
    it('authenticates an active employee using case-insensitive employeeCode and valid passkey', async () => {
      const emp = {
        id: 'emp-1',
        name: 'Ravi Kumar',
        employeeCode: 'SALES01',
        isActive: true,
        department: 'Sales',
        position: 'Executive',
        workSchedules: [],
      };
      const viewerUser = {
        id: 'usr-1',
        email: 'sales01@staff.local',
        name: 'Ravi Kumar',
        role: UserRole.VIEWER,
        isActive: true,
        employeeId: 'emp-1',
        passwordHash: 'hashed-passkey',
        usualTimeIn: '09:00',
        usualTimeOut: '18:00',
        graceMinutes: 5,
      };

      mockPrisma.employee.findFirst.mockResolvedValue(emp);
      mockPrisma.user.findMany.mockResolvedValue([viewerUser]);
      mockPrisma.user.update.mockResolvedValue(viewerUser);
      mockPrisma.employee.findUnique.mockResolvedValue(emp);
      mockBcryptCompare.mockResolvedValue(true);

      const res = await authService.loginWithPasskey({
        employeeCode: 'sales01',
        passkey: '4829',
      });

      expect(mockPrisma.employee.findFirst).toHaveBeenCalledWith({
        where: { employeeCode: { equals: 'sales01', mode: 'insensitive' } },
      });
      expect(res.user.employee?.employeeCode).toBe('SALES01');
      expect(res.user.role).toBe(UserRole.VIEWER);
      expect(res.tokens.accessToken).toBe('mock-jwt-token');
    });

    it('prefers the passkey-configured user when an employee has multiple linked users', async () => {
      const emp = {
        id: 'emp-1',
        name: 'Anandhu',
        employeeCode: 'QR',
        isActive: true,
        workSchedules: [],
      };
      const oldNoPasskey = {
        id: 'usr-old',
        role: UserRole.VIEWER,
        isActive: true,
        employeeId: 'emp-1',
        passwordHash: null,
      };
      const passkeyUser = {
        id: 'usr-passkey',
        email: 'qr@staff.local',
        name: 'Anandhu',
        role: UserRole.VIEWER,
        isActive: true,
        employeeId: 'emp-1',
        passwordHash: 'hashed-passkey',
      };

      mockPrisma.employee.findFirst.mockResolvedValue(emp);
      mockPrisma.user.findMany.mockResolvedValue([oldNoPasskey, passkeyUser]);
      mockPrisma.user.update.mockResolvedValue(passkeyUser);
      mockPrisma.employee.findUnique.mockResolvedValue(emp);
      mockBcryptCompare.mockResolvedValue(true);

      const res = await authService.loginWithPasskey({
        employeeCode: 'qr',
        passkey: '0000',
      });

      expect(res.user.id).toBe('usr-passkey');
    });

    it('rejects passkey login when passkey does not match', async () => {
      mockPrisma.employee.findFirst.mockResolvedValue({
        id: 'emp-1',
        employeeCode: 'EMP001',
        isActive: true,
      });
      mockPrisma.user.findMany.mockResolvedValue([
        {
          id: 'usr-1',
          role: UserRole.VIEWER,
          isActive: true,
          employeeId: 'emp-1',
          passwordHash: 'hashed-passkey',
        },
      ]);
      mockBcryptCompare.mockResolvedValue(false);

      await expect(
        authService.loginWithPasskey({ employeeCode: 'EMP001', passkey: '9999' })
      ).rejects.toThrow('Invalid Employee Code or Passkey');
    });

    it('blocks administrator accounts from using the staff passkey sign-in route', async () => {
      mockPrisma.employee.findFirst.mockResolvedValue({
        id: 'emp-admin',
        employeeCode: 'ADM01',
        isActive: true,
      });
      mockPrisma.user.findMany.mockResolvedValue([
        {
          id: 'usr-admin',
          role: UserRole.ADMIN,
          isActive: true,
          employeeId: 'emp-admin',
          passwordHash: 'hashed-admin-pw',
        },
      ]);

      await expect(
        authService.loginWithPasskey({ employeeCode: 'ADM01', passkey: '1234' })
      ).rejects.toThrow(/Administrators must sign in on the Admin Login tab/);
    });

    it('blocks viewer accounts from using the Admin email login route', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'usr-staff',
        email: 'staff@company.com',
        role: UserRole.VIEWER,
        isActive: true,
        passwordHash: 'hashed-passkey',
      });

      await expect(
        authService.login({ email: 'staff@company.com', password: 'secret' })
      ).rejects.toThrow(/Staff members should sign in using their Employee Code and Passkey/);
    });
  });

  describe('EmployeeService classification and passkey management', () => {
    it('creates classified employee and hashed passkey user in a single transaction', async () => {
      mockPrisma.employee.findFirst.mockResolvedValue(null);

      const tx = {
        employee: {
          create: jest.fn().mockImplementation(({ data }) =>
            Promise.resolve({
              id: 'emp-new',
              ...data,
              workSchedules: [],
            })
          ),
        },
        user: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'usr-new' }),
        },
      };
      mockPrisma.$transaction.mockImplementation((cb: any) => cb(tx));

      const created = await employeeService.create({
        name: 'Meera Nair',
        employeeCode: 'OPS12',
        passkey: '7319',
        department: 'Operations',
        position: 'Shift Supervisor',
        schedule: [
          {
            weekday: Weekday.MONDAY,
            isWorkday: true,
            scheduledInTime: '08:30',
            scheduledOutTime: '17:30',
            graceMinutes: 10,
          },
        ],
      });

      expect(mockBcryptHash).toHaveBeenCalledWith('7319', 12);
      expect(tx.employee.create.mock.calls[0][0].data.department).toBe('Operations');
      expect(tx.user.create.mock.calls[0][0].data.role).toBe(UserRole.VIEWER);
      expect(tx.user.create.mock.calls[0][0].data.usualTimeIn).toBe('08:30');
      expect(tx.user.create.mock.calls[0][0].data.usualTimeOut).toBe('17:30');
      expect(created.hasPasskey).toBe(true);
    });

    it('rejects passkey reset if linked user is an ADMIN', async () => {
      const tx = {
        employee: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'emp-admin',
            employeeCode: 'ADM01',
            name: 'Admin',
            workSchedules: [],
          }),
        },
        user: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'usr-admin',
              role: UserRole.ADMIN,
            },
          ]),
          updateMany: jest.fn(),
        },
      };
      mockPrisma.$transaction.mockImplementation((cb: any) => cb(tx));

      await expect(employeeService.setPasskey('emp-admin', '5678')).rejects.toThrow(
        /Administrator password cannot be changed via staff passkey update/
      );
      expect(tx.user.updateMany).not.toHaveBeenCalled();
    });
  });
});
