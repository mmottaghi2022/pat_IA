-- ============================================================================
-- 015_warehouses.sql — a warehouse is an identifier before it is a field.
--
-- WRDOC.GRN (and every other movement) requires `warehouse_id` as a UUID. A
-- document can only say "Warehouse D": it has no way to know the system's UUID,
-- and inventing one would point the movement at nothing. So the warehouse master
-- has to exist, exactly as the object master does — a code, a name, and the UUID
-- the movements reference.
--
-- Append-only in spirit: a warehouse is deactivated, never deleted, because
-- deleting it would orphan the movements that cite it.
-- ============================================================================

CREATE TABLE IF NOT EXISTS warehouses (
  warehouse_id     TEXT PRIMARY KEY,
  code             TEXT NOT NULL UNIQUE,       -- what the paper says: "D", "WH-1"
  name             TEXT NOT NULL,
  site             TEXT,                        -- address or facility
  work_center_code TEXT,                        -- the station that receives into it, when there is one
  active           INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT DEFAULT (datetime('now')),
  deactivated_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_warehouses_code ON warehouses(code);
