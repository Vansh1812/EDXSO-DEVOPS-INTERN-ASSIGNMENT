-- PostgreSQL Least-Privilege Role & Row Level Security (RLS) Policies (Task 6)
--
-- Defense-in-depth alongside API-layer RBAC in api/src/index.js.
-- Safe & non-breaking for the existing `studio` table-owner role:
--   In PostgreSQL, table owners bypass RLS unless FORCE ROW LEVEL SECURITY is set.
--   Therefore, applying this file keeps the current `studio` Docker Compose user
--   working without changes, while enforcing row-level isolation for the
--   least-privilege `studio_app` role when `app.current_user_id` is set per transaction.

-- 1. Least-privilege application role (run as database owner/superuser)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'studio_app') THEN
        CREATE ROLE studio_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
    END IF;
END $$;

GRANT USAGE ON SCHEMA public TO studio_app;
GRANT SELECT, INSERT, UPDATE ON TABLE users, jobs, credit_ledger TO studio_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO studio_app;

-- 2. Enable Row Level Security on user-scoped tables
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE credit_ledger ENABLE ROW LEVEL SECURITY;

-- 3. RLS Policies for `jobs`
-- Users can only SELECT/INSERT/UPDATE their own jobs; admins can read all jobs.
DROP POLICY IF EXISTS jobs_owner_select ON jobs;
CREATE POLICY jobs_owner_select ON jobs
    FOR SELECT
    TO studio_app
    USING (
        user_id = NULLIF(current_setting('app.current_user_id', true), '')::INTEGER
        OR current_setting('app.current_user_role', true) = 'admin'
    );

DROP POLICY IF EXISTS jobs_owner_insert ON jobs;
CREATE POLICY jobs_owner_insert ON jobs
    FOR INSERT
    TO studio_app
    WITH CHECK (
        user_id = NULLIF(current_setting('app.current_user_id', true), '')::INTEGER
    );

DROP POLICY IF EXISTS jobs_owner_update ON jobs;
CREATE POLICY jobs_owner_update ON jobs
    FOR UPDATE
    TO studio_app
    USING (
        user_id = NULLIF(current_setting('app.current_user_id', true), '')::INTEGER
        OR current_setting('app.current_user_role', true) = 'admin'
    );

-- 4. RLS Policies for `credit_ledger`
-- Users can only read/insert their own ledger rows; admins can read all rows.
DROP POLICY IF EXISTS credit_ledger_owner_select ON credit_ledger;
CREATE POLICY credit_ledger_owner_select ON credit_ledger
    FOR SELECT
    TO studio_app
    USING (
        user_id = NULLIF(current_setting('app.current_user_id', true), '')::INTEGER
        OR current_setting('app.current_user_role', true) = 'admin'
    );

DROP POLICY IF EXISTS credit_ledger_owner_insert ON credit_ledger;
CREATE POLICY credit_ledger_owner_insert ON credit_ledger
    FOR INSERT
    TO studio_app
    WITH CHECK (
        user_id = NULLIF(current_setting('app.current_user_id', true), '')::INTEGER
    );
