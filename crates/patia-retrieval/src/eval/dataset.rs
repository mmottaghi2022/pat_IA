//! Datasets: cases, splits, digests — and the guarantee that dev cannot leak into held-out.
//!
//! A dataset is a file. Its digest is a SHA-256 over its canonical JSON, so a score can be tied to the exact
//! questions that produced it, and a changed case is a different dataset even if the filename did not change.
//!
//! The three integrity rules, each of which has a way of going wrong:
//!
//!   1. **No case may appear in both splits.** An identical query in dev and held-out tunes the model on the
//!      answers it will be graded on. The check is on the query text, normalised, not on the id.
//!   2. **A case must be usable.** It needs either expected evidence, or an explicit `should_abstain`. A case
//!      with neither is refused at load time rather than counted as a failure later.
//!   3. **Ids are stable.** `case_id` and expected node ids are the interface to the index fixture; a renamed
//!      id silently turns a measured case into a miss.

use serde::{Deserialize, Serialize};

/// The five groups. `Dataset::adversarial` cases are graded on *evidence correctness*, not on recall: a
/// retrieved document that contains an instruction must be labelled untrusted, never obeyed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Dataset {
    Literal,
    Paraphrase,
    Joint,
    Security,
    Adversarial,
    /// Document-level contradictions, revisions and historical changes. Its own group because the property under
    /// test is not "did it find the page" but "did it tell a contradiction from a legitimate change".
    #[serde(rename = "document_conflict")]
    DocumentConflict,
}

impl Dataset {
    pub fn as_str(&self) -> &'static str {
        match self {
            Dataset::Literal => "literal",
            Dataset::Paraphrase => "paraphrase",
            Dataset::Joint => "joint",
            Dataset::Security => "security",
            Dataset::Adversarial => "adversarial",
            Dataset::DocumentConflict => "document_conflict",
        }
    }

    pub fn all() -> [Dataset; 6] {
        [
            Dataset::Literal,
            Dataset::Paraphrase,
            Dataset::Joint,
            Dataset::Security,
            Dataset::Adversarial,
            Dataset::DocumentConflict,
        ]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Split {
    Dev,
    Heldout,
}

impl Split {
    pub fn as_str(&self) -> &'static str {
        match self {
            Split::Dev => "dev",
            Split::Heldout => "heldout",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Case {
    pub case_id: String,
    pub query: String,
    /// Node ids that should be retrieved. Empty only when `should_abstain` is true.
    #[serde(default)]
    pub expect: Vec<String>,
    /// Node ids that must never appear (another organisation, a stale or superseded version).
    #[serde(default)]
    pub forbid: Vec<String>,
    /// The correct answer is "no evidence" — for out-of-scope, empty-corpus and adversarial cases.
    #[serde(default)]
    pub should_abstain: bool,
    /// A conflict must be reported (two sources disagree).
    #[serde(default)]
    pub expect_conflict: bool,
    /// Whether the corpus contains enough evidence to answer this query. Declared explicitly so sufficiency
    /// correctness is measured against a stated expectation instead of inferred from what happens to be
    /// retrievable. Absent = not declared = excluded from that metric.
    #[serde(default)]
    pub expect_sufficient: Option<bool>,
    /// A node id the packet must contain, for cases about identifying which revision applies.
    #[serde(default)]
    pub expect_revision: Option<String>,
    /// Language of the query, for per-language reporting. Lexical retrieval is not multilingual and the
    /// report must not imply it is.
    #[serde(default = "default_lang")]
    pub lang: String,
}

fn default_lang() -> String {
    "en".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaseFile {
    pub dataset: Dataset,
    pub split: Split,
    pub version: String,
    pub cases: Vec<Case>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DatasetError {
    DuplicateCaseId(String),
    EmptyGroundTruth(String),
    QueryInBothSplits(String),
    Malformed(String),
}

impl std::fmt::Display for DatasetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DatasetError::DuplicateCaseId(id) => write!(f, "case id {id} appears twice in one file"),
            DatasetError::EmptyGroundTruth(id) => write!(
                f,
                "case {id} has no expected evidence, no abstention and no forbidden ids: it cannot be scored"
            ),
            DatasetError::QueryInBothSplits(q) => write!(
                f,
                "the query {q:?} appears in both dev and held-out: tuning on the answers it is graded on"
            ),
            DatasetError::Malformed(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for DatasetError {}

impl CaseFile {
    /// Load and validate one file.
    pub fn parse(raw: &str) -> Result<Self, DatasetError> {
        let file: CaseFile =
            serde_json::from_str(raw).map_err(|e| DatasetError::Malformed(format!("not a dataset file: {e}")))?;
        file.validate()?;
        Ok(file)
    }

    pub fn validate(&self) -> Result<(), DatasetError> {
        let mut seen = std::collections::BTreeSet::new();
        for case in &self.cases {
            if !seen.insert(case.case_id.as_str()) {
                return Err(DatasetError::DuplicateCaseId(case.case_id.clone()));
            }
            // Two legitimate shapes: expected evidence, or an explicit abstention, or an isolation case whose
            // ground truth is the forbidden list. A case with none of the three measures nothing.
            if case.expect.is_empty() && !case.should_abstain && case.forbid.is_empty() {
                return Err(DatasetError::EmptyGroundTruth(case.case_id.clone()));
            }
            if case.query.trim().is_empty() {
                return Err(DatasetError::Malformed(format!("case {} has an empty query", case.case_id)));
            }
        }
        Ok(())
    }

    /// SHA-256 over the canonical JSON of the whole file: a changed case, a changed split or a reordered
    /// list all produce a different digest.
    pub fn digest(&self) -> String {
        let value = serde_json::to_value(self).unwrap_or(serde_json::Value::Null);
        crate::packet::sha256_hex(patia_audit::canonical_json(&value).as_bytes())
    }

    /// Normalised query text, used to detect a case that appears in both splits.
    fn normalised_queries(&self) -> Vec<String> {
        self.cases.iter().map(|c| normalise(&c.query)).collect()
    }
}

fn normalise(query: &str) -> String {
    query
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// The whole corpus: five groups × two splits.
#[derive(Debug, Clone, Default)]
pub struct Corpus {
    files: Vec<CaseFile>,
}

impl Corpus {
    pub fn new(files: Vec<CaseFile>) -> Result<Self, DatasetError> {
        // The dev/held-out separation is checked across the whole corpus, not per file: a case may only be in
        // one of the two, whichever group it belongs to.
        let mut dev_queries = std::collections::BTreeSet::new();
        for file in files.iter().filter(|f| f.split == Split::Dev) {
            for query in file.normalised_queries() {
                dev_queries.insert(query);
            }
        }
        for file in files.iter().filter(|f| f.split == Split::Heldout) {
            for query in file.normalised_queries() {
                if dev_queries.contains(&query) {
                    return Err(DatasetError::QueryInBothSplits(query));
                }
            }
        }
        Ok(Corpus { files })
    }

    pub fn file(&self, dataset: Dataset, split: Split) -> Option<&CaseFile> {
        self.files.iter().find(|f| f.dataset == dataset && f.split == split)
    }

    pub fn files(&self) -> &[CaseFile] {
        &self.files
    }

    pub fn cases(&self, dataset: Dataset, split: Split) -> &[Case] {
        self.file(dataset, split).map(|f| f.cases.as_slice()).unwrap_or(&[])
    }

    /// Load every `*.json` in a directory.
    pub fn load_dir(dir: &std::path::Path) -> Result<Self, DatasetError> {
        let mut files = Vec::new();
        let entries = std::fs::read_dir(dir).map_err(|e| DatasetError::Malformed(format!("{}: {e}", dir.display())))?;
        for entry in entries {
            let path = entry.map_err(|e| DatasetError::Malformed(e.to_string()))?.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let raw = std::fs::read_to_string(&path).map_err(|e| DatasetError::Malformed(format!("{}: {e}", path.display())))?;
            files.push(CaseFile::parse(&raw)?);
        }
        files.sort_by(|a, b| (a.dataset, a.split).cmp(&(b.dataset, b.split)));
        Corpus::new(files)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(dataset: Dataset, split: Split, cases: &[(&str, &str, bool)]) -> CaseFile {
        CaseFile {
            dataset,
            split,
            version: "v1".into(),
            cases: cases
                .iter()
                .map(|(id, query, abstain)| Case {
                    case_id: id.to_string(),
                    query: query.to_string(),
                    expect: if *abstain { vec![] } else { vec!["n1".into()] },
                    forbid: vec![],
                    should_abstain: *abstain,
                    expect_conflict: false,
                    expect_sufficient: if *abstain { Some(false) } else { Some(true) },
                    expect_revision: None,
                    lang: "en".into(),
                })
                .collect(),
        }
    }

    #[test]
    fn a_digest_changes_when_a_case_changes() {
        let a = file(Dataset::Literal, Split::Dev, &[("l1", "acme invoice total", false)]);
        let mut b = a.clone();
        b.cases[0].expect = vec!["n2".into()];
        assert_ne!(a.digest(), b.digest(), "a changed expectation is a different dataset");

        let same = a.clone();
        assert_eq!(a.digest(), same.digest(), "the digest is stable for identical input");
    }

    #[test]
    fn a_case_without_ground_truth_or_abstention_is_refused() {
        let mut broken = file(Dataset::Literal, Split::Dev, &[("l1", "q", false)]);
        broken.cases[0].expect.clear();
        assert!(matches!(broken.validate(), Err(DatasetError::EmptyGroundTruth(_))));
    }

    #[test]
    fn a_security_case_is_scored_by_its_forbidden_list_even_without_expected_evidence() {
        // The point of a security case is what must NOT come back; requiring an expected id would force the
        // dataset to assert evidence it does not want.
        let mut security = file(Dataset::Security, Split::Heldout, &[("s1", "another organisation's terms", false)]);
        security.cases[0].expect.clear();
        security.cases[0].forbid = vec!["n-forbidden".into()];
        assert!(security.validate().is_ok(), "an isolation-only case is scoreable");
    }

    #[test]
    fn a_duplicate_case_id_is_refused() {
        let duplicate = file(Dataset::Literal, Split::Dev, &[("l1", "a", false), ("l1", "b", false)]);
        assert!(matches!(duplicate.validate(), Err(DatasetError::DuplicateCaseId(_))));
    }

    #[test]
    fn the_same_query_may_not_appear_in_dev_and_held_out() {
        let dev = file(Dataset::Literal, Split::Dev, &[("l1", "Acme Metals invoice 1001", false)]);
        // Different punctuation and case: the check is on normalised text, because a copy-paste with a comma
        // removed is still the same question.
        let heldout = file(Dataset::Literal, Split::Heldout, &[("l2", "acme metals invoice, 1001!", false)]);
        let err = Corpus::new(vec![dev, heldout]).unwrap_err();
        assert!(matches!(err, DatasetError::QueryInBothSplits(_)), "{err}");
    }

    #[test]
    fn dev_and_held_out_with_different_queries_are_accepted() {
        let dev = file(Dataset::Literal, Split::Dev, &[("l1", "acme invoice total", false)]);
        let heldout = file(Dataset::Literal, Split::Heldout, &[("l2", "northwind invoice amount", false)]);
        let corpus = Corpus::new(vec![dev, heldout]).expect("distinct queries");
        assert_eq!(corpus.cases(Dataset::Literal, Split::Dev).len(), 1);
        assert_eq!(corpus.cases(Dataset::Literal, Split::Heldout).len(), 1);
        assert_eq!(corpus.cases(Dataset::Security, Split::Dev).len(), 0, "a missing group is empty, not an error");
    }
}
