-- FlyttMail database roles (WP 0.10, plan §3.8.2).
--
-- Run once per PostgreSQL cluster by the provisioner (DEPLOYPRO, or an operator) as a superuser, BEFORE migrations.
-- Idempotent. Passwords are NOT set here: the provisioner sets them from the secret store (D-06), for example
--   ALTER ROLE flyttmail_app PASSWORD '<from secret store>';
--
-- Role model
--   flyttmail_owner    Owns the schema and runs migrations. Tables use FORCE ROW LEVEL SECURITY, so the owner is
--                      filtered by tenant policies like everyone else.
--   flyttmail_app      Used by the API and every request-scoped code path. Subject to RLS: sees only the tenant set
--                      with flyttmail.set_tenant / SET LOCAL for the current transaction, and nothing when unset.
--   flyttmail_service  BYPASSRLS. Used only by named cross-tenant workers (delivery claiming, scheduler, retention,
--                      analytics export). Still bound by foreign keys and the immutability triggers.
--   flyttmail_auth     NOLOGIN, BYPASSRLS. Owns only the security-definer lookup functions that must run before a
--                      tenant is known (API-key and login lookups). Nobody logs in as it.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flyttmail_owner') THEN
    CREATE ROLE flyttmail_owner LOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flyttmail_app') THEN
    CREATE ROLE flyttmail_app LOGIN NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flyttmail_service') THEN
    CREATE ROLE flyttmail_service LOGIN BYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flyttmail_auth') THEN
    CREATE ROLE flyttmail_auth NOLOGIN BYPASSRLS;
  END IF;
END
$$;

-- The owner must be able to hand function ownership to flyttmail_auth during migrations.
GRANT flyttmail_auth TO flyttmail_owner;
