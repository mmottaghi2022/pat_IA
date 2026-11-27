-- ============================================================================
-- test_doc/seed-purchase-vendor.sql — the vendor behind the 200-scooter PO.
--
-- WHY: every vendor surface was EMPTY on 2026-11-27 — vendor_supplies 0,
-- vendor_terms 0, pending_parties 0 — and PostgreSQL (core.parties) is not
-- reachable from this machine. "Check vendors" therefore returned nothing, so
-- the purchase documents would have pointed at a supplier the system cannot
-- price. This seeds the one vendor the PO is placed with.
--
--   sqlite3 pat.db < test_doc/seed-purchase-vendor.sql
--
-- ROLLBACK:
--   DELETE FROM vendor_supplies WHERE vendor_id = '61c1a968-1b37-4df5-8d9b-9b087fbba157';
--   DELETE FROM vendor_terms    WHERE term_id LIKE 'term-meridian-%';
--
-- vendor_supplies.vendor_id has no FK, so the vendor_id is a stable UUID that a
-- future core.parties row must adopt (postgres_id) rather than re-key.
-- ============================================================================

-- Terms the vendor quoted on 2026-10-28 (valid 90 days), per SKU.
INSERT OR IGNORE INTO vendor_terms
  (term_id, vendor_name, item_sku, incoterm, freight_cost, currency, source, notes, learned_at)
VALUES
  ('term-meridian-sc-s1-100', 'Meridian Mobility Manufacturing GmbH', 'SC-S1-100',
   'DAP Rotterdam', 0.00, 'EUR', 'quotation Q-2026-311',
   'Unit price 1,100.00 EUR excl. VAT; battery pack included in the unit; price valid to 2027-01-26', datetime('now')),
  ('term-meridian-sc-chg-54', 'Meridian Mobility Manufacturing GmbH', 'SC-CHG-54',
   'DAP Rotterdam', 0.00, 'EUR', 'quotation Q-2026-311',
   'Charger shipped separately, 25 per carton; 61.00 EUR excl. VAT', datetime('now'));

-- Supply relationship: which object this vendor can supply, at what price/lead time.
INSERT OR IGNORE INTO vendor_supplies
  (supply_id, vendor_id, object_id, unit_price, lead_time_days, min_order_qty, is_preferred, notes, discovered_by)
VALUES
  ('sup-meridian-sc-s1-100', '61c1a968-1b37-4df5-8d9b-9b087fbba157',
   '4695fa1b-4fc3-4785-bb86-adc513329fba', 1100.00, 18, 50, 1,
   'Contract manufacturer of the S1; DAP Rotterdam; quotation Q-2026-311', 'cons_acc:test-bench'),
  ('sup-meridian-sc-chg-54', '61c1a968-1b37-4df5-8d9b-9b087fbba157',
   'c99b0a61-876f-4f2d-a769-c0f71f68d118', 61.00, 18, 25, 1,
   'Charger accessory; 25 per carton', 'cons_acc:test-bench');
