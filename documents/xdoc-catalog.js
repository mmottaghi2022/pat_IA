// ============================================================================
// Xdoc catalog — the SYSTEM DEFAULTS.
//
// An Xdoc is an internal document: the typed business event that a source
// document proves (Adoc) or describes (wrdoc), or a commitment/approval that
// moves neither money nor stock yet (Xdoc).
//
//   Adoc  · accounting  · proves a transaction              → ledger legs
//   wrdoc · warehouse   · describes a stock movement         → ledger legs + stock
//   Xdoc  · operations  · commitment / approval              → no posting
//
// Every entry carries: required data (from accounting practice), its double-entry
// template, what it normally triggers next, and the workflow it belongs to. The
// legs reuse the chart of accounts already seeded in seed.sql, and the movement
// codes already used by core.movement_account_mapping — so this catalog describes
// the accounting the system ALREADY does, not a parallel one.
//
// Field-level standards referenced:
//   VAT/tax split   — input/output tax are balance-sheet accounts, never expense
//   IAS 21          — monetary items carry a currency and a value date
//   IAS 2           — inventory movements carry item, quantity, uom, warehouse
//   IFRS 15         — revenue documents carry performance reference + tax split
//   Double-entry    — every ledger-bearing type must net to zero per currency
//   Documentary     — a payment must reference the invoice(s) it settles
// ============================================================================

// Chart codes the legs are allowed to reference. Kept here so catalog integrity
// can be checked without Postgres being up; tests assert it matches seed.sql.
const ACCOUNT_CODES = {
  "1000": "Operating Cash",
  "1001": "Petty Cash",
  "1002": "Bank Account — Checking (USD)",
  "1003": "Bank Account — Savings (USD)",
  "1004": "Bank Account — EUR",
  "1100": "Trade Receivables",
  "1200": "Raw Materials Inventory",
  "1210": "Work-in-Progress Inventory",
  "1220": "Finished Goods Inventory",
  "2000": "Trade Payables",
  "2100": "Goods Received, Not Invoiced",
  "2200": "Input Tax Receivable (VAT)",
  "2300": "Output Tax Payable (VAT)",
  "4000": "Product Sales",
  "5000": "COGS — Finished Goods",
  "5100": "Inventory Shrinkage / Write-off",
  "6000": "Warehouse Labor & Overhead",
  "7100": "Net Monetary Gain/Loss",
};

const CATALOG_VERSION = 1;

// Common envelope every Xdoc inherits.
const COMMON = [
  { field: "doc_date", data_type: "date", required: 1, notes: "Document date (not the posting date)", standard_ref: "IAS 1 presentation" },
  { field: "currency", data_type: "currency", required: 1, notes: "ISO 4217; all amounts are decimal strings in this currency", standard_ref: "IAS 21" },
  { field: "source_document_id", data_type: "uuid", required: 0, notes: "The `documents` row (evidence) this Xdoc was derived from" },
  { field: "reference", data_type: "string", required: 0, notes: "External reference: invoice no., PO no., statement line id" },
];

const TYPE = (t) => ({
  catalog_version: CATALOG_VERSION,
  is_system_default: 1,
  status: "approved",
  requires_ledger: 1,
  proves_transaction: t.family === "accounting" ? 1 : 0,
  fields: [...COMMON, ...(t.fields || [])],
  legs: t.legs || [],
  ...t,
});

const CATALOG = [
  // ==========================================================================
  // Adoc — accounting documents: these PROVE a transaction
  // ==========================================================================
  TYPE({
    type_code: "ADOC.PUR.INVOICE",
    family: "accounting",
    short_name: "Purchase invoice",
    purpose: "A supplier's claim for payment. Proves the payable and the input tax; triggers payment.",
    numbering: "AP-INV-{YYYY}-{seq}",
    next_move_type: "ADOC.PAY.OUT",
    next_move_trigger: "hil_required",
    approval_gate: "accounting",
    workflow_skill_id: "Purchase Procedure",
    workflow_step: "accounting: match invoice to PO and receipt",
    standard_ref: "VAT invoice requirements; IAS 2 cost of purchase; double-entry",
    fields: [
      { field: "supplier_name", data_type: "string", required: 1, notes: "Legal name of the supplier", standard_ref: "VAT invoice content" },
      { field: "supplier_tax_id", data_type: "string", required: 1, notes: "Tax/VAT registration number", standard_ref: "VAT invoice content" },
      { field: "invoice_number", data_type: "string", required: 1, notes: "Supplier's own number; uniqueness per supplier", standard_ref: "VAT invoice content" },
      { field: "due_date", data_type: "date", required: 1, notes: "Payment due date = doc_date + agreed terms" },
      { field: "net_amount", data_type: "decimal", required: 1, notes: "Taxable base", standard_ref: "VAT invoice content" },
      { field: "tax_amount", data_type: "decimal", required: 1, notes: "Input tax; 0.00 when not taxable", standard_ref: "VAT directive" },
      { field: "gross_amount", data_type: "decimal", required: 1, notes: "net + tax", standard_ref: "VAT invoice content" },
      { field: "po_reference", data_type: "string", required: 1, notes: "Three-way match: PO ↔ GRN ↔ invoice", standard_ref: "procurement control" },
      { field: "line_items", data_type: "array", required: 1, notes: "[{description, quantity, unit_price, tax_rate, amount}]" },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "2100", amount_expr: "net_amount", condition: "grn_reference" },
      { leg_no: 1, side: "debit", account_code: "1200", amount_expr: "net_amount", condition: "no_grn_reference" },
      { leg_no: 2, side: "debit", account_code: "2200", amount_expr: "tax_amount", condition: "tax_amount>0" },
      { leg_no: 3, side: "credit", account_code: "2000", amount_expr: "gross_amount" },
    ],
  }),

  TYPE({
    type_code: "ADOC.PUR.DEBIT_NOTE",
    family: "accounting",
    short_name: "Supplier debit note",
    purpose: "Corrects or reduces a supplier invoice (price, quantity, returns). Proves the reduction of the payable.",
    numbering: "AP-DN-{YYYY}-{seq}",
    next_move_type: "ADOC.PAY.OUT",
    next_move_trigger: "none",
    approval_gate: "accounting",
    workflow_skill_id: "Purchase Procedure",
    workflow_step: "accounting: match invoice to PO and receipt",
    standard_ref: "IAS 2 measurement; debit note practice",
    fields: [
      { field: "supplier_name", data_type: "string", required: 1 },
      { field: "original_invoice_number", data_type: "string", required: 1, notes: "The invoice being corrected" },
      { field: "reason", data_type: "enum", required: 1, enum_values: ["price_correction", "quantity_shortfall", "return", "discount", "other"] },
      { field: "net_amount", data_type: "decimal", required: 1 },
      { field: "tax_amount", data_type: "decimal", required: 1 },
      { field: "gross_amount", data_type: "decimal", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "2000", amount_expr: "gross_amount" },
      { leg_no: 2, side: "credit", account_code: "1200", amount_expr: "net_amount" },
      { leg_no: 3, side: "credit", account_code: "2200", amount_expr: "tax_amount", condition: "tax_amount>0" },
    ],
  }),

  TYPE({
    type_code: "ADOC.PAY.OUT",
    family: "accounting",
    short_name: "Outgoing payment",
    purpose: "Proof that cash left the business to settle a supplier obligation. Your example: our account debited, vendor credited.",
    numbering: "AP-PAY-{YYYY}-{seq}",
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "accounting",
    workflow_skill_id: "Purchase Procedure",
    workflow_step: "accounting: process payment",
    standard_ref: "IAS 7 cash flows; evidence of settlement",
    fields: [
      { field: "payee_name", data_type: "string", required: 1 },
      { field: "bank_account_code", data_type: "string", required: 1, notes: "Which ledger cash account was debited (1001/1002/1004…)" },
      { field: "amount", data_type: "decimal", required: 1 },
      { field: "value_date", data_type: "date", required: 1, notes: "Bank value date, not the send date", standard_ref: "IAS 21" },
      { field: "method", data_type: "enum", required: 1, enum_values: ["bank_transfer", "card", "cheque", "cash", "direct_debit"] },
      { field: "settles", data_type: "array", required: 1, notes: "[{xdoc_id or invoice_number, amount}] — a payment must say what it settles" },
      { field: "bank_reference", data_type: "string", required: 0, notes: "Bank transaction reference for reconciliation" },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "2000", amount_expr: "amount" },
      { leg_no: 2, side: "credit", account_code: "1002", amount_expr: "amount", condition: "bank_account_code=1002" },
      { leg_no: 2, side: "credit", account_code: "1001", amount_expr: "amount", condition: "bank_account_code=1001" },
      { leg_no: 2, side: "credit", account_code: "1004", amount_expr: "amount", condition: "bank_account_code=1004" },
    ],
  }),

  TYPE({
    type_code: "ADOC.PAY.IN",
    family: "accounting",
    short_name: "Incoming payment",
    purpose: "Proof that a customer settled an invoice. Reduces receivables.",
    numbering: "AR-PAY-{YYYY}-{seq}",
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "accounting",
    standard_ref: "IAS 7 cash flows; IFRS 15 settlement",
    fields: [
      { field: "payer_name", data_type: "string", required: 1 },
      { field: "bank_account_code", data_type: "string", required: 1 },
      { field: "amount", data_type: "decimal", required: 1 },
      { field: "value_date", data_type: "date", required: 1 },
      { field: "settles", data_type: "array", required: 1, notes: "[{sales_invoice_number, amount}]" },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "1002", amount_expr: "amount" },
      { leg_no: 2, side: "credit", account_code: "1100", amount_expr: "amount" },
    ],
  }),

  TYPE({
    type_code: "ADOC.SAL.INVOICE",
    family: "accounting",
    short_name: "Sales invoice",
    purpose: "Our claim on a customer. Proves revenue, output tax and the receivable.",
    numbering: "AR-INV-{YYYY}-{seq}",
    next_move_type: "ADOC.PAY.IN",
    next_move_trigger: "awaiting_external",
    approval_gate: "accounting",
    standard_ref: "IFRS 15 revenue recognition; VAT output tax",
    fields: [
      { field: "customer_name", data_type: "string", required: 1 },
      { field: "customer_tax_id", data_type: "string", required: 0 },
      { field: "invoice_number", data_type: "string", required: 1 },
      { field: "due_date", data_type: "date", required: 1 },
      { field: "net_amount", data_type: "decimal", required: 1 },
      { field: "tax_amount", data_type: "decimal", required: 1 },
      { field: "gross_amount", data_type: "decimal", required: 1 },
      { field: "performance_reference", data_type: "string", required: 0, notes: "Shipment/delivery that triggered recognition", standard_ref: "IFRS 15" },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "1100", amount_expr: "gross_amount" },
      { leg_no: 2, side: "credit", account_code: "4000", amount_expr: "net_amount" },
      { leg_no: 3, side: "credit", account_code: "2300", amount_expr: "tax_amount", condition: "tax_amount>0" },
    ],
  }),

  TYPE({
    type_code: "ADOC.SAL.CREDIT_NOTE",
    family: "accounting",
    short_name: "Customer credit note",
    purpose: "Reverses part of a sales invoice (return, discount, dispute).",
    numbering: "AR-CN-{YYYY}-{seq}",
    next_move_type: "ADOC.PAY.OUT",
    next_move_trigger: "hil_required",
    approval_gate: "accounting",
    standard_ref: "IFRS 15 variable consideration; credit note practice",
    fields: [
      { field: "customer_name", data_type: "string", required: 1 },
      { field: "original_invoice_number", data_type: "string", required: 1 },
      { field: "reason", data_type: "enum", required: 1, enum_values: ["return", "price_correction", "discount", "dispute", "other"] },
      { field: "net_amount", data_type: "decimal", required: 1 },
      { field: "tax_amount", data_type: "decimal", required: 1 },
      { field: "gross_amount", data_type: "decimal", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "4000", amount_expr: "net_amount" },
      { leg_no: 2, side: "debit", account_code: "2300", amount_expr: "tax_amount", condition: "tax_amount>0" },
      { leg_no: 3, side: "credit", account_code: "1100", amount_expr: "gross_amount" },
    ],
  }),

  TYPE({
    type_code: "ADOC.CASH.EXPENSE",
    family: "accounting",
    short_name: "Petty cash expense voucher",
    purpose: "Small cash purchase out of petty cash, evidenced by a receipt.",
    numbering: "PC-{YYYY}-{seq}",
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "accounting",
    standard_ref: "IAS 7; expense recognition",
    fields: [
      { field: "payee_name", data_type: "string", required: 1 },
      { field: "expense_account_code", data_type: "string", required: 1, notes: "e.g. 6000 warehouse overhead" },
      { field: "amount", data_type: "decimal", required: 1 },
      { field: "tax_amount", data_type: "decimal", required: 0 },
      { field: "purpose", data_type: "string", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "6000", amount_expr: "amount", condition: "expense_account_code=6000" },
      { leg_no: 1, side: "debit", account_code: "5100", amount_expr: "amount", condition: "expense_account_code=5100" },
      { leg_no: 2, side: "credit", account_code: "1001", amount_expr: "amount" },
    ],
  }),

  TYPE({
    type_code: "ADOC.JRNL.ADJ",
    family: "accounting",
    short_name: "Journal entry / adjustment",
    purpose: "Accrual, reclassification, depreciation, FX revaluation or correction. Must balance per currency.",
    numbering: "JE-{YYYY}-{seq}",
    next_move_type: null,
    next_move_trigger: "hil_required",
    approval_gate: "accounting",
    standard_ref: "IAS 21 FX; IAS 16 depreciation; double-entry",
    fields: [
      { field: "description", data_type: "string", required: 1 },
      { field: "period", data_type: "string", required: 1, notes: "YYYY-MM" },
      { field: "lines", data_type: "array", required: 1, notes: "[{account_code, side, amount, memo}] — debits must equal credits" },
      { field: "reason", data_type: "enum", required: 0, enum_values: ["accrual", "reclass", "depreciation", "fx_revaluation", "correction", "other"] },
    ],
    legs: [], // lines are supplied by the payload and checked for balance
  }),

  TYPE({
    type_code: "ADOC.RECON.BANK",
    family: "accounting",
    short_name: "Bank reconciliation",
    purpose: "Proof that a bank statement line was matched to internal movements. Reconciles the statement; posts nothing itself.",
    numbering: "REC-{YYYY}-{MM}-{seq}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "accounting",
    standard_ref: "IAS 7 bank reconciliations",
    fields: [
      { field: "bank_account_code", data_type: "string", required: 1 },
      { field: "statement_period", data_type: "string", required: 1 },
      { field: "opening_balance", data_type: "decimal", required: 1 },
      { field: "closing_balance", data_type: "decimal", required: 1 },
      { field: "matched_lines", data_type: "array", required: 1, notes: "[{statement_line, xdoc_id|null, amount}]" },
      { field: "unmatched_lines", data_type: "array", required: 1, notes: "Every unmatched line must be explained here, not silently dropped" },
    ],
    legs: [],
  }),

  // ==========================================================================
  // wrdoc — warehouse documents: these DESCRIBE a movement
  // ==========================================================================
  TYPE({
    type_code: "WRDOC.GRN",
    family: "warehouse",
    short_name: "Goods receipt note",
    purpose: "Goods physically arrived against a purchase order. Creates inventory and the GRNI liability the invoice later clears.",
    numbering: "GRN-{YYYY}-{seq}",
    movement_type: "receipt",
    movement_context: "purchase",
    next_move_type: "ADOC.PUR.INVOICE",
    next_move_trigger: "awaiting_external",
    approval_gate: "accounting",
    workflow_skill_id: "Purchase Procedure",
    workflow_step: "warehouse: receive goods and record batch",
    standard_ref: "IAS 2 inventory cost on receipt",
    fields: [
      { field: "item_id", data_type: "uuid", required: 1 },
      { field: "quantity", data_type: "decimal", required: 1, notes: "Decimal string" },
      { field: "uom", data_type: "string", required: 1 },
      { field: "warehouse_id", data_type: "uuid", required: 1 },
      { field: "received_date", data_type: "date", required: 1 },
      { field: "po_reference", data_type: "string", required: 1 },
      { field: "batch", data_type: "string", required: 0 },
      { field: "condition", data_type: "enum", required: 1, enum_values: ["ok", "damaged", "partial"], notes: "Damaged/partial forces a followup" },
      { field: "unit_cost", data_type: "decimal", required: 0, notes: "Landed cost estimate, used if the invoice is late" },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "1200", amount_expr: "payload.extended_cost" },
      { leg_no: 2, side: "credit", account_code: "2100", amount_expr: "payload.extended_cost" },
    ],
  }),

  TYPE({
    type_code: "WRDOC.ISSUE",
    family: "warehouse",
    short_name: "Stock issue to production",
    purpose: "Raw material left the warehouse into a production order.",
    numbering: "WIS-{YYYY}-{seq}",
    movement_type: "issue",
    movement_context: "production",
    approval_gate: "accounting",
    standard_ref: "IAS 2 inventory flow to WIP",
    fields: [
      { field: "item_id", data_type: "uuid", required: 1 },
      { field: "quantity", data_type: "decimal", required: 1 },
      { field: "warehouse_id", data_type: "uuid", required: 1 },
      { field: "production_order_id", data_type: "uuid", required: 1 },
      { field: "issued_date", data_type: "date", required: 1 },
      { field: "unit_cost", data_type: "decimal", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "1210", amount_expr: "payload.extended_cost" },
      { leg_no: 2, side: "credit", account_code: "1200", amount_expr: "payload.extended_cost" },
    ],
  }),

  TYPE({
    type_code: "WRDOC.PROD_RCV",
    family: "warehouse",
    short_name: "Production receipt",
    purpose: "Finished goods arrived from production into the warehouse.",
    numbering: "WPR-{YYYY}-{seq}",
    movement_type: "receipt",
    movement_context: "production",
    approval_gate: "accounting",
    standard_ref: "IAS 2 cost of conversion",
    fields: [
      { field: "item_id", data_type: "uuid", required: 1 },
      { field: "quantity", data_type: "decimal", required: 1 },
      { field: "warehouse_id", data_type: "uuid", required: 1 },
      { field: "production_order_id", data_type: "uuid", required: 1 },
      { field: "received_date", data_type: "date", required: 1 },
      { field: "unit_cost", data_type: "decimal", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "1220", amount_expr: "payload.extended_cost" },
      { leg_no: 2, side: "credit", account_code: "1210", amount_expr: "payload.extended_cost" },
    ],
  }),

  TYPE({
    type_code: "WRDOC.SHIP",
    family: "warehouse",
    short_name: "Goods issue / shipment to customer",
    purpose: "Finished goods left the warehouse for a customer. Triggers revenue recognition and COGS.",
    numbering: "WSH-{YYYY}-{seq}",
    movement_type: "issue",
    movement_context: "sales",
    next_move_type: "ADOC.SAL.INVOICE",
    next_move_trigger: "automatic",
    approval_gate: "accounting",
    standard_ref: "IFRS 15 transfer of control; IAS 2 COGS",
    fields: [
      { field: "item_id", data_type: "uuid", required: 1 },
      { field: "quantity", data_type: "decimal", required: 1 },
      { field: "warehouse_id", data_type: "uuid", required: 1 },
      { field: "customer_name", data_type: "string", required: 1 },
      { field: "shipped_date", data_type: "date", required: 1 },
      { field: "unit_cost", data_type: "decimal", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "5000", amount_expr: "payload.extended_cost" },
      { leg_no: 2, side: "credit", account_code: "1220", amount_expr: "payload.extended_cost" },
    ],
  }),

  TYPE({
    type_code: "WRDOC.TRANSFER",
    family: "warehouse",
    short_name: "Warehouse transfer",
    purpose: "Stock moved between warehouses. Changes location only — no value change, so no posting.",
    numbering: "WTR-{YYYY}-{seq}",
    requires_ledger: 0,
    movement_type: "transfer",
    movement_context: "internal",
    approval_gate: "none",
    standard_ref: "IAS 2 — location does not change measurement",
    fields: [
      { field: "item_id", data_type: "uuid", required: 1 },
      { field: "quantity", data_type: "decimal", required: 1 },
      { field: "from_warehouse_id", data_type: "uuid", required: 1 },
      { field: "to_warehouse_id", data_type: "uuid", required: 1 },
      { field: "moved_date", data_type: "date", required: 1 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "WRDOC.ADJUST",
    family: "warehouse",
    short_name: "Stock adjustment / write-off",
    purpose: "Physical count correction, shrinkage or scrap. Always a variance with a reason.",
    numbering: "WAD-{YYYY}-{seq}",
    movement_type: "adjustment",
    movement_context: "internal",
    next_move_type: null,
    next_move_trigger: "hil_required",
    approval_gate: "accounting",
    standard_ref: "IAS 2 net realisable value; shrinkage",
    fields: [
      { field: "item_id", data_type: "uuid", required: 1 },
      { field: "quantity_delta", data_type: "decimal", required: 1, notes: "Negative for write-off" },
      { field: "warehouse_id", data_type: "uuid", required: 1 },
      { field: "reason", data_type: "enum", required: 1, enum_values: ["count_variance", "damage", "scrap", "expiry", "theft"] },
      { field: "unit_cost", data_type: "decimal", required: 1 },
    ],
    legs: [
      { leg_no: 1, side: "debit", account_code: "5100", amount_expr: "payload.extended_cost" },
      { leg_no: 2, side: "credit", account_code: "1200", amount_expr: "payload.extended_cost" },
    ],
  }),

  // ==========================================================================
  // Xdoc — operations: commitments and approvals (no money, no stock yet)
  // ==========================================================================
  TYPE({
    type_code: "XDOC.PO",
    family: "operations",
    short_name: "Purchase order",
    purpose: "A commitment to buy: the authorisation a receipt and an invoice are matched against. Posts nothing by itself.",
    numbering: "PO-{YYYY}-{seq}",
    requires_ledger: 0,
    next_move_type: "WRDOC.GRN",
    next_move_trigger: "awaiting_external",
    approval_gate: "ceo",
    workflow_skill_id: "Purchase Procedure",
    workflow_step: "ceo: create purchase order",
    standard_ref: "Commitment accounting; procurement control",
    fields: [
      { field: "supplier_name", data_type: "string", required: 1 },
      { field: "order_date", data_type: "date", required: 1 },
      { field: "line_items", data_type: "array", required: 1, notes: "[{item_id, description, quantity, unit_price}]" },
      { field: "total_value", data_type: "decimal", required: 1 },
      { field: "delivery_terms", data_type: "string", required: 0 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "XDOC.OBJ.APPROVAL",
    family: "operations",
    short_name: "New object approval",
    purpose: "A discovered object (part/material/product) approved for use, before it can appear on any purchasing document.",
    numbering: "OBJ-{YYYY}-{seq}",
    requires_ledger: 0,
    next_move_type: "XDOC.PO",
    next_move_trigger: "hil_required",
    approval_gate: "hil",
    workflow_skill_id: "New Object Approval",
    workflow_step: "Ink: review and confirm object as HIL",
    standard_ref: "Master-data governance",
    fields: [
      { field: "object_id", data_type: "uuid", required: 1 },
      { field: "object_type", data_type: "enum", required: 1, enum_values: ["product", "part", "material", "service", "assembly"] },
      { field: "specs", data_type: "array", required: 1, notes: "Attribute/value/unit rows" },
      { field: "inventory_account_code", data_type: "string", required: 1 },
      { field: "cogs_account_code", data_type: "string", required: 1 },
    ],
    legs: [],
  }),

  TYPE({
    type_code: "XDOC.CONTRACT",
    family: "operations",
    short_name: "Contract / agreement",
    purpose: "Terms that govern future documents: prices, payment terms, penalties, credit limits. Not a transaction.",
    numbering: "CTR-{YYYY}-{seq}",
    requires_ledger: 0,
    next_move_type: null,
    next_move_trigger: "none",
    approval_gate: "ceo",
    standard_ref: "IFRS 15 contract existence; IAS 37 commitments",
    fields: [
      { field: "counterparty_name", data_type: "string", required: 1 },
      { field: "effective_date", data_type: "date", required: 1 },
      { field: "term_months", data_type: "integer", required: 1 },
      { field: "payment_terms_days", data_type: "integer", required: 0 },
      { field: "penalty_terms", data_type: "string", required: 0 },
      { field: "termination_notice_days", data_type: "integer", required: 0 },
    ],
    legs: [],
  }),
];

module.exports = { CATALOG, CATALOG_VERSION, ACCOUNT_CODES, COMMON };
