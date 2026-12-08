import { Parser } from 'node-sql-parser';
import { config } from '../../config/env';
import {
  AnalystActor,
  BLOCKED_COLUMNS,
  BLOCKED_TABLES,
  getAllowedTablesForRole,
  isPrivilegedAnalystRole,
  TableSchemaMeta,
} from './analyst-schema';

export class SqlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlValidationError';
  }
}

export interface ValidatedSqlQuery {
  scopedSql: string;
  params: unknown[];
  tablesAccessed: string[];
  limitApplied: number;
}

const sqlParser = new Parser();

const FORBIDDEN_WRITE_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'CREATE',
  'GRANT',
  'REVOKE',
  'MERGE',
  'CALL',
  'DO',
  'EXECUTE',
  'PREPARE',
  'DEALLOCATE',
  'COPY',
  'VACUUM',
  'REINDEX',
  'CLUSTER',
  'LOCK',
  'SET',
  'RESET',
  'SHOW',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
];

const FORBIDDEN_FUNCTIONS = [
  'pg_sleep',
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_file',
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
  'pg_rotate_logfile',
  'lo_import',
  'lo_export',
  'lo_get',
  'lo_put',
  'dblink',
  'dblink_connect',
  'dblink_exec',
  'current_setting',
  'set_config',
  'txid_current',
  'query_to_xml',
];

const FORBIDDEN_SCHEMA_PREFIXES = [
  'pg_catalog',
  'information_schema',
  'auth',
  'storage',
  'realtime',
  'vault',
  'extensions',
  'pg_toast',
  'pg_temp',
  'supabase_migrations',
  'pgsodium',
  'public',
];

/**
 * Replace single-quoted string literals with empty strings for lexical checks,
 * preserving escaped quotes cleanly. Double-quoted identifiers remain intact.
 */
function stripStringLiterals(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "''");
}

function buildScopedTableCtes(
  allowedTables: TableSchemaMeta[],
  isPrivileged: boolean,
  employeeId: string
): { ctesSql: string; params: unknown[] } {
  const params: unknown[] = isPrivileged ? [] : [employeeId];

  const ctes = allowedTables.map((meta) => {
    if (isPrivileged) {
      const colList = meta.columns.map((c) => `"${c}"`).join(', ');
      return `${meta.table} AS (SELECT ${colList} FROM public.${meta.table})`;
    }

    const scopeCol = meta.employeeScopeColumn ?? 'employee_id';

    if (meta.viewerPolicy === 'team_masked') {
      const publicSet = new Set(meta.viewerPublicColumns ?? []);
      const projectedCols = meta.columns
        .map((c) =>
          publicSet.has(c)
            ? `"${c}"`
            : `CASE WHEN "${scopeCol}" = $1 THEN "${c}" ELSE NULL END AS "${c}"`
        )
        .join(', ');
      const whereClause = meta.viewerActiveOnly
        ? ` WHERE "is_active" = true OR "${scopeCol}" = $1`
        : '';
      return `${meta.table} AS (SELECT ${projectedCols} FROM public.${meta.table}${whereClause})`;
    }

    const colList = meta.columns.map((c) => `"${c}"`).join(', ');
    return `${meta.table} AS (SELECT ${colList} FROM public.${meta.table} WHERE "${scopeCol}" = $1)`;
  });

  return {
    ctesSql: ctes.join(',\n  '),
    params,
  };
}

function injectScopedCtes(validatedQuery: string, ctesSql: string): string {
  const trimmed = validatedQuery.trim().replace(/;+\s*$/, '');
  if (/^WITH\s+/i.test(trimmed)) {
    const afterWith = trimmed.replace(/^WITH\s+(?:RECURSIVE\s+)?/i, '');
    return `WITH\n  ${ctesSql},\n  ${afterWith}`;
  }
  return `WITH\n  ${ctesSql}\n${trimmed}`;
}

export function validateAndScopeSelectSql(
  rawSql: string,
  actor: AnalystActor,
  requestedLimit?: number
): ValidatedSqlQuery {
  if (!rawSql || typeof rawSql !== 'string') {
    throw new SqlValidationError('Query must be a non-empty SQL string');
  }

  const trimmed = rawSql.trim();
  if (!trimmed) {
    throw new SqlValidationError('Query cannot be empty');
  }
  if (trimmed.length > 4000) {
    throw new SqlValidationError('Query exceeds maximum allowed length');
  }

  // Reject SQL comments anywhere outside string literals
  const withoutStrings = stripStringLiterals(trimmed);
  if (/--/.test(withoutStrings) || /\/\*/.test(withoutStrings) || /\*\//.test(withoutStrings)) {
    throw new SqlValidationError('SQL comments are not allowed');
  }

  // Reject multiple statements (allow at most a single trailing semicolon)
  const withoutTrailingSemi = trimmed.replace(/;+\s*$/, '');
  const semiFreeCheck = stripStringLiterals(withoutTrailingSemi);
  if (semiFreeCheck.includes(';')) {
    throw new SqlValidationError('Multiple SQL statements are not allowed');
  }

  // Reject any non-SELECT/WITH opening keyword
  if (!/^(?:SELECT|WITH)\b/i.test(withoutTrailingSemi)) {
    throw new SqlValidationError('Only single SELECT queries are permitted');
  }

  // Reject positional parameter injection ($1, $2) from model SQL because params are reserved for scoping
  if (/\$\d+/.test(semiFreeCheck)) {
    throw new SqlValidationError('Positional parameters are not permitted in generated SQL');
  }

  // Reject mutation / privilege keywords outside string literals
  const writePattern = new RegExp(
    `\\b(?:${FORBIDDEN_WRITE_KEYWORDS.join('|')})\\b`,
    'i'
  );
  if (writePattern.test(semiFreeCheck)) {
    throw new SqlValidationError('Mutation or administrative SQL operations are forbidden');
  }

  // Reject SELECT ... INTO table creation
  if (/\bINTO\b/i.test(semiFreeCheck)) {
    throw new SqlValidationError('INTO clauses are not allowed in read-only queries');
  }

  // Reject forbidden PostgreSQL system / IO / sleep functions
  const fnPattern = new RegExp(
    `\\b(?:${FORBIDDEN_FUNCTIONS.join('|')})\\s*\\(`,
    'i'
  );
  if (fnPattern.test(semiFreeCheck)) {
    throw new SqlValidationError('Restricted database function is not permitted');
  }

  // Reject system / external schema references (prevents CTE shadowing bypasses via public.)
  const schemaPattern = new RegExp(
    `\\b(?:${FORBIDDEN_SCHEMA_PREFIXES.join('|')})\\s*\\.`,
    'i'
  );
  if (schemaPattern.test(semiFreeCheck)) {
    throw new SqlValidationError('Schema-qualified or system catalog access is not permitted');
  }

  // Reject blocked tables and columns lexically as well as via AST
  for (const blockedCol of BLOCKED_COLUMNS) {
    if (new RegExp(`\\b${blockedCol}\\b`, 'i').test(semiFreeCheck)) {
      throw new SqlValidationError(`Column "${blockedCol}" is restricted and cannot be queried`);
    }
  }
  for (const blockedTable of BLOCKED_TABLES) {
    if (new RegExp(`\\b${blockedTable}\\b`, 'i').test(semiFreeCheck)) {
      throw new SqlValidationError(`Table "${blockedTable}" is restricted and cannot be queried`);
    }
  }

  // AST validation using PostgreSQL grammar
  let ast: any;
  try {
    ast = sqlParser.astify(withoutTrailingSemi, { database: 'PostgreSQL' });
  } catch (err: any) {
    throw new SqlValidationError(`SQL syntax check failed: ${err?.message || 'invalid SQL'}`);
  }

  const statements = Array.isArray(ast) ? ast : [ast];
  if (statements.length !== 1 || statements[0]?.type !== 'select') {
    throw new SqlValidationError('Only a single SELECT statement is allowed');
  }

  const stmt = statements[0];
  if (stmt.into?.position || stmt.into?.expr) {
    throw new SqlValidationError('SELECT INTO is not permitted');
  }

  // Collect CTE names declared by the model query itself
  const declaredCtes = new Set<string>(
    Array.isArray(stmt.with)
      ? stmt.with
          .map((w: any) => String(w?.name?.value || '').toLowerCase())
          .filter(Boolean)
      : []
  );

  // Extract referenced tables via parser helper
  let tableRefs: string[];
  try {
    tableRefs = sqlParser.tableList(withoutTrailingSemi, { database: 'PostgreSQL' });
  } catch {
    throw new SqlValidationError('Failed to inspect referenced SQL tables');
  }

  const isPrivileged = isPrivilegedAnalystRole(actor.role);
  const allowedTables = getAllowedTablesForRole(actor.role);
  const allowedMap = new Map(allowedTables.map((t) => [t.table.toLowerCase(), t]));
  const referencedRealTables = new Set<string>();

  for (const ref of tableRefs) {
    const [op, schemaPart, tablePart] = ref.split('::');
    if (op !== 'select') {
      throw new SqlValidationError(`Operation "${op}" is not allowed`);
    }
    if (schemaPart && schemaPart !== 'null') {
      throw new SqlValidationError(`Schema "${schemaPart}" is not allowed`);
    }
    const cleanTable = (tablePart || '').toLowerCase().replace(/^"|"$/g, '');
    if (!cleanTable) continue;

    if (declaredCtes.has(cleanTable)) {
      // Allow querying a query-local CTE as long as it doesn't shadow and mask an allowlist table illegally
      // (Note: allowlist CTEs are placed BEFORE query CTEs; PostgreSQL rejects duplicate CTE names too)
      if (allowedMap.has(cleanTable)) {
        throw new SqlValidationError(`CTE name "${cleanTable}" conflicts with a database table name`);
      }
      continue;
    }

    if (!allowedMap.has(cleanTable)) {
      throw new SqlValidationError(`Access to table "${cleanTable}" is not permitted for your role`);
    }
    referencedRealTables.add(cleanTable);
  }

  // Check column references against blocked columns
  try {
    const colRefs = sqlParser.columnList(withoutTrailingSemi, { database: 'PostgreSQL' });
    for (const ref of colRefs) {
      const colName = (ref.split('::')[2] || '').toLowerCase().replace(/^"|"$/g, '');
      if (BLOCKED_COLUMNS.has(colName)) {
        throw new SqlValidationError(`Column "${colName}" is restricted`);
      }
      if (!isPrivileged && (colName === 'email' || colName === 'phone' || colName === 'telegram_id')) {
        throw new SqlValidationError(`Column "${colName}" is restricted for non-admin users`);
      }
    }
  } catch (err) {
    if (err instanceof SqlValidationError) throw err;
    throw new SqlValidationError('Failed to validate referenced SQL columns');
  }

  const limitApplied = Math.max(
    1,
    Math.min(config.analyst.maxRows, Number.isFinite(requestedLimit) ? Number(requestedLimit) : 50)
  );

  const { ctesSql, params } = buildScopedTableCtes(allowedTables, isPrivileged, actor.employeeId);
  const cteScopedQuery = injectScopedCtes(withoutTrailingSemi, ctesSql);

  // Enforce hard row ceiling on the outer result
  const finalSql = `${cteScopedQuery}\n`;
  // Wrap cleanly ONLY if outer query doesn't conflict with ORDER BY/LIMIT inside CTEs:
  // PostgreSQL permits CTEs BEFORE a SELECT wrapper using a subquery over main body only if main SELECT isn't itself a WITH.
  // Since `cteScopedQuery` starts with WITH ..., wrapping `cteScopedQuery` as `SELECT * FROM (<cteScopedQuery>) AS _analyst_result LIMIT ...` works directly in PostgreSQL!
  const boundedSql = `SELECT * FROM (\n${finalSql}) AS _analyst_result LIMIT ${limitApplied}`;

  return {
    scopedSql: boundedSql,
    params,
    tablesAccessed: Array.from(referencedRealTables),
    limitApplied,
  };
}
