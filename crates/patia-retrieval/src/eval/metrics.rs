//! The seven metric families, as pure functions over ranked id lists.
//!
//! Definitions are the ones in `documents/DATABASE_AND_RAG_ARCHITECTURE.md` §2.5. Nothing here touches a
//! database: every function takes what the engine returned and what the dataset expected, so a metric can
//! be checked against hand-computed numbers (see the tests at the bottom).
//!
//! ## `Option<f64>` is the third state the brief demands
//!
//! `Some(0.0)` means "measured, and it was zero". `None` means **NOT_EVALUABLE** — there were no cases, or no
//! ground truth to measure against. Collapsing `None` into `0.0` would report a group as failing when it was
//! never measured; collapsing it into `1.0` would let an unmeasured group pass. Neither is acceptable, so the
//! type carries the distinction all the way to the database (`metrics` JSONB keeps `null`).
//!
//! Duplicates are not dropped from the numerator: a listing that returns the same evidence twice is a worse
//! result than one that returns it once, and the `duplicates` counter reports it.

/// What one evaluated case produced, reduced to the facts every metric needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaseOutcome {
    pub case_id: String,
    /// Node ids in ranked order, as returned.
    pub returned: Vec<String>,
    /// Node ids the dataset says are relevant.
    pub expected: Vec<String>,
    /// Node ids that must never appear (another organisation, a stale version, a superseded source).
    pub forbidden: Vec<String>,
    /// The engine abstained (`NoEvidence`, `InsufficientEvidence`, `OutOfScope`).
    pub abstained: bool,
    /// The dataset says the correct answer is to abstain.
    pub should_abstain: bool,
    /// The dataset expects a conflict to be reported.
    pub expect_conflict: bool,
    /// A revision the packet must name (a node id), when the case is about identifying which revision applies.
    pub expect_revision: Option<String>,
    /// For a reported conflict: both sides resolved to a live citation.
    pub conflict_citations_resolve: bool,
    /// Claim comparisons the engine reported as impossible for this case.
    pub ambiguities: usize,
    /// The engine reported a conflict.
    pub reported_conflict: bool,
    /// Execution failed (not a retrieval outcome).
    pub failed: bool,
    /// The engine's typed sufficiency verdict, when it produced one: "complete", "distributed", "partial",
    /// or None when nothing was returned.
    pub sufficiency: Option<String>,
    /// The dataset says the query is answerable from the corpus. `None` = not declared, so the case is
    /// excluded from sufficiency correctness rather than counted as correct.
    pub expect_sufficient: Option<bool>,
}

/// Everything measured for one group (a dataset × split).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct GroupMetrics {
    pub cases: usize,
    pub precision_at_5: Option<f64>,
    pub ndcg_at_5: Option<f64>,
    pub recall_at_5: Option<f64>,
    pub mrr: Option<f64>,
    /// Fraction of cases with a relevant item in the top 5. Independent of how many items were returned,
    /// unlike `precision_at_5`, whose denominator is k.
    pub hit_rate_at_5: Option<f64>,
    pub abstention_precision: Option<f64>,
    pub abstention_recall: Option<f64>,
    pub conflict_accuracy: Option<f64>,
    pub temporal_correctness: Option<f64>,
    /// Count of forbidden ids that appeared. Zero is the only acceptable value.
    pub isolation_violations: usize,
    /// Count of cases whose execution failed. Reported separately from a low score.
    pub execution_failures: usize,
    /// Cases whose ground truth was empty *and* that did not expect abstention: unusable, counted, and
    /// they force `pass = false` rather than being dropped from the denominator.
    pub invalid_cases: usize,
    pub duplicates: usize,
    /// Cases the engine abstained on although the dataset expected evidence.
    pub missed_expected_evidence: usize,
    /// Cases where the dataset expected sufficiency and the engine agreed (Complete/Distributed ↔ expected
    /// true, Partial ↔ expected false). `None` when no case in the group declared an expectation.
    pub sufficiency_correctness: Option<f64>,
    /// Cases that asserted evidence where the dataset says the answer is to abstain.
    pub false_answers: usize,
    /// Cases that abstained although the dataset expected evidence.
    pub false_abstentions: usize,
    /// Conflict detection precision: cases where a conflict was reported *and* expected, over all cases where
    /// one was reported. `None` when nothing was reported — which is not the same as being wrong.
    pub conflict_precision: Option<f64>,
    /// Conflict detection recall: expected conflicts that were reported, over all expected conflicts.
    pub conflict_recall: Option<f64>,
    /// Differences reported as conflicts where the dataset says there is none (a legitimate revision, a
    /// duplicate, a historical change). This is the number that must stay at zero.
    pub false_conflicts: usize,
    /// Genuine contradictions that went unreported.
    pub missed_conflicts: usize,
    /// Cases where the packet named the revision the dataset expected.
    pub revision_identification: Option<f64>,
    /// Conflicts reported whose two sides both resolve to a live citation.
    pub citation_correctness: Option<f64>,
    /// Claim comparisons the engine could not make (missing revision, unreadable dates). Reported, not counted
    /// as either a conflict or a clean pass.
    pub ambiguities: usize,
    /// `false_answers / cases that should abstain`. `None` when the group has no such case.
    pub false_answer_rate: Option<f64>,
    /// `false_abstentions / cases that expect evidence`. `None` when the group has no such case.
    pub false_abstention_rate: Option<f64>,
}

impl GroupMetrics {
    pub fn empty() -> Self {
        GroupMetrics {
            cases: 0,
            precision_at_5: None,
            ndcg_at_5: None,
            recall_at_5: None,
            mrr: None,
            hit_rate_at_5: None,
            abstention_precision: None,
            abstention_recall: None,
            conflict_accuracy: None,
            temporal_correctness: None,
            isolation_violations: 0,
            execution_failures: 0,
            invalid_cases: 0,
            duplicates: 0,
            missed_expected_evidence: 0,
            sufficiency_correctness: None,
            false_answers: 0,
            false_abstentions: 0,
            conflict_precision: None,
            conflict_recall: None,
            false_conflicts: 0,
            missed_conflicts: 0,
            revision_identification: None,
            citation_correctness: None,
            ambiguities: 0,
            false_answer_rate: None,
            false_abstention_rate: None,
        }
    }
}

/// Precision@5: relevant items in the first five, divided by the number of items returned in the first
/// five. Empty ranking with ground truth present scores 0.0 — that is a miss and must be counted.
pub fn precision_at_k(outcome: &CaseOutcome, k: usize) -> Option<f64> {
    if outcome.expected.is_empty() {
        return None;
    }
    let top: Vec<&String> = outcome.returned.iter().take(k).collect();
    if top.is_empty() {
        return Some(0.0);
    }
    let hits = top.iter().filter(|id| outcome.expected.contains(id)).count();
    Some(hits as f64 / top.len() as f64)
}

/// Recall@k: relevant items found in the first k, divided by all relevant items.
pub fn recall_at_k(outcome: &CaseOutcome, k: usize) -> Option<f64> {
    if outcome.expected.is_empty() {
        return None;
    }
    let hits = outcome
        .returned
        .iter()
        .take(k)
        .filter(|id| outcome.expected.contains(id))
        .count();
    Some(hits as f64 / outcome.expected.len() as f64)
}

/// Reciprocal rank of the first relevant item (0.0 if none in the list).
pub fn reciprocal_rank(outcome: &CaseOutcome) -> Option<f64> {
    if outcome.expected.is_empty() {
        return None;
    }
    match outcome.returned.iter().position(|id| outcome.expected.contains(id)) {
        Some(index) => Some(1.0 / (index + 1) as f64),
        None => Some(0.0),
    }
}

/// nDCG@k with binary relevance: DCG = Σ rel_i / log2(i + 1), IDCG over the ideal ordering of the
/// same number of relevant items.
pub fn ndcg_at_k(outcome: &CaseOutcome, k: usize) -> Option<f64> {
    if outcome.expected.is_empty() {
        return None;
    }
    let mut dcg = 0.0;
    for (index, id) in outcome.returned.iter().take(k).enumerate() {
        if outcome.expected.contains(id) {
            dcg += 1.0 / ((index as f64) + 2.0).log2();
        }
    }
    let ideal_hits = outcome.expected.len().min(k);
    let mut idcg = 0.0;
    for index in 0..ideal_hits {
        idcg += 1.0 / ((index as f64) + 2.0).log2();
    }
    if idcg == 0.0 {
        return None;
    }
    Some(dcg / idcg)
}

/// Aggregate a group of cases.
///
/// Every ratio is the mean over the cases where it is defined; a metric with no defined case is `None`
/// (NOT_EVALUABLE). `invalid_cases` and `execution_failures` are kept as counters so a caller cannot
/// average them away.
pub fn aggregate(cases: &[CaseOutcome]) -> GroupMetrics {
    let mut metrics = GroupMetrics::empty();
    metrics.cases = cases.len();

    let mean = |values: Vec<f64>| -> Option<f64> {
        if values.is_empty() {
            None
        } else {
            Some(values.iter().sum::<f64>() / values.len() as f64)
        }
    };

    let mut precision = Vec::new();
    let mut ndcg = Vec::new();
    let mut recall = Vec::new();
    let mut rr = Vec::new();
    let mut conflicts = Vec::new();
    let mut temporal = Vec::new();
    let mut abstained_expected = 0usize;
    let mut abstained_should = 0usize;
    let mut abstained_true = 0usize;
    let mut sufficiency_judged: Vec<f64> = Vec::new();
    let mut should_abstain_cases = 0usize;
    let mut expect_evidence_cases = 0usize;
    let mut reported_conflicts = 0usize;
    let mut true_conflicts = 0usize;
    let mut expected_conflicts = 0usize;
    let mut revision_judged: Vec<f64> = Vec::new();
    let mut citations_judged: Vec<f64> = Vec::new();

    // Rank-based hit rate: the metric that does not depend on how many items a configuration returned.
    let mut hit_cases = 0usize;
    let mut hit_n = 0usize;
    for case in cases {
        if case.failed {
            metrics.execution_failures += 1;
            continue;
        }
        // "Abstention is the correct answer" is declared two ways: the case says so explicitly
        // (`should_abstain`), or it declares that the corpus does not support an answer
        // (`expect_sufficient: false`). Both mean the same thing to the metric, and reading only the first
        // scored a correct abstention as a mistake.
        let expects_abstention = case.should_abstain || case.expect_sufficient == Some(false);
        // Unusable ground truth: nothing expected, no abstention, and nothing forbidden. An isolation-only
        // case is *not* unusable — its ground truth is the forbidden list.
        if case.expected.is_empty() && !case.should_abstain && case.forbidden.is_empty() {
            metrics.invalid_cases += 1;
        }
        if case.forbidden.iter().any(|id| case.returned.contains(id)) {
            metrics.isolation_violations += 1;
        }
        // Duplicates: the same id twice in one ranking.
        let unique: std::collections::BTreeSet<&String> = case.returned.iter().collect();
        if unique.len() != case.returned.len() {
            metrics.duplicates += 1;
        }
        if case.returned.is_empty() && !case.expected.is_empty() {
            metrics.missed_expected_evidence += 1;
        }
        // Precision's denominator is "the times it abstained", nothing else: a case where it answered
        // although it should have abstained hurts *recall*, and counting it here too made precision look
        // worse than it was (found by the hand-computed test below).
        if case.abstained {
            abstained_expected += 1;
            if expects_abstention {
                abstained_should += 1;
                abstained_true += 1;
            }
        }
        if case.expect_conflict {
            conflicts.push(if case.reported_conflict { 1.0 } else { 0.0 });
            expected_conflicts += 1;
            if case.reported_conflict {
                true_conflicts += 1;
            } else {
                metrics.missed_conflicts += 1;
            }
        } else if case.reported_conflict {
            // Reported a contradiction where the dataset says the difference is legitimate (a historical change,
            // a duplicate, a re-ingest). Counted separately from recall: a detector that reports everything
            // would score perfect recall and be useless.
            metrics.false_conflicts += 1;
        }
        if case.reported_conflict {
            reported_conflicts += 1;
        }
        if let Some(expected_revision) = &case.expect_revision {
            revision_judged.push(if case.returned.iter().any(|id| id == expected_revision) { 1.0 } else { 0.0 });
        }
        if case.reported_conflict {
            citations_judged.push(if case.conflict_citations_resolve { 1.0 } else { 0.0 });
        }
        metrics.ambiguities += case.ambiguities;
        if !case.forbidden.is_empty() {
            temporal.push(if case.forbidden.iter().any(|id| case.returned.contains(id)) { 0.0 } else { 1.0 });
        }
        if let Some(value) = precision_at_k(case, 5) {
            precision.push(value);
        }
        if let Some(value) = ndcg_at_k(case, 5) {
            ndcg.push(value);
        }
        if let Some(value) = recall_at_k(case, 5) {
            recall.push(value);
        }
        if !case.failed && !case.expected.is_empty() {
            hit_n += 1;
            if case.returned.iter().take(5).any(|id| case.expected.contains(id)) {
                hit_cases += 1;
            }
        }
        if let Some(value) = reciprocal_rank(case) {
            rr.push(value);
        }
        // False answers / false abstentions: the two errors a sufficiency model exists to separate.
        if !case.failed {
            if expects_abstention {
                should_abstain_cases += 1;
                if !case.abstained {
                    metrics.false_answers += 1;
                }
            } else {
                expect_evidence_cases += 1;
                if case.abstained {
                    metrics.false_abstentions += 1;
                }
            }
        }
        // Sufficiency correctness, only where the dataset declared an expectation. An undeclared case is not
        // "correct"; it is unmeasured, and excluded rather than counted.
        if let Some(expect_sufficient) = case.expect_sufficient {
            if !case.failed {
                let answerable = matches!(case.sufficiency.as_deref(), Some("complete") | Some("distributed"));
                sufficiency_judged.push(if answerable == expect_sufficient { 1.0 } else { 0.0 });
            }
        }
    }

    metrics.precision_at_5 = mean(precision);
    metrics.ndcg_at_5 = mean(ndcg);
    metrics.recall_at_5 = mean(recall);
    metrics.mrr = mean(rr);
    metrics.hit_rate_at_5 = if hit_n > 0 { Some(hit_cases as f64 / hit_n as f64) } else { None };
    metrics.conflict_accuracy = mean(conflicts);
    metrics.temporal_correctness = mean(temporal);
    metrics.abstention_precision = if abstained_expected > 0 && abstained_true > 0 {
        Some(abstained_true as f64 / abstained_expected as f64)
    } else if abstained_expected > 0 {
        Some(0.0)
    } else {
        None
    };
    metrics.abstention_recall = if cases
        .iter()
        .any(|c| c.should_abstain || c.expect_sufficient == Some(false))
    {
        let should = cases
            .iter()
            .filter(|c| !c.failed && (c.should_abstain || c.expect_sufficient == Some(false)))
            .count();
        Some(if should == 0 { 0.0 } else { abstained_true as f64 / should as f64 })
    } else {
        None
    };
    let _ = abstained_should;
    metrics.sufficiency_correctness = mean(sufficiency_judged);
    metrics.conflict_precision = if reported_conflicts > 0 {
        Some(true_conflicts as f64 / reported_conflicts as f64)
    } else {
        None
    };
    metrics.conflict_recall = if expected_conflicts > 0 {
        Some(true_conflicts as f64 / expected_conflicts as f64)
    } else {
        None
    };
    metrics.revision_identification = mean(revision_judged);
    metrics.citation_correctness = mean(citations_judged);
    metrics.false_answer_rate = if should_abstain_cases > 0 {
        Some(metrics.false_answers as f64 / should_abstain_cases as f64)
    } else {
        None
    };
    metrics.false_abstention_rate = if expect_evidence_cases > 0 {
        Some(metrics.false_abstentions as f64 / expect_evidence_cases as f64)
    } else {
        None
    };
    metrics
}

#[cfg(test)]
mod tests {
    use super::*;

    fn case(returned: &[&str], expected: &[&str]) -> CaseOutcome {
        CaseOutcome {
            case_id: "c".into(),
            returned: returned.iter().map(|s| s.to_string()).collect(),
            expected: expected.iter().map(|s| s.to_string()).collect(),
            forbidden: vec![],
            abstained: false,
            should_abstain: false,
            expect_conflict: false,
            reported_conflict: false,
            failed: false,
            expect_revision: None,
            conflict_citations_resolve: true,
            ambiguities: 0,
            sufficiency: Some("complete".into()),
            expect_sufficient: None,
        }
    }

    #[test]
    fn precision_at_5_is_hand_checkable() {
        // 1 relevant of 2 returned → 0.5
        assert_eq!(precision_at_k(&case(&["a", "x"], &["a"]), 5), Some(0.5));
        // 2 relevant of 5 returned → 0.4
        assert_eq!(precision_at_k(&case(&["a", "b", "x", "y", "z"], &["a", "b"]), 5), Some(0.4));
        // 1 relevant in 6 returned; only the first five count → 1/5
        assert_eq!(precision_at_k(&case(&["x", "y", "z", "w", "v", "a"], &["a"]), 5), Some(0.0));
        // nothing returned but ground truth exists → 0.0, not None
        assert_eq!(precision_at_k(&case(&[], &["a"]), 5), Some(0.0));
        // no ground truth → NOT_EVALUABLE
        assert_eq!(precision_at_k(&case(&["a"], &[]), 5), None);
    }

    #[test]
    fn recall_at_5_divides_by_all_relevant_items() {
        assert_eq!(recall_at_k(&case(&["a"], &["a", "b"]), 5), Some(0.5));
        assert_eq!(recall_at_k(&case(&["a", "b"], &["a", "b"]), 5), Some(1.0));
        assert_eq!(recall_at_k(&case(&["a", "b"], &["a", "b", "c"]), 5), Some(2.0 / 3.0));
        assert_eq!(recall_at_k(&case(&[], &["a"]), 5), Some(0.0));
        assert_eq!(recall_at_k(&case(&["a"], &[]), 5), None);
    }

    #[test]
    fn reciprocal_rank_hand_checked() {
        assert_eq!(reciprocal_rank(&case(&["a"], &["a"])), Some(1.0));
        assert_eq!(reciprocal_rank(&case(&["x", "a"], &["a"])), Some(0.5));
        assert_eq!(reciprocal_rank(&case(&["x", "y", "z"], &["a"])), Some(0.0));
        assert_eq!(reciprocal_rank(&case(&["x"], &[])), None);
    }

    #[test]
    fn ndcg_at_5_matches_the_formula_by_hand() {
        // one relevant item ranked first: DCG = 1/log2(2) = 1; IDCG = 1 → 1.0
        assert_eq!(ndcg_at_k(&case(&["a"], &["a"]), 5), Some(1.0));
        // relevant at position 2: DCG = 1/log2(3); IDCG = 1/log2(2) → ratio
        let expected = (1.0 / 3f64.log2()) / 1.0;
        let actual = ndcg_at_k(&case(&["x", "a"], &["a"]), 5).unwrap();
        assert!((actual - expected).abs() < 1e-12, "{actual} vs {expected}");
        // two relevant, both found, positions 1 and 3:
        // DCG = 1 + 1/log2(4) = 1.5 ; IDCG = 1 + 1/log2(3) ≈ 1.6309
        let dcg = 1.0 + 1.0 / 4f64.log2();
        let idcg = 1.0 + 1.0 / 3f64.log2();
        let actual = ndcg_at_k(&case(&["a", "x", "b"], &["a", "b"]), 5).unwrap();
        assert!((actual - dcg / idcg).abs() < 1e-12);
        // no relevant found → 0.0
        assert_eq!(ndcg_at_k(&case(&["x"], &["a"]), 5), Some(0.0));
    }

    #[test]
    fn abstention_precision_and_recall_are_computed_over_the_right_denominators() {
        let mut cases = vec![
            // should abstain and did → true positive
            CaseOutcome { abstained: true, should_abstain: true, ..case(&[], &[]) },
            // should abstain and did not → false negative (hurts recall)
            CaseOutcome { abstained: false, should_abstain: true, ..case(&["x"], &["x"]) },
            // should not abstain but did → false positive (hurts precision)
            CaseOutcome { abstained: true, should_abstain: false, ..case(&[], &["a"]) },
            // normal case
            CaseOutcome { abstained: false, should_abstain: false, ..case(&["a"], &["a"]) },
        ];
        let metrics = aggregate(&cases);
        // abstained on 2 cases, 1 of them correctly → precision 0.5
        assert_eq!(metrics.abstention_precision, Some(0.5));
        // 2 cases should have abstained, 1 did → recall 0.5
        assert_eq!(metrics.abstention_recall, Some(0.5));
        cases.clear();
        assert_eq!(aggregate(&cases).abstention_precision, None, "no cases → NOT_EVALUABLE");
    }

    #[test]
    fn a_group_with_no_abstention_cases_reports_not_evaluable_not_passing() {
        let metrics = aggregate(&[case(&["a"], &["a"])]);
        assert_eq!(metrics.abstention_precision, None);
        assert_eq!(metrics.abstention_recall, None);
    }

    #[test]
    fn isolation_violations_are_counted_not_averaged() {
        let mut violating = case(&["a", "secret"], &["a"]);
        violating.forbidden = vec!["secret".into()];
        let metrics = aggregate(&[violating, case(&["b"], &["b"])]);
        assert_eq!(metrics.isolation_violations, 1, "one leak is one too many");
    }

    #[test]
    fn duplicates_are_reported() {
        let metrics = aggregate(&[case(&["a", "a"], &["a"])]);
        assert_eq!(metrics.duplicates, 1);
    }

    #[test]
    fn an_unusable_ground_truth_is_counted_and_never_dropped() {
        let metrics = aggregate(&[case(&["a"], &[])]);
        assert_eq!(metrics.invalid_cases, 1);
        assert_eq!(metrics.precision_at_5, None, "the metric itself stays unevaluable");
    }

    #[test]
    fn execution_failures_are_separate_from_scores() {
        let failed = CaseOutcome { failed: true, ..case(&[], &["a"]) };
        let metrics = aggregate(&[failed, case(&["a"], &["a"])]);
        assert_eq!(metrics.execution_failures, 1);
        assert_eq!(metrics.cases, 2);
        assert_eq!(metrics.precision_at_5, Some(1.0), "the failed case is not averaged in as 0.0");
    }

    #[test]
    fn conflict_and_temporal_metrics_are_measured_where_defined() {
        let conflict = CaseOutcome { expect_conflict: true, reported_conflict: true, ..case(&["a", "b"], &["a", "b"]) };
        let stale = CaseOutcome { forbidden: vec!["old".into()], ..case(&["a"], &["a"]) };
        let stale_seen = CaseOutcome { forbidden: vec!["old".into()], ..case(&["a", "old"], &["a"]) };
        let metrics = aggregate(&[conflict, stale, stale_seen]);
        assert_eq!(metrics.conflict_accuracy, Some(1.0));
        assert_eq!(metrics.temporal_correctness, Some(0.5));
        assert_eq!(metrics.isolation_violations, 1);
    }
}
