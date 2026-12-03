-- ============================================================================
-- SEED DATA — run once after schema.sql, before starting server.js.
-- Without this, postJournalEntry() and handleStockMovement() will error out
-- immediately: they look up accounts by code and mappings by (movement_type,
-- context), and there's nothing to find on a freshly created database.
-- ============================================================================

-- --- Chart of accounts (Section 4 of accounting-warehouse-core-design.md) ---
-- level=4 (leaf/GL account) for every row here — this seed doesn't populate
-- the level 1-3 rollup rows (type/group/subgroup), since the engine only
-- ever looks accounts up by their leaf code. Add parent rows later if you
-- want true hierarchical rollups in ledger.accounts itself.

INSERT INTO ledger.accounts (code, name, level, account_type, normal_balance) VALUES
  ('1000', 'Operating Cash',                     4, 'asset',     'debit'),
  ('1100', 'Trade Receivables',                  4, 'asset',     'debit'),
  ('1200', 'Raw Materials Inventory',             4, 'asset',     'debit'),
  ('1210', 'Work-in-Progress Inventory',          4, 'asset',     'debit'),
  ('1220', 'Finished Goods Inventory',            4, 'asset',     'debit'),
  ('1500', 'Warehouse Equipment',                 4, 'asset',     'debit'),
  ('2000', 'Trade Payables',                      4, 'liability', 'credit'),
  ('2100', 'Goods Received, Not Invoiced',        4, 'liability', 'credit'),
  -- Added with the Xdoc catalog (migrations/003_xdocs.sql): input/output tax are
  -- balance-sheet accounts, never expense. Referenced by ADOC.PUR.INVOICE legs.
  ('2200', 'Input Tax Receivable (VAT)',           4, 'asset',     'debit'),
  ('2300', 'Output Tax Payable (VAT)',             4, 'liability', 'credit'),
  -- Added with the taxdoc family (migrations/004_taxdocs.sql): tax settlement
  -- control accounts. A taxdoc may touch only these plus 2200/2300 (TAX-1).
  ('2400', 'VAT Payable / (Receivable)',           4, 'liability', 'credit'),
  ('2420', 'Withholding Tax Payable',              4, 'liability', 'credit'),
  -- M3 additions. Every one is posted to by a document type that now exists;
  -- the registry's rule is that a dead account is worse than a missing one.
  ('1120', 'Contract Assets (IFRS 15)',            4, 'asset',     'debit'),
  ('1310', 'Intercompany Receivable',              4, 'asset',     'debit'),
  -- 1590 (accumulated depreciation) is contra: inserted separately below.
  ('1610', 'Right-of-Use Asset (IFRS 16)',         4, 'asset',     'debit'),
  ('2050', 'Lease Liability (IFRS 16)',            4, 'liability', 'credit'),
  ('2060', 'Intercompany Payable',                 4, 'liability', 'credit'),
  ('2150', 'Accrued Payroll',                      4, 'liability', 'credit'),
  ('2410', 'Contract Liabilities (deferred revenue)', 4, 'liability', 'credit'),
  ('2430', 'Payroll Tax Payable (withheld)',       4, 'liability', 'credit'),
  ('2440', 'Social Security Payable',              4, 'liability', 'credit'),
  ('6200', 'Salaries & Wages',                     4, 'expense',   'debit'),
  ('6300', 'Interest Expense — Leases',            4, 'expense',   'debit'),
  ('7200', 'Disposal Gain / (Loss)',               4, 'revenue',   'credit'),
  -- Added with the provision documents (GL-10, GL-11).
  ('2450', 'Provisions (warranty / restructuring)', 4, 'liability', 'credit'),
  ('6400', 'Impairment Loss — Trade Receivables',  4, 'expense',   'debit'),
  ('6500', 'Warranty & Restructuring Expense',     4, 'expense',   'debit'),
  -- Added with the impairment document (GL-09): IAS 36 loss (its contra-asset is
  -- inserted separately below, because it needs is_contra at insert time).
  ('6600', 'Impairment Loss — Non-current Assets', 4, 'expense',   'debit'),
  -- M7: where the difference between standard and actual conversion cost lands.
  ('5150', 'Manufacturing Variance',              4, 'expense',   'debit'),
  ('3000', 'Retained Earnings',                   4, 'equity',    'credit'),
  ('3900', 'Revaluation Reserve',                 4, 'equity',    'credit'),
  ('4000', 'Product Sales',                       4, 'revenue',   'credit'),
  ('5000', 'COGS — Finished Goods',               4, 'expense',   'debit'),
  ('5100', 'Inventory Shrinkage / Write-off',     4, 'expense',   'debit'),
  ('6000', 'Warehouse Labor & Overhead',          4, 'expense',   'debit'),
  ('6100', 'Depreciation Expense',                4, 'expense',   'debit'),
  ('7100', 'Net Monetary Gain/Loss',              4, 'expense',   'debit');

-- --- Contra accounts (Debug_1 K5) -----------------------------------------
-- Accumulated depreciation, the ECL allowance and accumulated impairment are ASSETS
-- with a CREDIT normal balance. They need the flag on the row: the trigger validates
-- each row as it is inserted, so a follow-up UPDATE would be too late.
INSERT INTO ledger.accounts (code, name, level, account_type, normal_balance, is_contra) VALUES
  ('1590', 'Accumulated Depreciation — Equipment',  4, 'asset', 'credit', true),
  ('1130', 'Allowance for Expected Credit Losses',  4, 'asset', 'credit', true),
  ('1690', 'Accumulated Impairment — PPE',          4, 'asset', 'credit', true);

-- --- Movement -> account mappings (Section 7), pre-approved so the engine
-- can post immediately. In real use these would start as 'proposed' and go
-- through the HIL approval step from the skill-library pattern.

INSERT INTO core.movement_account_mapping (movement_type, context, debit_account_id, credit_account_id, status, approved_by)
SELECT 'receipt', 'purchase', d.account_id, c.account_id, 'approved', 'seed'
FROM ledger.accounts d, ledger.accounts c WHERE d.code = '1200' AND c.code = '2100';

INSERT INTO core.movement_account_mapping (movement_type, context, debit_account_id, credit_account_id, status, approved_by)
SELECT 'issue', 'production', d.account_id, c.account_id, 'approved', 'seed'
FROM ledger.accounts d, ledger.accounts c WHERE d.code = '1210' AND c.code = '1200';

INSERT INTO core.movement_account_mapping (movement_type, context, debit_account_id, credit_account_id, status, approved_by)
SELECT 'receipt', 'production', d.account_id, c.account_id, 'approved', 'seed'
FROM ledger.accounts d, ledger.accounts c WHERE d.code = '1220' AND c.code = '1210';

INSERT INTO core.movement_account_mapping (movement_type, context, debit_account_id, credit_account_id, status, approved_by)
SELECT 'issue', 'sales', d.account_id, c.account_id, 'approved', 'seed'
FROM ledger.accounts d, ledger.accounts c WHERE d.code = '5000' AND c.code = '1220';

INSERT INTO core.movement_account_mapping (movement_type, context, debit_account_id, credit_account_id, status, approved_by)
SELECT 'adjustment', 'production', d.account_id, c.account_id, 'approved', 'seed'
FROM ledger.accounts d, ledger.accounts c WHERE d.code = '5100' AND c.code = '1220';

INSERT INTO core.movement_account_mapping (movement_type, context, debit_account_id, credit_account_id, status, approved_by)
SELECT 'adjustment', 'internal', d.account_id, c.account_id, 'approved', 'seed'
FROM ledger.accounts d, ledger.accounts c WHERE d.code = '5100' AND c.code = '1200';

-- --- A couple of sample warehouses and parties, so the frontend isn't empty
-- on first load ---

INSERT INTO core.warehouses (name, location) VALUES ('WH-North', 'Pittsburgh, PA');

INSERT INTO core.parties (party_type, name, tax_id, payment_terms_days) VALUES
  ('vendor', 'Acme Metals', 'US-84-1122334', 30),
  ('customer', 'Northwind Co', 'US-52-9981120', 45);

-- Treasury / cash accounts (Phase 9+)
INSERT INTO ledger.accounts (code, name, level, account_type, normal_balance) VALUES
  ('1001', 'Petty Cash',                       4, 'asset', 'debit'),
  ('1002', 'Bank Account — Checking (USD)',    4, 'asset', 'debit'),
  ('1003', 'Bank Account — Savings (USD)',     4, 'asset', 'debit'),
  ('1004', 'Bank Account — EUR',               4, 'asset', 'debit'),
  ('1005', 'Bank Account — MXN',               4, 'asset', 'debit'),
  ('1010', 'Cash Equivalents',                 4, 'asset', 'debit'),
  ('1020', 'Short-term Investments',           4, 'asset', 'debit'),
  ('1030', 'Cash Clearing / In Transit',       4, 'asset', 'debit');

INSERT INTO core.items (sku, description, uom, costing_method, inventory_account_id, cogs_account_id)
SELECT 'STL-2201', 'Steel Sheet — 2mm', 'EA', 'fifo_lot', a1.account_id, a2.account_id
FROM ledger.accounts a1, ledger.accounts a2 WHERE a1.code = '1200' AND a2.code = '5000';
