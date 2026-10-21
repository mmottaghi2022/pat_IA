# Operations Schema — Consolidated Catalog + First Worked Example

## 1. Consolidated operation list (minimized)

Most of the ~30 named operations from the earlier taxonomy collapse into a much smaller set of canonical shapes, distinguished by a `direction` or `context` field rather than being separate schemas. This is the same instinct as your original tagging philosophy — shape once, distinguish by tag, not by duplicating structure.

| # | Canonical schema | Distinguishing field | Covers |
|---|---|---|---|
| 1 | **Party** | `party_type`: vendor \| customer | New Vendor, New Customer |
| 2 | **Item** | `item_type`: raw \| wip \| finished \| service | New Item/SKU |
| 3 | **Order** | `direction`: purchase \| sales | Purchase Requisition, RFQ, PO, Sales Quote, Sales Order |
| 4 | **Invoice** | `direction`: payable \| receivable | Vendor Invoice, Sales Invoice |
| 5 | **Credit/Debit Memo** | `direction` + `memo_type` | Vendor Credit/Debit Memo, Customer Credit Memo |
| 6 | **Stock Movement** | `movement_type`: receipt \| issue \| transfer \| adjustment \| return; `context`: purchase \| production \| sales \| internal | Goods Receipt (purchase & production), Putaway, Internal Transfer, Stock Issue to Production, Production Receipt, Goods Issue to Customer, Stock Adjustment, RTV, RMA |
| 7 | **Production Order** | `stage`: planned \| in_progress \| complete | Work Order / Production Order header |
| 8 | **Journal Entry** | `entry_type`: manual \| accrual \| depreciation \| revaluation | Manual JE, Accrual, Depreciation Run, Inflation Revaluation |
| 9 | **Payment** | `direction`: outgoing \| incoming | Vendor Payment, Customer Receipt |
| 10 | **Approval Record** | references `linked_operation_id` | HIL sign-off, any operation's approval trail |
| 11 | **Reversal** | references `linked_operation_id` | Document Cancellation, Correction |
| 12 | **Followup** | `task_type` | To-do / scheduling queue item (system-generated, not a business document) |

Twelve schemas instead of thirty — and #10–12 are cross-cutting, so they attach to any of #1–9 rather than being domain-specific.

## 2. Common envelope (every operation inherits this)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "OperationEnvelope",
  "type": "object",
  "required": ["operation_id", "operation_type", "timestamp", "status", "tags", "next_move"],
  "properties": {
    "operation_id": { "type": "string", "format": "uuid" },
    "operation_type": { "type": "string", "enum": ["party","item","order","invoice","memo","stock_movement","production_order","journal_entry","payment","approval","reversal","followup"] },
    "timestamp": { "type": "string", "format": "date-time" },
    "source_ref": { "type": "string", "description": "email id, scanned doc id, PO number, etc." },
    "status": { "type": "string", "enum": ["draft","pending_hil","validated","posted","cancelled"] },
    "created_by": { "type": "string", "description": "user id or 'pat-ai-agent'" },
    "confidence": { "type": ["number","null"], "minimum": 0, "maximum": 1 },
    "tags": { "type": "object", "additionalProperties": true },
    "next_move": {
      "type": "object",
      "description": "What the workflow engine should look for or schedule after this operation is posted. This is the hook the future scheduling/workflow module reads.",
      "required": ["trigger"],
      "properties": {
        "expected_operation_type": { "type": ["string","null"], "description": "e.g. 'invoice' after a purchase-context stock_movement receipt" },
        "trigger": { "type": "string", "enum": ["automatic","awaiting_external","hil_required","none"] },
        "note": { "type": "string" }
      }
    },
    "followup": {
      "type": "object",
      "description": "If set, a Followup record should be created when this operation posts.",
      "properties": {
        "required": { "type": "boolean" },
        "assigned_role": { "type": ["string","null"] },
        "task_type": { "type": ["string","null"] },
        "due_in_days": { "type": ["integer","null"] }
      }
    }
  }
}
```

The `next_move` block is deliberately generic right now — it's a pointer, not a workflow definition. When Pat's workflow engine exists, it reads `next_move.trigger` to decide: post automatically, wait for an external event (like the vendor invoice), or hold for human sign-off. You don't need the engine built yet to start tagging every schema with this — it's cheap to add now and expensive to retrofit later.

## 3. Worked example: Stock Movement (your goods-receipt scenario)

This is the exact case you described: goods physically arrive at the warehouse days before the vendor invoice and pricing confirmation do. The schema captures that gap explicitly rather than assuming they arrive together.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "StockMovement",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["movement_type", "context", "item_id", "quantity", "warehouse_id"],
  "properties": {
    "movement_type": { "type": "string", "enum": ["receipt","issue","transfer","adjustment","return"] },
    "context": { "type": "string", "enum": ["purchase","production","sales","internal"] },
    "item_id": { "type": "string", "format": "uuid" },
    "quantity": { "type": "number", "exclusiveMinimum": 0 },
    "warehouse_id": { "type": "string", "format": "uuid" },
    "from_warehouse_id": { "type": ["string","null"], "format": "uuid" },
    "batch": {
      "type": "object",
      "properties": {
        "batch_id": { "type": "string" },
        "unit_cost": { "type": ["number","null"], "description": "null if pricing is not yet known — see pricing_status" },
        "pricing_status": { "type": "string", "enum": ["confirmed","estimated","pending"] },
        "received_date": { "type": "string", "format": "date" },
        "expiry_date": { "type": ["string","null"], "format": "date" }
      }
    },
    "linked_order_id": { "type": ["string","null"], "format": "uuid", "description": "the PO/SO this movement fulfills, if any" }
  }
}
```

**Example instance — goods arrive, invoice hasn't yet:**

```json
{
  "operation_id": "a1b2c3d4-...",
  "operation_type": "stock_movement",
  "timestamp": "2026-09-08T09:14:00Z",
  "source_ref": "email://msg-warehouse-scan-771",
  "status": "pending_hil",
  "created_by": "pat-ai-agent",
  "confidence": 0.88,
  "tags": { "vendor": "Acme Metals", "warehouse": "WH-North" },
  "movement_type": "receipt",
  "context": "purchase",
  "item_id": "item-uuid-steel-sheet",
  "quantity": 500,
  "warehouse_id": "wh-uuid-north",
  "batch": {
    "batch_id": "B-2291",
    "unit_cost": null,
    "pricing_status": "pending",
    "received_date": "2026-09-08"
  },
  "linked_order_id": "po-uuid-4471",
  "next_move": {
    "expected_operation_type": "invoice",
    "trigger": "awaiting_external",
    "note": "Goods received against PO-4471; awaiting vendor invoice to confirm final unit cost and match GRNI"
  },
  "followup": {
    "required": true,
    "assigned_role": "accounting",
    "task_type": "match_vendor_invoice",
    "due_in_days": 10
  }
}
```

Notice `batch.unit_cost` is `null` with `pricing_status: "pending"` — the goods receipt still posts to inventory and GRNI using an estimated or PO-quoted cost (you'd carry a `unit_cost` from the PO line as an estimate in practice), but the schema is honest that final pricing isn't confirmed yet. When the vendor invoice later arrives and posts, it references this same `batch_id`/`linked_order_id`, updates `pricing_status` to `confirmed`, and — if the invoiced price differs from the estimate — that difference becomes a small correcting journal entry, not a rewrite of the original receipt (immutability holds).

## 4. Followup / To-Do database design

This is the queue that `next_move`/`followup` blocks feed into. It's a first-class table, not a side effect buried in application code, specifically so it's searchable and reportable on its own.

```sql
CREATE TYPE core.followup_status AS ENUM ('open','in_progress','done','cancelled');

CREATE TABLE core.followups (
    followup_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_operation_id   UUID NOT NULL,          -- the operation_id that spawned this
    source_operation_type TEXT NOT NULL,          -- 'stock_movement', 'invoice', etc.
    task_type             TEXT NOT NULL,          -- 'match_vendor_invoice', 'confirm_pricing', 'review_low_confidence_tag'
    description           TEXT,
    assigned_role         TEXT,                    -- or assigned_user_id if you want a specific person
    status                core.followup_status NOT NULL DEFAULT 'open',
    due_date              DATE,
    tags                  JSONB NOT NULL DEFAULT '{}',   -- vendor, warehouse, amount-at-risk, etc. — searchable
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at           TIMESTAMPTZ,
    resolved_by           TEXT,
    resolution_operation_id UUID             -- the operation (e.g. the matching invoice) that closed this out
);

CREATE INDEX idx_followups_status ON core.followups(status);
CREATE INDEX idx_followups_due ON core.followups(due_date) WHERE status IN ('open','in_progress');
CREATE INDEX idx_followups_role ON core.followups(assigned_role);
CREATE INDEX idx_followups_tags ON core.followups USING GIN (tags);
```

Search patterns this supports directly: "everything open and overdue for accounting," "all followups tagged to this vendor," "what's still pending against PO-4471." When the matching operation arrives (e.g. the vendor invoice referencing the same `linked_order_id`), your application logic closes the followup and stamps `resolution_operation_id` — giving you a full audit trail of what was outstanding and what closed it, which is exactly the kind of thing an auditor or a stressed accountant at month-end will want to query.

## 5. Order

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Order",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["direction", "party_id", "lines"],
  "properties": {
    "direction": { "type": "string", "enum": ["purchase","sales"] },
    "stage": { "type": "string", "enum": ["requisition","quote","confirmed"], "description": "requisition/quote for purchase side, quote/confirmed for sales side" },
    "party_id": { "type": "string", "format": "uuid", "description": "vendor_id if purchase, customer_id if sales" },
    "expected_date": { "type": ["string","null"], "format": "date" },
    "lines": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["item_id", "quantity", "unit_price"],
        "properties": {
          "item_id": { "type": "string", "format": "uuid" },
          "quantity": { "type": "number", "exclusiveMinimum": 0 },
          "unit_price": { "type": "number", "minimum": 0, "description": "quoted/estimated — may still change at invoice time" },
          "price_status": { "type": "string", "enum": ["quoted","confirmed"] }
        }
      }
    }
  }
}
```

**Example — PO-4471 (the order the earlier goods receipt fulfilled):**

```json
{
  "operation_id": "po-uuid-4471",
  "operation_type": "order",
  "timestamp": "2026-08-29T10:00:00Z",
  "status": "posted",
  "created_by": "user:procurement.jane",
  "confidence": null,
  "tags": { "vendor": "Acme Metals", "warehouse": "WH-North" },
  "direction": "purchase",
  "stage": "confirmed",
  "party_id": "vendor-uuid-acme",
  "expected_date": "2026-09-08",
  "lines": [
    { "item_id": "item-uuid-steel-sheet", "quantity": 500, "unit_price": 16.40, "price_status": "quoted" }
  ],
  "next_move": {
    "expected_operation_type": "stock_movement",
    "trigger": "awaiting_external",
    "note": "Awaiting goods receipt from vendor against this PO"
  },
  "followup": { "required": false }
}
```

## 6. Invoice

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Invoice",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["direction", "party_id", "linked_order_id", "lines", "total_amount"],
  "properties": {
    "direction": { "type": "string", "enum": ["payable","receivable"] },
    "party_id": { "type": "string", "format": "uuid" },
    "linked_order_id": { "type": ["string","null"], "format": "uuid" },
    "linked_movement_ids": { "type": "array", "items": { "type": "string", "format": "uuid" }, "description": "the stock_movement receipt(s) this invoice matches against, for 3-way match" },
    "lines": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["item_id", "quantity", "unit_price"],
        "properties": {
          "item_id": { "type": "string", "format": "uuid" },
          "quantity": { "type": "number" },
          "unit_price": { "type": "number" }
        }
      }
    },
    "total_amount": { "type": "number" },
    "currency": { "type": "string", "default": "USD" },
    "variance_flag": { "type": "boolean", "description": "true if unit_price differs from the linked order's quoted price beyond tolerance" },
    "due_date": { "type": ["string","null"], "format": "date" }
  }
}
```

**Example — vendor invoice arrives, price came in slightly different from the PO estimate:**

```json
{
  "operation_id": "inv-uuid-88213",
  "operation_type": "invoice",
  "timestamp": "2026-09-12T14:02:00Z",
  "source_ref": "email://msg-invoice-88213",
  "status": "pending_hil",
  "created_by": "pat-ai-agent",
  "confidence": 0.93,
  "tags": { "vendor": "Acme Metals" },
  "direction": "payable",
  "party_id": "vendor-uuid-acme",
  "linked_order_id": "po-uuid-4471",
  "linked_movement_ids": ["a1b2c3d4-..."],
  "lines": [
    { "item_id": "item-uuid-steel-sheet", "quantity": 500, "unit_price": 16.65 }
  ],
  "total_amount": 8325.00,
  "currency": "USD",
  "variance_flag": true,
  "due_date": "2026-10-12",
  "next_move": {
    "expected_operation_type": "payment",
    "trigger": "hil_required",
    "note": "Price variance vs PO (16.40 quoted → 16.65 invoiced) — review before posting correcting entry and closing the GRNI followup"
  },
  "followup": {
    "required": true,
    "assigned_role": "accounting",
    "task_type": "review_price_variance",
    "due_in_days": 3
  }
}
```

This is also the event that **resolves** the earlier `match_vendor_invoice` followup from the goods receipt — the application layer marks that followup `done`, stamps `resolution_operation_id` with this invoice's `operation_id`, and posts a small correcting journal entry for the $0.25/unit variance ($125 total) since the original receipt posted at the estimated cost.

## 7. Payment

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Payment",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["direction", "party_id", "linked_invoice_ids", "amount"],
  "properties": {
    "direction": { "type": "string", "enum": ["outgoing","incoming"] },
    "party_id": { "type": "string", "format": "uuid" },
    "linked_invoice_ids": { "type": "array", "items": { "type": "string", "format": "uuid" } },
    "amount": { "type": "number", "exclusiveMinimum": 0 },
    "currency": { "type": "string", "default": "USD" },
    "method": { "type": "string", "enum": ["wire","ach","check","card","cash"] }
  }
}
```

**Example — the invoice above gets paid:**

```json
{
  "operation_id": "pay-uuid-5510",
  "operation_type": "payment",
  "timestamp": "2026-10-05T09:00:00Z",
  "status": "posted",
  "created_by": "user:ap.tom",
  "confidence": null,
  "tags": { "vendor": "Acme Metals" },
  "direction": "outgoing",
  "party_id": "vendor-uuid-acme",
  "linked_invoice_ids": ["inv-uuid-88213"],
  "amount": 8325.00,
  "currency": "USD",
  "method": "ach",
  "next_move": { "trigger": "none", "note": "Cycle complete — PO, receipt, invoice, and payment all reconciled" },
  "followup": { "required": false }
}
```

## 8. The full chain, visualized

```
Order (PO-4471, $16.40 quoted)
   │  next_move → awaiting stock_movement
   ▼
Stock Movement (receipt, unit_cost: pending)         ──► Followup: "match_vendor_invoice" (accounting, due in 10d)
   │  next_move → awaiting invoice
   ▼
Invoice ($16.65 actual, variance_flag: true)          ──► closes prior followup; opens "review_price_variance" (accounting, due in 3d)
   │  next_move → hil_required, then awaiting payment
   ▼
Payment ($8,325 paid)                                 ──► cycle closed, no further followup
```

Every arrow in that chain is a `next_move` your future scheduling module reads, and every followup is a row in `core.followups` that's searchable independently of which document created it. This is the same four-schema pattern (Order → Invoice → Payment, plus Stock Movement as the physical-world event in the middle) that the sales side mirrors exactly — a Sales Order, a Sales Invoice, and an incoming Payment, with a Stock Movement (`context: sales`, `movement_type: issue`) fulfilling it instead of a receipt.

## 9. Production Order

Ties a run of Stock Movement events (raw materials out, finished goods in) into a single trackable unit — the manufacturing equivalent of what Order does for purchasing.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "ProductionOrder",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["output_item_id", "quantity_planned", "bom_id", "warehouse_id", "stage"],
  "properties": {
    "output_item_id": { "type": "string", "format": "uuid", "description": "the finished good being produced" },
    "quantity_planned": { "type": "number", "exclusiveMinimum": 0 },
    "quantity_completed": { "type": "number", "default": 0 },
    "quantity_scrapped": { "type": "number", "default": 0 },
    "bom_id": { "type": "string", "format": "uuid", "description": "Bill of Materials defining required inputs per unit of output" },
    "warehouse_id": { "type": "string", "format": "uuid" },
    "stage": { "type": "string", "enum": ["planned","in_progress","complete","cancelled"] },
    "planned_start": { "type": ["string","null"], "format": "date" },
    "planned_end": { "type": ["string","null"], "format": "date" },
    "actual_start": { "type": ["string","null"], "format": "date" },
    "actual_end": { "type": ["string","null"], "format": "date" },
    "linked_movement_ids": {
      "type": "object",
      "properties": {
        "material_issues": { "type": "array", "items": { "type": "string", "format": "uuid" }, "description": "stock_movement, movement_type=issue, context=production" },
        "production_receipts": { "type": "array", "items": { "type": "string", "format": "uuid" }, "description": "stock_movement, movement_type=receipt, context=production" },
        "scrap": { "type": "array", "items": { "type": "string", "format": "uuid" }, "description": "stock_movement, movement_type=adjustment, context=production" }
      }
    },
    "yield_variance_pct": { "type": ["number","null"], "description": "(quantity_completed - quantity_planned) / quantity_planned" }
  }
}
```

**Example — the steel sheet from PO-4471 becomes a finished panel:**

```json
{
  "operation_id": "prod-uuid-2201",
  "operation_type": "production_order",
  "timestamp": "2026-09-15T07:00:00Z",
  "status": "posted",
  "created_by": "user:production.lee",
  "confidence": null,
  "tags": { "warehouse": "WH-North", "line": "Line-2" },
  "output_item_id": "item-uuid-finished-panel",
  "quantity_planned": 200,
  "quantity_completed": 192,
  "quantity_scrapped": 8,
  "bom_id": "bom-uuid-panel-v3",
  "warehouse_id": "wh-uuid-north",
  "stage": "complete",
  "planned_start": "2026-09-15",
  "planned_end": "2026-09-16",
  "actual_start": "2026-09-15",
  "actual_end": "2026-09-17",
  "linked_movement_ids": {
    "material_issues": ["mv-uuid-issue-9001"],
    "production_receipts": ["mv-uuid-receipt-9002"],
    "scrap": ["mv-uuid-scrap-9003"]
  },
  "yield_variance_pct": -0.04,
  "next_move": { "trigger": "none", "note": "Finished goods received into inventory; order closed" },
  "followup": {
    "required": true,
    "assigned_role": "production_supervisor",
    "task_type": "review_yield_variance",
    "due_in_days": 2
  }
}
```

The `-4%` yield variance is what triggers the followup here — not every completed production order needs one. A sensible rule for your AI layer: only auto-generate a `review_yield_variance` followup when `|yield_variance_pct|` exceeds a threshold (e.g. 2–3%), otherwise the order just closes with `next_move.trigger: "none"` and no human touches it. This is the same confidence/exception-based pattern as the AI tagging layer — most things flow through automatically, only the outliers surface.

Note the three linked movements are the same `Stock Movement` schema from Section 3, just with `context: "production"` and different `movement_type`s (`issue` for raw materials leaving, `receipt` for finished goods arriving, `adjustment` for scrap) — no new movement schema needed, only a new parent (`ProductionOrder`) that groups them.

## 10. What's next

## 10. Journal Entry

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "JournalEntry",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["entry_type", "lines"],
  "properties": {
    "entry_type": { "type": "string", "enum": ["manual","accrual","depreciation","revaluation"] },
    "reason": { "type": "string" },
    "lines": {
      "type": "array",
      "minItems": 2,
      "items": {
        "type": "object",
        "required": ["account_id", "debit", "credit"],
        "properties": {
          "account_id": { "type": "string", "format": "uuid" },
          "debit": { "type": "number", "minimum": 0 },
          "credit": { "type": "number", "minimum": 0 },
          "tags": { "type": "object" }
        }
      }
    }
  }
}
```

**Example — monthly depreciation on the warehouse equipment:**

```json
{
  "operation_id": "je-uuid-6602",
  "operation_type": "journal_entry",
  "timestamp": "2026-09-30T23:00:00Z",
  "status": "posted",
  "created_by": "system:depreciation-scheduler",
  "confidence": null,
  "tags": { "run": "2026-09-depreciation" },
  "entry_type": "depreciation",
  "reason": "September depreciation — Warehouse Equipment, straight-line",
  "lines": [
    { "account_id": "acct-6100-depreciation-expense", "debit": 450.00, "credit": 0 },
    { "account_id": "acct-1500-warehouse-equipment", "debit": 0, "credit": 450.00 }
  ],
  "next_move": { "trigger": "none" },
  "followup": { "required": false }
}
```

Direct application of the schema, no domain twist here — this is the escape hatch schema for anything that doesn't fit the other 11 (the manual `entry_type` covers ad hoc corrections), and it's also the schema every other operation ultimately posts through once translated to ledger entries.

## 11. Party

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Party",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["party_type", "name"],
  "properties": {
    "party_type": { "type": "string", "enum": ["vendor","customer"] },
    "name": { "type": "string" },
    "tax_id": { "type": ["string","null"] },
    "default_currency": { "type": "string", "default": "USD" },
    "payment_terms_days": { "type": "integer", "default": 30 },
    "billing_address": { "type": "object" },
    "shipping_address": { "type": ["object","null"] },
    "bank_details": { "type": ["object","null"], "description": "for vendors, used by outgoing Payment" },
    "credit_limit": { "type": ["number","null"], "description": "for customers only" }
  }
}
```

**Example — the vendor from the running scenario:**

```json
{
  "operation_id": "vendor-uuid-acme",
  "operation_type": "party",
  "timestamp": "2026-08-01T09:00:00Z",
  "status": "posted",
  "created_by": "pat-ai-agent",
  "confidence": 0.97,
  "tags": { "category": "raw_materials" },
  "party_type": "vendor",
  "name": "Acme Metals",
  "tax_id": "US-84-1122334",
  "default_currency": "USD",
  "payment_terms_days": 30,
  "billing_address": { "line1": "1200 Foundry Rd", "city": "Pittsburgh", "country": "US" },
  "bank_details": { "account_last4": "8842", "routing": "021000021" },
  "next_move": { "expected_operation_type": "order", "trigger": "automatic" },
  "followup": {
    "required": true,
    "assigned_role": "accounting",
    "task_type": "verify_new_vendor_bank_details",
    "due_in_days": 1
  }
}
```

The followup here is deliberate: a new vendor's bank details being auto-extracted from email is exactly the kind of thing that should never post without a quick human check, given how common vendor-impersonation payment fraud is — this is a case where the followup exists for control/security reasons, not just workflow tidiness.

## 12. Item

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Item",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["sku", "item_type", "uom", "costing_method"],
  "properties": {
    "sku": { "type": "string" },
    "description": { "type": "string" },
    "item_type": { "type": "string", "enum": ["raw","wip","finished","service"] },
    "uom": { "type": "string" },
    "costing_method": { "type": "string", "enum": ["fifo_lot","weighted_average","specific_identification"] },
    "inventory_account_id": { "type": ["string","null"], "format": "uuid" },
    "cogs_account_id": { "type": ["string","null"], "format": "uuid" },
    "default_bom_id": { "type": ["string","null"], "format": "uuid", "description": "only for item_type=finished" },
    "reorder_point": { "type": ["number","null"] },
    "safety_stock": { "type": ["number","null"] }
  }
}
```

Master data — no `next_move`/`followup` needed in most cases (`trigger: "none"`), unless you want new items above a certain cost threshold to require a categorization sign-off before they're purchasable.

## 13. Approval

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Approval",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["linked_operation_id", "decision", "approver"],
  "properties": {
    "linked_operation_id": { "type": "string", "format": "uuid" },
    "linked_operation_type": { "type": "string" },
    "approver": { "type": "string" },
    "decision": { "type": "string", "enum": ["approved","rejected","changes_requested"] },
    "comment": { "type": "string" },
    "decided_at": { "type": "string", "format": "date-time" }
  }
}
```

**Example — closing out the price-variance review from the Invoice example:**

```json
{
  "operation_id": "appr-uuid-3301",
  "operation_type": "approval",
  "timestamp": "2026-09-13T10:00:00Z",
  "status": "posted",
  "created_by": "user:ap.tom",
  "confidence": null,
  "tags": {},
  "linked_operation_id": "inv-uuid-88213",
  "linked_operation_type": "invoice",
  "approver": "user:ap.tom",
  "decision": "approved",
  "comment": "Variance within normal steel price fluctuation, approved as-is",
  "decided_at": "2026-09-13T10:00:00Z",
  "next_move": { "trigger": "automatic", "note": "Invoice posts; correcting entry for variance generated" },
  "followup": { "required": false }
}
```

Every `hil_required` `next_move` across all 12 schemas resolves through one of these — a single, uniform audit trail of every human decision in the system, regardless of what kind of document triggered it.

## 14. Reversal

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Reversal",
  "allOf": [{ "$ref": "OperationEnvelope" }],
  "type": "object",
  "required": ["linked_operation_id", "reason"],
  "properties": {
    "linked_operation_id": { "type": "string", "format": "uuid" },
    "linked_operation_type": { "type": "string" },
    "reason": { "type": "string" },
    "reversing_entries": {
      "type": "array",
      "description": "auto-generated offsetting journal_entry lines, mirroring the original with debit/credit swapped",
      "items": { "type": "object" }
    }
  }
}
```

Never mutates or deletes the original — it's a new event that offsets it, keeping the immutable log intact. This is the formal version of "corrections are new offsetting events" from the very first design conversation.

## 15. All twelve, closed out

| Schema | Status |
|---|---|
| Party | ✓ |
| Item | ✓ |
| Order | ✓ |
| Invoice | ✓ |
| Credit/Debit Memo | (identical shape to Invoice, `memo_type` field added — reuse Section 6's schema with a `memo_type: "credit"\|"debit"` field rather than a new one) |
| Stock Movement | ✓ |
| Production Order | ✓ |
| Journal Entry | ✓ |
| Payment | ✓ |
| Approval | ✓ |
| Reversal | ✓ |
| Followup | ✓ (Section 4, DB table) |

The catalog is complete. Every operation shares one envelope, carries `next_move` for the future scheduler, and generates `followups` only on exceptions — confirmed vendor bank details, price variances beyond tolerance, yield variances beyond tolerance, low-confidence AI tags. That exception-only rule is what keeps the followups table a genuinely useful worklist instead of noise once real volume hits it.

**Suggested next step**: wire two or three of these (Order, Stock Movement, Invoice) into the Postgres schema from before as actual tables/JSONB columns, and write the small piece of logic that walks the chain — Order posts → generates the expected Stock Movement stub → Stock Movement posts → generates the followup → Invoice arrives and resolves it. That's the first true end-to-end slice of the system, accounting and workflow both included.
