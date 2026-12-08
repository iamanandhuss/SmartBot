jest.mock('../../src/config/env', () => ({
  config: {
    analyst: { queryTimeoutMs: 5000, maxRows: 100, rateLimitPerMinute: 15 },
  },
}));

import { AnalystActor } from '../../src/modules/ai-analyst/analyst-schema';
import {
  SqlValidationError,
  validateAndScopeSelectSql,
} from '../../src/modules/ai-analyst/sql-validator';
import { UserRole } from '../../src/types/prisma-shim';

const adminActor: AnalystActor = {
  telegramId: '1001',
  employeeId: 'emp-admin',
  employeeName: 'Admin User',
  employeeCode: 'ADM1',
  role: UserRole.ADMIN,
};

const viewerActor: AnalystActor = {
  telegramId: '2002',
  employeeId: 'emp-viewer-1',
  employeeName: 'Viewer Staff',
  employeeCode: 'EMP2',
  role: UserRole.VIEWER,
};

describe('validateAndScopeSelectSql (Read-Only SQL Firewall)', () => {
  it('accepts valid SELECT analytics query for ADMIN and wraps with safe CTEs + LIMIT', () => {
    const res = validateAndScopeSelectSql(
      "SELECT e.name, COUNT(*) AS present_days FROM employees e JOIN attendance_records ar ON ar.employee_id = e.id WHERE ar.status = 'PRESENT' GROUP BY e.name ORDER BY present_days DESC",
      adminActor,
      25
    );

    expect(res.tablesAccessed).toEqual(expect.arrayContaining(['employees', 'attendance_records']));
    expect(res.limitApplied).toBe(25);
    expect(res.params).toEqual([]);
    expect(res.scopedSql).toContain('FROM public.employees');
    expect(res.scopedSql).not.toContain('password_hash');
    expect(res.scopedSql).toContain('LIMIT 25');
  });

  it('masks colleagues worked hours, overtime, late minutes, and punch times for VIEWER while allowing team presence & leaves', () => {
    const res = validateAndScopeSelectSql(
      'SELECT date, status, working_minutes, overtime_minutes, first_check_in FROM attendance_records ORDER BY date DESC LIMIT 5000',
      viewerActor,
      5000
    );

    expect(res.limitApplied).toBe(100);
    expect(res.params).toEqual(['emp-viewer-1']);
    expect(res.scopedSql).toContain('CASE WHEN "employee_id" = $1 THEN "working_minutes" ELSE NULL END AS "working_minutes"');
    expect(res.scopedSql).toContain('CASE WHEN "employee_id" = $1 THEN "overtime_minutes" ELSE NULL END AS "overtime_minutes"');
    expect(res.scopedSql).toContain('CASE WHEN "employee_id" = $1 THEN "first_check_in" ELSE NULL END AS "first_check_in"');
    expect(res.scopedSql).toContain('LIMIT 100');

    const eventsRes = validateAndScopeSelectSql(
      'SELECT event_type, event_time FROM attendance_events',
      viewerActor
    );
    expect(eventsRes.scopedSql).toContain('FROM public.attendance_events WHERE "employee_id" = $1');
  });

  it('supports CTE queries without breaking row-scoping', () => {
    const res = validateAndScopeSelectSql(
      'WITH daily AS (SELECT date, overtime_minutes FROM attendance_records) SELECT COUNT(*) AS days, SUM(overtime_minutes) AS ot FROM daily',
      viewerActor
    );
    expect(res.tablesAccessed).toEqual(['attendance_records']);
    expect(res.params).toEqual(['emp-viewer-1']);
    expect(res.scopedSql).toContain('daily AS');
  });

  it.each([
    ['UPDATE users SET role = \'ADMIN\''],
    ['DELETE FROM attendance_records'],
    ['INSERT INTO employees (id, name, employee_code) VALUES (\'x\', \'y\', \'z\')'],
    ['DROP TABLE employees'],
    ['ALTER TABLE employees ADD COLUMN hacked text'],
    ['TRUNCATE TABLE attendance_events'],
    ['CREATE TABLE evil (id text)'],
    ['GRANT ALL ON ALL TABLES IN SCHEMA public TO public'],
    ['SELECT * FROM employees; DELETE FROM attendance_records'],
    ['SELECT * FROM employees -- inline comment'],
    ['SELECT /* block */ * FROM employees'],
    ['SELECT * INTO stolen_copy FROM employees'],
    ['SELECT pg_sleep(10)'],
    ['SELECT dblink_connect(\'host=evil\')'],
    ['SELECT $1'],
  ])('rejects mutation or injection SQL: %s', (badSql) => {
    expect(() => validateAndScopeSelectSql(badSql, adminActor)).toThrow(SqlValidationError);
  });

  it.each([
    ['SELECT code FROM telegram_login_codes'],
    ['SELECT password_hash FROM users'],
    ['SELECT email, password_hash FROM users'],
    ['SELECT * FROM pg_catalog.pg_tables'],
    ['SELECT * FROM information_schema.columns'],
    ['SELECT * FROM auth.users'],
    ['SELECT * FROM public.users'],
  ])('rejects unauthorized system tables, login codes, password_hash, or schema prefixes: %s', (badSql) => {
    expect(() => validateAndScopeSelectSql(badSql, adminActor)).toThrow(SqlValidationError);
  });

  it.each([
    ['SELECT * FROM ai_review_queue'],
    ['SELECT * FROM users'],
    ['SELECT * FROM telegram_messages'],
    ['SELECT * FROM attendance_event_audit'],
    ['SELECT email FROM employees'],
    ['SELECT phone FROM employees'],
  ])('blocks VIEWER access to admin tables and restricted PII columns: %s', (viewerBadSql) => {
    expect(() => validateAndScopeSelectSql(viewerBadSql, viewerActor)).toThrow(SqlValidationError);
  });
});
