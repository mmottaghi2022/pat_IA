-- ============================================================================
-- seed_fx_split.sql — the WP5 chart proposal, applied only on request.
--
-- documents/FX_TRANSLATION_RULES.md §9.4 asks for four P&L accounts split realised/unrealised plus
-- a translation reserve. That is a chart change: it changes which account a gain or loss lands in,
-- which changes the tax computation and every comparative. So it is DDL-ready and not seeded by
-- default — an operator applies this file deliberately:
--
--   PAT_FX_SPLIT_ACCOUNTS=1 ./scripts/ci-postgres.sh      (tests)
--   psql ... -f seed_fx_split.sql                         (an existing database)
--
-- Until then 7100 Net Monetary Gain/Loss absorbs all four differences, and ADOC.FX.REVAL carries a
-- TODO(cons_acc) marker saying so.
-- ============================================================================

INSERT INTO ledger.accounts (code, name, level, account_type, normal_balance) VALUES
  ('3950', 'Foreign Currency Translation Reserve', 4, 'equity',  'credit'),
  ('7110', 'FX Gain — Realised',                   4, 'revenue', 'credit'),
  ('7120', 'FX Loss — Realised',                   4, 'expense', 'debit'),
  ('7130', 'FX Gain — Unrealised',                 4, 'revenue', 'credit'),
  ('7140', 'FX Loss — Unrealised',                 4, 'expense', 'debit')
ON CONFLICT (code) DO NOTHING;
