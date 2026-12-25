-- Local development roles.
--
-- Runs once, on first container start, before any migration. It creates the
-- login credentials; the migrations create the roles' privileges and the RLS
-- policies, so the two stay in step with production.
--
-- The point of this file is that local development uses the SAME
-- unprivileged application role as production. Developing against a
-- superuser connection means every row-level security policy is untested
-- until the day it is deployed.

-- The migrator is created by the container from POSTGRES_USER. Give it a
-- password login and make it the schema owner.
ALTER ROLE influcon_migrator WITH LOGIN PASSWORD 'influcon_dev_password';

-- The application role: can connect, cannot bypass RLS, owns nothing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'influcon_app') THEN
    CREATE ROLE influcon_app LOGIN PASSWORD 'influcon_dev_password';
  END IF;
END
$$;

ALTER ROLE influcon_app NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;

GRANT CONNECT ON DATABASE influcon TO influcon_app;

-- No ad-hoc object creation by anyone.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO influcon_app;
