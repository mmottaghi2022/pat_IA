-- ============================================================================
-- test_doc/seed-test-bench.sql — the three objects the test documents sell.
--
-- WHY THIS FILE EXISTS: `objects` in pat.db was EMPTY (0 rows) on 2026-11-27,
-- and PostgreSQL (core.items / parties) is not reachable on this machine, so
-- there was no warehouse row for the documents to point at. This seeds the
-- minimum master data needed to test item detection, with stable object_ids
-- that are printed on every generated document.
--
-- Idempotent: INSERT OR IGNORE on the primary key.
-- Applied to: pat.db (SQLite) — the Xdoc/intake layer reads this table.
--
--   sqlite3 pat.db < test_doc/seed-test-bench.sql
--
-- ROLLBACK:
--   DELETE FROM objects WHERE object_id IN (
--     '4695fa1b-4fc3-4785-bb86-adc513329fba',
--     '5781c103-fb42-4131-ad47-6fe30b10ecc9',
--     'c99b0a61-876f-4f2d-a769-c0f71f68d118');
--
-- STATUS NOTE: promotion_status = 'hil_approved' (human-approved master data)
-- but postgres_id is NULL — the Postgres `core.items` row does not exist yet,
-- because Postgres is not running here. Do not treat these as financially
-- promotable until `XDOC.OBJ.APPROVAL` has run against a live core DB.
-- ============================================================================

INSERT OR IGNORE INTO objects
  (object_id, name, object_type, sku, uom, status, promotion_status, created_by)
VALUES
  ('4695fa1b-4fc3-4785-bb86-adc513329fba',
   'PAT Scooter S1 — Complete Vehicle', 'product', 'SC-S1-100', 'EA',
   'active', 'hil_approved', 'cons_acc:test-bench'),

  ('5781c103-fb42-4131-ad47-6fe30b10ecc9',
   'Battery Pack Li-Ion 48V 30Ah', 'part', 'SC-BAT-48', 'EA',
   'active', 'hil_approved', 'cons_acc:test-bench'),

  ('c99b0a61-876f-4f2d-a769-c0f71f68d118',
   'Charger 54.6V 4A — EU plug', 'part', 'SC-CHG-54', 'EA',
   'active', 'hil_approved', 'cons_acc:test-bench');

-- Object specs (the attributes a buyer's QA would ask for; also what an
-- extractor can cross-check against the packing list).
INSERT OR IGNORE INTO object_specs (spec_id, object_id, attribute, value, unit, source) VALUES
  ('spec-sc-s1-model',      '4695fa1b-4fc3-4785-bb86-adc513329fba', 'model',      'S1',      NULL, 'test_doc'),
  ('spec-sc-s1-maxspeed',   '4695fa1b-4fc3-4785-bb86-adc513329fba', 'max_speed',  '45',      'km/h', 'test_doc'),
  ('spec-sc-s1-range',      '4695fa1b-4fc3-4785-bb86-adc513329fba', 'range',      '85',      'km',   'test_doc'),
  ('spec-sc-s1-netweight',  '4695fa1b-4fc3-4785-bb86-adc513329fba', 'net_weight', '78',      'kg',   'test_doc'),
  ('spec-sc-s1-hscode',     '4695fa1b-4fc3-4785-bb86-adc513329fba', 'hs_code',    '87116000', NULL,  'test_doc'),
  ('spec-sc-s1-origin',     '4695fa1b-4fc3-4785-bb86-adc513329fba', 'origin',     'NL',      NULL,   'test_doc'),
  ('spec-bat-capacity',     '5781c103-fb42-4131-ad47-6fe30b10ecc9', 'capacity',   '30',      'Ah',   'test_doc'),
  ('spec-bat-voltage',      '5781c103-fb42-4131-ad47-6fe30b10ecc9', 'voltage',    '48',      'V',    'test_doc'),
  ('spec-bat-netweight',    '5781c103-fb42-4131-ad47-6fe30b10ecc9', 'net_weight', '11.5',    'kg',   'test_doc'),
  ('spec-chg-output',       'c99b0a61-876f-4f2d-a769-c0f71f68d118', 'output',     '54.6',    'V',    'test_doc'),
  ('spec-chg-current',      'c99b0a61-876f-4f2d-a769-c0f71f68d118', 'current',    '4',       'A',    'test_doc'),
  ('spec-chg-netweight',    'c99b0a61-876f-4f2d-a769-c0f71f68d118', 'net_weight', '1.2',     'kg',   'test_doc');

-- Composition: the scooter ships with its battery and charger (this is what the
-- packing list lines out as accessories).
INSERT OR IGNORE INTO object_relations
  (relation_id, parent_object_id, child_object_id, relation_type, quantity_per_unit, unit, discovered_by)
VALUES
  ('rel-s1-battery', '4695fa1b-4fc3-4785-bb86-adc513329fba', '5781c103-fb42-4131-ad47-6fe30b10ecc9', 'contains', 1, 'EA', 'test_doc'),
  ('rel-s1-charger', '4695fa1b-4fc3-4785-bb86-adc513329fba', 'c99b0a61-876f-4f2d-a769-c0f71f68d118', 'contains', 1, 'EA', 'test_doc');
