// ============================================================================
// Registry coverage map.
//
// The registry (§7) says which documents are missing — in prose. This file is
// that prose turned into an opinion per document, so coverage becomes a query:
// "how many Layer-5 filings have no Xdoc?" is a SELECT, not a reading exercise.
//
// coverage:
//   covered         an Xdoc type exists and carries the registry's required data
//   partial         a type exists but a field, a sub-document or a register is absent
//   missing         no Xdoc type represents this document at all
//   not_applicable  deliberately not a stored document (a derived view, or the
//                   system's own property rather than a filing)
//
// `note` must say WHY, because the next reader will otherwise assume a gap is an
// oversight and "fix" it by inventing a type.
// ============================================================================

const M = {
  // --- Layer 1: evidence & commercial ------------------------------------
  "SD-01": ["missing", [], "Quotation has no Xdoc: an offer is not a commitment until a PO exists."],
  "SD-02": ["missing", [], "Sales order: XDOC.PO covers the purchase side only."],
  "SD-03": ["covered", ["XDOC.PO"], ""],
  "SD-04": ["covered", ["XDOC.CONTRACT"], ""],
  "SD-05": ["partial", ["WRDOC.SHIP"], "Shipment document exists; carrier document (CMR/B/L/AWB) is not modelled."],
  "SD-06": ["covered", ["WRDOC.GRN"], ""],
  "SD-07": ["covered", ["WRDOC.ISSUE"], ""],
  "SD-08": ["partial", ["WRDOC.PROD_RCV"], "Production receipt exists; the production order itself does not."],
  "SD-09": ["missing", [], "Stock count sheet: WRDOC.ADJUST consumes a count but nothing records the count."],
  "SD-10": ["covered", ["WRDOC.ADJUST"], ""],
  "SD-11": ["covered", ["ADOC.CUSTOMS.IMPORT"], ""],
  "SD-12": ["missing", [], "Certificate of origin / EUR.1: no type."],
  "SD-13": ["partial", ["ADOC.RECON.BANK"], "Reconciliation exists; the statement itself is an ingested source document, not an Xdoc."],
  "SD-14": ["partial", ["ADOC.PAY.OUT", "ADOC.PAY.IN"], "Payment documents exist; remittance advice is a field, not a document."],
  "SD-15": ["partial", ["ADOC.CASH.EXPENSE"], "Expense voucher exists; claim-level substantiation is a field."],
  "SD-16": ["covered", ["ADOC.CASH.EXPENSE"], ""],
  "SD-17": ["missing", [], "Payroll input (timesheets, contracts): payroll journal exists, the employee master does not."],
  "SD-18": ["partial", ["ADOC.PAY.ROLL"], "Payroll journal exists; payslip/register per employee does not."],
  "SD-19": ["covered", ["ADOC.FA.CAPITALISE", "ADOC.FA.DEPRECIATION", "ADOC.FA.DISPOSAL"], ""],
  "SD-20": ["missing", [], "Physical verification / impairment memo: no type (GL-09 is also missing)."],
  "SD-21": ["missing", [], "Board resolution/minutes: XDOC.OBJ.APPROVAL is object master-data approval, not governance."],
  "SD-22": ["partial", ["ADOC.SAL.INVOICE"], "Art 226(2)(6)(7)(11)(16)(17) fields present (M2); line_items with quantity/nature and per-line discount are not."],
  "SD-23": ["covered", ["ADOC.SAL.CREDIT_NOTE", "ADOC.PUR.DEBIT_NOTE"], ""],
  "SD-24": ["missing", [], "Self-billed invoice: no type."],
  "SD-25": ["missing", [], "Summary (periodic) invoice: no type."],
  "SD-26": ["missing", [], "Simplified invoice: no type."],
  "SD-27": ["covered", ["ADOC.PUR.INVOICE"], ""],
  "SD-28": ["missing", [], "Structured e-invoice (EN 16931 / Peppol): the harness ingests PDFs; XML is not parsed into an Xdoc."],
  "SD-29": ["missing", [], "Statement of account / dunning: no type."],
  "SD-30": ["covered", ["ADOC.INTERCO.INVOICE"], ""],

  // --- Layer 2: books of prime entry -------------------------------------
  "BE-01": ["missing", [], "Sales daybook / VAT output register: no per-line register with tax point and VAT category."],
  "BE-02": ["missing", [], "Purchase daybook / VAT input register: same gap as BE-01."],
  "BE-03": ["not_applicable", [], "Cash book is a derived view over ledger.entries, not a stored document."],
  "BE-04": ["covered", ["ADOC.JRNL.ADJ"], ""],
  "BE-05": ["missing", [], "Sales returns register: credit notes exist, the register does not."],
  "BE-06": ["partial", ["WRDOC.GRN", "WRDOC.ISSUE", "WRDOC.PROD_RCV", "WRDOC.SHIP", "WRDOC.ADJUST"], "Every movement has a document; a movement register view does not exist yet."],
  "BE-07": ["partial", ["ADOC.FA.CAPITALISE", "ADOC.FA.DEPRECIATION", "ADOC.FA.DISPOSAL"], "Asset events exist; the register view does not."],
  "BE-08": ["covered", ["ADOC.PAY.ROLL"], ""],
  "BE-09": ["missing", [], "AR sub-ledger + aging: no document and no derived view."],
  "BE-10": ["missing", [], "AP sub-ledger + aging: no document and no derived view."],
  "BE-11": ["partial", ["WRDOC.GRN"], "GRNI arises from receipts; there is no accruals register document."],
  "BE-12": ["partial", ["ADOC.REV.CONTRACT"], "Contract movements exist; the contract register does not."],
  "BE-13": ["partial", ["ADOC.LEASE.RECOGNITION", "ADOC.LEASE.PAYMENT"], "Lease events exist; the register does not."],
  "BE-14": ["covered", ["ADOC.FX.REVAL"], ""],
  "BE-15": ["missing", [], "Tax register (current + deferred computation): no type."],

  // --- Layer 3: ledger & control -----------------------------------------
  "GL-01": ["not_applicable", [], "The general ledger and chart of accounts ARE this system (ledger schema)."],
  "GL-02": ["not_applicable", [], "Trial balance is a derived view."],
  "GL-03": ["covered", ["ADOC.RECON.SUBLEDGER"], ""],
  "GL-04": ["covered", ["ADOC.RECON.BANK"], ""],
  "GL-05": ["partial", ["ADOC.INTERCO.INVOICE"], "Intercompany invoices exist; reconciliation and elimination file do not."],
  "GL-06": ["covered", ["ADOC.RECON.VAT"], ""],
  "GL-07": ["covered", ["ADOC.STOCK.VALUATION"], ""],
  "GL-08": ["covered", ["ADOC.FA.DEPRECIATION"], ""],
  "GL-09": ["missing", [], "Impairment test file: no type (IAS 36.126-133 disclosure depends on it)."],
  "GL-10": ["missing", [], "ECL / bad-debt provision: no type."],
  "GL-11": ["missing", [], "Provision / warranty / restructuring file: no type."],
  "GL-12": ["missing", [], "Consolidation worksheet: no type."],
  "GL-13": ["missing", [], "Closing checklist + journal approval matrix: no type."],

  // --- Layer 4: financial statements (M5) --------------------------------
  "FS-01": ["covered", ["FS-01"], ""],
  "FS-02": ["covered", ["FS-02"], ""],
  "FS-03": ["partial", ["FS-03"], "Derived from the trial balance; the closing entries that roll the period result into retained earnings do not exist as a document yet."],
  "FS-04": ["partial", ["FS-04"], "Operating/investing/financing movements are supplied to the renderer; automatic derivation from balance-sheet deltas is not built."],
  "FS-05": ["partial", ["FS-05"], "The notes document exists, but its disclosures are authored rather than generated from the books."],
  "FS-06": ["missing", [], "Management report / MD&A: narrative reporting, out of scope for M5."],
  "FS-07": ["missing", [], "Sustainability statement (ESRS): needs non-financial data this system does not collect."],
  "FS-08": ["missing", [], "Audit report + representation letter: produced by the auditor, not by the books."],
  "FS-09": ["missing", [], "Structured electronic report (ESEF iXBRL): no tagging/transformation layer."],
  "FS-10": ["missing", [], "Published annual report: assembles FS-01..05 plus narrative; waits on FS-06/08/09."],

  // --- Layer 5: tax & regulatory filings ---------------------------------
  "TX-EU-01": ["covered", ["TAXDOC.VAT.RETURN"], ""],
  "TX-EU-02": ["covered", ["TAXDOC.VAT.ESL"], ""],
  "TX-EU-03": ["covered", ["TAXDOC.INTRASTAT"], ""],
  "TX-EU-04": ["covered", ["TAXDOC.VAT.OSS"], ""],
  "TX-EU-05": ["partial", ["ADOC.CUSTOMS.IMPORT"], "Import VAT deduction is documented; the refund-claim flow is not."],
  "TX-EU-06": ["missing", [], "VAT refund claim (cross-border): no type."],
  "TX-EU-07": ["covered", ["TAXDOC.CBCR.FILING"], ""],
  "TX-EU-08": ["covered", ["TAXDOC.DAC6.DISCLOSURE"], ""],
  "TX-EU-09": ["missing", [], "DAC7 / DAC8 platform and crypto reports: no type."],
  "TX-EU-10": ["covered", ["TAXDOC.PILLAR2.GIR"], ""],
  "TX-EU-11": ["covered", ["TAXDOC.AUDIT.FILE"], ""],
  "TX-US-01": ["missing", [], "W-9 / W-8 series: no type. Needed before any 1099 can be filed cleanly."],
  "TX-US-02": ["covered", ["TAXDOC.US.INFO_RETURN"], ""],
  "TX-US-03": ["partial", ["TAXDOC.US.INFO_RETURN"], "Per-recipient forms exist; the 1096 transmittal does not."],
  "TX-US-04": ["partial", ["TAXDOC.US.INFO_RETURN"], "1042-S is an enum value; there is no dedicated chapter-3 document."],
  "TX-US-05": ["covered", ["TAXDOC.US.PAYROLL.RETURN"], ""],
  "TX-US-06": ["missing", [], "W-2 / W-3: no type (needs the employee master)."],
  "TX-US-07": ["missing", [], "1095-C / 1094-C (ACA): no type."],
  "TX-US-08": ["missing", [], "8300 (cash > $10k): no type."],
  "TX-US-09": ["covered", ["TAXDOC.US.INCOME.RETURN"], ""],
  "TX-US-10": ["missing", [], "5472 / 8938 / FBAR: no type."],
  "TX-US-11": ["missing", [], "8804 / 8805 / 8288: no type."],
  "TX-US-12": ["missing", [], "State sales/use, franchise, property filings: no type."],
  "TX-US-13": ["missing", [], "Form 6166 residency certification: no type."],

  // --- Layer 6: retention & audit trail ----------------------------------
  "RT-01": ["not_applicable", [], "Immutability is a property of this system (hash-chained ledger, approvals, traces, document audit), not a stored document."],
  "RT-02": ["missing", [], "Audit working papers / engagement file: no type."],
  "RT-03": ["missing", [], "E-archive: TAXDOC.AUDIT.FILE records an export; there is no retention/archive document."],
};

/** Look up coverage for a registry id; unknown ids default to missing. */
function coverageOf(registryId) {
  const entry = M[registryId];
  if (!entry) return { coverage: "missing", types: [], note: "not yet assessed" };
  return { coverage: entry[0], types: entry[1] || [], note: entry[2] || null };
}

module.exports = { MAP: M, coverageOf };
