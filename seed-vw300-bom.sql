-- ============================================================================
-- TEST DATA — VW_300 Bill of Materials
-- Run after schema.sql + seed.sql. Builds a 3-level BOM:
--   VW-300 (finished)
--     -> 4 subassemblies (wip), each with their own component list
--     -> Wheel Assembly is itself wip, composed of a Rim + Tire (raw)
--   plus some raw materials used directly at the top level (paint, fasteners).
-- Good test case for multi-level BOM explosion and Production Order chains.
-- ============================================================================

DO $$
DECLARE
    v_inv_acct  UUID;
    v_cogs_acct UUID;

    v_vw300      UUID; v_eng_assy UUID; v_chs_assy UUID; v_int_assy UUID; v_elec_assy UUID; v_wheel_assy UUID;
    v_eng_block  UUID; v_piston   UUID; v_trans    UUID; v_frame    UUID; v_rim       UUID; v_tire      UUID;
    v_seat       UUID; v_dash     UUID; v_battery  UUID; v_wiring   UUID; v_windshield UUID; v_door     UUID;
    v_bolt       UUID; v_paint    UUID;

    v_bom_vw300  UUID; v_bom_eng UUID; v_bom_chs UUID; v_bom_int UUID; v_bom_elec UUID; v_bom_wheel UUID;
BEGIN
    SELECT account_id INTO v_inv_acct  FROM ledger.accounts WHERE code = '1200';
    SELECT account_id INTO v_cogs_acct FROM ledger.accounts WHERE code = '5000';

    -- ---- Items ----------------------------------------------------------

    INSERT INTO core.items (sku, description, item_type, uom, costing_method, inventory_account_id, cogs_account_id)
    VALUES ('VW-300', 'VW 300 — Complete Vehicle', 'finished', 'EA', 'specific_identification', v_inv_acct, v_cogs_acct)
    RETURNING item_id INTO v_vw300;

    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('ENG-ASSY-300',  'Engine Assembly',      'wip', 'EA', 'weighted_average') RETURNING item_id INTO v_eng_assy;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('CHS-ASSY-300',  'Chassis Assembly',     'wip', 'EA', 'weighted_average') RETURNING item_id INTO v_chs_assy;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('INT-ASSY-300',  'Interior Assembly',    'wip', 'EA', 'weighted_average') RETURNING item_id INTO v_int_assy;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('ELEC-ASSY-300', 'Electrical Assembly',  'wip', 'EA', 'weighted_average') RETURNING item_id INTO v_elec_assy;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('WHEEL-ASSY-01', 'Wheel Assembly',       'wip', 'EA', 'weighted_average') RETURNING item_id INTO v_wheel_assy;

    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('ENG-BLOCK-01',    'Engine Block',           'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_eng_block;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('PISTON-01',       'Piston',                 'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_piston;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('TRANS-UNIT-01',   'Transmission Unit',      'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_trans;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('CHASSIS-FRAME-01','Steel Chassis Frame',    'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_frame;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('RIM-01',          'Alloy Rim',              'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_rim;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('TIRE-01',         'Tire',                   'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_tire;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('SEAT-01',         'Seat',                   'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_seat;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('DASHBOARD-01',    'Dashboard Unit',         'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_dash;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('BATTERY-01',      '12V Battery',            'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_battery;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('WIRING-HARNESS-01','Wiring Harness',        'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_wiring;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('WINDSHIELD-01',   'Windshield Glass',       'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_windshield;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('DOOR-PANEL-01',   'Door Panel',             'raw', 'EA', 'fifo_lot') RETURNING item_id INTO v_door;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('BOLT-M10',        'M10 Bolt',               'raw', 'EA', 'weighted_average') RETURNING item_id INTO v_bolt;
    INSERT INTO core.items (sku, description, item_type, uom, costing_method) VALUES
        ('PAINT-L',         'Paint',                  'raw', 'L',  'weighted_average') RETURNING item_id INTO v_paint;

    -- ---- BOMs -------------------------------------------------------------

    -- Level 3: Wheel Assembly = Rim + Tire
    INSERT INTO core.boms (output_item_id) VALUES (v_wheel_assy) RETURNING bom_id INTO v_bom_wheel;
    INSERT INTO core.bom_lines (bom_id, component_item_id, quantity_per, uom) VALUES
        (v_bom_wheel, v_rim,  1, 'EA'),
        (v_bom_wheel, v_tire, 1, 'EA');

    -- Level 2: Engine Assembly
    INSERT INTO core.boms (output_item_id) VALUES (v_eng_assy) RETURNING bom_id INTO v_bom_eng;
    INSERT INTO core.bom_lines (bom_id, component_item_id, quantity_per, uom) VALUES
        (v_bom_eng, v_eng_block, 1,  'EA'),
        (v_bom_eng, v_piston,    4,  'EA'),
        (v_bom_eng, v_trans,     1,  'EA'),
        (v_bom_eng, v_bolt,      40, 'EA');

    -- Level 2: Chassis Assembly
    INSERT INTO core.boms (output_item_id) VALUES (v_chs_assy) RETURNING bom_id INTO v_bom_chs;
    INSERT INTO core.bom_lines (bom_id, component_item_id, quantity_per, uom) VALUES
        (v_bom_chs, v_frame, 1,  'EA'),
        (v_bom_chs, v_bolt,  60, 'EA');

    -- Level 2: Interior Assembly
    INSERT INTO core.boms (output_item_id) VALUES (v_int_assy) RETURNING bom_id INTO v_bom_int;
    INSERT INTO core.bom_lines (bom_id, component_item_id, quantity_per, uom) VALUES
        (v_bom_int, v_seat, 5, 'EA'),
        (v_bom_int, v_dash, 1, 'EA'),
        (v_bom_int, v_door, 4, 'EA');

    -- Level 2: Electrical Assembly
    INSERT INTO core.boms (output_item_id) VALUES (v_elec_assy) RETURNING bom_id INTO v_bom_elec;
    INSERT INTO core.bom_lines (bom_id, component_item_id, quantity_per, uom) VALUES
        (v_bom_elec, v_wiring,  1, 'EA'),
        (v_bom_elec, v_battery, 1, 'EA');

    -- Level 1: VW-300 top-level BOM
    INSERT INTO core.boms (output_item_id) VALUES (v_vw300) RETURNING bom_id INTO v_bom_vw300;
    INSERT INTO core.bom_lines (bom_id, component_item_id, quantity_per, uom) VALUES
        (v_bom_vw300, v_eng_assy,    1,   'EA'),
        (v_bom_vw300, v_chs_assy,    1,   'EA'),
        (v_bom_vw300, v_int_assy,    1,   'EA'),
        (v_bom_vw300, v_elec_assy,   1,   'EA'),
        (v_bom_vw300, v_wheel_assy,  4,   'EA'),
        (v_bom_vw300, v_windshield,  1,   'EA'),
        (v_bom_vw300, v_paint,       8,   'L'),
        (v_bom_vw300, v_bolt,        120, 'EA');

    RAISE NOTICE 'VW-300 BOM seeded: % top-level lines, % assemblies, % raw components', 8, 5, 12;
END $$;

-- Sanity check: explode the full multi-level BOM for VW-300 with a recursive query.
WITH RECURSIVE exploded AS (
    SELECT b.output_item_id, bl.component_item_id, bl.quantity_per::numeric AS qty, 1 AS depth
    FROM core.boms b
    JOIN core.bom_lines bl ON bl.bom_id = b.bom_id
    WHERE b.output_item_id = (SELECT item_id FROM core.items WHERE sku = 'VW-300')

    UNION ALL

    SELECT e.output_item_id, bl.component_item_id, e.qty * bl.quantity_per, e.depth + 1
    FROM exploded e
    JOIN core.boms b ON b.output_item_id = e.component_item_id
    JOIN core.bom_lines bl ON bl.bom_id = b.bom_id
)
SELECT i.sku, i.description, i.item_type, SUM(e.qty) AS total_qty_per_vehicle, MAX(e.depth) AS deepest_level
FROM exploded e
JOIN core.items i ON i.item_id = e.component_item_id
WHERE i.item_type = 'raw'  -- leaf-level components only
GROUP BY i.sku, i.description, i.item_type
ORDER BY i.sku;
