// ============================================================================
// Ledger posting core — the ONE place a business event becomes journal lines.
//
// Debug_1 H15 / D-CORE-1b: this logic lived inside server.js, entangled with Express
// handlers and reachable only by starting the whole backend. It could not be tested
// against PostgreSQL (which is how K6 — stock never decreasing — stayed invisible), and
// "one posting path" (wave 4) was a convention rather than a structure.
//
// The API is deliberately narrow:
//
//   apply(op)                 dispatch one operation inside its own transaction
//   postEvent(event, {client}) post a balanced event (the primitive every path uses)
//   reverse({operationId|eventId, reason, createdBy})
//   balance({accountCode, currency, asOf})   and  trialBalance({asOf})
//
// Everything else here — movements, invoices, payments, reversals — is internal. Callers
// pass an operation object and get a result; they never assemble journal lines, and they
// never open their own posting transaction.
//
// Invariants live in the database (schema.sql): per-currency balance, a content hash
// chain, closed events, idempotency on (source_ref, event_type), and stock moving only
// through a consumption row. This module composes operations that satisfy them; if it
// ever doesn't, PostgreSQL refuses the posting rather than accepting a wrong one.
// ============================================================================

const { pg } = require("../documents/config");
const amount = require("./amount");
const fx = require("./fx");

async function postJournalEntry(client, { eventType, sourceRef, description, createdBy, confidence, entries, status = "posted" }) {
  // Balance is checked in exact minor units. `s + (e.debit || 0)` summed floats and
  // tolerated a 0.005 difference — a tolerance that was doing nothing for strings (it
  // concatenated them and compared NaN) and too much for money, where the difference
  // between two postings is a whole cent.
  let totalDebit = 0n;
  let totalCredit = 0n;
  for (const e of entries) {
    if (e.debit) totalDebit += amount.toMoneyMinor(e.debit);
    if (e.credit) totalCredit += amount.toMoneyMinor(e.credit);
  }
  if (totalDebit !== totalCredit) {
    throw new Error(
      `Journal entry does not balance: debit ${amount.minorToDecimal(totalDebit)} vs credit ${amount.minorToDecimal(totalCredit)}`
    );
  }

  const eventRes = await client.query(
    `INSERT INTO ledger.events (event_type, source_ref, description, status, created_by, confidence)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING event_id`,
    [eventType, sourceRef, description, status, createdBy, confidence ?? null]
  );
  const eventId = eventRes.rows[0].event_id;

  for (const line of entries) {
    const acctRes = await client.query(`SELECT account_id FROM ledger.accounts WHERE code = $1`, [line.account_code]);
    if (!acctRes.rows[0]) throw new Error(`Unknown account code ${line.account_code}`);
    // The FX measurement columns are written as NULL for a caller that does not set them, so
    // every existing path is unaffected (WP2). Only `postBoundary` fills them.
    await client.query(
      `INSERT INTO ledger.entries
         (event_id, account_id, debit_amount, credit_amount, currency, tags,
          amount_func, fx_rate, fx_rate_date, fx_rate_type, fx_rate_source, fx_boundary, fx_realised, fx_pair)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        eventId,
        acctRes.rows[0].account_id,
        line.debit || 0,
        line.credit || 0,
        line.currency || "USD",
        line.tags || {},
        line.amount_func ?? null,
        line.fx_rate ?? null,
        line.fx_rate_date ?? null,
        line.fx_rate_type ?? null,
        line.fx_rate_source ?? null,
        line.fx_boundary ?? null,
        line.fx_realised ?? null,
        line.fx_pair ?? null,
      ]
    );
  }
  return eventId;
}

/** Creates a followup row — called whenever an operation's `followup.required` is true. */
async function createFollowup(client, { sourceOperationId, sourceOperationType, taskType, description, assignedRole, dueInDays, tags }) {
  // Bound, not interpolated: `Number()` kept this one safe from injection but not from
  // `NaN`, which produced invalid SQL. One pattern for both call sites (Debug_1 K4).
  const dueDays = dueInDays == null ? null : Number(dueInDays);
  if (dueDays != null && !Number.isFinite(dueDays)) throw new Error("dueInDays must be a finite number");
  const dueExpr = dueDays == null ? "NULL" : "((now() + ($7::int * interval '1 day'))::date)";
  return client.query(
    `INSERT INTO core.followups (source_operation_id, source_operation_type, task_type, description, assigned_role, due_date, tags)
     VALUES ($1,$2,$3,$4,$5,${dueExpr}, $6)
     RETURNING followup_id`,
    [sourceOperationId, sourceOperationType, taskType, description, assignedRole, tags || {}, dueDays ?? 0]
  );
}

/** Resolves a followup once the operation that was being waited on arrives. */
async function resolveFollowup(client, { sourceOperationId, resolvedBy, resolutionOperationId }) {
  return client.query(
    `UPDATE core.followups SET status = 'done', resolved_at = now(), resolved_by = $2, resolution_operation_id = $3
     WHERE source_operation_id = $1 AND status = 'open'`,
    [sourceOperationId, resolvedBy, resolutionOperationId]
  );
}

/**
 * Handles a Stock Movement operation end to end:
 * - receipt: creates a new batch, posts the mapped journal entry at estimated/known cost
 * - issue/transfer/adjustment: consumes existing batches oldest-first (fifo_lot default),
 *   posts the mapped journal entry at the consumed batches' actual cost
 * - always creates the followup if the caller's schema payload says one is required
 */
async function handleStockMovement(client, op) {
  // Debug_1 H13: a movement could name any warehouse, or none, while the batch it consumed
  // carried no location at all — so an issue against warehouse A could consume warehouse B's
  // stock. The column exists since wave 3a; this is the rule: a movement must say where it
  // happened, and the warehouse must exist.
  const required = op.movement_type === "transfer" ? ["from_warehouse_id", "warehouse_id"] : ["warehouse_id"];
  for (const field of required) {
    if (!op[field]) throw new Error(`A ${op.movement_type} movement requires ${field} (Debug_1 H13: stock is per location)`);
  }
  const whCheck = await client.query(
    "SELECT warehouse_id FROM core.warehouses WHERE warehouse_id = ANY($1::uuid[]) AND is_active = true",
    [[op.warehouse_id, op.from_warehouse_id].filter(Boolean)]
  );
  if (whCheck.rowCount !== new Set([op.warehouse_id, op.from_warehouse_id].filter(Boolean)).size) {
    throw new Error(`Unknown or inactive warehouse on this movement (Debug_1 H13)`);
  }
  if (op.movement_type === "transfer" && op.from_warehouse_id === op.warehouse_id) {
    // A transfer from a warehouse to itself moves nothing and posts a balanced pair of
    // entries to the same account: a no-op that looks like an inventory change. The
    // conformance gate found that the Rust core refused this and this one accepted it.
    throw new Error("a transfer needs both ends: source and destination are the same warehouse");
  }

  const mappingRes = await client.query(
    `SELECT debit_account_id, credit_account_id FROM core.movement_account_mapping
     WHERE movement_type = $1 AND context = $2 AND status = 'approved'
     ORDER BY version DESC LIMIT 1`,
    [op.movement_type, op.context]
  );
  if (!mappingRes.rows[0]) throw new Error(`No approved account mapping for movement_type=${op.movement_type}, context=${op.context}`);
  const { debit_account_id, credit_account_id } = mappingRes.rows[0];

  const movRes = await client.query(
    `INSERT INTO core.stock_movements (movement_type, item_id, from_warehouse, to_warehouse, quantity, source_ref, tags)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING movement_id`,
    [op.movement_type, op.item_id, op.from_warehouse_id || null, op.warehouse_id, op.quantity, op.source_ref || null, op.tags || {}]
  );
  const movementId = movRes.rows[0].movement_id;

  // Quantity and unit cost are four-place decimals; the cost of a movement is their product
  // rounded once, half-up, to minor units. No float appears on this path (patia-domain and
  // ledger/amount.js implement the same rule on either side of the conformance gate).
  const quantityScaled = amount.toQuantityScaled(op.quantity);
  const consumed = [];
  let totalCostMinor = 0n;
  if (op.movement_type === "receipt") {
    const unitCostScaled = amount.toUnitCostScaled(op.batch?.unit_cost ?? 0); // may be an estimate; pricing_status carried in tags
    const unitCost = amount.scaledToQuantity(unitCostScaled);
    totalCostMinor = amount.costMinor(quantityScaled, unitCostScaled);
    const batchRes = await client.query(
      `INSERT INTO core.batches (item_id, receipt_movement_id, unit_cost, quantity_received, quantity_remaining, received_date, expiry_date, warehouse_id)
       VALUES ($1,$2,$3,$4,$4,$5,$6,$7) RETURNING batch_id`,
      [op.item_id, movementId, unitCost, op.quantity, op.batch?.received_date || new Date(), op.batch?.expiry_date || null, op.warehouse_id]
    );
    consumed.push({ batchId: batchRes.rows[0].batch_id, quantity: amount.scaledToQuantity(quantityScaled), unitCost });
  } else {
    // Check the item's costing_method
    const cmRes = await client.query("SELECT costing_method FROM core.items WHERE item_id = $1", [op.item_id]);
    const costingMethod = cmRes.rows[0]?.costing_method || "fifo_lot";

    // Which batches are taken depends on the costing method; how they are written down does
    // not. Both branches produce a list, and one loop below writes it — the shape that made
    // Debug_1 K6 (a branch that forgot to consume) not expressible.
    const batches = await client.query(
      `SELECT batch_id, quantity_remaining, unit_cost FROM core.batches
       WHERE item_id = $1 AND quantity_remaining > 0
       ORDER BY received_date ASC, batch_id ASC
       FOR UPDATE`,
      [op.item_id]
    );

    // Weighted average is one running cost for the item; FIFO uses each batch's own cost.
    let averageScaled = null;
    if (costingMethod === "weighted_average") {
      const avgRes = await client.query(
        `SELECT COALESCE(SUM(quantity_remaining * unit_cost) / NULLIF(SUM(quantity_remaining), 0), 0)::text AS avg_cost
         FROM core.batches WHERE item_id = $1 AND quantity_remaining > 0`,
        [op.item_id]
      );
      // PostgreSQL computed this exactly; the old code then did `Number(...)` and multiplied
      // as a float. Rounding once, here, keeps the stored cost and the computed cost equal.
      averageScaled = amount.toScaledHalfUp(avgRes.rows[0]?.avg_cost ?? "0", 4);
    }

    let remaining = quantityScaled;
    for (const b of batches.rows) {
      if (remaining <= 0n) break;
      const available = amount.toQuantityScaled(b.quantity_remaining);
      const take = remaining < available ? remaining : available;
      const unitCostScaled = averageScaled ?? amount.toUnitCostScaled(b.unit_cost);
      const unitCost = amount.scaledToQuantity(unitCostScaled);
      totalCostMinor += amount.costMinor(take, unitCostScaled);
      consumed.push({ batchId: b.batch_id, quantity: amount.scaledToQuantity(take), unitCost });
      remaining -= take;
    }
    if (remaining > 0n) {
      throw new Error(
        `Insufficient batch quantity for item ${op.item_id}: short by ${amount.scaledToQuantity(remaining)}`
      );
    }
  }

  // Stock moves in the database trigger, not here (Debug_1 K6): neither branch may own a
  // copy of the decrement arithmetic, and the weighted one once forgot it entirely.
  for (const c of consumed) {
    await client.query(
      `INSERT INTO core.movement_batch_consumption (movement_id, batch_id, quantity_consumed, unit_cost_used) VALUES ($1,$2,$3,$4)`,
      [movementId, c.batchId, c.quantity, c.unitCost]
    );
  }
  const totalCost = amount.minorToDecimal(totalCostMinor);

  const eventId = await postJournalEntry(client, {
    eventType: `stock_movement_${op.movement_type}`,
    sourceRef: op.source_ref,
    description: `${op.movement_type} — ${op.context}`,
    createdBy: op.created_by,
    confidence: op.confidence,
    status: op.status === "pending_hil" ? "draft" : "posted",
    entries: [
      { account_code: (await accountCodeFor(client, debit_account_id)), debit: totalCost, credit: 0, tags: op.tags },
      { account_code: (await accountCodeFor(client, credit_account_id)), debit: 0, credit: totalCost, tags: op.tags },
    ],
  });

  await client.query(`UPDATE core.stock_movements SET ledger_event_id = $1 WHERE movement_id = $2`, [eventId, movementId]);

  if (op.followup?.required) {
    await createFollowup(client, {
      sourceOperationId: movementId,
      sourceOperationType: "stock_movement",
      taskType: op.followup.task_type,
      description: op.next_move?.note,
      assignedRole: op.followup.assigned_role,
      dueInDays: op.followup.due_in_days,
      tags: op.tags,
    });
  }
  return { movementId, ledgerEventId: eventId };
}

async function accountCodeFor(client, accountId) {
  const r = await client.query(`SELECT code FROM ledger.accounts WHERE account_id = $1`, [accountId]);
  return r.rows[0].code;
}

/** Generic handler for Order / Invoice / Payment / Production Order / Approval / Reversal
 *  — stored as typed JSONB documents rather than one table each. */
async function handleDocument(client, op) {
  const docRes = await client.query(
    `INSERT INTO core.documents (operation_type, direction, party_id, linked_order_id, status, payload, next_move)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING operation_id`,
    [op.operation_type, op.direction || null, op.party_id || null, op.linked_order_id || null, op.status, op, op.next_move || {}]
  );
  const operationId = docRes.rows[0].operation_id;

  // An Invoice/Approval that references a prior operation resolves that operation's followup.
  if (op.linked_order_id) {
    await resolveFollowup(client, { sourceOperationId: op.linked_order_id, resolvedBy: op.created_by, resolutionOperationId: operationId });
  }
  if (op.linked_movement_ids?.length) {
    for (const mid of op.linked_movement_ids) {
      await resolveFollowup(client, { sourceOperationId: mid, resolvedBy: op.created_by, resolutionOperationId: operationId });
    }
  }

  if (op.followup?.required) {
    await createFollowup(client, {
      sourceOperationId: operationId,
      sourceOperationType: op.operation_type,
      taskType: op.followup.task_type,
      description: op.next_move?.note,
      assignedRole: op.followup.assigned_role,
      dueInDays: op.followup.due_in_days,
      tags: op.tags,
    });
  }
  return { operationId };
}


// ============================================================================
// postBoundary — the only way a functional amount is produced.
//
// FX-2 (conversion only at a boundary) is enforced by structure, not by discipline: this is the
// only function that computes `amount_func`, and it refuses the three ways a caller can go wrong.
//
//   · a boundary that is not one of the five                       → FX_BOUNDARY_INVALID
//   · a pair that is not <line currency>/<functional>              → FX_TRIANGULATION (FX-1)
//   · a functional-currency line carrying a rate or a conversion   → FX_FUNCTIONAL_CONVERSION
//   · no rate on or before the date inside the policy window       → FX_RATE_NOT_AVAILABLE / TOO_STALE
//
// Non-monetary accounts are refused at the closing boundary (FX-6): inventory and PP&E are
// measured once at recognition and never retranslated, so a closing revaluation against 1200 is a
// defect rather than a rounding.
const NON_MONETARY_ACCOUNTS = new Set(["1200", "1210", "1220", "1500", "1510", "1520", "1600", "1700", "1800"]);

async function postBoundary(options) {
  // A boundary writes an event AND its lines; the database refuses an event with no entries, so
  // the two must commit together. A caller that hands a pool gets a transaction; a caller that
  // hands a client is already inside one and keeps control of it.
  const target = options.client;
  if (target && typeof target.connect === "function") {
    const conn = await target.connect();
    try {
      await conn.query("BEGIN");
      const result = await postBoundaryInner({ ...options, client: conn });
      await conn.query("COMMIT");
      return result;
    } catch (err) {
      await conn.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }
  if (!target) return withTransaction((conn) => postBoundaryInner({ ...options, client: conn }));
  return postBoundaryInner(options);
}

async function postBoundaryInner({
  boundary,
  rateType = "spot",
  rateDate,
  source = "manual",
  pair = null,
  functionalCurrency,
  eventType,
  sourceRef = null,
  description = null,
  createdBy,
  confidence = null,
  entries,
  status = "posted",
  realised = null,
  client,
}) {
  if (!fx.BOUNDARY.has(boundary)) {
    throw new fx.FxError(`${boundary} is not a boundary (recognition, settlement, closing, translation, tax)`, {
      code: "FX_BOUNDARY_INVALID",
    });
  }
  if (!functionalCurrency) {
    throw new fx.FxError("a boundary needs the functional currency: it is the other side of every pair", {
      code: "FX_FUNCTIONAL_CURRENCY_REQUIRED",
    });
  }
  const functional = String(functionalCurrency).toUpperCase();

  // Realised/unrealised is a property of the boundary, not a caller preference: a settlement
  // realises, a closing or translation does not, and recognition/tax are not realisation
  // questions at all (null, not false — "not applicable" and "unrealised" are different facts).
  const realisedFlag =
    realised ?? (boundary === "settlement" ? true : boundary === "closing" || boundary === "translation" ? false : null);

  // FX-1 first: the pair is checked before any rate is read, so a triangulated request cannot even
  // reach the rate store.
  for (const line of entries) {
    const txn = String(line.currency || "USD").toUpperCase();
    const expected = `${txn}/${functional}`;
    if (pair && txn !== functional && pair !== expected) {
      throw new fx.FxError(
        `fx_pair ${pair} is not ${expected}: an amount converts from its own currency to the functional currency, never through a third (FX-1 / T7)`,
        { code: "FX_TRIANGULATION", details: { pair, expected } }
      );
    }
  }

  // A boundary that closes the books may not touch a non-monetary account (FX-6).
  if (boundary === "closing" || boundary === "translation") {
    for (const line of entries) {
      if (NON_MONETARY_ACCOUNTS.has(String(line.account_code))) {
        throw new fx.FxError(
          `account ${line.account_code} is non-monetary: it is measured once at recognition and never retranslated (IAS 21.23(b), FX-6)`,
          { code: "FX_NON_MONETARY_REVAL", details: { account: line.account_code } }
        );
      }
    }
  }

  // One rate per currency per boundary: a document does not get two spot rates.
  const rates = new Map();
  const lines = [];
  for (const line of entries) {
    const txn = String(line.currency || "USD").toUpperCase();
    if (txn === functional) {
      // Conversion original → functional only. A functional line is already measured; attaching a
      // rate to it would be a conversion that did not happen.
      if (line.amount_func != null || line.fx_rate != null) {
        throw new fx.FxError(
          `a ${functional} line carries a conversion: the functional currency is the measurement, not a conversion target`,
          { code: "FX_FUNCTIONAL_CONVERSION", details: { account: line.account_code } }
        );
      }
      lines.push({ ...line, fx_boundary: boundary, fx_realised: realisedFlag });
      continue;
    }

    if (!rates.has(txn)) {
      rates.set(
        txn,
        await fx.lookupRate({
          client,
          base: txn,
          quote: functional,
          rateType,
          date: rateDate,
          maxAgeDays: Number.isFinite(Number(line.maxAgeDays)) ? Number(line.maxAgeDays) : 3,
        })
      );
    }
    const rate = rates.get(txn);
    const debitMinor = line.debit ? amount.toMoneyMinor(line.debit) : 0n;
    const creditMinor = line.credit ? amount.toMoneyMinor(line.credit) : 0n;
    const measured = fx.convertMinor(debitMinor + creditMinor > 0n ? (debitMinor > 0n ? debitMinor : creditMinor) : 0n, rate.rate);
    lines.push({
      ...line,
      amount_func: amount.minorToDecimal(measured),
      fx_rate: rate.rate,
      fx_rate_date: rate.rate_date,
      fx_rate_type: rate.rate_type,
      fx_rate_source: rate.source,
      fx_boundary: boundary,
      fx_realised: realisedFlag,
      fx_pair: `${txn}/${functional}`,
    });
  }

  const eventId = await postJournalEntry(client, {
    eventType,
    sourceRef,
    description,
    createdBy,
    confidence,
    entries: lines,
    status,
  });
  return {
    eventId,
    boundary,
    rates: [...rates.entries()].map(([currency, rate]) => ({
      currency,
      pair: `${currency}/${functional}`,
      rate: rate.rate,
      rateDate: rate.rate_date,
      rateType: rate.rate_type,
      source: rate.source,
      ageDays: rate.ageDays,
    })),
  };
}

/** Compute the cost already posted against a set of receipt movements (the
 *  debit inventory leg of their ledger events) — the "estimated" side of a
 *  3-way match. Returns both the estimated total and the inventory account
 *  code, so an invoice price variance corrects the same account the receipt hit. */
async function receiptCostInfo(client, movementIds) {
  if (!movementIds || !movementIds.length) return { estimated: 0, inventoryAccountCode: "1200" };
  const r = await client.query(
    `SELECT a.code AS account_code, COALESCE(SUM(en.debit_amount), 0) AS cost
     FROM core.stock_movements sm
     JOIN ledger.entries en ON en.event_id = sm.ledger_event_id
     JOIN ledger.accounts a ON a.account_id = en.account_id
     WHERE sm.movement_id = ANY($1::uuid[]) AND en.debit_amount > 0
     GROUP BY a.code`,
    [movementIds]
  );
  const inv = r.rows.find((row) => ["1200", "1210", "1220"].includes(row.account_code));
  return { estimated: Number(inv?.cost || 0), inventoryAccountCode: inv?.account_code || "1200" };
}

/** Invoice → ledger. Payable: Dr GRNI 2100 / Cr Trade Payables 2000, plus a
 *  price-variance correcting entry against the receipt estimate when the
 *  invoiced total differs. Receivable: Dr Receivables 1100 / Cr Revenue 4000
 *  (COGS already posted by the sales-issue stock movement). */
async function handleInvoice(client, op) {
  if (!["payable", "receivable"].includes(op.direction)) {
    throw new Error(`Invoice direction must be 'payable' or 'receivable', got '${op.direction}'`);
  }
  const docRes = await client.query(
    `INSERT INTO core.documents (operation_type, direction, party_id, linked_order_id, status, payload, next_move)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING operation_id`,
    [op.operation_type, op.direction || null, op.party_id || null, op.linked_order_id || null, op.status || "posted", op, op.next_move || {}]
  );
  const operationId = docRes.rows[0].operation_id;
  const totalAmount = Number(op.total_amount || 0);
  const createdBy = op.created_by || "pat-ai-agent";
  const linkedMovementIds = Array.isArray(op.linked_movement_ids) ? op.linked_movement_ids : (op.linked_movement_ids ? [op.linked_movement_ids] : []);
  let eventId = null;

  if (op.direction === "payable") {
    eventId = await postJournalEntry(client, {
      eventType: "vendor_invoice",
      sourceRef: op.source_ref,
      description: op.reason || (op.source_ref ? `Vendor invoice ${op.source_ref}` : "Vendor invoice"),
      createdBy,
      confidence: op.confidence,
      status: "posted",
      entries: [
        { account_code: "2100", debit: totalAmount, credit: 0, tags: { ...(op.tags || {}), vendor: op.party_id } },
        { account_code: "2000", debit: 0, credit: totalAmount, tags: { ...(op.tags || {}), vendor: op.party_id } },
      ],
    });

    // 3-way match: correct the difference between receipt estimate and invoice actual.
    const { estimated, inventoryAccountCode } = await receiptCostInfo(client, linkedMovementIds);
    const variance = totalAmount - estimated;
    // Debug_1 H12: with no linked receipt, `estimated` is 0, so the WHOLE invoice looked
    // like a price variance and was posted to the inventory account — a service invoice
    // increased inventory value. A variance is the difference between what was received and
    // what was invoiced; with nothing received there is nothing to compare, so no variance.
    if (linkedMovementIds.length && Math.abs(variance) > 0.005) {
      const entries = variance > 0
        ? [
            { account_code: inventoryAccountCode, debit: variance, credit: 0, tags: { ...(op.tags || {}), reason: "price_variance" } },
            { account_code: "2100", debit: 0, credit: variance, tags: { ...(op.tags || {}), reason: "price_variance" } },
          ]
        : [
            { account_code: "2100", debit: -variance, credit: 0, tags: { ...(op.tags || {}), reason: "price_variance" } },
            { account_code: inventoryAccountCode, debit: 0, credit: -variance, tags: { ...(op.tags || {}), reason: "price_variance" } },
          ];
      await postJournalEntry(client, {
        eventType: "price_variance",
        sourceRef: op.source_ref,
        description: "Invoice price variance vs receipt estimate",
        createdBy,
        confidence: op.confidence,
        status: "posted",
        entries,
      });
    }
  } else if (op.direction === "receivable") {
    eventId = await postJournalEntry(client, {
      eventType: "sales_invoice",
      sourceRef: op.source_ref,
      description: op.reason || (op.source_ref ? `Sales invoice ${op.source_ref}` : "Sales invoice"),
      createdBy,
      confidence: op.confidence,
      status: "posted",
      entries: [
        { account_code: "1100", debit: totalAmount, credit: 0, tags: { ...(op.tags || {}), customer: op.party_id } },
        { account_code: "4000", debit: 0, credit: totalAmount, tags: { ...(op.tags || {}), customer: op.party_id } },
      ],
    });
  }

  if (eventId) {
    await client.query(
      `UPDATE core.documents SET payload = jsonb_set(payload, '{ledger_event_id}', to_jsonb($2::text)) WHERE operation_id = $1`,
      [operationId, eventId]
    );
  }

  if (op.linked_order_id) {
    await resolveFollowup(client, { sourceOperationId: op.linked_order_id, resolvedBy: createdBy, resolutionOperationId: operationId });
  }
  for (const mid of linkedMovementIds) {
    await resolveFollowup(client, { sourceOperationId: mid, resolvedBy: createdBy, resolutionOperationId: operationId });
  }
  if (op.followup?.required) {
    await createFollowup(client, {
      sourceOperationId: operationId,
      sourceOperationType: op.operation_type,
      taskType: op.followup.task_type,
      description: op.next_move?.note,
      assignedRole: op.followup.assigned_role,
      dueInDays: op.followup.due_in_days,
      tags: op.tags,
    });
  }
  return { operationId, ledgerEventId: eventId };
}

/** Payment → ledger. Outgoing: Dr Trade Payables 2000 / Cr cash. Incoming:
 *  Dr cash / Cr Receivables 1100. Cash account defaults to 1000 Operating
 *  Cash; override via op.cash_account_code. */
async function handlePayment(client, op) {
  if (!["outgoing", "incoming"].includes(op.direction)) {
    throw new Error(`Payment direction must be 'outgoing' or 'incoming', got '${op.direction}'`);
  }
  const docRes = await client.query(
    `INSERT INTO core.documents (operation_type, direction, party_id, linked_order_id, status, payload, next_move)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING operation_id`,
    [op.operation_type, op.direction || null, op.party_id || null, op.linked_order_id || null, op.status || "posted", op, op.next_move || {}]
  );
  const operationId = docRes.rows[0].operation_id;
  const amount = Number(op.amount || 0);
  const cashAccount = op.cash_account_code || "1000";
  const createdBy = op.created_by || "pat-ai-agent";
  const linkedInvoiceIds = Array.isArray(op.linked_invoice_ids) ? op.linked_invoice_ids : (op.linked_invoice_ids ? [op.linked_invoice_ids] : []);
  const tags = { ...(op.tags || {}), method: op.method || null };
  let eventId = null;

  if (op.direction === "outgoing") {
    eventId = await postJournalEntry(client, {
      eventType: "payment_outgoing",
      sourceRef: op.source_ref,
      description: op.reason || (op.party_id ? `Payment to ${op.party_id}` : "Vendor payment"),
      createdBy,
      confidence: op.confidence,
      status: "posted",
      entries: [
        { account_code: "2000", debit: amount, credit: 0, tags: { ...tags, vendor: op.party_id } },
        { account_code: cashAccount, debit: 0, credit: amount, tags: { ...tags, vendor: op.party_id } },
      ],
    });
  } else if (op.direction === "incoming") {
    eventId = await postJournalEntry(client, {
      eventType: "payment_incoming",
      sourceRef: op.source_ref,
      description: op.reason || (op.party_id ? `Payment from ${op.party_id}` : "Customer payment"),
      createdBy,
      confidence: op.confidence,
      status: "posted",
      entries: [
        { account_code: cashAccount, debit: amount, credit: 0, tags: { ...tags, customer: op.party_id } },
        { account_code: "1100", debit: 0, credit: amount, tags: { ...tags, customer: op.party_id } },
      ],
    });
  }

  if (eventId) {
    await client.query(
      `UPDATE core.documents SET payload = jsonb_set(payload, '{ledger_event_id}', to_jsonb($2::text)) WHERE operation_id = $1`,
      [operationId, eventId]
    );
  }

  for (const iid of linkedInvoiceIds) {
    await resolveFollowup(client, { sourceOperationId: iid, resolvedBy: createdBy, resolutionOperationId: operationId });
  }
  if (op.followup?.required) {
    await createFollowup(client, {
      sourceOperationId: operationId,
      sourceOperationType: op.operation_type,
      taskType: op.followup.task_type,
      description: op.next_move?.note,
      assignedRole: op.followup.assigned_role,
      dueInDays: op.followup.due_in_days,
      tags: op.tags,
    });
  }
  return { operationId, ledgerEventId: eventId };
}

/** Reversal → posts offsetting entries mirroring the source operation's ledger
 *  event with debit/credit swapped. Never mutates or deletes the original —
 *  this is the formal "corrections are new offsetting events" mechanism.
 *  Supports financial documents (invoice/payment) and journal entries; a stock
 *  movement must be reversed via an offsetting adjustment movement (which also
 *  fixes the physical batch), not a bare financial reversal. */
async function handleReversal(client, op) {
  const linkedId = op.linked_operation_id;
  if (!linkedId) throw new Error("Reversal requires linked_operation_id");

  let sourceEventIds = [];
  const docRes = await client.query(
    `SELECT payload->>'ledger_event_id' AS event_id FROM core.documents WHERE operation_id = $1`,
    [linkedId]
  );
  if (docRes.rows[0]?.event_id) {
    sourceEventIds = [docRes.rows[0].event_id];
  } else {
    const movRes = await client.query(
      `SELECT ledger_event_id::text AS event_id FROM core.stock_movements WHERE movement_id = $1`,
      [linkedId]
    );
    if (movRes.rows[0]?.event_id) {
      throw new Error("Stock movement reversal is not a bare financial reversal — post an offsetting adjustment movement so the physical batch stays reconciled with the GL");
    }
    // Journal entry: the linked id is the ledger event id itself.
    const evRes = await client.query(
      `SELECT event_id::text FROM ledger.events WHERE event_id = $1`,
      [linkedId]
    );
    if (evRes.rows[0]) sourceEventIds = [evRes.rows[0].event_id];
  }

  if (!sourceEventIds.length) {
    throw new Error(`No ledger event found for linked_operation_id ${linkedId}`);
  }

  const revDoc = await client.query(
    `INSERT INTO core.documents (operation_type, status, payload, next_move)
     VALUES ('reversal', $1, $2, $3) RETURNING operation_id`,
    [op.status || "posted", op, op.next_move || {}]
  );
  const reversalId = revDoc.rows[0].operation_id;
  const createdBy = op.created_by || "pat-ai-agent";
  const reversedEventIds = [];

  for (const eventId of sourceEventIds) {
    const lines = await client.query(
      `SELECT a.code, en.debit_amount, en.credit_amount, en.tags
       FROM ledger.entries en
       JOIN ledger.accounts a ON a.account_id = en.account_id
       WHERE en.event_id = $1
       ORDER BY en.created_at`,
      [eventId]
    );
    if (!lines.rows.length) continue;
    const entries = lines.rows.map((l) => ({
      account_code: l.code,
      debit: Number(l.credit_amount),
      credit: Number(l.debit_amount),
      tags: { ...(l.tags || {}), reason: "reversal", reversed_event_id: eventId },
    }));
    reversedEventIds.push(await postJournalEntry(client, {
      eventType: "reversal",
      sourceRef: op.source_ref || linkedId,
      description: op.reason || `Reversal of ${eventId}`,
      createdBy,
      confidence: null,
      status: "posted",
      entries,
    }));
  }

  await resolveFollowup(client, {
    sourceOperationId: linkedId,
    resolvedBy: createdBy,
    resolutionOperationId: reversalId,
  });

  return { operationId: reversalId, ledgerEventIds: reversedEventIds };
}

// ----------------------------------------------------------------------------
// ROUTES

// ============================================================================
// The public surface
// ============================================================================

/** One transaction per operation; a half-posted movement is worse than a failed one. */
async function withTransaction(fn, { client = null } = {}) {
  if (client) return fn(client); // caller already owns a transaction (nested call)
  const pool = pg();
  if (!pool) throw new Error("ledger posting core is not configured — call documents.configure({ pool }) first");

  let conn;
  try {
    conn = await pool.connect();
  } catch (err) {
    // node-postgres surfaces a refused connection as an AggregateError with an EMPTY
    // message, which reached the operator as `{"error":""}`. Name the failure instead.
    const wrapped = new Error(`ledger database unreachable${err.code ? ` (${err.code})` : ""}: ${err.message || "connection refused"}`);
    wrapped.code = err.code || "DB_UNAVAILABLE";
    throw wrapped;
  }
  try {
    await conn.query("BEGIN");
    const result = await fn(conn);
    await conn.query("COMMIT");
    return result;
  } catch (err) {
    await conn.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Dispatch one operation. This is the only entry point server.js and the tool layer use.
 * @param {object} op  {operation_type, ...}
 * @returns {Promise<object>}
 */
const OPERATION_TYPES = new Set([
  "stock_movement", "journal_entry", "party", "item", "invoice",
  "proforma_invoice", "payment", "reversal", "order", "production_order", "approval",
]);

async function apply(op, { client = null } = {}) {
  if (!op || typeof op !== "object") throw new Error("an operation object is required");
  // Validate BEFORE opening a transaction: a typo used to acquire a connection first, so
  // the only error a caller saw was whatever the pool said (an empty ECONNREFUSED when the
  // database was down, with no hint that the operation type was wrong).
  if (!OPERATION_TYPES.has(op.operation_type)) {
    throw new Error(`Unhandled operation_type: ${op.operation_type} (known: ${[...OPERATION_TYPES].join(", ")})`);
  }
  return withTransaction(async (conn) => {
    switch (op.operation_type) {
      case "stock_movement":
        return handleStockMovement(conn, op);
      case "journal_entry":
        return {
          eventId: await postEvent(
            {
              eventType: op.entry_type,
              sourceRef: op.source_ref,
              description: op.reason,
              createdBy: op.created_by,
              confidence: op.confidence,
              entries: (op.lines || []).map((l) => ({
                account_code: l.account_code,
                debit: l.debit,
                credit: l.credit,
                currency: l.currency,
                tags: l.tags,
              })),
            },
            { client: conn }
          ),
        };
      case "party": {
        const r = await conn.query(
          `INSERT INTO core.parties (party_type, name, tax_id, default_currency, payment_terms_days, billing_address, bank_details, credit_limit)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING party_id`,
          [op.party_type, op.name, op.tax_id, op.default_currency, op.payment_terms_days, op.billing_address || {}, op.bank_details || null, op.credit_limit || null]
        );
        const partyId = r.rows[0].party_id;
        if (op.followup?.required) {
          await createFollowup(conn, {
            sourceOperationId: partyId,
            sourceOperationType: "party",
            taskType: op.followup.task_type,
            description: op.next_move?.note,
            assignedRole: op.followup.assigned_role,
            dueInDays: op.followup.due_in_days,
            tags: op.tags,
          });
        }
        return { partyId };
      }
      case "item":
        return conn.query(
          `INSERT INTO core.items (sku, description, uom, costing_method) VALUES ($1,$2,$3,$4) RETURNING item_id`,
          [op.sku, op.description, op.uom, op.costing_method]
        );
      case "invoice":
        return handleInvoice(conn, op);
      case "proforma_invoice":
        // Non-posting: a PI is a formal price/terms document, not a financial event.
        return handleDocument(conn, op);
      case "payment":
        return handlePayment(conn, op);
      case "reversal":
        return handleReversal(conn, op);
      case "order":
      case "production_order":
      case "approval":
        return handleDocument(conn, op);
      default:
        throw new Error(`Unhandled operation_type: ${op.operation_type}`);
    }
  }, { client });
}

/**
 * Post a balanced event. The primitive every path uses.
 * With a client it joins that transaction (the normal case, from a handler); without one
 * it opens its own, so a caller can post a single event without knowing about pools.
 */
async function postEvent(event, { client = null } = {}) {
  const eventId = client ? await postJournalEntry(client, event) : await withTransaction((conn) => postJournalEntry(conn, event));
  return { eventId, event_id: eventId };
}

/**
 * Reverse a posting by operation id or event id. Reversals are new, offsetting events —
 * the original stays exactly as it was (that is what the immutability triggers mean).
 */
async function reverse({ operationId = null, eventId = null, reason = "reversal", createdBy, client = null } = {}) {
  return apply(
    {
      operation_type: "reversal",
      linked_operation_id: operationId,
      event_id: eventId,
      reason,
      created_by: createdBy,
      status: "posted",
    },
    { client }
  );
}

/** Balance of one account in one currency, as a decimal string. */
async function balance({ accountCode, currency = null, asOf = null } = {}) {
  const pool = pg();
  if (!pool) throw new Error("ledger posting core is not configured");
  if (!accountCode) throw new Error("accountCode is required");
  const params = [accountCode];
  let where = "a.code = $1 AND e.status = 'posted'";
  if (currency) {
    params.push(currency);
    where += ` AND en.currency = $${params.length}`;
  }
  if (asOf) {
    params.push(asOf);
    where += ` AND e.event_timestamp <= $${params.length}::date + interval '1 day'`;
  }
  const r = await pool.query(
    `SELECT COALESCE(SUM(en.debit_amount - en.credit_amount), 0)::numeric(18,2) AS net
       FROM ledger.entries en
       JOIN ledger.accounts a USING (account_id)
       JOIN ledger.events e USING (event_id)
      WHERE ${where}`,
    params
  );
  return r.rows[0].net;
}

/** Trial balance, grouped by account and currency. Currencies are never summed. */
async function trialBalance({ asOf = null } = {}) {
  const pool = pg();
  if (!pool) throw new Error("ledger posting core is not configured");
  const params = asOf ? [asOf] : [];
  const r = await pool.query(
    `SELECT a.code, a.name, a.account_type, a.normal_balance, en.currency,
            COALESCE(SUM(en.debit_amount),0)::numeric(18,2)  AS debit,
            COALESCE(SUM(en.credit_amount),0)::numeric(18,2) AS credit,
            COALESCE(SUM(en.debit_amount - en.credit_amount),0)::numeric(18,2) AS net
       FROM ledger.entries en
       JOIN ledger.accounts a USING (account_id)
       JOIN ledger.events e USING (event_id)
      WHERE e.status = 'posted'${asOf ? " AND e.event_timestamp <= $1::date + interval '1 day'" : ""}
      GROUP BY a.code, a.name, a.account_type, a.normal_balance, en.currency
      ORDER BY a.code, en.currency`,
    params
  );
  return r.rows;
}

module.exports = {
  // the narrow API
  apply,
  // the boundary: the only function that may produce a functional amount (FX-2)
  postBoundary,
  OPERATION_TYPES,
  postEvent,
  reverse,
  balance,
  trialBalance,
  withTransaction,
  // internals that a caller may legitimately need (party funnel, followups)
  createFollowup,
  resolveFollowup,
  // exported for tests: the handlers themselves, so a contract test can drive one
  // operation type without going through apply()'s dispatch
  handleStockMovement,
  handleInvoice,
  handlePayment,
  handleReversal,
  handleDocument,
  postJournalEntry,
};
