-- =============================================================================
-- Supabase / PostgreSQL Dedicated Read-Only Role for Telegram AI DB Analyst
-- Run once in Supabase SQL Editor (Dashboard -> SQL Editor -> New Query)
-- Replace 'STRONG_READONLY_PASSWORD_HERE' before running.
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'attendance_readonly') THEN
    CREATE ROLE attendance_readonly
      LOGIN
      PASSWORD 'STRONG_READONLY_PASSWORD_HERE'
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION;
  END IF;
END
$$;

-- Enforce read-only safety and execution budget at role level
ALTER ROLE attendance_readonly SET default_transaction_read_only = on;
ALTER ROLE attendance_readonly SET statement_timeout = '5000';
ALTER ROLE attendance_readonly SET lock_timeout = '2000';
ALTER ROLE attendance_readonly SET idle_in_transaction_session_timeout = '10000';

-- Revoke broad defaults
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM attendance_readonly;
REVOKE ALL ON SCHEMA public FROM attendance_readonly;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM attendance_readonly;

-- Allow schema usage only on public
GRANT USAGE ON SCHEMA public TO attendance_readonly;

-- Grant SELECT on analytics-safe tables
GRANT SELECT ON TABLE
  public.employees,
  public.work_schedules,
  public.attendance_records,
  public.attendance_events,
  public.leave_permissions,
  public.regularization_requests,
  public.ai_review_queue,
  public.telegram_messages,
  public.attendance_event_audit
TO attendance_readonly;

-- Restrict users table strictly to non-secret columns (NEVER grant password_hash)
REVOKE ALL ON public.users FROM attendance_readonly;
GRANT SELECT (
  id,
  email,
  name,
  role,
  telegram_id,
  employee_id,
  usual_time_in,
  usual_time_out,
  grace_minutes,
  is_active,
  last_login_at,
  created_at,
  updated_at
) ON public.users TO attendance_readonly;

-- Explicitly ensure login OTP/verification codes remain inaccessible
REVOKE ALL ON TABLE public.telegram_login_codes FROM attendance_readonly;

-- Ensure future tables are NOT automatically readable by the AI analyst role
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM attendance_readonly;
