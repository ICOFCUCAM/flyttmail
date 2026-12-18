# tests/security/

Tenant isolation (RLS with pooled connections), key scopes, revocation, abuse scenarios.

- **Work package:** WPs 0.10, 1.7, 4.4 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))
- **Prototype source to port:** —
- **Status:** `tenant-isolation.test.ts` (13 tests, WP 0.10). Needs `DATABASE_ADMIN_URL` (a role that can create
  databases and roles, on a local or CI cluster); it creates a disposable database and throwaway login roles and drops
  them afterwards. Without the variable the suite is skipped and says so: a skipped run is not evidence.
