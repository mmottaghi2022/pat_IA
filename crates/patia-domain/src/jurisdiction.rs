//! Jurisdiction: which body of law binds an organisation, and what that does to a requirement.
//!
//! The registries (`regulators/registry.json`) annotate every document with one or more of five
//! tags. This module is the Rust side of the same vocabulary, and its tests read
//! `regulators/vocabulary.json` and fail if the two drift — a second spelling of "EU·ES" would
//! be exactly the kind of quiet second source of truth this platform keeps refusing.
//!
//! ## Why not a two-value field
//!
//! There are three jurisdictions, and one of them is a *transposition* tag:
//!
//! | tag | means |
//! |---|---|
//! | `US` | US federal law or a US standards body |
//! | `EU` | directly applicable EU law, or a Directive obligation |
//! | `EU·ES` | an EU obligation whose operative text in Spain is Spanish law |
//! | `ES` | Spain only — no US or EU equivalent |
//! | `INTL` | IAASB/IESBA standards; no jurisdiction of their own |
//!
//! A two-value flag cannot express `EU·ES`, cannot say "this is Spanish law with no EU
//! counterpart", and therefore silently drops the 13 EU·ES and 1 ES audit obligations — which
//! is the finding the annotation exists to expose.
//!
//! ## The invariant that makes the model honest
//!
//! **No obligation is `EU` alone.** An EU obligation always reaches a practitioner through a
//! national instrument (`EU·ES`) or a standard (`EU` + `INTL`). Resolution reports a row tagged
//! `EU` alone as `EuWithoutNationalInstrument` rather than treating it as satisfied — and,
//! because a basis may legitimately be a member state whose national layer is not modelled
//! (`EU`), the corresponding outcome `NationalInstrumentUnmodelled` is a distinct answer from
//! "not applicable".

use std::collections::BTreeSet;
use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum JurisdictionTag {
    Us,
    Eu,
    /// An EU obligation whose operative instrument in Spain is Spanish law.
    EuEs,
    Es,
    Intl,
}

impl JurisdictionTag {
    pub const ALL: [JurisdictionTag; 5] = [
        JurisdictionTag::Us,
        JurisdictionTag::Eu,
        JurisdictionTag::EuEs,
        JurisdictionTag::Es,
        JurisdictionTag::Intl,
    ];

    /// The symbol used by the registries and by the vocabulary file.
    pub fn symbol(&self) -> &'static str {
        match self {
            JurisdictionTag::Us => "US",
            JurisdictionTag::Eu => "EU",
            JurisdictionTag::EuEs => "EU·ES",
            JurisdictionTag::Es => "ES",
            JurisdictionTag::Intl => "INTL",
        }
    }

    pub fn parse(symbol: &str) -> Result<Self, JurisdictionError> {
        match symbol.trim() {
            "US" => Ok(JurisdictionTag::Us),
            "EU" => Ok(JurisdictionTag::Eu),
            "EU·ES" => Ok(JurisdictionTag::EuEs),
            "ES" => Ok(JurisdictionTag::Es),
            "INTL" => Ok(JurisdictionTag::Intl),
            other => Err(JurisdictionError::UnknownTag(other.to_string())),
        }
    }

    /// Standards are not a jurisdiction: they bind where they are adopted.
    pub fn is_jurisdictional(&self) -> bool {
        !matches!(self, JurisdictionTag::Intl)
    }

    /// What this tag implies must also be present. The only implication in the vocabulary, and
    /// the one that keeps "EU·ES" from becoming an unmoored third jurisdiction.
    pub fn implies(&self) -> &'static [JurisdictionTag] {
        match self {
            JurisdictionTag::EuEs => &[JurisdictionTag::Eu, JurisdictionTag::Es],
            _ => &[],
        }
    }
}

impl fmt::Display for JurisdictionTag {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.symbol())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JurisdictionError {
    UnknownTag(String),
    EmptyBasis,
    MissingImplied { carrying: JurisdictionTag, implied: JurisdictionTag },
    NoJurisdictionalTag,
}

impl fmt::Display for JurisdictionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            JurisdictionError::UnknownTag(t) => write!(f, "{t:?} is not a declared jurisdiction tag"),
            JurisdictionError::EmptyBasis => write!(f, "a basis must carry at least one tag"),
            JurisdictionError::MissingImplied { carrying, implied } => write!(
                f,
                "{carrying} implies {implied}; a basis carrying {carrying} must carry {implied}"
            ),
            JurisdictionError::NoJurisdictionalTag => {
                write!(f, "a basis must carry at least one jurisdictional tag, not standards alone")
            }
        }
    }
}

impl std::error::Error for JurisdictionError {}

/// The three bases the platform offers, because the registries annotate three.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Basis {
    /// United States: US federal law plus the standards as adopted there.
    Us,
    /// An EU member state whose national layer is **not** modelled. Coherent, and reported as
    /// such — never silently treated as Spain.
    Eu,
    /// España: the EU layer, its Spanish transposition, and Spanish-only obligations.
    Es,
}

impl Basis {
    pub fn code(&self) -> &'static str {
        match self {
            Basis::Us => "US",
            Basis::Eu => "EU",
            Basis::Es => "ES",
        }
    }

    pub fn parse(code: &str) -> Result<Self, JurisdictionError> {
        match code.trim().to_ascii_uppercase().as_str() {
            "US" => Ok(Basis::Us),
            "EU" => Ok(Basis::Eu),
            "ES" => Ok(Basis::Es),
            other => Err(JurisdictionError::UnknownTag(other.to_string())),
        }
    }

    pub fn jurisdiction(&self) -> Jurisdiction {
        match self {
            Basis::Us => Jurisdiction::new(&[JurisdictionTag::Us, JurisdictionTag::Intl]),
            Basis::Eu => Jurisdiction::new(&[JurisdictionTag::Eu, JurisdictionTag::Intl]),
            Basis::Es => Jurisdiction::new(&[
                JurisdictionTag::Eu,
                JurisdictionTag::EuEs,
                JurisdictionTag::Es,
                JurisdictionTag::Intl,
            ]),
        }
    }

    /// Whether this basis names the national instrument that operates the EU rules.
    ///
    /// `EU` is false on purpose: the Union legislates, the member state operates, and the
    /// platform has not been given that member state's text.
    pub fn national_instrument_modelled(&self) -> bool {
        !matches!(self, Basis::Eu)
    }

    pub const ALL: [Basis; 3] = [Basis::Us, Basis::Eu, Basis::Es];
}

impl fmt::Display for Basis {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.code())
    }
}

/// A validated set of jurisdiction tags: the basis an organisation works on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Jurisdiction(BTreeSet<JurisdictionTag>);

impl Jurisdiction {
    pub fn new(tags: &[JurisdictionTag]) -> Self {
        Jurisdiction(tags.iter().copied().collect())
    }

    /// Parse a basis from its tags, refusing incoherent sets.
    ///
    /// `["EU·ES"]` alone is refused because a transposition tag without the law it transposes
    /// and the state that transposes it is not a basis — it is a fragment that would resolve
    /// inconsistently depending on which other code path read it.
    pub fn parse(tags: &[&str]) -> Result<Self, JurisdictionError> {
        if tags.is_empty() {
            return Err(JurisdictionError::EmptyBasis);
        }
        let mut set = BTreeSet::new();
        for tag in tags {
            set.insert(JurisdictionTag::parse(tag)?);
        }
        let jurisdiction = Jurisdiction(set);
        jurisdiction.validate()?;
        Ok(jurisdiction)
    }

    pub fn tags(&self) -> impl Iterator<Item = &JurisdictionTag> {
        self.0.iter()
    }

    pub fn contains(&self, tag: JurisdictionTag) -> bool {
        self.0.contains(&tag)
    }

    /// The jurisdictional tags this set *binds*, with implications expanded.
    ///
    /// `EU·ES` means "the EU obligation, operated by Spanish law", so a requirement carrying
    /// only `EU·ES` also binds an EU entity. Reading the declared tags literally would make
    /// those obligations invisible outside Spain — the same loss as an EU-only model, arrived
    /// at from the other direction.
    pub fn legal_tags(&self) -> Vec<JurisdictionTag> {
        let mut out = self.0.clone();
        let mut changed = true;
        while changed {
            changed = false;
            for tag in out.clone() {
                for implied in tag.implies() {
                    if out.insert(*implied) {
                        changed = true;
                    }
                }
            }
        }
        out.into_iter().filter(|t| t.is_jurisdictional()).collect()
    }

    pub fn validate(&self) -> Result<(), JurisdictionError> {
        if self.0.is_empty() {
            return Err(JurisdictionError::EmptyBasis);
        }
        for tag in &self.0 {
            for implied in tag.implies() {
                if !self.0.contains(implied) {
                    return Err(JurisdictionError::MissingImplied { carrying: *tag, implied: *implied });
                }
            }
        }
        if self.legal_tags().is_empty() {
            return Err(JurisdictionError::NoJurisdictionalTag);
        }
        Ok(())
    }

    pub fn national_instrument_modelled(&self) -> bool {
        self.contains(JurisdictionTag::Us) || self.contains(JurisdictionTag::Es)
    }

    /// The canonical label: tags in vocabulary order, joined the way the registries write them.
    pub fn label(&self) -> String {
        let order = [JurisdictionTag::Intl, JurisdictionTag::Us, JurisdictionTag::Eu, JurisdictionTag::EuEs, JurisdictionTag::Es];
        let mut parts: Vec<&str> = Vec::new();
        for tag in order {
            if self.0.contains(&tag) {
                parts.push(tag.symbol());
            }
        }
        parts.join("·")
    }
}

impl fmt::Display for Jurisdiction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.label())
    }
}

/// What a requirement binds, and how it meets a basis.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolution {
    /// Every regime the requirement names is in the basis.
    Applies,
    /// The requirement exists under several regimes and only some bind here.
    AppliesPartially { binds: Vec<JurisdictionTag>, does_not_bind: Vec<JurisdictionTag> },
    /// Standard-only: binds through adoption, no jurisdiction involved.
    AppliesByAdoption,
    /// The EU rule binds and its operative text is national, which this basis does not model.
    NationalInstrumentUnmodelled { instrument: Vec<JurisdictionTag> },
    /// Tagged `EU` alone: no national instrument, no adopted standard. The register's own
    /// finding; reported, never rounded to "applies".
    EuWithoutNationalInstrument,
    NotApplicable,
}

impl Resolution {
    /// Whether the organisation owes this document at all — the question a checklist asks.
    pub fn is_applicable(&self) -> bool {
        matches!(
            self,
            Resolution::Applies
                | Resolution::AppliesPartially { .. }
                | Resolution::AppliesByAdoption
                | Resolution::NationalInstrumentUnmodelled { .. }
                // It binds — the outcome is "we owe it and cannot name the instrument", which is
                // a gap in the register, not an exemption for the entity.
                | Resolution::EuWithoutNationalInstrument
        )
    }

    /// Whether the platform can name the instrument that operates it. The difference between
    /// "we owe this" and "we know which law says so" is where an EU-only model loses rows.
    pub fn is_resolved(&self) -> bool {
        matches!(self, Resolution::Applies | Resolution::AppliesByAdoption)
    }
}

/// What kind of thing a register row is. The distinction decides whether an `EU`-only tag is a
/// gap in the register or a complete annotation (see `regulators/vocabulary.json`, `euAlone`), and
/// whether a basis may refuse the document at all (`gate`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequirementKind {
    /// An audit obligation: engagement, evidence, report or filing.
    AuditDocument,
    /// A filing that exists only because a jurisdiction requires it (SEC forms, ROAC/ICAC).
    AuditFiling,
    /// A statutory accounting document, including the Spain-only ones.
    AccountingDocument,
    /// A family of accounting documents, annotated as a group.
    AccountingFamily,
    /// One accounting registry row: a source document, journal or register.
    AccountingRow,
    /// A tax form. Exists only because a jurisdiction requires it.
    TaxForm,
}

impl RequirementKind {
    /// The kinds for which an `EU`-alone tag means the register lost the national instrument.
    /// Mirrors `vocabulary.euAlone.gapForKinds`, asserted against the file in the tests.
    pub fn eu_alone_is_gap(&self) -> bool {
        !matches!(self, RequirementKind::AccountingRow)
    }

    /// The kinds a basis may refuse a document on: statutory filings only. A commercial document
    /// with a jurisdiction-specific content rule (an EU invoice in the US) is ordinary commerce.
    pub fn may_be_refused_on_jurisdiction(&self) -> bool {
        matches!(self, RequirementKind::TaxForm | RequirementKind::AuditFiling)
    }
}

/// A requirement from the register, reduced to what resolution needs.
#[derive(Debug, Clone)]
pub struct Requirement {
    pub id: String,
    pub tags: Jurisdiction,
    pub kind: RequirementKind,
}

impl Requirement {
    /// An audit obligation, which is the default a caller normally means.
    pub fn new(id: &str, tags: &[JurisdictionTag]) -> Self {
        Requirement::of_kind(id, tags, RequirementKind::AuditDocument)
    }

    pub fn of_kind(id: &str, tags: &[JurisdictionTag], kind: RequirementKind) -> Self {
        Requirement { id: id.to_string(), tags: Jurisdiction::new(tags), kind }
    }

    pub fn resolve(&self, basis: &Jurisdiction) -> Resolution {
        let tags: Vec<JurisdictionTag> = self.tags.tags().copied().collect();
        let legal: Vec<JurisdictionTag> = self.tags.legal_tags();

        if self.kind.eu_alone_is_gap() && tags.len() == 1 && tags[0] == JurisdictionTag::Eu {
            return Resolution::EuWithoutNationalInstrument;
        }
        if legal.is_empty() {
            return Resolution::AppliesByAdoption;
        }

        let binds: Vec<JurisdictionTag> = legal.iter().copied().filter(|t| basis.contains(*t)).collect();
        if binds.is_empty() {
            return if tags.contains(&JurisdictionTag::Intl) {
                Resolution::AppliesByAdoption
            } else {
                Resolution::NotApplicable
            };
        }

        // The instrument is named the way the register names it (`EU·ES`, `ES`), not as the
        // expanded set: the answer to "which law operates this?" is the tag that was written.
        let national: Vec<JurisdictionTag> = tags
            .iter()
            .copied()
            .filter(|t| matches!(t, JurisdictionTag::EuEs | JurisdictionTag::Es))
            .collect();
        if !national.is_empty() && basis.contains(JurisdictionTag::Eu) && !basis.national_instrument_modelled() {
            return Resolution::NationalInstrumentUnmodelled { instrument: national };
        }

        if legal.iter().all(|t| basis.contains(*t)) {
            return Resolution::Applies;
        }
        Resolution::AppliesPartially {
            binds,
            does_not_bind: legal.iter().copied().filter(|t| !basis.contains(*t)).collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The vocabulary file is the single source of the tag set. A test, not a review, keeps the
    /// two implementations agreeing about what `EU·ES` means.
    fn vocabulary() -> serde_json::Value {
        let raw = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../regulators/vocabulary.json"));
        serde_json::from_str(raw).expect("regulators/vocabulary.json is not valid JSON")
    }

    #[test]
    fn the_tag_set_matches_the_vocabulary_file() {
        let vocabulary = vocabulary();
        let declared: BTreeSet<String> = vocabulary["tags"].as_object().unwrap().keys().cloned().collect();
        let ours: BTreeSet<String> = JurisdictionTag::ALL.iter().map(|t| t.symbol().to_string()).collect();
        assert_eq!(declared, ours, "the Rust tag set and regulators/vocabulary.json have drifted");
    }

    #[test]
    fn the_bases_match_the_vocabulary_file() {
        let vocabulary = vocabulary();
        for basis in Basis::ALL {
            let declared = &vocabulary["bases"][basis.code()];
            assert!(!declared.is_null(), "{} is missing from the vocabulary", basis.code());
            let declared_tags: BTreeSet<String> = declared["tags"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect();
            let ours: BTreeSet<String> = basis.jurisdiction().tags().map(|t| t.symbol().to_string()).collect();
            assert_eq!(declared_tags, ours, "basis {} differs from the vocabulary", basis.code());
            assert_eq!(
                declared["nationalInstrumentModelled"].as_bool().unwrap(),
                basis.national_instrument_modelled(),
                "basis {} disagrees about whether the national instrument is modelled",
                basis.code()
            );
        }
    }

    #[test]
    fn the_implications_match_the_vocabulary_file() {
        let vocabulary = vocabulary();
        for tag in JurisdictionTag::ALL {
            let declared: BTreeSet<String> = vocabulary["tags"][tag.symbol()]["implies"]
                .as_array()
                .map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect())
                .unwrap_or_default();
            let ours: BTreeSet<String> = tag.implies().iter().map(|t| t.symbol().to_string()).collect();
            assert_eq!(declared, ours, "implications for {tag} differ from the vocabulary");
        }
    }

    #[test]
    fn a_transposition_tag_without_its_two_halves_is_refused() {
        let err = Jurisdiction::parse(&["EU·ES"]).unwrap_err();
        assert!(matches!(err, JurisdictionError::MissingImplied { .. }), "{err}");
        assert!(Jurisdiction::parse(&["EU·ES", "EU", "ES"]).is_ok());
    }

    #[test]
    fn standards_alone_are_not_a_basis() {
        assert!(matches!(
            Jurisdiction::parse(&["INTL"]).unwrap_err(),
            JurisdictionError::NoJurisdictionalTag
        ));
    }

    #[test]
    fn an_unknown_tag_is_refused_rather_than_ignored() {
        assert!(matches!(
            Jurisdiction::parse(&["US", "FR"]).unwrap_err(),
            JurisdictionError::UnknownTag(_)
        ));
    }

    #[test]
    fn spain_works_on_three_layers_at_once() {
        let spain = Basis::Es.jurisdiction();
        assert!(spain.contains(JurisdictionTag::Eu));
        assert!(spain.contains(JurisdictionTag::EuEs), "the transposition layer");
        assert!(spain.contains(JurisdictionTag::Es), "the Spain-only layer");
        assert!(spain.national_instrument_modelled());
        // Canonical order is INTL·US·EU·EU·ES·ES — the same order the registries use, so a
        // label can be compared as a string in a log without two spellings of one basis.
        assert_eq!(spain.label(), "INTL·EU·EU·ES·ES");
    }

    #[test]
    fn a_spanish_only_requirement_does_not_apply_in_the_united_states() {
        let da11 = Requirement::new("AUD-REP-17", &[JurisdictionTag::Es]);
        assert_eq!(da11.resolve(&Basis::Us.jurisdiction()), Resolution::NotApplicable);
        assert_eq!(da11.resolve(&Basis::Es.jurisdiction()), Resolution::Applies);
    }

    #[test]
    fn an_eu_obligation_under_an_unmodelled_member_state_is_reported_not_dropped() {
        // This is the whole point: an EU-only model must not answer "not applicable".
        let transparency = Requirement::new("AUD-REG-EU-02", &[JurisdictionTag::Eu, JurisdictionTag::EuEs]);
        match transparency.resolve(&Basis::Eu.jurisdiction()) {
            Resolution::NationalInstrumentUnmodelled { instrument } => {
                assert_eq!(instrument, vec![JurisdictionTag::EuEs]);
            }
            other => panic!("expected NationalInstrumentUnmodelled, got {other:?}"),
        }
        assert!(transparency.resolve(&Basis::Eu.jurisdiction()).is_applicable());
        assert!(!transparency.resolve(&Basis::Eu.jurisdiction()).is_resolved());
        assert_eq!(transparency.resolve(&Basis::Es.jurisdiction()), Resolution::Applies);
    }

    #[test]
    fn the_kind_rules_match_the_vocabulary_file() {
        let vocabulary = vocabulary();
        let gap_kinds: BTreeSet<String> = vocabulary["euAlone"]["gapForKinds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        let enforce_kinds: BTreeSet<String> = vocabulary["gate"]["enforceKinds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        let kinds = [
            ("audit_document", RequirementKind::AuditDocument),
            ("audit_filing", RequirementKind::AuditFiling),
            ("accounting_document", RequirementKind::AccountingDocument),
            ("accounting_family", RequirementKind::AccountingFamily),
            ("accounting_row", RequirementKind::AccountingRow),
            ("tax_form", RequirementKind::TaxForm),
        ];
        for (name, kind) in kinds {
            assert_eq!(
                kind.eu_alone_is_gap(),
                gap_kinds.contains(name),
                "euAlone.gapForKinds disagrees for {name}"
            );
            assert_eq!(
                kind.may_be_refused_on_jurisdiction(),
                enforce_kinds.contains(name),
                "gate.enforceKinds disagrees for {name}"
            );
        }
    }

    #[test]
    fn an_accounting_row_tagged_eu_alone_is_a_complete_annotation() {
        // "The invoice's required fields are EU law" is a true statement on its own; the national
        // form is a separate row. Only obligations have to be mediated.
        let invoice = Requirement::of_kind("SD-22", &[JurisdictionTag::Eu], RequirementKind::AccountingRow);
        assert_eq!(invoice.resolve(&Basis::Es.jurisdiction()), Resolution::Applies);
        assert_eq!(invoice.resolve(&Basis::Us.jurisdiction()), Resolution::NotApplicable);
    }

    #[test]
    fn a_row_tagged_eu_alone_is_reported_as_the_gap_it_is() {
        let unmediated = Requirement::new("HYPOTHETICAL", &[JurisdictionTag::Eu]);
        assert_eq!(unmediated.resolve(&Basis::Es.jurisdiction()), Resolution::EuWithoutNationalInstrument);
        // It still binds — the outcome is "we owe it and cannot name the instrument", not "no".
        assert!(unmediated.resolve(&Basis::Es.jurisdiction()).is_applicable());
    }

    #[test]
    fn a_standard_carried_row_applies_where_the_standard_is_adopted() {
        let ifrs = Requirement::new("ACC-FAMILY-IFRS", &[JurisdictionTag::Eu, JurisdictionTag::Intl]);
        // Under the US the EU half does not bind, but IFRS as an international framework does.
        assert_eq!(ifrs.resolve(&Basis::Us.jurisdiction()), Resolution::AppliesByAdoption);
        assert_eq!(ifrs.resolve(&Basis::Es.jurisdiction()), Resolution::Applies);
    }

    #[test]
    fn a_multi_regime_row_says_which_half_binds() {
        let engagement = Requirement::new("AUD-ENG-01", &[JurisdictionTag::Intl, JurisdictionTag::Us, JurisdictionTag::Eu]);
        match engagement.resolve(&Basis::Es.jurisdiction()) {
            Resolution::AppliesPartially { binds, does_not_bind } => {
                assert_eq!(binds, vec![JurisdictionTag::Eu]);
                assert_eq!(does_not_bind, vec![JurisdictionTag::Us]);
            }
            other => panic!("expected AppliesPartially, got {other:?}"),
        }
    }
}
