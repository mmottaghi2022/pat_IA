-- ============================================================================
-- 012_work_centers.sql — M7: cost of conversion.
--
-- The system can prove what it PAID for an item. It could not prove what it COST
-- to make one: `WRDOC.PROD_RCV` took `unit_cost` as an argument, payroll sat in
-- 6200 forever, and depreciation in 6100 never touched a unit.
--
-- Four layers, per the workstation model:
--
--   BOM  material        core.batches / vendor_supplies (already existed)
--   BOW  machine work    routing machine_minutes × work_center machine rate
--   BOA  human work      routing labor_minutes × work_center labor rate × headcount
--   OH   absorption      all minutes × overhead rate
--
-- The workstation is the cost object. Rates are versioned and effective-dated, so
-- a finished price can always be replayed against the rates that produced it.
-- ============================================================================

CREATE TABLE IF NOT EXISTS work_centers (
  code                   TEXT PRIMARY KEY,     -- LASER-01, ASSY-02, TEST-03
  name                   TEXT NOT NULL,
  production_line        TEXT,
  headcount              INTEGER NOT NULL DEFAULT 1,     -- people at the station
  machine_class          TEXT,                            -- laser, press, bench, test
  available_minutes_day  INTEGER NOT NULL DEFAULT 480,    -- capacity, not paid time
  active                 INTEGER NOT NULL DEFAULT 1,
  created_at             TEXT DEFAULT (datetime('now'))
);

-- Rates are appended, never updated: a cost computed in March must still resolve
-- the March rate in December.
CREATE TABLE IF NOT EXISTS work_center_rates (
  rate_id                TEXT PRIMARY KEY,
  work_center_code       TEXT NOT NULL REFERENCES work_centers(code),
  valid_from             TEXT NOT NULL,          -- YYYY-MM-DD
  currency               TEXT NOT NULL DEFAULT 'USD',
  labor_rate_per_hour    TEXT NOT NULL,          -- decimal string, from PAYROLL
  machine_rate_per_hour  TEXT NOT NULL,          -- decimal string, from ASSETS
  overhead_rate_per_hour TEXT NOT NULL,          -- decimal string, absorption
  scrap_pct              TEXT NOT NULL DEFAULT '0.00',
  yield_pct              TEXT NOT NULL DEFAULT '100.00',
  rate_source            TEXT NOT NULL DEFAULT 'manual'
                           CHECK (rate_source IN ('payroll','assets','manual')),
  approved_by            TEXT,
  created_at             TEXT DEFAULT (datetime('now')),
  UNIQUE (work_center_code, valid_from)
);

CREATE INDEX IF NOT EXISTS idx_wcr_code ON work_center_rates(work_center_code, valid_from);

-- The routing is BOW and BOA in one row per operation: two cost drivers, one
-- sequence. `headcount` is per station, so labour is minutes × people × rate.
CREATE TABLE IF NOT EXISTS routings (
  routing_id             TEXT PRIMARY KEY,
  item_id                TEXT NOT NULL,          -- objects.object_id
  sequence               INTEGER NOT NULL,
  work_center_code       TEXT NOT NULL REFERENCES work_centers(code),
  setup_minutes          TEXT NOT NULL DEFAULT '0',
  machine_minutes_per_unit TEXT NOT NULL DEFAULT '0',
  labor_minutes_per_unit TEXT NOT NULL DEFAULT '0',
  headcount              INTEGER,                -- overrides work_centers.headcount
  lot_size_default       INTEGER NOT NULL DEFAULT 1,
  valid_from             TEXT NOT NULL DEFAULT (date('now')),
  created_at             TEXT DEFAULT (datetime('now')),
  UNIQUE (item_id, sequence, valid_from)
);

CREATE INDEX IF NOT EXISTS idx_routings_item ON routings(item_id, sequence);

-- A batch being made. The production report arrives against one of these.
CREATE TABLE IF NOT EXISTS work_orders (
  work_order_id          TEXT PRIMARY KEY,
  item_id                TEXT NOT NULL,
  quantity_planned       TEXT NOT NULL,
  quantity_produced      TEXT NOT NULL DEFAULT '0',
  lot_size               INTEGER NOT NULL DEFAULT 1,
  status                 TEXT NOT NULL DEFAULT 'open'
                           CHECK (status IN ('open','closed','cancelled')),
  opened_at              TEXT DEFAULT (datetime('now')),
  closed_at              TEXT,
  source_document_id     TEXT REFERENCES documents(document_id) ON DELETE RESTRICT,
  created_by             TEXT
);

-- Actual time, MEASURED at the station — the field report. This is what makes a
-- benchmark real: standard minutes come from the routing, actual minutes from here.
CREATE TABLE IF NOT EXISTS operation_bookings (
  booking_id             TEXT PRIMARY KEY,
  work_order_id          TEXT NOT NULL REFERENCES work_orders(work_order_id) ON DELETE RESTRICT,
  work_center_code       TEXT NOT NULL REFERENCES work_centers(code),
  sequence               INTEGER,
  operator               TEXT,
  booking_date           TEXT NOT NULL,          -- YYYY-MM-DD, the production day
  units_produced         TEXT NOT NULL DEFAULT '0',
  units_scrapped         TEXT NOT NULL DEFAULT '0',
  machine_minutes        TEXT NOT NULL DEFAULT '0',
  labor_minutes          TEXT NOT NULL DEFAULT '0',
  source                 TEXT NOT NULL DEFAULT 'report'
                           CHECK (source IN ('report','manual')),
  evidence_document_id   TEXT REFERENCES documents(document_id) ON DELETE RESTRICT,
  created_at             TEXT DEFAULT (datetime('now')),
  UNIQUE (work_order_id, work_center_code, booking_date)
);

CREATE INDEX IF NOT EXISTS idx_bookings_wo ON operation_bookings(work_order_id);
CREATE INDEX IF NOT EXISTS idx_bookings_wc ON operation_bookings(work_center_code, booking_date);

-- A computed cost is EVIDENCE, not state: snapshot the rates that produced it so
-- the number can be re-derived months later even after rates change.
CREATE TABLE IF NOT EXISTS cost_rollups (
  rollup_id              TEXT PRIMARY KEY,
  item_id                TEXT NOT NULL,
  lot_size               INTEGER NOT NULL,
  material_cost          TEXT NOT NULL,
  machine_cost           TEXT NOT NULL,
  labor_cost             TEXT NOT NULL,
  overhead_cost          TEXT NOT NULL,
  total_cost             TEXT NOT NULL,
  unit_cost              TEXT NOT NULL,
  currency               TEXT NOT NULL DEFAULT 'USD',
  rates_snapshot         TEXT NOT NULL,          -- JSON: per-work-center rate rows used
  routing_snapshot       TEXT NOT NULL,          -- JSON: operations used
  work_order_id          TEXT REFERENCES work_orders(work_order_id),
  computed_by            TEXT,
  computed_at            TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_rollups_item ON cost_rollups(item_id, computed_at);
