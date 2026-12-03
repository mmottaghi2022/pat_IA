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
  "SD-01": ["covered", ["XDOC.PROFORMA"], ""],
  "SD-02": ["covered", ["XDOC.SALES_ORDER"], "The sales side now has its own commitment document; it posts nothing and is what a shipment and a sales invoice are matched against."],
  "SD-03": ["covered", ["XDOC.PO"], ""],
  "SD-04": ["covered", ["XDOC.CONTRACT"], ""],
  "SD-05": ["covered", ["WRDOC.PACKING", "WRDOC.SHIP"], ""],
  "SD-06": ["covered", ["WRDOC.GRN"], ""],
  "SD-07": ["covered", ["WRDOC.ISSUE"], ""],
  "SD-08": ["partial", ["WRDOC.PROD_RCV"], "Production receipt exists; the production order itself does not."],
  "SD-09": ["covered", ["XDOC.STOCK_COUNT"], "The count is recorded as evidence (book vs counted, with the freeze timestamp) and WRDOC.ADJUST is the movement it justifies."],
  "SD-10": ["covered", ["WRDOC.ADJUST"], ""],
  "SD-11": ["covered", ["ADOC.CUSTOMS.IMPORT"], ""],
  "SD-12": ["covered", ["XDOC.ORIGIN.DECL"], "Origin declaration with the criterion, the validity window and the consignment reference a preference claim rests on."],
  "SD-13": ["partial", ["ADOC.RECON.BANK"], "Reconciliation exists; the statement itself is an ingested source document, not an Xdoc."],
  "SD-14": ["partial", ["ADOC.PAY.OUT", "ADOC.PAY.IN"], "Payment documents exist; remittance advice is a field, not a document."],
  "SD-15": ["partial", ["ADOC.CASH.EXPENSE"], "Expense voucher exists; claim-level substantiation is a field."],
  "SD-16": ["covered", ["ADOC.CASH.EXPENSE"], ""],
  "SD-17": ["covered", ["XDOC.PAY.INPUT"], "The payroll period input (hours, rates, cost centres, changes) is recorded, and ADOC.PAY.ROLL is now checkable against the population it came from."],
  "SD-18": ["partial", ["ADOC.PAY.ROLL"], "Payroll journal exists; payslip/register per employee does not."],
  "SD-19": ["covered", ["ADOC.FA.CAPITALISE", "ADOC.FA.DEPRECIATION", "ADOC.FA.DISPOSAL"], ""],
  "SD-20": ["covered", ["ADOC.IMPAIRMENT"], "The impairment memo is ADOC.IMPAIRMENT: recoverable amount vs carrying amount, with the trigger and the reversal flag. Physical verification itself is the count sheet, SD-09."],
  "SD-21": ["covered", ["XDOC.BOARD.RESOLUTION"], "A governance decision with quorum, votes and an effective date — the authority behind a dividend, a borrowing or a related-party transaction."],
  "SD-22": ["partial", ["ADOC.SAL.INVOICE"], "Art 226(2)(6)(7)(11)(16)(17) fields present (M2); line_items with quantity/nature and per-line discount are not."],
  "SD-23": ["covered", ["ADOC.SAL.CREDIT_NOTE", "ADOC.PUR.DEBIT_NOTE"], ""],
  "SD-24": ["covered", ["ADOC.PUR.SELF_BILLED"], "Self-billing posts the same payable, and refuses without the Art 224 agreement reference and its validity window."],
  "SD-25": ["covered", ["ADOC.SAL.SUMMARY_INVOICE"], "The summary must enumerate the supplies it covers, and the references must sum to the totals — otherwise it cannot be re-derived."],
  "SD-26": ["covered", ["ADOC.SAL.SIMPLIFIED"], "The reduced-content form, with the threshold recorded on the document and checked against the gross amount (Art 220a)."],
  "SD-27": ["covered", ["ADOC.PUR.INVOICE"], ""],
  "SD-28": ["covered", ["ADOC.PUR.INVOICE"], "UBL/EN 16931 and CII files are rendered to the same extraction shape as a scan (documents/einvoice.js) instead of being OCR-converted, so the per-line VAT category the XML carries survives into the assembled invoice."],
  "SD-29": ["covered", ["XDOC.SOA"], "Opening + charges − payments = closing, and the aging buckets must sum to the closing balance: a statement a customer can dispute has to reconcile to itself."],
  "SD-30": ["covered", ["ADOC.INTERCO.INVOICE"], ""],

  // --- Layer 2: books of prime entry -------------------------------------
  "BE-01": ["covered", ["REG.VAT.SALES"], ""],
  "BE-02": ["covered", ["REG.VAT.PURCHASE"], ""],
  "BE-03": ["not_applicable", [], "Cash book is a derived view over ledger.entries, not a stored document."],
  "BE-04": ["covered", ["ADOC.JRNL.ADJ"], ""],
  "BE-05": ["covered", ["REG.SALES.RETURNS"], ""],
  "BE-06": ["covered", ["REG.STOCK.LEDGER"], "The movement register exists as a document type (deriving it from the ledger automatically is the next step): opening + movements = closing in both quantity and value, the running balance is checked line by line, and it must reconcile to the inventory account movement."],
  "BE-07": ["covered", ["REG.FIXED_ASSETS", "ADOC.FA.CAPITALISE", "ADOC.FA.DEPRECIATION", "ADOC.FA.DISPOSAL"], "The asset register type resolves the per-asset roll-forward (opening + additions + charge - disposals) and ties the charge to 6100."],
  "BE-08": ["covered", ["ADOC.PAY.ROLL", "ADOC.WIP.ABSORB"], "payroll is the source of the labour rate and is absorbed into WIP through absorption"],
  "BE-09": ["covered", ["REG.AR.AGING"], ""],
  "BE-10": ["covered", ["REG.AP.AGING"], ""],
  "BE-11": ["covered", ["REG.GRNI"], "Goods received not invoiced, as a document type: per-line open value, reconciled to the 2100 balance, with anything open beyond 90 days disclosed rather than left in the accrual."],
  "BE-12": ["covered", ["REG.REVENUE.CONTRACTS"], "Per-contract: transaction price = recognised + deferred, with the asset/liability position and the 'complete but still deferred' error caught."],
  "BE-13": ["covered", ["REG.LEASES"], "Lease register type: current + non-current = liability, ROU vs liability drift explained, term agreeing with the dates, and the short-term exemption only with a stated policy."],
  "BE-14": ["covered", ["ADOC.FX.REVAL"], ""],
  "BE-15": ["covered", ["REG.TAX"], ""],

  // --- Layer 3: ledger & control -----------------------------------------
  "GL-01": ["not_applicable", [], "The general ledger and chart of accounts ARE this system (ledger schema)."],
  "GL-02": ["not_applicable", [], "Trial balance is a derived view."],
  "GL-03": ["covered", ["ADOC.RECON.SUBLEDGER"], ""],
  "GL-04": ["covered", ["ADOC.RECON.BANK"], ""],
  "GL-05": ["partial", ["ADOC.INTERCO.INVOICE"], "Intercompany invoices exist; reconciliation and elimination file do not."],
  "GL-06": ["covered", ["ADOC.RECON.VAT"], ""],
  "GL-07": ["covered", ["ADOC.STOCK.VALUATION", "ADOC.WIP.ABSORB", "ADOC.COST.VARIANCE"], "material + conversion (BOW/BOA/overhead) roll-up with standard-vs-actual variance"],
  "SD-08": ["covered", ["WRDOC.PROD.REPORT", "WRDOC.PROD_RCV", "ADOC.WIP.ABSORB"], "production reports are the field evidence; conversion cost is absorbed into WIP"],
  "GL-08": ["covered", ["ADOC.FA.DEPRECIATION"], ""],
  "GL-09": ["covered", ["ADOC.IMPAIRMENT"], ""],
  "GL-10": ["covered", ["ADOC.ECL.PROVISION"], ""],
  "GL-11": ["covered", ["ADOC.PROVISION"], ""],
  "GL-12": ["covered", ["GL-12"], "Worksheet arithmetic is a document: members less eliminations equals consolidated, NCI derived from ownership, every exclusion carrying its reason (IFRS 10.B86)."],
  "GL-13": ["covered", ["XDOC.PERIOD.CLOSE"], ""],
  // GL-16 arrived with the FX rules paper (documents/FX_TRANSLATION_RULES.md, FX-1). The
  // closing revaluation is a document (ADOC.FX.REVAL); the *register* — one row per conversion
  // boundary (recognition / settlement / closing / presentation / tax) carrying its own rate,
  // rate date, rate source and posted result — is not a type yet. Named as partial rather than
  // covered, because the paper's own rule is that conversion happens at a boundary and the
  // result is posted as an event: a revaluation document alone cannot evidence that.
  "GL-16": ["partial", ["ADOC.FX.REVAL"], "Closing revaluation is a document; the per-boundary FX register (rate + rate date + rate source + posted result per recognition/settlement/closing/presentation/tax event) is not modelled."],

  // --- Layer 4: financial statements (M5) --------------------------------
  "FS-01": ["covered", ["FS-01"], ""],
  "FS-02": ["covered", ["FS-02"], ""],
  "FS-03": ["partial", ["FS-03"], "Derived from the trial balance; the closing entries that roll the period result into retained earnings do not exist as a document yet."],
  "FS-04": ["partial", ["FS-04"], "Operating/investing/financing movements are supplied to the renderer; automatic derivation from balance-sheet deltas is not built."],
  "FS-05": ["partial", ["FS-05"], "The notes document exists, but its disclosures are authored rather than generated from the books."],
  "FS-06": ["covered", ["FS-06"], "Management report with key figures that must agree with each other and cite the ledger extract; a forecast without its basis is refused."],
  "FS-07": ["covered", ["FS-07"], "ESRS statement: all ten topics assessed, and every datapoint either reported or explicitly judged not material with a justification."],
  "FS-08": ["covered", ["FS-08"], "Audit opinion, KAMs for listed entities, going-concern section, and the representation letter that must precede the signature."],
  "FS-09": ["covered", ["FS-09"], "Structured report identified by its package hash and traceable to the ledger extract; a package missing a statement is a partial filing."],
  "FS-10": ["covered", ["FS-10"], "Published package: contents enumerated with per-item hashes and filing dates, complete only when statements, management report and audit report are all present."],

  // --- Layer 5: tax & regulatory filings ---------------------------------
  "TX-EU-01": ["covered", ["TAXDOC.VAT.RETURN"], ""],
  "TX-EU-02": ["covered", ["TAXDOC.VAT.ESL"], ""],
  "TX-EU-03": ["covered", ["TAXDOC.INTRASTAT"], ""],
  "TX-EU-04": ["covered", ["TAXDOC.VAT.OSS"], ""],
  "TX-EU-05": ["partial", ["ADOC.CUSTOMS.IMPORT"], "Import VAT deduction is documented; the refund-claim flow is not."],
  "TX-EU-06": ["covered", ["TAXDOC.VAT.REFUND"], "The claim enumerates its eligible invoices, states the ineligible tax it excluded, and refuses a period longer than a year or a filing after the 30 September deadline."],
  "TX-EU-07": ["covered", ["TAXDOC.CBCR.FILING"], ""],
  "TX-EU-08": ["covered", ["TAXDOC.DAC6.DISCLOSURE"], ""],
  "TX-EU-09": ["covered", ["TAXDOC.DAC7.REPORT"], "Per-seller reporting with the population count checked against the records, the consideration and fees summing, and every exclusion carrying its reason."],
  "TX-EU-10": ["covered", ["TAXDOC.PILLAR2.GIR"], ""],
  "TX-EU-11": ["covered", ["TAXDOC.AUDIT.FILE"], ""],
  "TX-US-01": ["covered", ["TAXDOC.PAYEE.STATUS"], ""],
  "TX-US-02": ["covered", ["TAXDOC.US.INFO_RETURN"], ""],
  "TX-US-03": ["partial", ["TAXDOC.US.INFO_RETURN"], "Per-recipient forms exist; the 1096 transmittal does not."],
  "TX-US-04": ["partial", ["TAXDOC.US.INFO_RETURN"], "1042-S is an enum value; there is no dedicated chapter-3 document."],
  "TX-US-05": ["covered", ["TAXDOC.US.PAYROLL.RETURN"], ""],
  "TX-US-06": ["covered", ["TAXDOC.US.W2"], "W-2 statements plus the W-3 transmittal, which must equal the sum of them; the Social Security wage base is enforced per employee."],
  "TX-US-07": ["covered", ["TAXDOC.US.1095C"], "1095-C statements with the 1094-C transmittal; offer codes validated and the lowest-cost premium required for anything other than 1A."],
  "TX-US-08": ["covered", ["TAXDOC.US.CASH_REPORT"], "Form 8300 with the $10,000 threshold, the 15-day deadline and the payer's identification refusal recorded as a reportable fact."],
  "TX-US-09": ["covered", ["TAXDOC.US.INCOME.RETURN"], ""],
  "TX-US-10": ["covered", ["TAXDOC.US.FOREIGN.ASSET"], "FBAR / 5472 / 8938 as one regime-tagged document: account maxima summed, the applicable threshold stored, and the rate used for each translation named."],
  "TX-US-11": ["covered", ["TAXDOC.US.WHT.RETURN"], "The withholding must equal base x rate per recipient, and a treaty rate is refused without a W-8/W-9 on file."],
  "TX-US-12": ["covered", ["TAXDOC.US.STATE"], "State and local returns with jurisdiction lines that must sum to the amount due, each line's rate checked, and the nexus basis stated."],
  "TX-US-13": ["covered", ["XDOC.TAX.RESIDENCY"], ""],

  // --- Layer 6: retention & audit trail ----------------------------------
  "RT-01": ["not_applicable", [], "Immutability is a property of this system (hash-chained ledger, approvals, traces, document audit), not a stored document."],
  "RT-02": ["covered", ["XDOC.AUDIT.PACKAGE"], "The engagement file is a document: every workpaper reviewed, every ISA 315 assertion covered, every exception resolved or disclosed, with the ISA 230.14 retention date."],
  "RT-03": ["partial", ["TAXDOC.AUDIT.FILE"], "The hashed export exists (immutable, re-verifiable) and retention is enforced by database triggers; WORM storage and multi-decade format migration remain open."],
};

/** Look up coverage for a registry id; unknown ids default to missing. */
function coverageOf(registryId) {
  const entry = M[registryId];
  if (!entry) return { coverage: "missing", types: [], note: "not yet assessed" };
  return { coverage: entry[0], types: entry[1] || [], note: entry[2] || null };
}

module.exports = { MAP: M, coverageOf };
