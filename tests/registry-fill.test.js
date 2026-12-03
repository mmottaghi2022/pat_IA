// ============================================================================
// Registry fill: the 26 documents that had no type.
//
// A type that exists but refuses nothing is decoration. Every test here exists
// because that type has an arithmetic or legal invariant that a plausible-looking
// document can violate — and the assertion is that the violation is caught.
//
// The last test is the coverage claim itself, so the percentage in the dashboard
// cannot drift away from the code.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
helpers.setupEnv();

const documents = require("../documents");

const pat = helpers.freshDb();
pat.pragma("foreign_keys = ON");
documents.configure({ pat });
documents.setup({ pat, migrate: true, watch: false });

const xdocs = documents.xdocs;
const registry = documents.registry;

// The M2 envelope every accounting-family document must carry.
const env = { doc_date: "2026-03-31", currency: "USD", doc_number: "X-2026-0001", posting_period: "2026-03" };

const codes = (type, payload) => xdocs.validate(type, payload).failures.map((f) => f.code);
const has = (type, payload, code) => assert.ok(codes(type, payload).includes(code), `${type}: expected ${code}, got ${JSON.stringify(codes(type, payload))}`);
const clean = (type, payload) => {
  const v = xdocs.validate(type, payload);
  assert.equal(v.ok, true, `${type} should validate: ${JSON.stringify(v.failures)}`);
  return v;
};

// --- Layer 1: evidence that must reconcile to itself ------------------------
test("SD-02 sales order: the lines have to add up to the net amount", () => {
  const base = {
    ...env,
    customer_name: "Acme Retail",
    order_date: "2026-03-01",
    requested_delivery_date: "2026-04-01",
    net_amount: "300.00",
    is_cancelled: 0,
    line_items: [{ item_id: "4695fa1b-4fc3-4785-bb86-adc513329fba", quantity: "3", unit_price: "100.00", amount: "300.00" }],
  };
  clean("XDOC.SALES_ORDER", base);
  has("XDOC.SALES_ORDER", { ...base, line_items: [{ item_id: "4695fa1b-4fc3-4785-bb86-adc513329fba", quantity: "2", unit_price: "100.00", amount: "200.00" }] }, "SALES_ORDER_LINES_DO_NOT_SUM");
  has("XDOC.SALES_ORDER", { ...base, requested_delivery_date: "2026-02-01" }, "DELIVERY_BEFORE_ORDER");
});

test("SD-09 stock count: the variance is the sum the lines imply, not a typed total", () => {
  const base = {
    ...env,
    warehouse_code: "WH-1",
    count_date: "2026-03-31",
    frozen_at: "2026-03-31T06:00:00Z",
    counted_by: "Sam Okafor",
    count_method: "cycle",
    is_recount: 0,
    variance_value: "-50.00",
    lines: [{ item_id: "4695fa1b-4fc3-4785-bb86-adc513329fba", book_quantity: "10", counted_quantity: "9", unit_cost: "50.00" }],
  };
  clean("XDOC.STOCK_COUNT", base);
  has("XDOC.STOCK_COUNT", { ...base, variance_value: "-500.00" }, "COUNT_VARIANCE_MISSTATED");
  has("XDOC.STOCK_COUNT", { ...base, frozen_at: "2026-03-01T06:00:00Z" }, "COUNT_FROZEN_ON_ANOTHER_DAY");
});

test("SD-12 origin: a preference claim without a criterion is unsupported", () => {
  const base = {
    ...env,
    currency: "EUR",
    goods_description: "Electric scooter",
    hs_code: "871160",
    origin_country: "DE",
    exporter_name: "Meridian Mobility",
    exporter_country: "DE",
    consignment_reference: "SINV-2026-0417",
    origin_criterion: "wholly_obtained",
    preferential: 1,
    valid_from: "2026-01-01",
    quantity: "200",
    uom: "EA",
  };
  clean("XDOC.ORIGIN.DECL", base);
  has("XDOC.ORIGIN.DECL", { ...base, hs_code: "8711" }, "HS_CODE_NOT_CLASSIFIABLE");
  has("XDOC.ORIGIN.DECL", { ...base, valid_from: "2026-05-01", valid_to: "2026-04-01" }, "ORIGIN_VALIDITY_INVERTED");
  has("XDOC.ORIGIN.DECL", { ...base, origin_criterion: "cumulation" }, "CUMULATION_WITHOUT_PARTNER");
});

test("SD-17 payroll input: the count and the totals must match the lines", () => {
  const base = {
    ...env,
    period: "2026-03",
    employee_count: 2,
    total_hours: "80",
    total_gross: "2000.00",
    approved_by_manager: "Tom Reyes",
    lines: [
      { employee_ref: "E1", employee_name: "Lee Park", hours: "40", hourly_rate: "25.00", gross_pay: "1000.00", cost_centre: "LASER-01" },
      { employee_ref: "E2", employee_name: "A N Other", hours: "40", hourly_rate: "25.00", gross_pay: "1000.00", cost_centre: "ASSY-02" },
    ],
  };
  clean("XDOC.PAY.INPUT", base);
  has("XDOC.PAY.INPUT", { ...base, employee_count: 3 }, "PAYROLL_INPUT_COUNT_MISMATCH");
  has("XDOC.PAY.INPUT", { ...base, total_gross: "2100.00" }, "PAYROLL_INPUT_GROSS_MISSTATED");
});

test("SD-21 board resolution: no quorum, no resolution", () => {
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    meeting_date: "2026-03-31",
    resolution_number: "BR-2026-001",
    subject: "Dividend",
    resolution_text: "A dividend of 100,000.00 is declared.",
    directors_present: 4,
    directors_entitled: 5,
    quorum_required: 3,
    votes_for: 3,
    votes_against: 1,
    effective_date: "2026-03-31",
    related_party_involved: 0,
  };
  clean("XDOC.BOARD.RESOLUTION", base);
  has("XDOC.BOARD.RESOLUTION", { ...base, directors_present: 2 }, "NO_QUORUM");
  has("XDOC.BOARD.RESOLUTION", { ...base, votes_for: 1, votes_against: 3 }, "RESOLUTION_NOT_CARRIED");
  has("XDOC.BOARD.RESOLUTION", { ...base, effective_date: "2026-03-01" }, "EFFECTIVE_BEFORE_MEETING");
  has("XDOC.BOARD.RESOLUTION", { ...base, votes_for: 5, votes_against: 2 }, "VOTES_EXCEED_ATTENDEES");
});

test("SD-29 statement of account: opening + charges - payments = closing", () => {
  const base = {
    ...env,
    party_name: "Acme Retail",
    party_type: "customer",
    period_start: "2026-01-01",
    period_end: "2026-03-31",
    opening_balance: "1000.00",
    closing_balance: "1500.00",
    charges: [{ reference: "AR-INV-2026-0001", date: "2026-03-01", amount: "1000.00" }],
    payments: [{ reference: "RCP-1", date: "2026-03-10", amount: "500.00" }],
  };
  clean("XDOC.SOA", base);
  has("XDOC.SOA", { ...base, payments: [] }, "SOA_DOES_NOT_RECONCILE");
  has("XDOC.SOA", { ...base, aging: { current: "1000.00", days_1_30: "0.00", days_31_60: "0.00", days_61_90: "0.00", over_90: "0.00" } }, "AGING_DOES_NOT_SUM");
});

test("RT-02 audit package: an unreviewed workpaper is not evidence", () => {
  const base = {
    ...env,
    engagement_reference: "AUD-2026-01",
    period_end: "2026-12-31",
    assertions_covered: ["existence", "completeness", "valuation", "rights", "presentation"],
    workpapers: [{ reference: "A1", title: "Cash confirmations", assertion: "existence", procedure: "external confirmation", conclusion: "no exceptions", prepared_by: "J. Lee", reviewed_by: "P. Nair" }],
    unresolved_exceptions: [],
    retention_until: "2031-12-31",
  };
  clean("XDOC.AUDIT.PACKAGE", base);
  has("XDOC.AUDIT.PACKAGE", { ...base, assertions_covered: ["existence"] }, "ASSERTION_UNCOVERED");
  has("XDOC.AUDIT.PACKAGE", { ...base, workpapers: [{ ...base.workpapers[0], reviewed_by: null }] }, "WORKPAPER_UNREVIEWED");
  has("XDOC.AUDIT.PACKAGE", { ...base, unresolved_exceptions: [{ reference: "E1", description: "unreconciled difference" }] }, "EXCEPTION_UNRESOLVED");
});

// --- Layer 1: the invoice variants ------------------------------------------
const selfBilled = {
  ...env,
  currency: "EUR",
  tax_point_date: "2026-03-31",
  posting_period: "2026-03",
  doc_number: "AP-SB-2026-0001",
  supplier_name: "Meridian Mobility",
  supplier_tax_id: "DE814729301",
  supplier_agreement_ref: "SBA-2025-07",
  agreement_valid_from: "2025-07-01",
  agreement_valid_to: "2027-06-30",
  invoice_number: "AP-SB-2026-0001",
  due_date: "2026-04-30",
  net_amount: "1000.00",
  tax_amount: "0.00",
  gross_amount: "1000.00",
  po_reference: "PO-2026-0151",
  line_items: [{ description: "Vehicle", quantity: "1", unit_price: "1000.00", amount: "1000.00" }],
  reverse_charge: "intra_eu_b2b",
  match_result: "matched",
  // No goods receipt is on file, so the catalog's `no_grn_reference` leg applies
  // (straight to inventory). Without this flag the entry would have no debit leg
  // and the balance check would refuse it — which is the behaviour asserted below.
  no_grn_reference: true,
  // An EUR document in a USD book: the rate is now labelled (type + source + pair), because
  // FX-3 makes an unlabelled conversion a refusal rather than a note.
  fx_rate: "1.0850",
  fx_rate_date: "2026-03-31",
  fx_rate_type: "spot",
  fx_rate_source: "ecb",
  fx_pair: "EUR/USD",
};

test("SD-24 self-billing: the authority must exist before the invoice", () => {
  clean("ADOC.PUR.SELF_BILLED", selfBilled);
  has("ADOC.PUR.SELF_BILLED", { ...selfBilled, agreement_valid_to: "2026-01-31" }, "SELF_BILLING_AGREEMENT_EXPIRED");
  has("ADOC.PUR.SELF_BILLED", { ...selfBilled, agreement_valid_from: "2026-06-01" }, "SELF_BILLING_AGREEMENT_NOT_YET_VALID");
});

test("SD-24 self-billing posts the same payable as a received invoice", () => {
  const v = clean("ADOC.PUR.SELF_BILLED", selfBilled);
  const credit = v.legs.filter((l) => l.side === "credit").reduce((s, l) => s + documents.validate.toMinor(l.amount), 0n);
  assert.equal(credit, 100000n, "1,000.00 to trade payables");
  assert.ok(v.legs.some((l) => l.account_code === "1200"), "no GRN on file, so straight to inventory");
});

test("SD-25 summary invoice: it must enumerate what it summarises", () => {
  const base = {
    ...env,
    currency: "EUR",
    tax_point_date: "2026-03-31",
    posting_period: "2026-03",
    doc_number: "AR-SUM-2026-0001",
    customer_name: "Acme Retail",
    invoice_number: "AR-SUM-2026-0001",
    due_date: "2026-04-30",
    period_start: "2026-03-01",
    period_end: "2026-03-31",
    net_amount: "300.00",
    tax_amount: "0.00",
    gross_amount: "300.00",
    vat_category_code: "S",
    supply_count: 2,
    covered_invoices: [
      { reference: "S1", tax_point_date: "2026-03-05", net_amount: "100.00", tax_amount: "0.00" },
      { reference: "S2", tax_point_date: "2026-03-20", net_amount: "200.00", tax_amount: "0.00" },
    ],
    fx_rate: "1.0850",
    fx_rate_date: "2026-03-31",
    fx_rate_type: "spot",
    fx_rate_source: "ecb",
    fx_pair: "EUR/USD",
  };
  clean("ADOC.SAL.SUMMARY_INVOICE", base);
  has("ADOC.SAL.SUMMARY_INVOICE", { ...base, supply_count: 3 }, "SUMMARY_SUPPLY_COUNT_MISMATCH");
  has("ADOC.SAL.SUMMARY_INVOICE", { ...base, net_amount: "400.00", gross_amount: "400.00" }, "SUMMARY_NET_DOES_NOT_SUM");
  has("ADOC.SAL.SUMMARY_INVOICE", { ...base, covered_invoices: [{ reference: "S1", tax_point_date: "2026-02-27", net_amount: "300.00", tax_amount: "0.00" }], supply_count: 1 }, "SUMMARY_TAX_POINT_OUTSIDE_PERIOD");
});

test("SD-26 simplified invoice: the threshold is enforced, not assumed", () => {
  const base = {
    ...env,
    currency: "EUR",
    tax_point_date: "2026-03-31",
    posting_period: "2026-03",
    doc_number: "AR-SIM-2026-0001",
    invoice_number: "AR-SIM-2026-0001",
    issue_date: "2026-03-31",
    net_amount: "84.03",
    tax_amount: "15.97",
    gross_amount: "100.00",
    vat_rate: "19.00",
    vat_category_code: "S",
    simplified_threshold: "400.00",
    fx_rate: "1.0850",
    fx_rate_date: "2026-03-31",
    fx_rate_type: "spot",
    fx_rate_source: "ecb",
    fx_pair: "EUR/USD",
  };
  clean("ADOC.SAL.SIMPLIFIED", base);
  has("ADOC.SAL.SIMPLIFIED", { ...base, gross_amount: "400.01" }, "SIMPLIFIED_THRESHOLD_EXCEEDED");
  has("ADOC.SAL.SIMPLIFIED", { ...base, vat_category_code: "AE" }, "SIMPLIFIED_CATEGORY_NOT_ALLOWED");
});

// --- Layer 3/4: reporting that has to add up --------------------------------
test("GL-12 consolidation: members less eliminations equals consolidated", () => {
  const base = {
    ...env,
    group_entity: "Pat Group N.V.",
    period_end: "2026-12-31",
    currency: "EUR",
    members: [
      { entity: "Pat Manufacturing B.V.", role: "parent", ownership_pct: "100.00", consolidation_method: "full", total_assets: "1000.00", total_liabilities: "400.00", equity: "600.00", revenue: "800.00", result: "100.00" },
      { entity: "Pat Germany GmbH", role: "subsidiary", ownership_pct: "80.00", consolidation_method: "full", total_assets: "500.00", total_liabilities: "200.00", equity: "300.00", revenue: "400.00", result: "50.00" },
    ],
    eliminations: [{ reference: "E1", type: "intercompany_receivable", debit_amount: "100.00", credit_amount: "100.00" }],
    consolidated: { total_assets: "1400.00", revenue: "1100.00" },
    non_controlling_interest: "60.00",
  };
  clean("GL-12", base);
  has("GL-12", { ...base, consolidated: { total_assets: "1500.00", revenue: "1100.00" } }, "CONSOLIDATION_DOES_NOT_ADD_UP");
  has("GL-12", { ...base, non_controlling_interest: "0.00" }, "NCI_MISSTATED");
  has("GL-12", { ...base, eliminations: [{ reference: "E1", type: "intercompany_receivable", debit_amount: "100.00", credit_amount: "90.00" }] }, "ELIMINATIONS_DO_NOT_BALANCE");
  has("GL-12", { ...base, excluded_subsidiaries: [{ entity: "Pat Iberia S.L." }] }, "EXCLUSION_WITHOUT_REASON");
});

test("FS-06 management report: the narrative's figures must agree with each other", () => {
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    period_end: "2026-12-31",
    presentation_basis: "ifrs",
    sections: [{ section: "Results", narrative: "Revenue grew.", figures: [{ name: "revenue", value: "1200.00" }] }],
    key_figures: { revenue: "1200.00", cost_of_sales: "700.00", gross_profit: "500.00", operating_expenses: "300.00", operating_result: "200.00", total_assets: "2000.00", total_liabilities: "800.00", total_equity: "1200.00" },
    extract_hash: "a".repeat(64),
    principal_risks: [{ risk: "Customer concentration", likelihood: "medium", impact: "high", mitigation: "Diversify" }],
    going_concern_statement: "The directors consider the entity a going concern.",
  };
  clean("FS-06", base);
  has("FS-06", { ...base, key_figures: { ...base.key_figures, gross_profit: "600.00" } }, "MDA_GROSS_PROFIT_MISSTATED");
  has("FS-06", { ...base, key_figures: { ...base.key_figures, total_equity: "1100.00" } }, "MDA_BALANCE_SHEET_MISSTATED");
  has("FS-06", { ...base, extract_hash: "" }, "MDA_WITHOUT_EXTRACT");
  has("FS-06", { ...base, forward_looking: [{ statement: "Revenue will double" }] }, "FORECAST_WITHOUT_BASIS");
});

test("FS-07 ESRS: a datapoint is reported or explicitly judged not material", () => {
  const topics = ["E1", "E2", "E3", "E4", "E5", "S1", "S2", "S3", "S4", "G1"];
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    period_end: "2026-12-31",
    framework: "esrs_set1",
    materiality_assessment: { double_materiality: 1, process_summary: "Workshops with stakeholders.", stakeholder_engagement: "Suppliers and staff.", topics_assessed: topics },
    datapoints: [
      { code: "E1-6", topic: "E1", value_or_text: "1200", unit: "tCO2e", not_material: 0 },
      { code: "E5-1", topic: "E5", not_material: 1, justification: "No material resource-use impacts identified." },
      { code: "S1-1", topic: "S1", value_or_text: "0 incidents", not_material: 0 },
      { code: "S2-1", topic: "S2", not_material: 1, justification: "No value-chain workers in high-risk sectors." },
      { code: "G1-1", topic: "G1", value_or_text: "Code of conduct adopted", not_material: 0 },
      { code: "E2-1", topic: "E2", not_material: 1, justification: "Not material this year." },
      { code: "E3-1", topic: "E3", not_material: 1, justification: "Not material this year." },
      { code: "E4-1", topic: "E4", not_material: 1, justification: "Not material this year." },
      { code: "S3-1", topic: "S3", not_material: 1, justification: "No affected communities identified." },
      { code: "S4-1", topic: "S4", not_material: 1, justification: "No consumer issues identified." },
    ],
  };
  clean("FS-07", base);
  has("FS-07", { ...base, materiality_assessment: { ...base.materiality_assessment, topics_assessed: ["E1"] } }, "MATERIALITY_TOPIC_MISSING");
  // A datapoint that is simply absent is the failure this whole type exists for.
  has("FS-07", { ...base, datapoints: [...base.datapoints, { code: "E2-4", topic: "E2" }] }, "DATAPOINT_SILENTLY_EMPTY");
  has("FS-07", { ...base, datapoints: [{ code: "E1-6", topic: "E1", not_material: 1 }] }, "NOT_MATERIAL_WITHOUT_JUSTIFICATION");
});

test("FS-08 audit report: an opinion has a form, a date and a basis", () => {
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    period_end: "2026-12-31",
    auditor_name: "Kassel Audit GmbH",
    auditor_registration: "WPK-4417",
    report_date: "2027-03-15",
    opinion: "unmodified",
    basis_for_opinion: "Audited per ISAs.",
    is_listed: 1,
    key_audit_matters: [{ matter: "Revenue recognition", why_significant: "Cut-off risk", how_addressed: "Tested around year end" }],
    going_concern_material_uncertainty: 0,
    representation_letter: { date: "2027-03-14", signed_by: ["CEO", "CFO"], matters: ["Completeness of liabilities"] },
    statements_audited: ["FS-01", "FS-02", "FS-03", "FS-04", "FS-05"],
  };
  clean("FS-08", base);
  has("FS-08", { ...base, report_date: "2026-12-30" }, "AUDIT_REPORT_BEFORE_PERIOD_END");
  has("FS-08", { ...base, opinion: "qualified" }, "MODIFIED_OPINION_WITHOUT_BASIS");
  clean("FS-08", { ...base, opinion: "qualified", basis_for_modification: "Inventory valuation not supported by evidence." });
  has("FS-08", { ...base, key_audit_matters: [] }, "KAM_MISSING_FOR_LISTED_ENTITY");
  has("FS-08", { ...base, representation_letter: { ...base.representation_letter, date: "2027-04-01" } }, "REPRESENTATION_LETTER_AFTER_REPORT");
  has("FS-08", { ...base, statements_audited: ["FS-01", "FS-02"] }, "OPINION_COVERS_PART_OF_A_SET");
});

test("FS-09 structured report: a package is identified by its bytes", () => {
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    entity_lei: "5493001KJTIIGC8Y1R12",
    period_end: "2026-12-31",
    format: "esef_ixbrl",
    taxonomy_version: "2024-03-27",
    statements_covered: ["FS-01", "FS-02", "FS-03", "FS-04", "FS-05"],
    tagged_facts: 412,
    extension_taxonomy: 1,
    report_package_hash: "b".repeat(64),
    extract_hash: "c".repeat(64),
  };
  clean("FS-09", base);
  has("FS-09", { ...base, statements_covered: ["FS-01"] }, "ESEF_PACKAGE_INCOMPLETE");
  has("FS-09", { ...base, tagged_facts: 0 }, "NO_TAGGED_FACTS");
  has("FS-09", { ...base, report_package_hash: "report.zip" }, "PACKAGE_HASH_MISSING");
  has("FS-09", { ...base, extract_hash: "" }, "ESEF_WITHOUT_EXTRACT");
});

test("FS-10 published annual report: what was filed, and when", () => {
  const h = "d".repeat(64);
  const base = {
    ...env,
    entity: "Pat Manufacturing B.V.",
    period_end: "2026-12-31",
    filing_reference: "KVK-2027-008812",
    published_at: "2027-04-20",
    contents: [
      { document_type: "FS-01", reference: "FS-01-2026", filed_date: "2027-04-20", sha256: h },
      { document_type: "FS-02", reference: "FS-02-2026", filed_date: "2027-04-20", sha256: h },
      { document_type: "FS-03", reference: "FS-03-2026", filed_date: "2027-04-20", sha256: h },
      { document_type: "FS-04", reference: "FS-04-2026", filed_date: "2027-04-20", sha256: h },
      { document_type: "FS-05", reference: "FS-05-2026", filed_date: "2027-04-20", sha256: h },
      { document_type: "FS-06", reference: "FS-06-2026", filed_date: "2027-04-20", sha256: h },
      { document_type: "FS-08", reference: "FS-08-2026", filed_date: "2027-04-20", sha256: h },
    ],
    channels: [{ channel: "company_registry", url_or_reference: "kvk.nl/…", retrievable_until: "2036-12-31" }],
    is_consolidated: 0,
    is_final: 1,
  };
  clean("FS-10", base);
  has("FS-10", { ...base, contents: base.contents.slice(0, 2) }, "ANNUAL_REPORT_INCOMPLETE");
  has("FS-10", { ...base, contents: [{ ...base.contents[0], filed_date: "2026-11-01" }, ...base.contents.slice(1)] }, "FILED_BEFORE_PERIOD_END");
  has("FS-10", { ...base, contents: [{ ...base.contents[0], sha256: "n/a" }, ...base.contents.slice(1)] }, "CONTENT_HASH_INVALID");
  has("FS-10", { ...base, is_consolidated: 1 }, "CONSOLIDATED_WITHOUT_WORKSHEET");
});

// --- Layer 5: the amount remitted must be explained by its parts -------------
test("TX-EU-06 VAT refund: eligible lines only, within the deadline", () => {
  const base = {
    ...env,
    // A taxdoc is stated in the functional currency (IAS 21.8) and cites the
    // ledger extract it was population-tested against (TAX-2).
    currency: "USD",
    extract_hash: "a".repeat(64),
    claimant_entity: "Pat Manufacturing B.V.",
    claimant_vat_id: "NL823456789B01",
    member_state_of_refund: "DE",
    claim_period_start: "2026-01-01",
    claim_period_end: "2026-12-31",
    filing_deadline: "2027-09-30",
    input_tax_claimed: "190.00",
    ineligible_tax: "0.00",
    minimum_threshold_met: 1,
    claim_lines: [
      { supplier_name: "Hotel Berlin", supplier_vat_id: "DE111111111", invoice_number: "H-1", invoice_date: "2026-03-01", base_amount: "1000.00", tax_amount: "190.00", category_code: "S", eligible: 1 },
    ],
  };
  clean("TAXDOC.VAT.REFUND", base);
  has("TAXDOC.VAT.REFUND", { ...base, input_tax_claimed: "200.00" }, "REFUND_CLAIM_DOES_NOT_SUM");
  has("TAXDOC.VAT.REFUND", { ...base, claim_period_start: "2024-01-01" }, "REFUND_PERIOD_TOO_LONG");
  has("TAXDOC.VAT.REFUND", { ...base, filed_date: "2027-10-15" }, "REFUND_CLAIM_LATE");
  has("TAXDOC.VAT.REFUND", { ...base, minimum_threshold_met: 0 }, "REFUND_BELOW_THRESHOLD");
  has("TAXDOC.VAT.REFUND", { ...base, claim_lines: [{ ...base.claim_lines[0], eligible: 0 }] }, "INELIGIBLE_TAX_IN_CLAIM");
});

test("TX-EU-09 DAC7: the reportable population must be right", () => {
  const base = {
    ...env,
    reporting_platform: "pat_marketplace",
    regime: "DAC7",
    reporting_period: "2026",
    seller_count: 2,
    total_consideration: "3000.00",
    total_fees: "300.00",
    sellers: [
      { seller_id: "S1", name: "Acme Retail", primary_address: "NL", tin: "NL123456789B01", member_state: "NL", activity: "sale of goods", consideration: "2000.00", fees: "200.00", transactions: 20, quarters: 4 },
      { seller_id: "S2", name: "Beta Shop", primary_address: "DE", tin: "DE987654321", member_state: "DE", activity: "sale of goods", consideration: "1000.00", fees: "100.00", transactions: 10, quarters: 2 },
    ],
    extract_hash: "e".repeat(64),
  };
  clean("TAXDOC.DAC7.REPORT", base);
  has("TAXDOC.DAC7.REPORT", { ...base, seller_count: 3 }, "DAC7_COUNT_MISMATCH");
  has("TAXDOC.DAC7.REPORT", { ...base, total_consideration: "4000.00" }, "DAC7_CONSIDERATION_MISSTATED");
  has("TAXDOC.DAC7.REPORT", { ...base, sellers: [{ ...base.sellers[0], tin: null }, base.sellers[1]] }, "DAC7_SELLER_WITHOUT_TIN");
  has("TAXDOC.DAC7.REPORT", { ...base, excluded_sellers: [{ seller_id: "S3" }] }, "DAC7_EXCLUSION_WITHOUT_REASON");
});

test("TX-US-06 W-2: the W-3 must equal the sum of the statements", () => {
  const base = {
    ...env,
    currency: "USD",
    tax_year: 2026,
    employer_name: "Pat US Inc.",
    employer_ein: "84-1122334",
    employee_count: 2,
    ss_wage_base: "168600.00",
    employee_statements: [
      { employee_ssn_last4: "1234", employee_name: "A One", box1_wages: "60000.00", box2_federal_tax: "8000.00", box3_ss_wages: "60000.00", box4_ss_tax: "3720.00", box5_medicare_wages: "60000.00", box6_medicare_tax: "870.00" },
      { employee_ssn_last4: "5678", employee_name: "B Two", box1_wages: "40000.00", box2_federal_tax: "5000.00", box3_ss_wages: "40000.00", box4_ss_tax: "2480.00", box5_medicare_wages: "40000.00", box6_medicare_tax: "580.00" },
    ],
    transmittal_totals: { box1: "100000.00", box2: "13000.00", box3: "100000.00", box4: "6200.00", box5: "100000.00", box6: "1450.00" },
    extract_hash: "f".repeat(64),
  };
  clean("TAXDOC.US.W2", base);
  has("TAXDOC.US.W2", { ...base, transmittal_totals: { ...base.transmittal_totals, box1: "100100.00" } }, "W3_DOES_NOT_AGREE");
  has("TAXDOC.US.W2", { ...base, employee_count: 3 }, "W2_COUNT_MISMATCH");
  has("TAXDOC.US.W2", { ...base, employee_statements: [{ ...base.employee_statements[0], box3_ss_wages: "200000.00" }, base.employee_statements[1]] }, "SS_WAGE_BASE_EXCEEDED");
});

test("TX-US-08 Form 8300: the threshold and the 15-day clock", () => {
  const base = {
    ...env,
    currency: "USD",
    transaction_date: "2026-03-01",
    total_cash_received: "25000.00",
    payer_name: "Cash Buyer LLC",
    payer_tin: "12-3456789",
    payer_identification_refused: 0,
    transaction_lines: [{ date: "2026-03-01", amount: "25000.00", cash_or_cheque: "cash", description: "Vehicle purchase" }],
    business_relationship: "Retail sale",
    suspicious: 0,
    extract_hash: "a".repeat(64),
  };
  clean("TAXDOC.US.CASH_REPORT", base);
  has("TAXDOC.US.CASH_REPORT", { ...base, total_cash_received: "9000.00", transaction_lines: [{ date: "2026-03-01", amount: "9000.00", cash_or_cheque: "cash", description: "x" }] }, "BELOW_8300_THRESHOLD");
  has("TAXDOC.US.CASH_REPORT", { ...base, filed_date: "2026-03-20" }, "8300_FILED_LATE");
  has("TAXDOC.US.CASH_REPORT", { ...base, payer_tin: null }, "PAYER_TIN_MISSING_UNDISCLOSED");
});

test("TX-US-10 foreign assets: the threshold uses the maximum, not the year end", () => {
  const base = {
    ...env,
    regime: "FBAR_114",
    tax_year: 2026,
    filer_name: "Pat US Inc.",
    filer_tin: "84-1122334",
    accounts: [{ institution: "Deutsche Bank", country: "DE", account_number: "DE89...", account_type: "bank", currency: "EUR", max_value_local: "12000.00", max_value_usd: "13080.00", fx_rate_used: "1.0900" }],
    maximum_aggregate_value: "13080.00",
    threshold_applicable: "10000.00",
    extract_hash: "b".repeat(64),
  };
  clean("TAXDOC.US.FOREIGN.ASSET", base);
  has("TAXDOC.US.FOREIGN.ASSET", { ...base, maximum_aggregate_value: "9000.00", accounts: [{ ...base.accounts[0], max_value_usd: "9000.00" }] }, "BELOW_FOREIGN_ASSET_THRESHOLD");
  has("TAXDOC.US.FOREIGN.ASSET", { ...base, accounts: [{ ...base.accounts[0], fx_rate_used: null }] }, "FOREIGN_ACCOUNT_WITHOUT_RATE");
  has("TAXDOC.US.FOREIGN.ASSET", { ...base, regime: "FORM_5472" }, "5472_WITHOUT_REPORTABLE_TRANSACTIONS");
});

test("TX-US-11 withholding: the amount must be base x rate", () => {
  const base = {
    ...env,
    currency: "USD",
    form_code: "8804",
    tax_year: 2026,
    withholding_agent_name: "Pat US Inc.",
    withholding_agent_tin: "84-1122334",
    gross_amount: "10000.00",
    total_withheld: "3000.00",
    treaty_claimed: 0,
    w8_on_file: 0,
    recipients: [{ name: "Foreign Partner", tin_or_foreign_id: "DE812345678", country: "DE", income_code: "27", gross_amount: "10000.00", treaty_rate: "30.00", withholding_rate: "30.00", amount_withheld: "3000.00" }],
    extract_hash: "c".repeat(64),
  };
  clean("TAXDOC.US.WHT.RETURN", base);
  has("TAXDOC.US.WHT.RETURN", { ...base, total_withheld: "2500.00", recipients: [{ ...base.recipients[0], amount_withheld: "2500.00" }] }, "WHT_DOES_NOT_EQUAL_BASE_TIMES_RATE");
  has("TAXDOC.US.WHT.RETURN", { ...base, treaty_claimed: 1 }, "TREATY_RATE_WITHOUT_W8");
});

test("TX-US-12 state return: jurisdiction lines must add to the amount due", () => {
  const base = {
    ...env,
    state: "CA",
    tax_type: "sales_use",
    registration_number: "SR-CA-123456",
    period_start: "2026-01-01",
    period_end: "2026-03-31",
    jurisdiction_lines: [{ jurisdiction: "CA state", taxable_base: "10000.00", rate: "7.25", tax_due: "725.00" }, { jurisdiction: "Los Angeles district", taxable_base: "10000.00", rate: "2.25", tax_due: "225.00" }],
    tax_due: "950.00",
    prepayments: "0.00",
    balance_due: "950.00",
    nexus_basis: "economic",
    extract_hash: "d".repeat(64),
  };
  clean("TAXDOC.US.STATE", base);
  has("TAXDOC.US.STATE", { ...base, tax_due: "900.00", balance_due: "900.00" }, "STATE_TAX_DOES_NOT_SUM");
  has("TAXDOC.US.STATE", { ...base, jurisdiction_lines: [{ jurisdiction: "CA state", taxable_base: "10000.00", rate: "7.25", tax_due: "700.00" }, { jurisdiction: "Los Angeles district", taxable_base: "10000.00", rate: "2.25", tax_due: "225.00" }], tax_due: "925.00", balance_due: "925.00" }, "STATE_LINE_RATE_MISMATCH");
  has("TAXDOC.US.STATE", { ...base, nexus_basis: "none" }, "NEXUS_NONE_BUT_TAX_DUE");
});

// --- the coverage claim itself ----------------------------------------------
test("every registry document now has a home, and the number says so", () => {
  const cov = registry.coverage();
  assert.equal(cov.totals.missing, 0, `still missing: ${cov.gaps.filter((g) => g.coverage === "missing").map((g) => g.registry_id).join(", ")}`);
  // 96 since GL-16 (the FX boundary register) arrived with documents/FX_TRANSLATION_RULES.md.
  // The register grew; the number in this assertion is the registry's own count, not a claim
  // that coverage grew with it — GL-16 is `partial`, and says what is missing.
  assert.equal(cov.totals.total, 96);
  assert.equal(
    cov.totals.total,
    require("../documents/registry").loadIndex().length,
    "the asserted total must equal the parsed registry, or this guard drifts silently"
  );
  assert.ok(cov.percentCovered >= 90, `coverage fell to ${cov.percentCovered}%`);
  assert.equal(pat.prepare("SELECT count(*) c FROM xdoc_types").get().c, 95, "95 internal document types");

  // The types added for the gap-fill must actually be seeded, not merely declared.
  const added = [
    "XDOC.SALES_ORDER", "XDOC.STOCK_COUNT", "XDOC.ORIGIN.DECL", "XDOC.PAY.INPUT", "XDOC.BOARD.RESOLUTION", "XDOC.SOA",
    "XDOC.AUDIT.PACKAGE", "ADOC.PUR.SELF_BILLED", "ADOC.SAL.SUMMARY_INVOICE", "ADOC.SAL.SIMPLIFIED", "GL-12",
    "FS-06", "FS-07", "FS-08", "FS-09", "FS-10", "TAXDOC.VAT.REFUND", "TAXDOC.DAC7.REPORT", "TAXDOC.US.W2",
    "TAXDOC.US.1095C", "TAXDOC.US.CASH_REPORT", "TAXDOC.US.FOREIGN.ASSET", "TAXDOC.US.WHT.RETURN", "TAXDOC.US.STATE",
  ];
  for (const code of added) assert.ok(xdocs.get(code), `${code} is declared but not in the seeded catalog`);
});
