//! Document-level conflict detection: contradictions, revisions, and the difference between them.
//!
//! # What existed before
//!
//! `engine::mark_conflicts` compared two items only when both had [`Provenance::DbRecord`], and only when the
//! table and key matched with a different row version. Document evidence was never compared at all: two pages
//! of the same document, two revisions of it, or two independent documents disagreeing could not produce
//! `ConflictingEvidence`. The metric `conflict_accuracy` was `NOT_EVALUABLE` because nothing could make it fire.
//!
//! # What the data model can and cannot say (measured, not assumed)
//!
//! * `Provenance::DocumentPage` carries `document_id`, `page`, `self_ref`, `sha256` — and **no revision**. Its
//!   key is `doc:<document_id>:p<page>`, so two revisions of one document are two different keys with nothing
//!   linking them.
//! * `rag.node` carries `source_table`, `source_id`, `source_rev` and a `meta` JSONB. `source_rev` is the only
//!   revision slot that exists, and it is populated by whoever builds the index — and **nothing in production
//!   builds the index yet**; only tests and fixtures write `rag.node`. So the index contract is what this module
//!   defines.
//! * The SQLite `documents` table has **no** revision, supersession or effective-date column, and its
//!   `sha256` is `UNIQUE` — a byte-identical duplicate cannot be stored twice, so "duplicate document" is
//!   *prevented by the database* rather than detected here.
//!
//! Therefore identity is taken from fields that exist, and only from them:
//!
//! | question | field(s) |
//! |---|---|
//! | which document? | `source_table` + `source_id` |
//! | which revision of it? | `source_rev`, plus `meta.supersedes` when the producer states the link |
//! | which page? | `meta.page` |
//! | identical content? | `meta.sha256` |
//! | valid when? | `meta.effective_from` / `meta.effective_to` (ISO dates) |
//! | about what, saying what? | `meta.subject` / `meta.field` / `meta.value` |
//!
//! **Nothing is inferred from filenames or from text similarity.** If `subject`, `field` or `value` are absent,
//! the two items are *not comparable* and no conflict is claimed — silence is the correct answer when the
//! evidence cannot be compared, and inventing a relationship from a filename would be worse than silence.
//!
//! # The one distinction that matters most
//!
//! A revision that says something different is not automatically a contradiction. Two cases must be told apart:
//!
//! * **Contradiction** — the same subject and field, different values, and the validity windows *overlap*: the
//!   two cannot both be true at the same time.
//! * **Historical change** — different values in validity windows that *do not* overlap: each was true in its
//!   own period. Reporting this as a conflict would make every price list revision a contradiction.
//!
//! Overlap is computed on ISO date strings (`YYYY-MM-DD` sorts lexicographically, so no date library and no
//! timezone question is needed): `valid_from` inclusive, `valid_to` exclusive, matching `tax_rates`. A missing
//! bound is open-ended.
//!
//! # Authority
//!
//! Nothing here invents an authority hierarchy. A conflict is **reported, never resolved**: both items stay in
//! the packet with their citations. `Trust` is carried through so a reader can see whether a side is signed,
//! internal or untrusted, but it is not used to pick a winner, because no verified policy exists that says
//! which source wins for which question (see `documents/DOCUMENT_CONFLICT_DETECTION.md` §7).

use serde::{Deserialize, Serialize};

use crate::packet::Trust;

/// Everything this module needs to know about one evidence item's claim.
///
/// Every field except `node_id` is optional on purpose: the index may hold evidence with no claim metadata, and
/// that evidence must not be silently treated as agreeing with anything.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Claim {
    pub node_id: String,
    /// Document identity and its kind: `doc:<source_id>` or `row:<table>:<key>`.
    pub key: String,
    /// True when this claim comes from a document page rather than a database record.
    pub from_document: bool,
    pub revision: Option<String>,
    pub sha256: Option<String>,
    pub supersedes: Option<String>,
    pub page: Option<i32>,
    pub organisation: Option<String>,
    pub trust: Trust,
    /// What the claim is about (`invoice:ACM-1001`, `item:STL-2201`), which field, and the value asserted.
    pub subject: Option<String>,
    pub field: Option<String>,
    pub value: Option<String>,
    /// Validity window, ISO `YYYY-MM-DD`. `valid_from` is inclusive and `valid_to` is **exclusive** — the
    /// convention already used by `tax_rates` and `work_center_rates`, so a window ending on 2025-01-01 and one
    /// starting on 2025-01-01 do not overlap. `None` is open-ended.
    pub valid_from: Option<String>,
    pub valid_to: Option<String>,
}

impl Claim {
    /// Could this claim be compared with another at all?
    fn comparable(&self, other: &Claim) -> bool {
        self.subject.is_some()
            && other.subject.is_some()
            && self.field.is_some()
            && other.field.is_some()
            && self.value.is_some()
            && other.value.is_some()
            && self.subject.as_deref().map(normalise) == other.subject.as_deref().map(normalise)
            && self.field.as_deref().map(normalise) == other.field.as_deref().map(normalise)
    }

    fn same_identity(&self, other: &Claim) -> bool {
        self.key == other.key
    }

    /// True when the two windows share at least one day. A missing bound is open-ended; two windows with no
    /// bounds at all are treated as overlapping, which is the conservative choice: it reports the conflict
    /// rather than assuming a temporal separation that nobody recorded.
    fn overlaps(&self, other: &Claim) -> bool {
        // `valid_to` is exclusive: a window ending exactly when another begins does not overlap it.
        let ends_before = |a_to: &Option<String>, b_from: &Option<String>| match (a_to, b_from) {
            (Some(to), Some(from)) => to.as_str() <= from.as_str(),
            _ => false,
        };
        !ends_before(&self.valid_to, &other.valid_from) && !ends_before(&other.valid_to, &self.valid_from)
    }
}

/// Why two items are in conflict. Each carries an explanation a reviewer can check.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Finding {
    pub kind: ConflictKind,
    pub left: String,
    pub right: String,
    /// Human-readable, and deliberately factual: which values, which windows, which documents.
    pub explanation: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKind {
    /// Same document, different revision, different value, overlapping validity.
    RevisionContradiction,
    /// Two different documents (or records) making contradictory claims about the same subject, overlapping
    /// validity.
    IndependentSources,
    /// A document page contradicting an authoritative database record for the same subject and field.
    DocumentVersusRecord,
}

impl ConflictKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ConflictKind::RevisionContradiction => "revision_contradiction",
            ConflictKind::IndependentSources => "independent_sources",
            ConflictKind::DocumentVersusRecord => "document_versus_record",
        }
    }
}

/// Two claims that differ but are *not* in conflict, reported so a reader can see the difference was found.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Distinction {
    pub kind: DistinctionKind,
    pub left: String,
    pub right: String,
    pub explanation: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DistinctionKind {
    /// Same subject, different values, non-overlapping validity: each was true in its own period.
    HistoricalChange,
    /// Identical content: a copy, not a second opinion.
    Duplicate,
}

/// Claim metadata that cannot support a conclusion. Reported, never guessed at.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ambiguity {
    pub nodes: Vec<String>,
    pub reason: String,
}

/// The result of comparing every item with every other item.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Assessment {
    pub conflicts: Vec<Finding>,
    /// Differences that are *not* conflicts (historical change, duplicates). Reported, so "we checked and it is
    /// not a contradiction" is visible rather than indistinguishable from "we did not check".
    pub distinctions: Vec<Distinction>,
    pub ambiguities: Vec<Ambiguity>,
}

impl Assessment {
    pub fn has_conflict(&self) -> bool {
        !self.conflicts.is_empty()
    }

    /// Node ids that participate in a conflict, in a stable order.
    pub fn conflicting_nodes(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .conflicts
            .iter()
            .flat_map(|f| [f.left.clone(), f.right.clone()])
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }
}

/// Compare every pair of claims. Deterministic: the input is sorted by node id first, so pair order (and
/// therefore the explanation strings and the packet hash) does not depend on ranking or hash iteration.
pub fn assess(claims: &[Claim]) -> Assessment {
    let mut sorted: Vec<&Claim> = claims.iter().collect();
    sorted.sort_by(|a, b| a.node_id.cmp(&b.node_id));

    let mut assessment = Assessment::default();

    // A window that cannot be read is reported once, whether or not the item has a counterpart: the reader needs
    // to know that temporal reasoning was impossible, and a single unpaired item has no pair loop to notice it in.
    for claim in &sorted {
        if let Some(reason) = invalid_window(claim) {
            assessment.ambiguities.push(Ambiguity { nodes: vec![claim.node_id.clone()], reason });
        }
    }

    for i in 0..sorted.len() {
        for j in (i + 1)..sorted.len() {
            let (a, b) = (sorted[i], sorted[j]);

            if !a.comparable(b) {
                // Two states of one source with different content and no recorded value: this is the classic
                // "which revision is current" case. It cannot be called a contradiction (nothing says the two
                // are contradictory) and it must not be silently dropped, because the reader needs to know the
                // packet could not order them.
                if a.same_identity(b) && a.revision != b.revision && !same_content(a, b) {
                    assessment.ambiguities.push(Ambiguity {
                        nodes: vec![a.node_id.clone(), b.node_id.clone()],
                        reason: format!(
                            "{} and {} are two states of {} with no recorded claim value or validity window: \
                             whether this is a correction, a change over time, or a contradiction cannot be \
                             determined from the index",
                            a.revision.as_deref().unwrap_or("(unversioned)"),
                            b.revision.as_deref().unwrap_or("(unversioned)"),
                            a.key
                        ),
                    });
                }
                continue; // not enough information to compare: say nothing rather than guess
            }

            let same_value = values_equal(a.value.as_deref().unwrap_or_default(), b.value.as_deref().unwrap_or_default());
            if same_value {
                // Identical content under two identities is a copy; under one identity at two revisions it is an
                // unchanged revision. Neither is a contradiction.
                if !a.same_identity(b) && a.sha256.is_some() && a.sha256 == b.sha256 {
                    assessment.distinctions.push(Distinction {
                        kind: DistinctionKind::Duplicate,
                        left: a.node_id.clone(),
                        right: b.node_id.clone(),
                        explanation: format!(
                            "{} and {} assert the same {} for {} and share content hash {}: a copy, not a second opinion",
                            a.key,
                            b.key,
                            a.field.as_deref().unwrap_or("?"),
                            a.subject.as_deref().unwrap_or("?"),
                            a.sha256.as_deref().unwrap_or("")
                        ),
                    });
                }
                continue;
            }

            let overlapping = a.overlaps(b);
            let values = format!(
                "{} lists {}={} while {} lists {}={}",
                a.key,
                a.field.as_deref().unwrap_or("?"),
                a.value.as_deref().unwrap_or(""),
                b.key,
                b.field.as_deref().unwrap_or("?"),
                b.value.as_deref().unwrap_or("")
            );
            let window = describe_window(a, b);

            if !overlapping {
                // Both were true, in different periods. Ordering them is a temporal question, not a conflict.
                assessment.distinctions.push(Distinction {
                    kind: DistinctionKind::HistoricalChange,
                    left: a.node_id.clone(),
                    right: b.node_id.clone(),
                    explanation: format!("{values}; the validity windows do not overlap ({window}), so each applies to its own period"),
                });
                continue;
            }

            // A document claim that cannot be placed in a revision, next to a different value for the same
            // subject, is ambiguous rather than contradictory: it might be a stale copy, a re-ingest, or an
            // independent source. Deciding which would be inventing a relationship.
            let ambiguous_revision = (a.from_document || b.from_document)
                && a.same_identity(b)
                && (a.revision.is_none() || b.revision.is_none())
                && a.revision != b.revision;
            if ambiguous_revision {
                assessment.ambiguities.push(Ambiguity {
                    nodes: vec![a.node_id.clone(), b.node_id.clone()],
                    reason: format!(
                        "{values}, but at least one has no revision identifier, so they cannot be ordered or \
                         proven to be revisions of one another"
                    ),
                });
                continue;
            }

            let (kind, reason) = if !a.same_identity(b) {
                if a.from_document != b.from_document {
                    (
                        ConflictKind::DocumentVersusRecord,
                        "a document and an authoritative record disagree about the same subject",
                    )
                } else {
                    (ConflictKind::IndependentSources, "two independent sources disagree about the same subject")
                }
            } else if let Some(link) = supersession_link(a, b) {
                (ConflictKind::RevisionContradiction, link)
            } else {
                (ConflictKind::RevisionContradiction, "two revisions of the same document disagree")
            };

            assessment.conflicts.push(Finding {
                kind,
                left: a.node_id.clone(),
                right: b.node_id.clone(),
                explanation: format!("{reason}: {values}; overlapping validity ({window})"),
            });
        }
    }
    assessment
}

/// When a producer recorded the supersession explicitly, say so; otherwise describe the revision ordering.
fn supersession_link(a: &Claim, b: &Claim) -> Option<&'static str> {
    let linked = a.supersedes.as_deref() == b.revision.as_deref() || b.supersedes.as_deref() == a.revision.as_deref();
    if linked {
        Some("a later revision supersedes the earlier one and states a different value for the same period")
    } else {
        None
    }
}

/// Identical extraction text or identical content hash: the two states say the same thing.
fn same_content(a: &Claim, b: &Claim) -> bool {
    match (&a.sha256, &b.sha256) {
        (Some(x), Some(y)) => x == y,
        _ => false,
    }
}

fn invalid_window(claim: &Claim) -> Option<String> {
    for (name, value) in [("effective_from", &claim.valid_from), ("effective_to", &claim.valid_to)] {
        if let Some(v) = value {
            if !is_iso_date(v) {
                return Some(format!("{} on {} is {v:?}, which is not an ISO date", name, claim.node_id));
            }
        }
    }
    if let (Some(from), Some(to)) = (&claim.valid_from, &claim.valid_to) {
        if to < from {
            return Some(format!("{} ends ({to}) before it begins ({from})", claim.node_id));
        }
    }
    None
}

/// `YYYY-MM-DD`, and nothing else. A loose date would silently change an overlap calculation.
fn is_iso_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let digits = |range: std::ops::Range<usize>| bytes[range].iter().all(|b| b.is_ascii_digit());
    if !(digits(0..4) && digits(5..7) && digits(8..10)) {
        return false;
    }
    let month: u32 = value[5..7].parse().unwrap_or(0);
    let day: u32 = value[8..10].parse().unwrap_or(0);
    (1..=12).contains(&month) && (1..=31).contains(&day)
}

fn describe_window(a: &Claim, b: &Claim) -> String {
    let side = |c: &Claim| match (&c.valid_from, &c.valid_to) {
        (None, None) => "no stated period".to_string(),
        (Some(f), None) => format!("from {f}"),
        (None, Some(t)) => format!("until {t}"),
        (Some(f), Some(t)) => format!("{f}..{t}"),
    };
    format!("{} / {}", side(a), side(b))
}

/// Are two asserted values the same?
///
/// Numbers are compared as exact decimals — `120.0`, `120.00` and `1,20.00` with separators removed are the same
/// value, and nothing is ever converted to a float, because a float comparison is how `0.1 + 0.2` becomes a
/// business dispute. Everything else is compared as trimmed, whitespace-collapsed, lower-cased text.
fn values_equal(a: &str, b: &str) -> bool {
    if let (Some(x), Some(y)) = (parse_decimal(a), parse_decimal(b)) {
        return x == y;
    }
    normalise(a) == normalise(b)
}

fn normalise(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Parse a decimal literal into (digits without the point, scale), exactly. Returns `None` when the text is not a
/// plain decimal number, in which case the caller falls back to text comparison.
fn parse_decimal(value: &str) -> Option<(String, u32)> {
    let cleaned: String = normalise(value)
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ',' && *c != '\u{a0}')
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let (sign, body) = match cleaned.strip_prefix('-') {
        Some(rest) => ("-", rest),
        None => ("", cleaned.strip_prefix('+').unwrap_or(&cleaned)),
    };
    let mut seen_point = false;
    let mut digits = String::new();
    let mut scale = 0u32;
    for c in body.chars() {
        match c {
            '0'..='9' => {
                digits.push(c);
                if seen_point {
                    scale += 1;
                }
            }
            '.' | '\u{066b}' => {
                if seen_point {
                    return None;
                }
                seen_point = true;
            }
            _ => return None, // currency symbols, units, letters: not a bare number
        }
    }
    if digits.is_empty() {
        return None;
    }
    // Canonical form: strip leading zeros and trailing fractional zeros so 120.0 == 120.00 == 120.
    while digits.len() > 1 && digits.starts_with('0') {
        digits.remove(0);
    }
    while scale > 0 && digits.ends_with('0') {
        digits.pop();
        scale -= 1;
    }
    if digits.is_empty() {
        digits.push('0');
    }
    Some((format!("{sign}{digits}"), scale))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claim(node: &str, key: &str, revision: Option<&str>, subject: &str, field: &str, value: &str) -> Claim {
        Claim {
            node_id: node.to_string(),
            key: key.to_string(),
            from_document: true,
            revision: revision.map(|r| r.to_string()),
            sha256: None,
            supersedes: None,
            page: Some(1),
            organisation: None,
            trust: Trust::Untrusted,
            subject: Some(subject.to_string()),
            field: Some(field.to_string()),
            value: Some(value.to_string()),
            valid_from: None,
            valid_to: None,
        }
    }

    #[test]
    fn two_revisions_with_different_values_in_the_same_period_are_a_conflict() {
        let a = claim("n1", "doc:ACM-1", Some("r1"), "invoice:ACM-1", "total", "120.00");
        let b = claim("n2", "doc:ACM-1", Some("r2"), "invoice:ACM-1", "total", "150.00");
        let assessment = assess(&[a, b]);
        assert_eq!(assessment.conflicts.len(), 1);
        assert_eq!(assessment.conflicts[0].kind, ConflictKind::RevisionContradiction);
        assert_eq!(assessment.conflicting_nodes(), vec!["n1".to_string(), "n2".to_string()]);
        assert!(assessment.conflicts[0].explanation.contains("120.00"));
        assert!(assessment.conflicts[0].explanation.contains("150.00"));
    }

    #[test]
    fn the_same_value_at_two_revisions_is_not_a_conflict() {
        let a = claim("n1", "doc:ACM-1", Some("r1"), "invoice:ACM-1", "total", "120.00");
        let b = claim("n2", "doc:ACM-1", Some("r2"), "invoice:ACM-1", "total", "120.0");
        let assessment = assess(&[a, b]);
        assert!(assessment.conflicts.is_empty());
        // 120.00 and 120.0 are the same number, and no amount of whitespace or trailing zeros changes that.
        assert!(assessment.distinctions.is_empty());
    }

    #[test]
    fn a_price_change_between_disjoint_periods_is_history_not_a_conflict() {
        let mut a = claim("n1", "doc:TARIFF", Some("2024"), "tariff:freight", "rate", "18.40");
        a.valid_from = Some("2024-01-01".into());
        a.valid_to = Some("2025-01-01".into());
        let mut b = claim("n2", "doc:TARIFF", Some("2025"), "tariff:freight", "rate", "21.00");
        b.valid_from = Some("2025-01-01".into());
        b.valid_to = Some("2026-01-01".into());
        let assessment = assess(&[a, b]);
        assert!(assessment.conflicts.is_empty(), "a revision that took effect later is not a contradiction");
        assert_eq!(assessment.distinctions.len(), 1);
        assert_eq!(assessment.distinctions[0].kind, DistinctionKind::HistoricalChange);
        assert!(assessment.distinctions[0].explanation.contains("do not overlap"));
    }

    #[test]
    fn overlapping_periods_with_different_values_are_still_a_conflict() {
        // Both windows contain 2025-06-01: they cannot both be right then.
        let mut a = claim("n1", "doc:TARIFF", Some("2024"), "tariff:freight", "rate", "18.40");
        a.valid_from = Some("2024-01-01".into());
        a.valid_to = Some("2026-01-01".into());
        let mut b = claim("n2", "doc:TARIFF", Some("2025"), "tariff:freight", "rate", "21.00");
        b.valid_from = Some("2025-01-01".into());
        b.valid_to = Some("2027-01-01".into());
        let assessment = assess(&[a, b]);
        assert_eq!(assessment.conflicts.len(), 1);
    }

    #[test]
    fn independent_documents_making_contradictory_claims_are_a_conflict() {
        let a = claim("n1", "doc:SUPPLIER-A", Some("r1"), "party:Acme Metals", "payment_terms_days", "30");
        let b = claim("n2", "doc:SUPPLIER-B", Some("r1"), "party:Acme Metals", "payment_terms_days", "60");
        let assessment = assess(&[a, b]);
        assert_eq!(assessment.conflicts.len(), 1);
        assert_eq!(assessment.conflicts[0].kind, ConflictKind::IndependentSources);
    }

    #[test]
    fn a_document_contradicting_a_database_record_says_so() {
        let mut document = claim("n1", "doc:ACM-1", Some("r1"), "invoice:ACM-1", "total", "120.00");
        document.from_document = true;
        let mut record = claim("n2", "row:invoices:ACM-1", Some("2026-01-01T00:00:00Z"), "invoice:ACM-1", "total", "130.00");
        record.from_document = false;
        let assessment = assess(&[document, record]);
        assert_eq!(assessment.conflicts.len(), 1);
        assert_eq!(assessment.conflicts[0].kind, ConflictKind::DocumentVersusRecord);
    }

    #[test]
    fn identical_content_under_two_identities_is_a_copy_not_a_second_opinion() {
        let mut a = claim("n1", "doc:COPY-A", Some("r1"), "invoice:ACM-1", "total", "120.00");
        let mut b = claim("n2", "doc:COPY-B", Some("r1"), "invoice:ACM-1", "total", "120.00");
        a.sha256 = Some("abc123".into());
        b.sha256 = Some("abc123".into());
        let assessment = assess(&[a, b]);
        assert!(assessment.conflicts.is_empty());
        assert_eq!(assessment.distinctions.len(), 1);
        assert_eq!(assessment.distinctions[0].kind, DistinctionKind::Duplicate);
    }

    #[test]
    fn different_subjects_on_the_same_document_are_never_compared() {
        let a = claim("n1", "doc:ACM-1", Some("r1"), "invoice:ACM-1", "total", "120.00");
        let b = claim("n2", "doc:ACM-1", Some("r1"), "invoice:ACM-2", "total", "999.00");
        assert!(assess(&[a, b]).conflicts.is_empty());
    }

    #[test]
    fn different_fields_on_the_same_subject_are_never_compared() {
        let a = claim("n1", "doc:ACM-1", Some("r1"), "invoice:ACM-1", "total", "120.00");
        let b = claim("n2", "doc:ACM-1", Some("r1"), "invoice:ACM-1", "tax", "19.00");
        assert!(assess(&[a, b]).conflicts.is_empty());
    }

    #[test]
    fn evidence_without_claim_metadata_is_not_compared() {
        let mut a = claim("n1", "doc:A", Some("r1"), "invoice:X", "total", "1.00");
        a.subject = None;
        let b = claim("n2", "doc:A", Some("r2"), "invoice:X", "total", "2.00");
        let assessment = assess(&[a, b]);
        assert!(assessment.conflicts.is_empty(), "silence beats an invented contradiction");
    }

    #[test]
    fn a_revision_that_cannot_be_identified_produces_an_ambiguity_not_a_conflict() {
        let a = claim("n1", "doc:ACM-1", None, "invoice:ACM-1", "total", "120.00");
        let b = claim("n2", "doc:ACM-1", Some("r2"), "invoice:ACM-1", "total", "150.00");
        let assessment = assess(&[a, b]);
        assert!(assessment.conflicts.is_empty(), "cannot order them, so must not call it a contradiction");
        assert_eq!(assessment.ambiguities.len(), 1);
        assert!(assessment.ambiguities[0].reason.contains("no revision identifier"));
    }

    #[test]
    fn an_unparseable_effective_date_is_reported_not_interpreted() {
        let mut a = claim("n1", "doc:TARIFF", Some("2024"), "tariff:freight", "rate", "18.40");
        a.valid_from = Some("01/01/2024".into());
        let mut b = claim("n2", "doc:TARIFF", Some("2025"), "tariff:freight", "rate", "21.00");
        b.valid_from = Some("2025-01-01".into());
        let assessment = assess(&[a, b]);
        assert!(assessment.ambiguities.iter().any(|x| x.reason.contains("not an ISO date")));
    }

    #[test]
    fn a_window_that_ends_before_it_begins_is_reported() {
        let mut a = claim("n1", "doc:T", Some("r1"), "tariff:t", "rate", "1");
        a.valid_from = Some("2026-01-01".into());
        a.valid_to = Some("2025-01-01".into());
        let assessment = assess(&[a]);
        assert!(assessment.ambiguities.iter().any(|x| x.reason.contains("ends")));
    }

    #[test]
    fn numbers_are_compared_exactly_and_never_through_a_float() {
        assert!(values_equal("120.00", "120"));
        assert!(values_equal("1,200.50", "1200.5"));
        assert!(values_equal("-15.25", "-15.250"));
        assert!(!values_equal("120.00", "120.01"));
        // 0.1 + 0.2 != 0.3 is a float artefact; here the digits are compared as digits.
        assert!(!values_equal("0.1", "0.2"));
        assert!(values_equal("0.30", "0.3"));
        // Text that is not a bare number is compared as text.
        assert!(values_equal("30 days", "30  Days"));
        assert!(!values_equal("30 days", "60 days"));
    }

    #[test]
    fn comparison_is_deterministic_and_order_independent() {
        let a = claim("n1", "doc:A", Some("r1"), "invoice:X", "total", "1.00");
        let b = claim("n2", "doc:B", Some("r1"), "invoice:X", "total", "2.00");
        let forward = assess(&[a.clone(), b.clone()]);
        let backward = assess(&[b, a]);
        assert_eq!(forward.conflicts.len(), backward.conflicts.len());
        assert_eq!(forward.conflicting_nodes(), backward.conflicting_nodes());
        assert_eq!(forward, assess(&[claim("n1", "doc:A", Some("r1"), "invoice:X", "total", "1.00"),
                                      claim("n2", "doc:B", Some("r1"), "invoice:X", "total", "2.00")]));
    }
}
