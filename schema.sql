-- ============================================================================
-- CORE SYSTEM SCHEMA — Event-sourced ledger + warehouse
-- Two logical schemas shown here for readability: `ledger` and `core`.
-- In production, split into two separate Postgres databases as originally
-- planned (isolation, backup policy, access control) — the DDL is identical
-- either way, just drop the schema prefixes if you split them out.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS ledger;
CREATE SCHEMA IF NOT EXISTS core;

-- Debug_1 K5: ledger.compute_event_hash() calls digest(), which ships in pgcrypto.
-- The extension was never created, so on a database without it every posted event
-- failed. Installed explicitly rather than assumed.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. CHART OF ACCOUNTS (hierarchical reference data — Section 2 of design doc)
-- ============================================================================

CREATE TYPE ledger.account_type AS ENUM ('asset','liability','equity','revenue','expense');
CREATE TYPE ledger.normal_balance AS ENUM ('debit','credit');

CREATE TABLE ledger.accounts (
    account_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            VARCHAR(10) NOT NULL UNIQUE,        -- e.g. '1200'
    name            TEXT NOT NULL,                       -- e.g. 'Raw Materials Inventory'
    level           SMALLINT NOT NULL CHECK (level BETWEEN 1 AND 4),
    parent_id       UUID REFERENCES ledger.accounts(account_id),
    account_type    ledger.account_type NOT NULL,
    normal_balance  ledger.normal_balance NOT NULL,
    -- Contra accounts (accumulated depreciation, ECL allowance, accumulated
    -- impairment) sit in their type but carry the opposite normal balance.
    is_contra       BOOLEAN NOT NULL DEFAULT false,
    is_active       BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Enforce that normal_balance matches account_type, with one real exception:
-- CONTRA accounts. Accumulated depreciation, the allowance for expected credit
-- losses and accumulated impairment are assets that carry credit balances; calling
-- that invalid (as the first version of this trigger did) made the chart of accounts
-- impossible to load and would have forced the books into a wrong shape.
-- A contra account must be the OPPOSITE of its type's normal side.
CREATE OR REPLACE FUNCTION ledger.check_normal_balance() RETURNS TRIGGER AS $$
DECLARE
    expected ledger.normal_balance;
BEGIN
    expected := CASE WHEN NEW.account_type IN ('asset','expense') THEN 'debit'::ledger.normal_balance
                     ELSE 'credit'::ledger.normal_balance END;

    IF NEW.is_contra THEN
        IF NEW.normal_balance = expected THEN
            RAISE EXCEPTION 'Contra account % must have the opposite normal_balance (% is not contra)', NEW.code, expected;
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.normal_balance <> expected THEN
        RAISE EXCEPTION 'Account % of type % must have normal_balance = % (or is_contra = true)', NEW.code, NEW.account_type, expected;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_check_normal_balance
    BEFORE INSERT OR UPDATE ON ledger.accounts
    FOR EACH ROW EXECUTE FUNCTION ledger.check_normal_balance();

-- ============================================================================
-- 2. LEDGER EVENTS (immutable event log — Section 1 of the event schema)
-- One event = one journal posting, made up of 2+ balanced entries (lines).
-- ============================================================================

CREATE TYPE ledger.event_status AS ENUM ('draft','validated','posted');

CREATE TABLE ledger.events (
    event_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
    source_ref      TEXT,                                -- email id, PO number, etc.
    event_type      TEXT NOT NULL,                        -- 'invoice','payment','accrual','goods_receipt',...
    description     TEXT,
    status          ledger.event_status NOT NULL DEFAULT 'draft',
    created_by      TEXT NOT NULL,                        -- user or 'pat-ai-agent'
    confidence      NUMERIC(4,3),                          -- AI tagging confidence, null if human-entered
    prev_hash       TEXT,
    hash            TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ledger.entries (
    entry_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id        UUID NOT NULL REFERENCES ledger.events(event_id),
    account_id      UUID NOT NULL REFERENCES ledger.accounts(account_id),
    debit_amount    NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (debit_amount >= 0),
    credit_amount   NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (credit_amount >= 0),
    currency        CHAR(3) NOT NULL DEFAULT 'USD',
    tags            JSONB NOT NULL DEFAULT '{}',           -- vendor, cost_center, project, entity...
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (NOT (debit_amount > 0 AND credit_amount > 0))   -- a line is either debit or credit, not both
);

CREATE INDEX idx_entries_event ON ledger.entries(event_id);
CREATE INDEX idx_entries_account ON ledger.entries(account_id);
CREATE INDEX idx_entries_tags ON ledger.entries USING GIN (tags);

-- Enforce double-entry balance: every event's entries must net to zero.
-- Deferred so multi-statement inserts within a transaction can complete first.
CREATE OR REPLACE FUNCTION ledger.check_event_balance() RETURNS TRIGGER AS $$
DECLARE
    total_debit NUMERIC(18,2);
    total_credit NUMERIC(18,2);
BEGIN
    SELECT COALESCE(SUM(debit_amount),0), COALESCE(SUM(credit_amount),0)
      INTO total_debit, total_credit
      FROM ledger.entries WHERE event_id = NEW.event_id;
    IF total_debit <> total_credit THEN
        RAISE EXCEPTION 'Event % does not balance: debit % <> credit %', NEW.event_id, total_debit, total_credit;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_check_event_balance
    AFTER INSERT ON ledger.entries
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION ledger.check_event_balance();

-- Immutability: block UPDATE/DELETE on posted events and all entries.
CREATE OR REPLACE FUNCTION ledger.block_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Ledger records are immutable — insert a correcting event instead';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_block_entries_mutation
    BEFORE UPDATE OR DELETE ON ledger.entries
    FOR EACH ROW EXECUTE FUNCTION ledger.block_mutation();

CREATE TRIGGER trg_block_events_mutation
    BEFORE UPDATE OR DELETE ON ledger.events
    FOR EACH ROW WHEN (OLD.status = 'posted')
    EXECUTE FUNCTION ledger.block_mutation();

-- Hash chain: each event's hash includes the previous event's hash.
CREATE OR REPLACE FUNCTION ledger.compute_event_hash() RETURNS TRIGGER AS $$
DECLARE
    last_hash TEXT;
BEGIN
    SELECT hash INTO last_hash FROM ledger.events ORDER BY created_at DESC LIMIT 1;
    NEW.prev_hash := COALESCE(last_hash, 'GENESIS');
    NEW.hash := encode(digest(NEW.prev_hash || NEW.event_id::TEXT || NEW.event_type || NEW.event_timestamp::TEXT, 'sha256'), 'hex');
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_compute_event_hash
    BEFORE INSERT ON ledger.events
    FOR EACH ROW EXECUTE FUNCTION ledger.compute_event_hash();

-- ============================================================================
-- 3. PROJECTIONS / SMART REPORTS (Section 4 of design doc)
-- ============================================================================

CREATE OR REPLACE VIEW ledger.trial_balance AS
SELECT a.code, a.name, a.account_type,
       SUM(e.debit_amount) AS total_debit,
       SUM(e.credit_amount) AS total_credit,
       SUM(e.debit_amount) - SUM(e.credit_amount) AS net_debit_balance,
       e.currency
FROM ledger.entries e
JOIN ledger.accounts a ON a.account_id = e.account_id
JOIN ledger.events ev ON ev.event_id = e.event_id
WHERE ev.status = 'posted'::ledger.event_status
GROUP BY a.code, a.name, a.account_type, e.currency
ORDER BY a.code, e.currency;

-- ============================================================================
-- 4. WAREHOUSE CORE (Sections 6–9 of design doc)
-- ============================================================================

CREATE TYPE core.costing_method AS ENUM ('fifo_lot','weighted_average','specific_identification');
CREATE TYPE core.movement_type AS ENUM ('receipt','issue','transfer','adjustment','return');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'item_type' AND n.nspname = 'core'
  ) THEN
    CREATE TYPE core.item_type AS ENUM ('raw','wip','finished','service');
  END IF;
END
$$;

CREATE TABLE core.warehouses (
    warehouse_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,
    location        TEXT,
    is_active       BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE core.items (
    item_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sku                 TEXT NOT NULL UNIQUE,
    description         TEXT NOT NULL,
    uom                 TEXT NOT NULL DEFAULT 'EA',
    costing_method      core.costing_method NOT NULL DEFAULT 'weighted_average',
    item_type           core.item_type NOT NULL DEFAULT 'raw',
    inventory_account_id UUID REFERENCES ledger.accounts(account_id),  -- e.g. 1200
    cogs_account_id       UUID REFERENCES ledger.accounts(account_id),  -- e.g. 5000
    -- core.parties is created further down: the FK is added after it exists,
    -- at the end of section 7 (Debug_1 K5).
    default_supplier_id    UUID,
    is_active           BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE core.batches (
    batch_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    item_id             UUID NOT NULL REFERENCES core.items(item_id),
    receipt_movement_id UUID,  -- FK added after stock_movements is created
    unit_cost           NUMERIC(18,4) NOT NULL,
    quantity_received   NUMERIC(18,4) NOT NULL,
    quantity_remaining  NUMERIC(18,4) NOT NULL,
    received_date       TIMESTAMPTZ NOT NULL DEFAULT now(),
    expiry_date         DATE,
    CHECK (quantity_remaining >= 0 AND quantity_remaining <= quantity_received)
);

-- Production BOM (Postgres) — separate from the discovery BOM in SQLite object_relations.
CREATE TABLE IF NOT EXISTS core.boms (
    bom_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    output_item_id  UUID NOT NULL REFERENCES core.items(item_id),
    version         INT NOT NULL DEFAULT 1,
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','proposed')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(output_item_id, version)
);

CREATE TABLE IF NOT EXISTS core.bom_lines (
    bom_line_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    bom_id           UUID NOT NULL REFERENCES core.boms(bom_id),
    component_item_id UUID NOT NULL REFERENCES core.items(item_id),
    quantity_per     NUMERIC(18,4) NOT NULL CHECK (quantity_per > 0),
    uom              TEXT NOT NULL DEFAULT 'EA',
    scrap_factor     NUMERIC(8,4) NOT NULL DEFAULT 0,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(bom_id, component_item_id)
);

CREATE INDEX idx_batches_item_fifo ON core.batches(item_id, received_date) WHERE quantity_remaining > 0;

CREATE TABLE core.stock_movements (
    movement_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    movement_type   core.movement_type NOT NULL,
    item_id         UUID NOT NULL REFERENCES core.items(item_id),
    from_warehouse  UUID REFERENCES core.warehouses(warehouse_id),
    to_warehouse    UUID REFERENCES core.warehouses(warehouse_id),
    quantity        NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
    movement_timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
    source_ref      TEXT,
    tags            JSONB NOT NULL DEFAULT '{}',
    ledger_event_id UUID REFERENCES ledger.events(event_id),  -- the posted accounting entry this produced
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE core.batches
    ADD CONSTRAINT fk_batches_receipt_movement
    FOREIGN KEY (receipt_movement_id) REFERENCES core.stock_movements(movement_id);

-- Junction table: which batch(es) an Issue/Sale/Transfer movement consumed
CREATE TABLE core.movement_batch_consumption (
    movement_id         UUID NOT NULL REFERENCES core.stock_movements(movement_id),
    batch_id            UUID NOT NULL REFERENCES core.batches(batch_id),
    quantity_consumed   NUMERIC(18,4) NOT NULL CHECK (quantity_consumed > 0),
    unit_cost_used      NUMERIC(18,4) NOT NULL,
    PRIMARY KEY (movement_id, batch_id)
);

-- Movement-type -> debit/credit account mapping (Section 7), versioned like a skill.
CREATE TABLE core.movement_account_mapping (
    mapping_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    movement_type   core.movement_type NOT NULL,
    context         TEXT NOT NULL,  -- 'purchase','production','sales','internal' — same receipt type needs different accounts per context
    debit_account_id  UUID NOT NULL REFERENCES ledger.accounts(account_id),
    credit_account_id UUID NOT NULL REFERENCES ledger.accounts(account_id),
    version         INT NOT NULL DEFAULT 1,
    status          TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved')),
    approved_by     TEXT,
    effective_from  TIMESTAMPTZ NOT NULL DEFAULT now(),
    effective_to    TIMESTAMPTZ,
    UNIQUE (movement_type, context, version)
);

-- ============================================================================
-- 5. INFLATION REVALUATION (Section 10 of design doc)
-- ============================================================================

CREATE TABLE ledger.price_index_readings (
    reading_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    period_date     DATE NOT NULL UNIQUE,
    index_value     NUMERIC(12,4) NOT NULL,
    source          TEXT  -- e.g. 'national CPI'
);

-- Revaluation events use the same ledger.events/entries tables with
-- event_type = 'inflation_revaluation'; no separate table needed —
-- this is the CQRS point: reuse the same write model, tag it distinctly.

-- ============================================================================
-- 7. PARTIES, ORG CHART, AND GENERIC DOCUMENTS
-- (Order, Invoice, Payment, Production Order, Approval, Reversal are stored
-- as typed JSONB documents rather than six separate rigid tables — same
-- philosophy as the rest of this schema: structure via type + tags, not
-- via a table per document kind.)
-- ============================================================================

CREATE TABLE core.parties (
    party_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    party_type          TEXT NOT NULL CHECK (party_type IN ('vendor','customer')),
    name                TEXT NOT NULL,
    tax_id              TEXT,
    default_currency    CHAR(3) NOT NULL DEFAULT 'USD',
    payment_terms_days  INT NOT NULL DEFAULT 30,
    billing_address     JSONB DEFAULT '{}',
    shipping_address    JSONB,
    bank_details        JSONB,
    credit_limit        NUMERIC(18,2),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Debug_1 K5: core.items.default_supplier_id could not be declared inline (that
-- table is created earlier, and the FK failed on an empty database). Completed here.
ALTER TABLE core.items
    ADD CONSTRAINT items_default_supplier_fk
    FOREIGN KEY (default_supplier_id) REFERENCES core.parties(party_id);

CREATE TABLE core.org_nodes (
    node_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL,
    title       TEXT,
    department  TEXT,
    parent_id   UUID REFERENCES core.org_nodes(node_id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE core.documents (
    operation_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operation_type      TEXT NOT NULL,   -- 'order','invoice','payment','production_order','approval','reversal'
    direction           TEXT,
    party_id            UUID REFERENCES core.parties(party_id),
    linked_order_id     UUID REFERENCES core.documents(operation_id),
    status              TEXT NOT NULL DEFAULT 'draft',
    payload             JSONB NOT NULL,  -- the full document, matching its JSON Schema from operations-schema.md
    next_move           JSONB,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_documents_type ON core.documents(operation_type);
CREATE INDEX idx_documents_party ON core.documents(party_id);
CREATE INDEX idx_documents_payload ON core.documents USING GIN (payload);

-- ============================================================================
-- 8. FOLLOWUPS / TO-DO QUEUE (Section 4 of operations-schema.md)
-- Exception-based worklist: followups are created only when an operation's
-- `followup.required` is true (price variance, low-confidence AI tag, new
-- vendor bank verification, yield variance). Everything else flows through
-- automatically without generating a to-do.
-- ============================================================================

CREATE TYPE core.followup_status AS ENUM ('open','in_progress','done','cancelled');

CREATE TABLE core.followups (
    followup_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_operation_id   UUID NOT NULL,          -- the operation_id that spawned this
    source_operation_type TEXT NOT NULL,          -- 'stock_movement', 'invoice', etc.
    task_type             TEXT NOT NULL,          -- 'match_vendor_invoice', 'review_price_variance', 'verify_new_vendor_bank_details', 'review_yield_variance', 'review_low_confidence_tag'
    description           TEXT,
    assigned_role         TEXT,                    -- or assigned_user_id if you want a specific person
    status                core.followup_status NOT NULL DEFAULT 'open',
    due_date              DATE,
    tags                  JSONB NOT NULL DEFAULT '{}',
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at           TIMESTAMPTZ,
    resolved_by           TEXT,
    resolution_operation_id UUID
);

CREATE INDEX idx_followups_status ON core.followups(status);
CREATE INDEX idx_followups_due ON core.followups(due_date) WHERE status IN ('open','in_progress');
CREATE INDEX idx_followups_role ON core.followups(assigned_role);
CREATE INDEX idx_followups_tags ON core.followups USING GIN (tags);

CREATE OR REPLACE VIEW core.inventory_subledger_balance AS
SELECT i.item_id, i.sku, SUM(b.quantity_remaining * b.unit_cost) AS subledger_value
FROM core.batches b
JOIN core.items i ON i.item_id = b.item_id
GROUP BY i.item_id, i.sku;

-- Compare this to ledger.trial_balance for the relevant inventory account_id(s)
-- as an automated continuous check, not a period-end manual task.
