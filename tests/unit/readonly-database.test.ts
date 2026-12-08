const mockClientQuery = jest.fn();
const mockClientRelease = jest.fn();
const mockPoolConnect = jest.fn().mockResolvedValue({
  query: mockClientQuery,
  release: mockClientRelease,
});

jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => ({
    connect: mockPoolConnect,
    on: jest.fn(),
    end: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock('../../src/config/env', () => ({
  config: {
    db: { readonlyUrl: 'postgresql://readonly:pass@localhost:5432/postgres' },
    analyst: { queryTimeoutMs: 5000, maxRows: 100, rateLimitPerMinute: 15 },
  },
}));

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  closeReadOnlyPool,
  executeReadOnlyQuery,
  ReadOnlyDatabaseError,
} from '../../src/config/readonly-database';

describe('executeReadOnlyQuery (Read-Only Transaction & Timeout Enforcement)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await closeReadOnlyPool();
  });

  it('wraps every query in READ ONLY transaction with local statement_timeout and releases client', async () => {
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN READ ONLY
      .mockResolvedValueOnce({}) // SET LOCAL statement_timeout
      .mockResolvedValueOnce({ rows: [{ total: 8 }], rowCount: 1 })
      .mockResolvedValueOnce({}); // COMMIT

    const res = await executeReadOnlyQuery('SELECT COUNT(*)::int AS total FROM employees', [], 5000);

    expect(res.rows).toEqual([{ total: 8 }]);
    expect(mockClientQuery.mock.calls[0][0]).toBe('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
    expect(mockClientQuery.mock.calls[1][0]).toBe("SET LOCAL statement_timeout = '5000'");
    expect(mockClientQuery.mock.calls[2][0]).toBe('SELECT COUNT(*)::int AS total FROM employees');
    expect(mockClientQuery.mock.calls[3][0]).toBe('COMMIT');
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });

  it('rolls back and throws ReadOnlyDatabaseError(TIMEOUT) on PG error code 57014', async () => {
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // SET LOCAL
      .mockRejectedValueOnce({ code: '57014', message: 'canceling statement due to statement timeout' })
      .mockResolvedValueOnce({}); // ROLLBACK

    await expect(
      executeReadOnlyQuery('SELECT COUNT(*) FROM attendance_records', [], 1500)
    ).rejects.toMatchObject({
      name: 'ReadOnlyDatabaseError',
      code: 'TIMEOUT',
    } as Partial<ReadOnlyDatabaseError>);

    expect(mockClientQuery).toHaveBeenCalledWith('ROLLBACK');
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });
});
