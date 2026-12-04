//! Ranking: reciprocal rank fusion, and nothing invented.
//!
//! The audit rejected the earlier design's weights (`0.35·graph + 0.20·coverage …`) for a reason that is
//! visible in the numbers: RRF scores are ~1/60 while a graph-proximity term is 0…1, so the sum was
//! dominated by whichever component happened to have the larger scale, and no measurement had chosen the
//! coefficients. RRF has one parameter (`k`), is scale-free by construction, and needs no tuning to be
//! correct: it combines *ranks*, not scores, so a lexical hit and a vector hit of incomparable magnitude
//! contribute comparably.
//!
//! This module is pure: no database, no configuration, so the ranking can be tested on its own.

use std::collections::BTreeMap;

use crate::packet::{Method, MethodHit};

/// One method's ordered result: node id → score (used only for reporting, never for fusion).
#[derive(Debug, Clone)]
pub struct RankedList {
    pub method: Method,
    pub items: Vec<(String, f64)>,
}

impl RankedList {
    pub fn new(method: Method) -> Self {
        RankedList { method, items: Vec::new() }
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }
}

#[derive(Debug, Clone)]
pub struct Fused {
    pub node_id: String,
    pub score: f64,
    pub hits: Vec<MethodHit>,
}

/// Fuse several ranked lists with RRF: score = Σ 1/(k + rank), rank starting at 1.
///
/// Ties are broken by node id so the output is deterministic — a ranking that depends on hash order is
/// not reproducible, and the packet's integrity hash would then be reproducible only by accident.
pub fn fuse(lists: &[RankedList], k: usize) -> Vec<Fused> {
    let k = if k == 0 { 60 } else { k };
    let mut scores: BTreeMap<String, f64> = BTreeMap::new();
    let mut hits: BTreeMap<String, Vec<MethodHit>> = BTreeMap::new();

    for list in lists {
        for (index, (node_id, score)) in list.items.iter().enumerate() {
            let rank = index + 1;
            *scores.entry(node_id.clone()).or_insert(0.0) += 1.0 / (k as f64 + rank as f64);
            hits.entry(node_id.clone())
                .or_default()
                .push(MethodHit { method: list.method, rank, score: *score });
        }
    }

    let mut fused: Vec<Fused> = scores
        .into_iter()
        .map(|(node_id, score)| {
            let mut method_hits = hits.remove(&node_id).unwrap_or_default();
            // Stable order: strongest method first, then by rank, then by name.
            method_hits.sort_by(|a, b| {
                a.rank
                    .cmp(&b.rank)
                    .then_with(|| format!("{:?}", a.method).cmp(&format!("{:?}", b.method)))
            });
            Fused { node_id, score, hits: method_hits }
        })
        .collect();

    fused.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.node_id.cmp(&b.node_id))
    });
    fused
}

/// Truncate to `limit`, preserving order.
pub fn top(fused: Vec<Fused>, limit: usize) -> Vec<Fused> {
    fused.into_iter().take(limit.max(1)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_document_ranked_first_by_two_methods_beats_one_ranked_first_by_one() {
        // The property RRF exists for: agreement between methods is evidence.
        let lexical = RankedList { method: Method::Lexical, items: vec![("a".into(), 9.0), ("b".into(), 8.0)] };
        let vector = RankedList { method: Method::Vector, items: vec![("b".into(), 0.9), ("c".into(), 0.8)] };
        let fused = fuse(&[lexical, vector], 60);
        assert_eq!(fused[0].node_id, "b", "b is ranked by both");
        assert_eq!(fused[0].hits.len(), 2);
        assert!(fused[0].score > fused[1].score);
    }

    #[test]
    fn incompatible_score_scales_do_not_decide_the_order() {
        // A lexical hit with a huge raw score and a vector hit with a tiny one, both ranked first, must
        // tie: RRF uses ranks, so the magnitudes are irrelevant.
        let lexical = RankedList { method: Method::Lexical, items: vec![("a".into(), 999.0)] };
        let vector = RankedList { method: Method::Vector, items: vec![("b".into(), 0.001)] };
        let fused = fuse(&[lexical, vector], 60);
        assert!((fused[0].score - fused[1].score).abs() < 1e-12);
    }

    #[test]
    fn the_result_is_deterministic_even_with_exact_ties() {
        let lexical = RankedList { method: Method::Lexical, items: vec![("z".into(), 1.0)] };
        let vector = RankedList { method: Method::Vector, items: vec![("a".into(), 1.0)] };
        let first = fuse(&[lexical.clone(), vector.clone()], 60);
        let second = fuse(&[lexical, vector], 60);
        assert_eq!(
            first.iter().map(|f| f.node_id.clone()).collect::<Vec<_>>(),
            second.iter().map(|f| f.node_id.clone()).collect::<Vec<_>>()
        );
        assert_eq!(first[0].node_id, "a", "ties break by id, not by insertion order");
    }

    #[test]
    fn k_changes_the_flatness_but_not_the_winner() {
        let lists = vec![
            RankedList { method: Method::Lexical, items: vec![("a".into(), 1.0), ("b".into(), 1.0)] },
            RankedList { method: Method::Vector, items: vec![("b".into(), 1.0), ("c".into(), 1.0)] },
        ];
        assert_eq!(fuse(&lists, 1)[0].node_id, "b");
        assert_eq!(fuse(&lists, 60)[0].node_id, "b");
    }

    #[test]
    fn an_empty_result_is_empty_not_a_panic() {
        assert!(fuse(&[], 60).is_empty());
        assert!(fuse(&[RankedList::new(Method::Exact)], 60).is_empty());
        assert!(top(fuse(&[], 60), 5).is_empty());
    }
}
