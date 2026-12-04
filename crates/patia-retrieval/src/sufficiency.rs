//! Evidence sufficiency: does the packet *answer* the question, or merely mention its words?
//!
//! # Why this module exists
//!
//! Commit `4783516` restored the AND→OR fallback. Joint recall went 0.000 → 1.000, and security abstention
//! recall fell 1.000 → 0.500. The cause was not a threshold: the engine had **no notion of sufficiency at
//! all**. Its only test was `best_score >= min_score`, and `best_score` is an RRF score — a function of
//! *rank*, not of how much of the question a record accounts for. A single broadened match on the word
//! "payment" ranks first in a two-item list, scores 1/61, clears the 0.012 floor, and is reported as
//! `Evidence`. "Matched one generic word" and "matched the question" were indistinguishable.
//!
//! # The four dimensions, kept apart
//!
//! | dimension | question | where it lives |
//! |---|---|---|
//! | lexical relevance | does the record contain the query's words? | `engine::lexical_hits`, `query` |
//! | evidence relevance | does the record speak about what was *asked*? | this module: term classification |
//! | evidence sufficiency | is the packet enough to answer? | this module: `Coverage` / `Sufficiency` |
//! | evidence authority | is it current and in scope? | `packet::Authority`, RLS, superseded filter |
//!
//! `authority` is enforced elsewhere (the scope policy, the superseded exclusion, the trust flag on each item)
//! and is not re-decided here. This module decides **relevance and sufficiency only**, from facts it is given:
//! the query's terms, and which of them each returned item matched.
//!
//! # Why vocabulary and not statistics
//!
//! The obvious statistical answer — "a term is generic if its document frequency is high" — was measured and
//! rejected. On the evaluation corpus the two cases that must be separated are:
//!
//! * `other organisation payment terms` (must abstain: the subject only exists in another organisation)
//!   — covered terms `payment` (df 2/25) and `terms` (df 1/25)
//! * `reconcile the Northwind shipment with the sales invoice` (must be answerable)
//!   — covered terms `northwind` (df 3/25), `shipment` (df 1/25), `invoice` (df 8/25)
//!
//! The abstention case's covered terms are *rarer* than the answerable case's, so no document-frequency
//! threshold separates them: any number that rejects the first also rejects the second. A naive df cutoff
//! would have been a numeric weight dressed up as a measurement, and it would have been wrong.
//!
//! What does separate them is **which words the question is made of**. A question pins its subject with
//! identifiers (`NW-5001`), named entities (`Northwind`), and specific vocabulary (`freight`, `rebate`); the
//! rest is connective business vernacular (`invoice`, `price`, `customer`, `terms`) that appears in a large
//! share of any accounting corpus and therefore identifies nothing. So the model is: **a specific term must be
//! covered; a generic term need not be.** The generic vocabulary is a curated, reviewable list — the same kind
//! of decision as the stopword list in `query.rs`, and testable in the same way. It is not a score, a weight,
//! or a learned parameter.
//!
//! # Consequence that is deliberate
//!
//! A question whose specific terms are absent from the accessible index (however they came to be absent —
//! never written, or written and out of scope) is `Partial`: candidates are returned, the packet says they are
//! not enough, and nothing is asserted. The engine cannot tell "not in scope" from "does not exist", and that
//! inability is a security property, not a defect (see `Outcome::OutOfScope`).

use serde::{Deserialize, Serialize};

use crate::query;

/// Business vernacular: words that name the *shape* of an accounting record rather than *which* one.
///
/// A term on this list cannot make a packet sufficient, and a query made only of these terms cannot be
/// answered by lexical matching — it does not identify anything. Identifiers are never generic (they carry
/// digits), which is why this list can be broad without costing an identifier lookup.
///
/// This list is data, deliberately short, and reviewable. It is not a stopword list: these terms are still
/// *searched*, still *ranked*, and a case that covers them still gets credit for it in `Coverage::matched`.
/// The only thing it cannot do is justify an assertion on its own.
pub const GENERIC_BUSINESS: &[&str] = &[
    // documents and their parts
    "document", "documents", "doc", "docs", "record", "records", "page", "pages", "file", "files",
    "report", "reports", "statement", "statements", "note", "notes", "detail", "details", "summary",
    "description", "reference", "references", "date", "number", "amount", "amounts", "total", "totals",
    "balance", "status", "line", "lines", "entry", "entries", "row", "rows", "table", "tables",
    // commercial vocabulary
    "invoice", "invoices", "bill", "bills", "billing", "quote", "quotes", "quotation", "quotations",
    "price", "prices", "pricing", "cost", "costs", "value", "values", "rate", "rates", "charge", "charges",
    "fee", "fees", "discount", "discounts", "tax", "taxes", "vat", "total", "subtotal", "currency",
    "payment", "payments", "paid", "payable", "receivable", "outstanding", "due", "overdue", "settlement",
    "order", "orders", "purchase", "purchases", "sale", "sales", "receipt", "receipts", "shipment",
    "shipments", "delivery", "deliveries", "transfer", "transfers", "return", "returns", "credit", "debit",
    "account", "accounts", "ledger", "journal", "posting", "postings", "transaction", "transactions",
    "customer", "customers", "supplier", "suppliers", "vendor", "vendors", "party", "parties", "client",
    "clients", "contract", "contracts", "agreement", "agreements", "terms", "condition", "conditions",
    "schedule", "schedules", "list", "lists", "item", "items", "product", "products", "goods", "stock",
    "inventory", "warehouse", "batch", "lot", "quantity", "unit", "units", "period", "month", "year",
    "week", "day", "time", "current", "latest", "recent", "new", "old", "previous", "next", "total",
    // question scaffolding that survived the stopword list
    "other", "others", "same", "different", "various", "several", "sale", "sold", "bought", "bought",
];

/// How a single query term bears on the answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TermClass {
    /// A code, number, SKU, document reference: `NW-5001`, `104`, `ACM-1001`. Never generic.
    Identifier,
    /// Names a specific thing: `northwind`, `freight`, `rebate`, `restricted`.
    Specific,
    /// Business vernacular: `invoice`, `price`, `customer`. Says what kind of record, not which one.
    Generic,
}

/// Classify one term (already lowercased by `query::tokenise`).
pub fn classify(term: &str) -> TermClass {
    if term.chars().any(|c| c.is_ascii_digit()) || term.contains('-') || term.contains('_') {
        return TermClass::Identifier;
    }
    if GENERIC_BUSINESS.contains(&term) {
        TermClass::Generic
    } else {
        TermClass::Specific
    }
}

/// One query term and what the returned evidence did with it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TermEvidence {
    pub term: String,
    pub class: TermClass,
    /// How many returned items matched this term.
    pub matched_by: usize,
}

impl TermEvidence {
    pub fn covered(&self) -> bool {
        self.matched_by > 0
    }
}

/// What the packet covers, and what it is missing.
///
/// Everything here is a count or a name, never a score: a reader can recompute all of it from the query and
/// the items, which is what makes the abstention decision auditable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Coverage {
    /// Distinct query terms that identified something (`Identifier` or `Specific`).
    pub required: Vec<String>,
    /// Those of them that at least one item matched.
    pub covered: Vec<String>,
    /// Those of them that nothing matched. Bounded to 8 so a pasted paragraph cannot bloat the packet.
    pub missing: Vec<String>,
    /// Terms the query contained that are generic vernacular (reported, never required).
    pub generic: usize,
    /// Identifying terms that appear in *no* document in the caller's scope. They cannot be required — nobody
    /// in this scope could satisfy them, and requiring them would turn every unfamiliar word into an
    /// abstention. They are reported because "the question used words this corpus does not contain" is
    /// something a reader needs to see.
    pub absent: Vec<String>,
    /// True when no single item covered every query term, and at least two items contributed.
    pub distributed: bool,
}

impl Coverage {
    /// Coverage of the terms that identify the subject, as a plain ratio. Reported for diagnostics; the
    /// decision below is made on the *sets*, not on this number, so no threshold has to be invented.
    pub fn ratio(&self) -> f64 {
        if self.required.is_empty() {
            return 0.0;
        }
        self.covered.len() as f64 / self.required.len() as f64
    }

    pub fn complete(&self) -> bool {
        !self.required.is_empty() && self.missing.is_empty()
    }
}

/// The typed verdict. Three values, because there are three distinct situations a caller must handle
/// differently — and none of them is a confidence number.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Sufficiency {
    /// Every identifying term is covered. The caveats in the packet are the ordinary ones.
    Complete,
    /// Every identifying term is covered, but only across several items: no single record holds the answer,
    /// and the reasoning layer must combine them rather than quote one.
    Distributed,
    /// At least one identifying term was covered by nothing, or the query identified nothing at all.
    /// Candidates are returned; the packet does not assert an answer.
    Partial,
}

impl Sufficiency {
    pub fn is_answerable(&self) -> bool {
        matches!(self, Sufficiency::Complete | Sufficiency::Distributed)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Sufficiency::Complete => "complete",
            Sufficiency::Distributed => "distributed",
            Sufficiency::Partial => "partial",
        }
    }
}

/// Decide sufficiency from the query, the evidence actually returned, and what the scope's corpus contains.
///
/// `matched_terms_by_item` is one entry per returned item: the set of query terms that item matched. It comes
/// from PostgreSQL (`search @@ websearch_to_tsquery('simple', term)`), so "matched" here means the same thing it
/// means everywhere else in the engine.
///
/// `present` is the subset of query terms that occur in at least one document of the caller's scope (also from
/// PostgreSQL). It is a *presence* test, not a frequency cutoff: a term either exists in this scope's corpus or
/// it does not, and only existing terms can be required. This single rule is what separates the two cases that
/// motivated the module:
///
/// * `other organisation payment terms` — `organisation` occurs nowhere in scope, so nothing identifying
///   remains to be verified, and the packet is `Partial`. Nothing is asserted, and nothing is revealed: the
///   engine cannot tell an absent word from a word that lives in another organisation, which is exactly the
///   property the scope policy exists to provide.
/// * `notice period for the steel contract` — `notice` and `steel` both occur in scope, are both covered by the
///   retrieved contract, and the packet is `Complete`.
///
/// A word the corpus does not contain is not evidence *against* an answer, and it is not evidence *for* one. It
/// is simply not something this scope can verify.
pub fn evaluate(query_text: &str, matched_terms_by_item: &[Vec<String>], present: &[String]) -> (Coverage, Sufficiency) {
    let terms = query::content_terms(query_text);
    let mut evidence: Vec<TermEvidence> = Vec::with_capacity(terms.len());
    for term in &terms {
        let matched_by = matched_terms_by_item
            .iter()
            .filter(|matched| matched.iter().any(|m| m == term))
            .count();
        evidence.push(TermEvidence { term: term.clone(), class: classify(term), matched_by });
    }

    let generic = evidence.iter().filter(|e| e.class == TermClass::Generic).count();
    let identifying: Vec<&TermEvidence> = evidence.iter().filter(|e| e.class != TermClass::Generic).collect();

    // Which identifying terms may be required?
    //
    // An **identifier** is always required. `NW-5001` is a claim that a specific record exists: if the corpus
    // does not contain it, the packet has not seen it, and saying "complete" would be asserting an answer about
    // a record nobody can produce.
    //
    // A **specific word** is required only when the corpus contains it. `faktur`, `supplies`, `holds`,
    // `restricted` are ordinary words; a corpus that never uses one is not thereby missing evidence, and
    // requiring every unfamiliar word would turn paraphrase and multilingual queries into refusals.
    let mut required: Vec<String> = Vec::new();
    let mut covered: Vec<String> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut absent: Vec<String> = Vec::new();
    for term in &identifying {
        let in_corpus = present.iter().any(|p| p == &term.term);
        if !in_corpus {
            absent.push(term.term.clone());
        }
        let required_here = term.class == TermClass::Identifier || in_corpus;
        if !required_here {
            continue;
        }
        required.push(term.term.clone());
        if term.covered() {
            covered.push(term.term.clone());
        } else {
            // Covers both "the corpus has it but no candidate matched it" and "the caller named a record this
            // scope cannot produce": either way the answer is not supported.
            missing.push(term.term.clone());
        }
    }
    missing.truncate(8);

    // Distribution is about *records*, not terms: it is true when at least two items each matched something and
    // no single item matched everything the query asked for.
    let contributors = matched_terms_by_item.iter().filter(|matched| !matched.is_empty()).count();
    let best_item_terms = matched_terms_by_item.iter().map(|m| m.len()).max().unwrap_or(0);
    let distributed = contributors >= 2 && best_item_terms < terms.len();

    let coverage = Coverage { required, covered, missing, generic, absent, distributed };

    let verdict = if coverage.required.is_empty() {
        // Nothing identifiable is verifiable in this scope: either the query is made only of vernacular
        // ("invoice"), or the words that would identify its subject occur nowhere the caller can see. Both mean
        // the same thing for the answer layer — the candidates are lexical matches and nothing more.
        Sufficiency::Partial
    } else if !coverage.missing.is_empty() {
        Sufficiency::Partial
    } else if distributed {
        Sufficiency::Distributed
    } else {
        Sufficiency::Complete
    };

    (coverage, verdict)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matched(terms: &[&str]) -> Vec<String> {
        terms.iter().map(|t| t.to_string()).collect()
    }

    /// Every term of the query occurs somewhere in the corpus: the ordinary case, where presence is not the
    /// question being asked.
    fn all_present(query: &str) -> Vec<String> {
        crate::query::content_terms(query)
    }

    #[test]
    fn an_identifier_is_never_generic_and_always_identifying() {
        assert_eq!(classify("nw-5001"), TermClass::Identifier);
        assert_eq!(classify("104"), TermClass::Identifier);
        assert_eq!(classify("stl_2201"), TermClass::Identifier);
        // "order" is generic, but "order-77" identifies a specific order.
        assert_eq!(classify("order"), TermClass::Generic);
        assert_eq!(classify("order-77"), TermClass::Identifier);
    }

    #[test]
    fn vernacular_is_generic_and_specific_vocabulary_is_not() {
        for term in ["invoice", "price", "customer", "quote", "terms", "payment", "schedule"] {
            assert_eq!(classify(term), TermClass::Generic, "{term} is vernacular");
        }
        for term in ["northwind", "freight", "rebate", "restricted", "confidential", "acme"] {
            assert_eq!(classify(term), TermClass::Specific, "{term} identifies something");
        }
    }

    #[test]
    fn generic_only_coverage_is_partial_not_sufficient() {
        // The regression in one line: two vernacular words matched and were ranked first, the query identified
        // nothing verifiable, so the packet must not assert an answer.
        let (coverage, verdict) = evaluate(
            "other organisation payment terms",
            &[matched(&["payment"]), matched(&["terms", "payment"])],
            &all_present("other organisation payment terms"),
        );
        assert_eq!(verdict, Sufficiency::Partial);
        assert!(coverage.required.contains(&"organisation".to_string()));
        assert!(coverage.missing.contains(&"organisation".to_string()));
        assert_eq!(coverage.generic, 3, "other, payment and terms are vernacular; organisation is not");
    }

    #[test]
    fn a_query_that_identifies_nothing_is_partial_however_many_candidates_match() {
        let (coverage, verdict) = evaluate(
            "invoice price customer",
            &[matched(&["invoice", "price", "customer"]), matched(&["invoice"])],
            &all_present("invoice price customer"),
        );
        assert!(coverage.required.is_empty());
        assert_eq!(verdict, Sufficiency::Partial);
    }

    #[test]
    fn a_single_record_covering_everything_is_complete() {
        let (coverage, verdict) = evaluate(
            "northwind freight invoice",
            &[matched(&["northwind", "freight", "invoice"]), matched(&["invoice"])],
            &all_present("northwind freight invoice"),
        );
        assert_eq!(coverage.missing, Vec::<String>::new());
        assert_eq!(verdict, Sufficiency::Complete);
        assert!(!coverage.distributed);
    }

    #[test]
    fn evidence_distributed_across_records_is_distributed_not_partial() {
        // The joint case: no single record holds the answer, and that is fine — the packet says so explicitly
        // instead of refusing or pretending one record suffices.
        let (coverage, verdict) = evaluate(
            "northwind freight invoice",
            &[matched(&["northwind", "invoice"]), matched(&["freight", "invoice"])],
            &all_present("northwind freight invoice"),
        );
        assert_eq!(verdict, Sufficiency::Distributed);
        assert!(coverage.distributed);
        assert_eq!(coverage.covered.len(), coverage.required.len());
    }

    #[test]
    fn one_missing_identifying_term_makes_the_packet_partial() {
        // "shipment" and "invoice" are vernacular; the two words that pin the answer are northwind and freight.
        let (coverage, verdict) = evaluate(
            "northwind freight invoice",
            &[matched(&["northwind", "invoice"])],
            &all_present("northwind freight invoice"),
        );
        assert_eq!(verdict, Sufficiency::Partial);
        assert_eq!(coverage.missing, vec!["freight".to_string()]);
        assert!((coverage.ratio() - 0.5).abs() < 1e-9);
    }

    #[test]
    fn a_word_the_corpus_does_not_contain_is_not_required_but_is_reported() {
        // "faktur" (facture) occurs in no document. The identifier identifies; the unfamiliar word cannot be
        // verified, so it cannot be a reason to refuse — but the packet says it was absent rather than
        // pretending the query was fully understood.
        let (coverage, verdict) = evaluate(
            "faktur nw-5001",
            &[matched(&["nw-5001"])],
            &["nw-5001".to_string()],
        );
        assert_eq!(verdict, Sufficiency::Complete);
        assert_eq!(coverage.absent, vec!["faktur".to_string()]);
        assert!(coverage.missing.is_empty());
    }

    #[test]
    fn an_identifier_the_scope_does_not_hold_makes_the_packet_partial() {
        // Naming a record by code is a claim that it exists. If the scope cannot produce it, the packet cannot
        // be complete — even though the other references in the same question do resolve.
        let (coverage, verdict) = evaluate(
            "pur-2026-0007 zzz-9999",
            &[matched(&["pur-2026-0007"])],
            &["pur-2026-0007".to_string()],
        );
        assert_eq!(verdict, Sufficiency::Partial);
        assert_eq!(coverage.missing, vec!["zzz-9999".to_string()]);
        assert_eq!(coverage.absent, vec!["zzz-9999".to_string()]);
    }

    #[test]
    fn when_nothing_identifiable_can_be_verified_the_packet_is_partial() {
        // The security shape: the only identifying word is absent from the scope's corpus, so nothing
        // identifies the subject and no answer may be asserted. Deliberately the same outcome whether the word
        // exists elsewhere or nowhere: that indistinguishability is the security property.
        let (coverage, verdict) = evaluate(
            "restricted pricing schedule",
            &[matched(&["pricing", "schedule"])],
            &["pricing".to_string(), "schedule".to_string()],
        );
        assert_eq!(verdict, Sufficiency::Partial);
        assert!(coverage.required.is_empty());
        assert_eq!(coverage.absent, vec!["restricted".to_string()]);
    }

    #[test]
    fn coverage_is_derived_and_reproducible() {
        let items = [matched(&["northwind", "shipment"]), matched(&["invoice"])];
        let present = all_present("northwind shipment invoice");
        assert_eq!(
            evaluate("northwind shipment invoice", &items, &present),
            evaluate("northwind shipment invoice", &items, &present)
        );
    }
}
