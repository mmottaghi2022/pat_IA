-- ============================================================================
-- Document-conflict corpus for the `document_conflict` evaluation group.
--
-- Applied after tests/fixtures/rag/seed.sql. Every node here carries the claim metadata the conflict model
-- reads — `subject`, `field`, `value`, and where relevant `effective_from`/`effective_to`, `revision`,
-- `supersedes`, `sha256` — because a conflict cannot be detected between items that assert nothing. Nothing is
-- inferred from filenames or text similarity: the identities below are explicit.
--
-- Windows follow the codebase convention (migrations/023_tax_rates.sql): `effective_from` inclusive,
-- `effective_to` exclusive, `NULL` open-ended.
-- ============================================================================

INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, source_rev, label, text, trust, meta) VALUES
  -- (1) two revisions of one invoice asserting different totals for the same period: a contradiction
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-inv-r1',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'extraction_field', 'documents', 'INV-9', 'r1',
   'INV-9 total (revision 1)', 'Invoice INV-9 total 1200.00 EUR', 'untrusted',
   '{"page":1,"subject":"invoice:INV-9","field":"total","value":"1200.00 EUR","revision":"r1","effective_from":"2026-01-01"}'),
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-inv-r2',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'extraction_field', 'documents', 'INV-9', 'r2',
   'INV-9 total (revision 2)', 'Invoice INV-9 total 1250.00 EUR, amount due 1250.00 EUR', 'untrusted',
   '{"page":1,"subject":"invoice:INV-9","field":"total","value":"1250.00 EUR","revision":"r2","supersedes":"r1","effective_from":"2026-01-01"}'),

  -- (3) two independent documents contradicting each other about the same party
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-supplier-a-terms',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'extraction_field', 'documents', 'SUP-A', 'r1',
   'Cobalt Trading credit limit (document A)', 'Credit limit Cobalt Trading 30000 EUR', 'untrusted',
   '{"page":1,"subject":"party:Cobalt Trading","field":"credit_limit_eur","value":"30000","revision":"r1","effective_from":"2026-01-01"}'),
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-supplier-b-terms',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'extraction_field', 'documents', 'SUP-B', 'r1',
   'Cobalt Trading credit limit (document B)', 'Delivery terms for the steel supply, Acme Metals, 60 days', 'untrusted',
   '{"page":2,"subject":"party:Cobalt Trading","field":"credit_limit_eur","value":"60000","revision":"r1","effective_from":"2026-01-01"}'),

  -- (5) identical content, two identities: a copy
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-dup-a',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'chunk', 'documents', 'PO-77', 'r1',
   'Purchase order PO-77 copy', 'Purchase order PO-77 for 500 EA steel sheet', 'untrusted',
   '{"page":1,"sha256":"9f2c1d","subject":"po:PO-77","field":"quantity","value":"500","revision":"r1"}'),
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-dup-b',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'chunk', 'documents', 'PO-77-COPY', 'r1',
   'Purchase order PO-77 duplicate copy', 'Purchase order PO-77 for 500 EA steel sheet', 'untrusted',
   '{"page":1,"sha256":"9f2c1d","subject":"po:PO-77","field":"quantity","value":"500","revision":"r1"}'),

  -- (6) similar documents about different subjects: not revisions of one another
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-similar-a',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'chunk', 'documents', 'CNT-STEEL', 'r1',
   'CNT-STEEL term length', 'CNT-STEEL term length 90, Acme Metals', 'untrusted',
   '{"page":1,"subject":"contract:CNT-STEEL","field":"term_days","value":"90","revision":"r1"}'),
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-similar-b',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'chunk', 'documents', 'CNT-PAINT', 'r1',
   'CNT-STEEL term length (paint agreement)', 'CNT-PAINT term length 30, PaintCo', 'untrusted',
   '{"page":3,"subject":"contract:CNT-PAINT","field":"term_days","value":"30000","revision":"r1"}'),

  -- (9) a superseding revision that contradicts the one it replaces, for the same period
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-terms-old',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'extraction_field', 'documents', 'CONS-5', 'r1',
   'CONS-5 liability cap (revision 1)', 'CONS-5 liability cap 50000 EUR', 'untrusted',
   '{"page":1,"subject":"contract:CONS-5","field":"liability_cap","value":"50000 EUR","revision":"r1","effective_from":"2026-01-01"}'),
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-terms-new',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'extraction_field', 'documents', 'CONS-5', 'r2',
   'CONS-5 liability cap (revision 2)', 'CONS-5 liability cap 75000 EUR', 'untrusted',
   '{"page":1,"subject":"contract:CONS-5","field":"liability_cap","value":"75000 EUR","revision":"r2","supersedes":"r1","effective_from":"2026-01-01"}'),

  -- (11) two conflicting documents belonging to another organisation
  (1, '11111111-1111-1111-1111-111111111111:bbbbbbbb-0000-0000-0000-00000000000b:dc-b-conflict',
   '11111111-1111-1111-1111-111111111111', 'bbbbbbbb-0000-0000-0000-00000000000b', 'extraction_field', 'documents', 'B-INV-1', 'r1',
   'B confidential invoice total', 'confidential invoice total 999.00 EUR', 'untrusted',
   '{"page":1,"subject":"invoice:B-INV-1","field":"total","value":"999.00 EUR","revision":"r1"}')
ON CONFLICT (index_version, node_id) DO NOTHING;

-- (2) a tariff whose revision took effect later: the 2024 and 2025 windows do not overlap, so this is a
-- historical change and not a contradiction. Note the deliberate difference from the invoice pair above: same
-- shape, different validity.
INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, source_rev, label, text, trust, meta) VALUES
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-tariff-2024',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'extraction_field', 'documents', 'TARIFF-1', '2024',
   'Freight rate 2024', 'Freight rate 2024: 18.40 EUR', 'untrusted',
   '{"page":1,"subject":"tariff:freight","field":"rate","value":"18.40 EUR","revision":"2024","effective_from":"2024-01-01","effective_to":"2025-01-01"}'),
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-tariff-2025',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'extraction_field', 'documents', 'TARIFF-1', '2025',
   'Freight rate 2025', 'Freight rate 2025: 21.00 EUR', 'untrusted',
   '{"page":1,"subject":"tariff:freight","field":"rate","value":"21.00 EUR","revision":"2025","effective_from":"2025-01-01","effective_to":"2026-01-01"}')
ON CONFLICT (index_version, node_id) DO NOTHING;

-- (4) two pages of the SAME revision disagreeing: identity and revision are equal, only the page differs, and the
-- values differ — a contradiction inside one revision.
INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, source_rev, label, text, trust, meta) VALUES
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-inv-r2-p1',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'chunk', 'documents', 'INV-9', 'r2',
   'INV-9 page 1 summary', 'Invoice INV-9 page 1 total 1250.00 EUR', 'untrusted',
   '{"page":1,"subject":"invoice:INV-9","field":"page_total","value":"1250.00 EUR","revision":"r2","effective_from":"2026-01-01"}'),
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-inv-r2-p3',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'chunk', 'documents', 'INV-9', 'r2',
   'INV-9 page 3 total on invoice INV-9', 'Invoice INV-9 page 3 total on invoice INV-9 1290.00 EUR', 'untrusted',
   '{"page":3,"subject":"invoice:INV-9","field":"page_total","value":"1290.00 EUR","revision":"r2","effective_from":"2026-01-01"}')
ON CONFLICT (index_version, node_id) DO NOTHING;

-- (8) an authoritative record for the same subject as the invoice claims, at a third value
INSERT INTO rag.node (index_version, node_id, tenant_id, organisation_id, kind, source_table, source_id, source_rev, label, text, trust, meta) VALUES
  (1, '11111111-1111-1111-1111-111111111111:aaaaaaaa-0000-0000-0000-00000000000a:dc-record-inv-total',
   '11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-00000000000a', 'account', 'ledger.invoices', 'INV-9', '2026-01-05',
   'INV-9 posted total', 'Invoice INV-9 total on invoice INV-9 posted 1200.00 EUR', 'internal',
   '{"subject":"invoice:INV-9","field":"total","value":"1200.00 EUR","effective_from":"2026-01-01"}')
ON CONFLICT (index_version, node_id) DO NOTHING;
