-- ============================================================================
-- 024_people_permissions.sql — declaring who exists, what they are, and what they may do.
--
-- Until this migration the answer lived in two places a person could not see: `persons.role`
-- (one string, set by a seed script) and `KERNEL_SCOPE_GRANTS` (an environment variable). So a
-- role could not be declared, a permission could not be granted without editing .env and
-- restarting, and nothing recorded who had decided either.
--
-- Three layers, and the order matters:
--
--   security_scopes  the vocabulary of permissions (one row per scope a tool may require)
--   security_roles   the roles that exist, each holding a set of scopes
--   person_scopes    an extra grant to ONE person, with the reason and the person who gave it
--
-- The vocabulary is a table rather than a constant so the settings screen can list permissions
-- without importing the kernel, and so a new scope is a row rather than a code change in a form.
--
-- The kernel keeps its rule: no wildcard role, an unknown identity fails closed, and elevation is
-- a named row that can be removed. What changes is that elevation is now *declared* — in the
-- product, by a person, with an audit trail — instead of inferred from a deployment variable.
-- ============================================================================

-- --- the permission vocabulary ---------------------------------------------
CREATE TABLE IF NOT EXISTS security_scopes (
  scope       TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  description TEXT,
  category    TEXT NOT NULL DEFAULT 'kernel',
  sort_order  INTEGER NOT NULL DEFAULT 100,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO security_scopes (scope, label, description, category, sort_order) VALUES
  ('accounting',  'Accounting',            'Invoices, payments, the ledger, tax documents',            'finance',  10),
  ('finance',     'Finance',               'Treasury, funding, financial statements, period close',    'finance',  20),
  ('hil',         'Human in the loop',     'Approve documents and objects a human must sign for',      'governance', 30),
  ('procurement', 'Procurement',           'Orders, purchase requests, vendor terms',                  'operations', 40),
  ('warehouse',   'Warehouse',             'Stock movements, receipts, issues, warehouses',            'operations', 50),
  ('production',  'Production',            'Work orders, cost of conversion, production reports',      'operations', 60),
  ('operations',  'Operations',            'Cross-functional operational actions',                     'operations', 70),
  ('ceo',         'Governance',            'Decisions reserved to the board: basis, close, overrides', 'governance', 80),
  ('vendor',      'Vendor portal',         'External vendor-facing actions only',                      'external',  90),
  ('admin',       'People & permissions',  'Declare people, roles and permissions — and change them',  'governance', 5);

-- --- the roles that exist ---------------------------------------------------
CREATE TABLE IF NOT EXISTS security_roles (
  role        TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  description TEXT,
  is_builtin  INTEGER NOT NULL DEFAULT 0,
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO security_roles (role, label, description, is_builtin) VALUES
  ('admin',       'Operator',       'Holds every permission by explicit grant; may declare people', 1),
  ('accounting',  'Accounting',     'Books, invoices, payments, tax documents',                      1),
  ('finance',     'Finance',        'Treasury, statements, close',                                 1),
  ('hil',         'Human in the loop', 'Signs off what the assistant may not',                     1),
  ('procurement', 'Procurement',    'Buying and vendor management',                                1),
  ('warehouse',   'Warehouse',      'Stock and locations',                                         1),
  ('production',  'Production',     'Work centres and cost of conversion',                          1),
  ('operations',  'Operations',     'Cross-functional operational work',                           1),
  ('ceo',         'Chief executive','Governance decisions',                                         1),
  ('vendor',      'Vendor',         'External party, portal actions only',                           1);

-- --- role → permission ------------------------------------------------------
CREATE TABLE IF NOT EXISTS role_scopes (
  role       TEXT NOT NULL REFERENCES security_roles(role) ON DELETE CASCADE,
  scope      TEXT NOT NULL REFERENCES security_scopes(scope) ON DELETE RESTRICT,
  granted_by TEXT,
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  reason     TEXT,
  PRIMARY KEY (role, scope)
);

-- The built-in roles each hold their own scope, which is exactly what the kernel enforced before
-- (scope "accounting" ⇒ role "accounting"). The operator holds everything, per the owner's rule
-- that the admin account has full authority — now visible as ten rows instead of an env var.
INSERT OR IGNORE INTO role_scopes (role, scope, granted_by, reason)
  SELECT role, role, 'migration', 'built-in: a role holds its own scope' FROM security_roles
   WHERE is_builtin = 1 AND role <> 'admin' AND role IN (SELECT scope FROM security_scopes);

INSERT OR IGNORE INTO role_scopes (role, scope, granted_by, reason)
  SELECT 'admin', scope, 'migration', 'operator holds every permission' FROM security_scopes;

-- --- an extra grant to one person ------------------------------------------
-- This is the "named, logged, removable grant" the kernel docs promised: it is not a new role,
-- it is one permission for one person, with the reason they were given it.
CREATE TABLE IF NOT EXISTS person_scopes (
  person_id  TEXT NOT NULL REFERENCES persons(person_id) ON DELETE CASCADE,
  scope      TEXT NOT NULL REFERENCES security_scopes(scope) ON DELETE RESTRICT,
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  reason     TEXT,
  PRIMARY KEY (person_id, scope)
);

CREATE INDEX IF NOT EXISTS idx_person_scopes_person ON person_scopes(person_id);

-- --- what people are ---------------------------------------------------------
-- A person can now be declared from the product: name, role, address, whether they may sign in.
-- `role` is not constrained by a FOREIGN KEY because the column predates this table and SQLite
-- cannot add one retroactively; the security module refuses an unknown role on write, and
-- `security_roles` is the list the UI offers. Rows seeded before this migration keep their role.
ALTER TABLE persons ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE persons ADD COLUMN updated_at TEXT;

CREATE INDEX IF NOT EXISTS idx_persons_role ON persons(role);

-- --- the declaration log ----------------------------------------------------
-- Append-only: who declared whom, who granted what, and why. A permission system whose history
-- can be edited is a permission system nobody can audit.
CREATE TABLE IF NOT EXISTS security_audit (
  audit_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  subject    TEXT NOT NULL,
  detail     TEXT
);

CREATE INDEX IF NOT EXISTS idx_security_audit_at ON security_audit(at DESC);

CREATE TRIGGER IF NOT EXISTS security_audit_no_update
BEFORE UPDATE ON security_audit
BEGIN
  SELECT RAISE(ABORT, 'security_audit is append-only — record a new action instead');
END;

CREATE TRIGGER IF NOT EXISTS security_audit_no_delete
BEFORE DELETE ON security_audit
BEGIN
  SELECT RAISE(ABORT, 'security_audit is append-only — record a new action instead');
END;
