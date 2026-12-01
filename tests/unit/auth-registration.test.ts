jest.mock('../../src/config/database', () => ({
  prisma: {
    $transaction: jest.fn(),
    user: {
      count: jest.fn(),
    },
  },
}));

jest.mock('bcryptjs', () => ({ hash: jest.fn().mockResolvedValue('hashed-password') }));
jest.mock('jsonwebtoken', () => ({ sign: jest.fn().mockReturnValue('token') }));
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
jest.mock('../../src/config/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn() } }));

import { prisma } from '../../src/config/database';
import { AuthService } from '../../src/modules/auth/auth.service';
import { UserRole } from '@prisma/client';

const mockTransaction = prisma.$transaction as jest.Mock;
const mockUserCount = prisma.user.count as jest.Mock;

describe('AuthService.register (single-admin policy)', () => {
  const service = new AuthService();

  beforeEach(() => jest.clearAllMocks());

  it('grants administrator only to the bootstrap account when zero users exist', async () => {
    const tx = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({
          id: 'first-user', ...data,
        })),
      },
    };
    mockTransaction.mockImplementation((callback) => callback(tx));

    const result = await service.register({
      email: 'admin@example.com',
      password: 'password123',
      name: 'Single Admin',
    });

    expect(tx.user.create.mock.calls[0][0].data.role).toBe(UserRole.ADMIN);
    expect(result.user.role).toBe(UserRole.ADMIN);
    expect(mockTransaction.mock.calls[0][1]).toEqual({ isolationLevel: 'Serializable' });
  });

  it('rejects any second public registration once an administrator exists', async () => {
    const tx = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(1),
        create: jest.fn(),
      },
    };
    mockTransaction.mockImplementation((callback) => callback(tx));

    await expect(
      service.register({
        email: 'second@example.com',
        password: 'password123',
        name: 'Second',
      })
    ).rejects.toThrow(/Only one administrator account is allowed/);

    expect(tx.user.create).not.toHaveBeenCalled();
  });

  it('reports setup status from existing ADMIN user count', async () => {
    mockUserCount.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    await expect(service.getSetupStatus()).resolves.toEqual({ hasAdmin: false });
    await expect(service.getSetupStatus()).resolves.toEqual({ hasAdmin: true });
    expect(mockUserCount).toHaveBeenCalledWith({ where: { role: UserRole.ADMIN } });
  });
});
