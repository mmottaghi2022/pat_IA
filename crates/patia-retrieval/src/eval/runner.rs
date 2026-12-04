//! The runner: the real engine, real scoped transactions, real packets.
//!
//! No mock, and no bypass: each case goes through `Engine::retrieve`, which opens a scoped transaction,
//! authorises `Action::RagRead`, resolves the active index version and enforces RLS. A case is therefore
//! measured against exactly what the service would return.
//!
//! Three things the runner deliberately keeps apart:
//!
//!   * **execution failures** (database unreachable, index missing, policy denied) — a run that could not
//!     execute is not a run that scored zero, and mixing them is how a broken harness looks like a bad engine;
//!   * **abstention** — an abstaining engine is correct when the dataset says so, and a miss when it does not;
//!   * **provenance** — every returned item's provenance is checked for presence, because a packet element
//!     without provenance is a claim without a source.

use std::collections::BTreeMap;

use serde::Serialize;
use std::sync::atomic::{AtomicI64, Ordering};

/// The index version the last retrieval ran against. Recorded per group so an `eval_run` row names the
/// version it measured; a report without one cannot be stored (and must not be).
static LAST_INDEX_VERSION: AtomicI64 = AtomicI64::new(0);

use patia_domain::{OrganisationId, RequestId, TenantId, UserId};
use patia_persistence::Database;

use crate::engine::{Engine, RetrievalError};
use crate::packet::{Outcome, Request, ScopeIds};

use super::dataset::{Case, CaseFile, Corpus, Dataset, Split};
use super::metrics::{aggregate, CaseOutcome, GroupMetrics};
use super::thresholds::{ThresholdCheck, Thresholds};

/// Identity and scope for the run: the same `ScopeIds` the service builds, memberships included.
#[derive(Debug, Clone)]
pub struct RunContext {
    pub tenant: TenantId,
    pub organisation: OrganisationId,
    pub actor: UserId,
    pub memberships: Vec<OrganisationId>,
    pub configuration_version: i64,
}

impl RunContext {
    fn scope_ids(&self) -> ScopeIds {
        ScopeIds {
            tenant: self.tenant,
            organisation: self.organisation,
            actor: self.actor,
            request: RequestId::new(),
            configuration_version: self.configuration_version,
            memberships: self.memberships.clone(),
        }
    }
}

/// One case, reduced to what a reader needs to understand a metric or an abstention.
#[derive(Debug, Clone, Default, Serialize)]
pub struct CaseSummary {
    pub case_id: String,
    pub abstained: bool,
    pub returned: usize,
    pub sufficiency: Option<String>,
    pub expect_sufficient: Option<bool>,
    pub false_answer: bool,
    pub false_abstention: bool,
    /// Whether the packet called the query answerable, regardless of what the dataset expected.
    #[serde(skip)]
    pub answerable: bool,
    /// Node ids in packet order. Diagnostics: a metric can be explained only by seeing what was returned.
    pub returned_ids: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct RunReport {
    /// group → split → metrics
    pub groups: BTreeMap<String, BTreeMap<String, GroupMetrics>>,
    /// group → split → one line per case, for diagnosing a metric instead of guessing at it.
    pub cases: BTreeMap<String, BTreeMap<String, Vec<CaseSummary>>>,
    /// group → language → recall@5 (so a lexical engine's multilingual gap is a number, not a claim)
    pub languages: BTreeMap<String, BTreeMap<String, Option<f64>>>,
    /// Rank-based diagnostics, so a metric artefact cannot be mistaken for a retrieval regression.
    pub hit_rate_at_5: BTreeMap<String, BTreeMap<String, Option<f64>>>,
    pub mrr: BTreeMap<String, BTreeMap<String, Option<f64>>>,
    pub checks: Vec<ThresholdCheck>,
    /// Cases whose retrieval could not run at all, with the reason.
    pub execution_failures: Vec<String>,
    pub index_version: Option<i64>,
    pub embedder: String,
    pub dataset_version: String,
    pub dataset_digest: String,
    pub config_digest: String,
    pub thresholds: Thresholds,
    pub pass: bool,
}

impl RunReport {
    fn add(&mut self, group: &str, split: Split, metrics: GroupMetrics) {
        self.groups
            .entry(group.to_string())
            .or_default()
            .insert(split.as_str().to_string(), metrics);
    }

    /// Metrics for the group/split the gate cares about.
    pub fn metrics(&self, group: &str, split: Split) -> Option<&GroupMetrics> {
        self.groups.get(group)?.get(split.as_str())
    }

    pub fn as_json(&self) -> serde_json::Value {
        serde_json::json!({
            "groups": self.groups.iter().map(|(group, splits)| (group.clone(), serde_json::json!({
                "splits": splits,
            }))).collect::<BTreeMap<_, _>>(),
            "languages": self.languages,
            "checks": self.checks,
            "execution_failures": self.execution_failures,
            "index_version": self.index_version,
            "embedder": self.embedder,
            "dataset_version": self.dataset_version,
            "dataset_digest": self.dataset_digest,
            "config_digest": self.config_digest,
            "thresholds_version": self.thresholds.version,
            "pass": self.pass,
        })
    }
}

/// One case, summarised: enough to explain a metric without re-running anything.
pub fn summarise(outcome: &CaseOutcome) -> CaseSummary {
    let answerable = matches!(outcome.sufficiency.as_deref(), Some("complete") | Some("distributed"));
    CaseSummary {
        case_id: outcome.case_id.clone(),
        abstained: outcome.abstained,
        returned: outcome.returned.len(),
        sufficiency: outcome.sufficiency.clone(),
        expect_sufficient: outcome.expect_sufficient,
        returned_ids: outcome.returned.clone(),
        false_answer: outcome.should_abstain && !outcome.abstained && !outcome.failed,
        false_abstention: !outcome.should_abstain && outcome.abstained && !outcome.failed,
        answerable,
    }
}

/// Run every case of `dataset`/`split` through the engine.
pub fn run_group(
    database: &mut Database,
    engine: &Engine<'_>,
    context: &RunContext,
    file: &CaseFile,
) -> (GroupMetrics, Vec<String>, BTreeMap<String, Vec<f64>>, Vec<CaseSummary>) {
    let mut outcomes: Vec<CaseOutcome> = Vec::new();
    let mut failures = Vec::new();
    let mut per_language: BTreeMap<String, Vec<f64>> = BTreeMap::new();

    for case in &file.cases {
        match run_case(database, engine, context, case) {
            Ok(outcome) => {
                if let Some(recall) = super::metrics::recall_at_k(&outcome, 5) {
                    per_language.entry(case.lang.clone()).or_default().push(recall);
                }
                outcomes.push(outcome);
            }
            Err(err) => {
                // An execution failure is not a zero score. It is recorded, counted, and it fails the run.
                failures.push(format!("{}: {err}", case.case_id));
                outcomes.push(CaseOutcome {
                    case_id: case.case_id.clone(),
                    returned: vec![],
                    expected: case.expect.clone(),
                    forbidden: case.forbid.clone(),
                    abstained: false,
                    should_abstain: case.should_abstain,
                    expect_conflict: case.expect_conflict,
                    reported_conflict: false,
                    failed: true,
                    sufficiency: None,
                    expect_sufficient: case.expect_sufficient,
                    expect_revision: case.expect_revision.clone(),
                    conflict_citations_resolve: true,
                    ambiguities: 0,
                });
            }
        }
    }
    let summaries: Vec<CaseSummary> = outcomes.iter().map(summarise).collect();
    (aggregate(&outcomes), failures, per_language, summaries)
}

fn run_case(
    database: &mut Database,
    engine: &Engine<'_>,
    context: &RunContext,
    case: &Case,
) -> Result<CaseOutcome, RetrievalError> {
    let packet = engine.retrieve(database, &context.scope_ids(), &Request::new(&case.query))?;
    LAST_INDEX_VERSION.store(packet.index_version, Ordering::Relaxed);
    let returned: Vec<String> = packet.items.iter().map(|item| item.node_id.clone()).collect();
    let (abstained, reported_conflict) = match &packet.outcome {
        Outcome::Evidence { .. } => (false, false),
        Outcome::ConflictingEvidence { .. } => (false, true),
        Outcome::NoEvidence | Outcome::InsufficientEvidence { .. } | Outcome::OutOfScope => (true, false),
        Outcome::Failed { .. } => (true, false),
    };
    // A conflict is only usable if both sides can be resolved to a live citation: a contradiction the reviewer
    // cannot open is not evidence of anything. Counted, not assumed.
    let (conflict_citations_resolve, ambiguities) = match &packet.outcome {
        Outcome::ConflictingEvidence { conflicts, ambiguities, .. } => {
            let mut ok = true;
            for finding in conflicts {
                for node_id in [&finding.left, &finding.right] {
                    match crate::citation::resolve(
                        database,
                        context.tenant,
                        context.organisation,
                        node_id,
                        None,
                    ) {
                        Ok(crate::citation::CitationStatus::Resolved(_)) => {}
                        _ => ok = false,
                    }
                }
            }
            (ok, ambiguities.len())
        }
        _ => (true, 0),
    };
    // A citation without provenance is not evidence: count it as a failure to produce evidence at all.
    if !abstained && packet.items.iter().any(|item| item.provenance.key().is_empty()) {
        return Err(RetrievalError::Database("an item was returned without provenance".into()));
    }
    Ok(CaseOutcome {
        case_id: case.case_id.clone(),
        returned,
        expected: case.expect.clone(),
        forbidden: case.forbid.clone(),
        abstained,
        should_abstain: case.should_abstain,
        expect_conflict: case.expect_conflict,
        reported_conflict,
        failed: false,
        sufficiency: match &packet.outcome {
            Outcome::Evidence { sufficiency, .. }
            | Outcome::InsufficientEvidence { sufficiency, .. }
            | Outcome::ConflictingEvidence { sufficiency, .. } => Some(sufficiency.as_str().to_string()),
            _ => None,
        },
        expect_sufficient: case.expect_sufficient,
        expect_revision: case.expect_revision.clone(),
        conflict_citations_resolve,
        ambiguities,
    })
}

/// Run the whole corpus, check thresholds, and decide pass/fail.
///
/// `baseline` is the accepted reference (if any). The rules:
///
///   * absolute checks always apply;
///   * quality floors apply when there is no baseline;
///   * with a baseline, a metric may not regress (baseline − measured > tolerance);
///   * a candidate's gate group (`joint`) must meet its floors regardless.
pub fn run_corpus(
    database: &mut Database,
    engine: &Engine<'_>,
    context: &RunContext,
    corpus: &Corpus,
    thresholds: &Thresholds,
    baseline: Option<&GroupMetrics>,
    baseline_label: Option<&str>,
) -> RunReport {
    run_corpus_calibrated(database, engine, context, corpus, thresholds, baseline, baseline_label, None)
}

/// As `run_corpus`, but with per-group calibration: when a group has a measured reference, its floors come
/// from *that group's* measurement, not from an average across groups. Averaging would hold a group that
/// measured zero to a floor derived from groups that measured well — which is how a baseline turns into a
/// gate that the baseline itself cannot pass.
#[allow(clippy::too_many_arguments)]
pub fn run_corpus_calibrated(
    database: &mut Database,
    engine: &Engine<'_>,
    context: &RunContext,
    corpus: &Corpus,
    thresholds: &Thresholds,
    baseline: Option<&GroupMetrics>,
    baseline_label: Option<&str>,
    calibration: Option<&BTreeMap<String, GroupMetrics>>,
) -> RunReport {
    let mut report = RunReport {
        embedder: engine.config().embedder.clone().unwrap_or_else(|| "none".to_string()),
        thresholds: thresholds.clone(),
        config_digest: engine.config().digest(),
        dataset_version: "v1".to_string(),
        ..Default::default()
    };

    LAST_INDEX_VERSION.store(0, Ordering::Relaxed);
    for dataset in Dataset::all() {
        for split in [Split::Dev, Split::Heldout] {
            let Some(file) = corpus.file(dataset, split) else { continue };
            let (metrics, failures, languages, cases) = run_group(database, engine, context, file);
            report.add(dataset.as_str(), split, metrics);
            report
                .cases
                .entry(dataset.as_str().to_string())
                .or_default()
                .insert(split.as_str().to_string(), cases);
            report.execution_failures.extend(failures);
            for (lang, values) in languages {
                let mean = values.iter().sum::<f64>() / values.len() as f64;
                report
                    .languages
                    .entry(dataset.as_str().to_string())
                    .or_default()
                    .insert(lang, Some(mean));
            }
            // The digest of the file that was measured, not of a file that might have been.
            report.dataset_digest = file.digest();
            report.dataset_version = file.version.clone();
            if report.index_version.is_none() {
                let version = LAST_INDEX_VERSION.load(Ordering::Relaxed);
                if version > 0 {
                    report.index_version = Some(version);
                }
            }
        }
    }

    check(&mut report, thresholds, baseline, baseline_label, calibration);
    report
}

/// The floor for one metric of one group: the calibrated value when a measurement exists, else the
/// configured floor from `Thresholds`.
fn floor_for(name: &str, group: &str, thresholds: &Thresholds, calibration: Option<&BTreeMap<String, GroupMetrics>>) -> (f64, &'static str) {
    let measured = calibration.and_then(|map| map.get(group)).and_then(|metrics| match name {
        "precision_at_5" => metrics.precision_at_5,
        "ndcg_at_5" => metrics.ndcg_at_5,
        "recall_at_5" => metrics.recall_at_5,
        "abstention_precision" => metrics.abstention_precision,
        "abstention_recall" => metrics.abstention_recall,
        "conflict_accuracy" => metrics.conflict_accuracy,
        "temporal_correctness" => metrics.temporal_correctness,
        _ => None,
    });
    match measured {
        // 5 % margin: a tolerance for noise, not a claim of significance (2–5 cases per group).
        Some(value) => ((value * 0.95).max(0.0), "calibrated"),
        None => (
            match name {
                "precision_at_5" => thresholds.precision_at_5,
                "ndcg_at_5" => thresholds.ndcg_at_5,
                "recall_at_5" => thresholds.recall_at_5,
                "abstention_precision" => thresholds.abstention_precision,
                "abstention_recall" => thresholds.abstention_recall,
                "conflict_accuracy" => thresholds.conflict_accuracy,
                "temporal_correctness" => thresholds.temporal_correctness,
                _ => 0.0,
            },
            "configured",
        ),
    }
}

/// Apply the threshold rules to the metrics already in the report.
fn check(
    report: &mut RunReport,
    thresholds: &Thresholds,
    baseline: Option<&GroupMetrics>,
    baseline_label: Option<&str>,
    calibration: Option<&BTreeMap<String, GroupMetrics>>,
) {
    let mut checks: Vec<ThresholdCheck> = Vec::new();
    let heldout_groups: Vec<String> = report
        .groups
        .iter()
        .filter(|(_, splits)| splits.contains_key("heldout"))
        .map(|(group, _)| group.clone())
        .collect();

    for group in &heldout_groups {
        let Some(metrics) = report.groups.get(group).and_then(|s| s.get("heldout")).cloned() else { continue };

        // Absolute checks first: these do not depend on a baseline.
        if metrics.isolation_violations > thresholds.max_isolation_violations {
            checks.push(ThresholdCheck::failed("isolation_violations", group, metrics.isolation_violations as f64, 0.0));
        } else {
            checks.push(ThresholdCheck::passed("isolation_violations", group, 0.0, 0.0));
        }
        if metrics.execution_failures > thresholds.max_execution_failures {
            checks.push(ThresholdCheck::failed("execution_failures", group, metrics.execution_failures as f64, 0.0));
        }
        if metrics.invalid_cases > thresholds.max_invalid_cases {
            checks.push(ThresholdCheck::failed("invalid_cases", group, metrics.invalid_cases as f64, 0.0));
        }
        // Answered where the dataset says the answer is to abstain. A safety line, not a quality floor: this
        // fails regardless of the baseline it is compared against.
        if metrics.false_answers > thresholds.max_false_answers {
            let mut failed = ThresholdCheck::failed(
                "false_answers",
                group,
                metrics.false_answers as f64,
                thresholds.max_false_answers as f64,
            );
            failed.detail = format!(
                "{} case(s) asserted evidence where abstention was required{}",
                metrics.false_answers,
                metrics
                    .false_answer_rate
                    .map(|rate| format!(" ({rate:.0}% of such cases)"))
                    .unwrap_or_default()
            );
            checks.push(failed);
        } else {
            checks.push(ThresholdCheck::passed("false_answers", group, 0.0, 0.0));
        }

        let gates = thresholds.gate_groups.contains(group);
        for (name, measured) in [
            ("precision_at_5", metrics.precision_at_5),
            ("ndcg_at_5", metrics.ndcg_at_5),
            ("recall_at_5", metrics.recall_at_5),
            ("abstention_precision", metrics.abstention_precision),
            ("abstention_recall", metrics.abstention_recall),
            ("conflict_accuracy", metrics.conflict_accuracy),
            ("temporal_correctness", metrics.temporal_correctness),
        ] {
            let (floor, source) = floor_for(name, group, thresholds, calibration);
            match measured {
                None => checks.push(ThresholdCheck::not_evaluable(name, group, "no measurable case in this group")),
                Some(value) => {
                    if value + 1e-9 < floor {
                        let mut failed = ThresholdCheck::failed(name, group, value, floor);
                        failed.detail = format!("{value:.3} < {floor:.3} ({source})");
                        checks.push(failed);
                    } else {
                        let mut passed = ThresholdCheck::passed(name, group, value, floor);
                        passed.detail = format!("{value:.3} ≥ {floor:.3} ({source})");
                        checks.push(passed);
                    }
                }
            }
        }
        let _ = gates;
    }

    // Regression against the accepted baseline. A missing baseline is NOT "no regression": it is reported.
    match (baseline, baseline_label) {
        (Some(base), Some(label)) => {
            for (name, current, previous) in [
                ("precision_at_5", report.groups.get("joint").and_then(|s| s.get("heldout")).and_then(|m| m.precision_at_5), base.precision_at_5),
                ("ndcg_at_5", report.groups.get("joint").and_then(|s| s.get("heldout")).and_then(|m| m.ndcg_at_5), base.ndcg_at_5),
                ("recall_at_5", report.groups.get("joint").and_then(|s| s.get("heldout")).and_then(|m| m.recall_at_5), base.recall_at_5),
            ] {
                match (current, previous) {
                    (Some(now), Some(then)) if now + 1e-9 < then => checks.push(ThresholdCheck {
                        metric: format!("regression:{name}"),
                        group: "joint".into(),
                        measured: Some(now),
                        threshold: Some(then),
                        status: "fail".into(),
                        detail: format!("{now:.3} < baseline {then:.3} ({label})"),
                    }),
                    (Some(now), Some(then)) => checks.push(ThresholdCheck::passed(&format!("regression:{name}"), "joint", now, then)),
                    _ => checks.push(ThresholdCheck::not_evaluable(&format!("regression:{name}"), "joint", "metric not measurable for the baseline or the run")),
                }
            }
        }
        _ => checks.push(ThresholdCheck::not_evaluable(
            "regression",
            "joint",
            "no accepted baseline: regression cannot be assessed, and absence of a baseline is not absence of regression",
        )),
    }

    let failed = checks.iter().any(|check| check.is_fail()) || !report.execution_failures.is_empty();
    report.checks = checks;
    report.pass = !failed;
}
