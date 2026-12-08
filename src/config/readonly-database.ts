import { Pool } from 'pg';
import { config } from './env';
import { logger } from './logger';

export class ReadOnlyDatabaseError extends Error {
  constructor(
    message: string,
    public readonly code: 'TIMEOUT' | 'CONNECTION' | 'QUERY_ERROR' = 'QUERY_ERROR'
  ) {
    super(message);
    this.name = 'ReadOnlyDatabaseError';
  }
}

let readonlyPool: Pool | null = null;

function shouldUseSsl(connectionString: string): boolean {
  const lower = connectionString.toLowerCase();
  if (lower.includes('sslmode=disable')) return false;
  if (lower.includes('localhost') || lower.includes('127.0.0.1')) return false;
  return true;
}

export function getReadOnlyPool(): Pool {
  if (!readonlyPool) {
    const connStr = config.db.readonlyUrl;
    readonlyPool = new Pool({
      connectionString: connStr,
      ssl: shouldUseSsl(connStr) ? { rejectUnauthorized: false } : undefined,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 6_000,
    });

    readonlyPool.on('error', (err) => {
      logger.warn(`Read-only PG pool idle client warning: ${err.message}`);
    });
  }
  return readonlyPool;
}

export async function closeReadOnlyPool(): Promise<void> {
  if (readonlyPool) {
    await readonlyPool.end();
    readonlyPool = null;
  }
}

export async function executeReadOnlyQuery<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
  timeoutMs: number = config.analyst.queryTimeoutMs
): Promise<{ rows: T[]; rowCount: number }> {
  const safeTimeoutMs = Math.max(500, Math.min(15_000, Math.floor(timeoutMs)));
  let client;

  try {
    client = await getReadOnlyPool().connect();
  } catch (err: any) {
    logger.error(`Failed to connect read-only DB pool: ${err?.message || err}`);
    throw new ReadOnlyDatabaseError('Could not connect to database', 'CONNECTION');
  }

  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${safeTimeoutMs}'`);
    const result = await client.query(sql, params);
    await client.query('COMMIT');
    return {
      rows: result.rows as T[],
      rowCount: result.rowCount ?? result.rows.length,
    };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    if (err?.code === '57014' || /statement timeout/i.test(String(err?.message))) {
      throw new ReadOnlyDatabaseError('Database query timed out', 'TIMEOUT');
    }
    if (err?.code === 'ECONNREFUSED' || err?.code === 'ETIMEDOUT' || err?.code === 'ENOTFOUND') {
      throw new ReadOnlyDatabaseError('Database connection failed', 'CONNECTION');
    }
    logger.warn(`Read-only SQL execution error (${err?.code || 'ERR'}): ${err?.message}`);
    throw new ReadOnlyDatabaseError('Invalid or unsafe database query', 'QUERY_ERROR');
  } finally {
    client.release();
  }
}

export async function checkReadOnlyHealth(): Promise<{ ok: boolean; latencyMs: number }> {
  const started = Date.now();
  try {
    await executeReadOnlyQuery('SELECT 1 AS ok', [], 3000);
    return { ok: true, latencyMs: Date.now() - started };
  } catch {
    return { ok: false, latencyMs: Date.now() - started };
  }
}
