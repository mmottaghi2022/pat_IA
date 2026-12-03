-- ============================================================================
-- upgrades/001_wave3_invariants.sql — Debug_1 wave 3 for an EXISTING database.
--
-- `schema.sql` is the whole-schema definition: a fresh install gets all of this
-- already. This file is the upgrade-only path for a database created before wave 3,
-- because the repository has no PostgreSQL migration runner (SQLite has one; Postgres
-- is installed from schema.sql).
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/upgrades/001_wave3_invariants.sql
--
-- It is written to be safe to re-run: every object is CREATE OR REPLACE / IF NOT
-- EXISTS, and the data-dependent steps say what they are doing.
--
-- What it fixes, in the order the invariants depend on each other:
--   H7  the balance check compared currencies against each other
--   H8  the event hash covered only id/type/timestamp — no amounts, no accounts — and
--       the predecessor was picked by created_at with no lock, so the chain could fork
--   H9  lines could be inserted into an event after it was posted
--   H10 two postings could share a source reference, so a retry double-posted
--   K6  recording a consumption row did not reduce the batch
--   H13 batches carried no location
-- ============================================================================

BEGIN;

-- --- H13: a batch knows where it is ---------------------------------------
ALTER TABLE core.batches
    ADD COLUMN IF NOT EXISTS warehouse_id UUID REFERENCES core.warehouses(warehouse_id);

-- --- H10: idempotency -----------------------------------------------------
-- One posting per (source_ref, event_type): a retried request collides, while a
-- legitimate second event for the same reference (an invoice and its price variance)
-- has a different type.
CREATE UNIQUE INDEX IF NOT EXISTS uq_events_source_ref_type
    ON ledger.events (source_ref, event_type)
    WHERE source_ref IS NOT NULL;

-- --- H7: balance per currency ---------------------------------------------
CREATE OR REPLACE FUNCTION ledger.check_event_balance() RETURNS TRIGGER AS $$
DECLARE
    r RECORD;
    checked BOOLEAN := false;
BEGIN
    FOR r IN
        SELECT currency,
               COALESCE(SUM(debit_amount),0)  AS total_debit,
               COALESCE(SUM(credit_amount),0) AS total_credit
          FROM ledger.entries
         WHERE event_id = NEW.event_id
         GROUP BY currency
    LOOP
        checked := true;
        IF r.total_debit <> r.total_credit THEN
            RAISE EXCEPTION 'Event % does not balance in %: debit % <> credit %',
                NEW.event_id, r.currency, r.total_debit, r.total_credit;
        END IF;
    END LOOP;
    IF NOT checked THEN
        RAISE EXCEPTION 'Event % has no entries — a posted event must carry at least one line', NEW.event_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- --- a posted event must have entries --------------------------------------
CREATE OR REPLACE FUNCTION ledger.assert_event_has_entries() RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status = 'posted' AND NOT EXISTS (SELECT 1 FROM ledger.entries WHERE event_id = NEW.event_id) THEN
        RAISE EXCEPTION 'Event % is posted but has no entries — a posting is at least two lines', NEW.event_id;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_assert_event_has_entries ON ledger.events;
CREATE CONSTRAINT TRIGGER trg_assert_event_has_entries
    AFTER INSERT OR UPDATE ON ledger.events
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION ledger.assert_event_has_entries();

-- --- H8: a chain over content, with a verifier ----------------------------
CREATE TABLE IF NOT EXISTS ledger.chain (
    seq          BIGSERIAL PRIMARY KEY,
    event_id     UUID NOT NULL UNIQUE REFERENCES ledger.events(event_id),
    content_hash TEXT NOT NULL,
    prev_hash    TEXT NOT NULL,
    hash         TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ledger.compute_event_hash(p_event_id UUID) RETURNS TEXT AS $$
DECLARE
    e RECORD;
    body TEXT;
BEGIN
    SELECT event_id, event_type, source_ref, created_by, event_timestamp
      INTO e FROM ledger.events WHERE event_id = p_event_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT coalesce(string_agg(
             a.code || '|' || en.debit_amount::TEXT || '|' || en.credit_amount::TEXT || '|' || en.currency,
             E'\n' ORDER BY a.code, en.debit_amount, en.credit_amount, en.currency, en.entry_id
           ), '')
      INTO body
      FROM ledger.entries en JOIN ledger.accounts a USING (account_id)
     WHERE en.event_id = p_event_id;

    RETURN encode(digest(
        e.event_id::TEXT || '|' || e.event_type || '|' || coalesce(e.source_ref,'') || '|' ||
        e.created_by || '|' || e.event_timestamp::TEXT || E'\n' || body, 'sha256'), 'hex');
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE FUNCTION ledger.append_chain() RETURNS TRIGGER AS $$
DECLARE
    last_hash TEXT;
    content   TEXT;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('ledger.chain'));
    IF EXISTS (SELECT 1 FROM ledger.chain WHERE event_id = NEW.event_id) THEN
        RETURN NULL;
    END IF;
    IF (SELECT status FROM ledger.events WHERE event_id = NEW.event_id) <> 'posted' THEN
        RETURN NULL;
    END IF;
    content   := ledger.compute_event_hash(NEW.event_id);
    SELECT hash INTO last_hash FROM ledger.chain ORDER BY seq DESC LIMIT 1;
    INSERT INTO ledger.chain (event_id, content_hash, prev_hash, hash)
    VALUES (NEW.event_id, content, COALESCE(last_hash, 'GENESIS'),
            encode(digest(COALESCE(last_hash, 'GENESIS') || content, 'sha256'), 'hex'));
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_append_chain ON ledger.entries;
CREATE CONSTRAINT TRIGGER trg_append_chain
    AFTER INSERT ON ledger.entries
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION ledger.append_chain();

CREATE OR REPLACE FUNCTION ledger.verify_chain() RETURNS TABLE (seq BIGINT, event_id UUID, ok BOOLEAN, reason TEXT) AS $$
DECLARE
    r RECORD;
    expected_prev TEXT := 'GENESIS';
    recomputed TEXT;
BEGIN
    FOR r IN
        SELECT e.event_id FROM ledger.events e
         WHERE e.status = 'posted'
           AND NOT EXISTS (SELECT 1 FROM ledger.chain c2 WHERE c2.event_id = e.event_id)
    LOOP
        RETURN QUERY SELECT NULL::BIGINT, r.event_id, false, 'posted but never chained'::TEXT;
    END LOOP;

    FOR r IN SELECT c.seq, c.event_id, c.content_hash, c.prev_hash, c.hash FROM ledger.chain c ORDER BY c.seq LOOP
        IF r.prev_hash <> expected_prev THEN
            RETURN QUERY SELECT r.seq, r.event_id, false, 'prev_hash does not link to the previous row'::TEXT;
        ELSE
            recomputed := ledger.compute_event_hash(r.event_id);
            IF recomputed IS DISTINCT FROM r.content_hash THEN
                RETURN QUERY SELECT r.seq, r.event_id, false, 'entry content changed after posting'::TEXT;
            ELSIF encode(digest(r.prev_hash || r.content_hash, 'sha256'), 'hex') <> r.hash THEN
                RETURN QUERY SELECT r.seq, r.event_id, false, 'hash does not match prev_hash + content'::TEXT;
            ELSE
                RETURN QUERY SELECT r.seq, r.event_id, true, NULL::TEXT;
            END IF;
        END IF;
        expected_prev := r.hash;
    END LOOP;
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE FUNCTION ledger.block_closed_event_entries() RETURNS TRIGGER AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM ledger.chain WHERE event_id = NEW.event_id) THEN
        RAISE EXCEPTION 'Event % is closed — a correction is a new offsetting event, never an extra line', NEW.event_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_block_closed_event_entries ON ledger.entries;
CREATE TRIGGER trg_block_closed_event_entries
    BEFORE INSERT ON ledger.entries
    FOR EACH ROW EXECUTE FUNCTION ledger.block_closed_event_entries();

-- The old identity-only hash trigger is superseded: ledger.chain is authoritative.
DROP TRIGGER IF EXISTS trg_compute_event_hash ON ledger.events;

-- --- K6: consumption moves stock -----------------------------------------
CREATE OR REPLACE FUNCTION core.apply_batch_consumption() RETURNS TRIGGER AS $$
DECLARE
    kind core.movement_type;
BEGIN
    SELECT movement_type INTO kind FROM core.stock_movements WHERE movement_id = NEW.movement_id;
    IF kind = 'receipt' THEN
        RETURN NEW;                        -- a receipt creates the batch
    END IF;
    UPDATE core.batches
       SET quantity_remaining = quantity_remaining - NEW.quantity_consumed
     WHERE batch_id = NEW.batch_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Batch % not found while consuming for movement %', NEW.batch_id, NEW.movement_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_apply_batch_consumption ON core.movement_batch_consumption;
CREATE TRIGGER trg_apply_batch_consumption
    AFTER INSERT ON core.movement_batch_consumption
    FOR EACH ROW EXECUTE FUNCTION core.apply_batch_consumption();

-- --- backfill: chain the events that already exist ------------------------
-- Existing postings predate the chain. They are appended in created_at order, which is
-- the only order available; the sequence from here on is monotonic and locked.
DO $$
DECLARE
    e RECORD;
    content TEXT;
    last_hash TEXT;
BEGIN
    FOR e IN
        SELECT ev.event_id FROM ledger.events ev
         WHERE ev.status = 'posted'
           AND NOT EXISTS (SELECT 1 FROM ledger.chain c WHERE c.event_id = ev.event_id)
           AND EXISTS (SELECT 1 FROM ledger.entries en WHERE en.event_id = ev.event_id)
         ORDER BY ev.created_at, ev.event_id
    LOOP
        content := ledger.compute_event_hash(e.event_id);
        SELECT hash INTO last_hash FROM ledger.chain ORDER BY seq DESC LIMIT 1;
        INSERT INTO ledger.chain (event_id, content_hash, prev_hash, hash)
        VALUES (e.event_id, content, COALESCE(last_hash, 'GENESIS'),
                encode(digest(COALESCE(last_hash, 'GENESIS') || content, 'sha256'), 'hex'));
    END LOOP;
END $$;

COMMIT;

-- After the upgrade, check the result:
--   SELECT * FROM ledger.verify_chain() WHERE NOT ok;
-- An event listed as 'posted but never chained' had no entries and could not be
-- chained: decide per event whether it is a draft to discard or a posting to redo.
