jest.mock('../../src/config/database', () => ({
  prisma: {
    $transaction: jest.fn(),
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
jest.mock('../../src/config/logger', () => ({ logger: { info: jest.fn() } }));

import { prisma } from '../../src/config/database';
import { AuthService } from '../../src/modules/auth/auth.service';
import { UserRole } from '../../src/types/prisma-shim';

const mockTransaction = prisma.$transaction as jest.Mock;

describe('AuthService.register', () => {
  const service = new AuthService();

  beforeEach(() => jest.clearAllMocks());

  it('grants administrator only to the first account', async () => {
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

    const result = await service.register({ email: 'first@example.com', password: 'password', name: 'First' });

    expect(tx.user.create.mock.calls[0][0].data.role).toBe(UserRole.ADMIN);
    expect(result.user.role).toBe(UserRole.ADMIN);
    expect(mockTransaction.mock.calls[0][1]).toEqual({ isolationLevel: 'Serializable' });
  });

  it('assigns viewer to later registrations regardless of extra client fields', async () => {
    const tx = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(1),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({
          id: 'second-user', ...data,
        })),
      },
    };
    mockTransaction.mockImplementation((callback) => callback(tx));

    const result = await service.register({
      email: 'second@example.com', password: 'password', name: 'Second', role: UserRole.ADMIN,
    } as any);

    expect(tx.user.create.mock.calls[0][0].data.role).toBe(UserRole.VIEWER);
    expect(result.user.role).toBe(UserRole.VIEWER);
  });
});
