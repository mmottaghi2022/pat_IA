//! Persistence: one `rag.eval_run` row per group and split, append-only, reproducible.
//!
//! The rules the brief sets out, and how each is met:
//!
//!   * **dataset version, digest, split, config digest, embedder, thresholds + version, metrics, failures,
//!     pass/fail, timestamp, author** — one column each, so a run can be re-justified years later;
//!   * **history is never overwritten** — `ON CONFLICT DO NOTHING` on the natural key
//!     (version, group, split, dataset version, dataset digest, config digest, thresholds version): re-running
//!     the same evaluation is idempotent, changing any input is a new row, and `rag.eval_run` has an
//!     append-only trigger behind it;
//!   * **one accepted baseline per tenant** — a partial unique index enforces it, and promotion refuses to
//!     run without one (§`promote()` in 007).

use patia_persistence::Database;

use super::metrics::GroupMetrics;
use super::runner::{RunContext, RunReport};
use super::dataset::Split;

#[derive(Debug)]
pub enum EvalStoreError {
    Database(String),
    /// An accepted baseline already exists: accepting a second one would move the comparison reference.
    BaselineExists { tenant: String, existing_run: i64 },
}

impl std::fmt::Display for EvalStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EvalStoreError::Database(m) => write!(f, "{m}"),
            EvalStoreError::BaselineExists { tenant, existing_run } => write!(
                f,
                "an accepted baseline already exists for tenant {tenant} (eval run {existing_run}): a comparison reference cannot silently move"
            ),
        }
    }
}

impl std::error::Error for EvalStoreError {}

impl From<patia_persistence::DbError> for EvalStoreError {
    fn from(err: patia_persistence::DbError) -> Self {
        EvalStoreError::Database(err.to_string())
    }
}

#[derive(Debug, Clone)]
pub struct StoredRun {
    pub group: String,
    pub split: String,
    pub eval_run_id: i64,
}

/// Write every measured group/split of a report. Idempotent.
pub fn store(
    database: &mut Database,
    context: &RunContext,
    report: &RunReport,
    evaluated_by: &str,
    accept_baseline: bool,
) -> Result<Vec<StoredRun>, EvalStoreError> {
    let scope = patia_persistence::scoped::Scope::organisation(context.tenant, context.organisation);
    let failures = serde_json::json!({
        "execution": report.execution_failures,
        "abstention": report.groups.iter().map(|(group, splits)| (group.clone(), splits.iter().map(|(split, metrics)| (split.clone(), serde_json::json!({
            "abstained_expected": metrics.missed_expected_evidence,
        }))).collect::<std::collections::BTreeMap<_, _>>())).collect::<std::collections::BTreeMap<_, _>>(),
    });

    database
        .scoped(&scope, |tx| -> Result<Vec<StoredRun>, EvalStoreError> {
            if accept_baseline {
                // The partial unique index would refuse a second baseline; check first so the error names it.
                let existing = tx
                    .query_opt(
                        "SELECT eval_run_id FROM rag.eval_run WHERE tenant_id = $1 AND is_baseline",
                        &[&context.tenant.as_uuid()],
                    )
                    .map_err(|e| EvalStoreError::Database(e.to_string()))?;
                if let Some(row) = existing {
                    return Err(EvalStoreError::BaselineExists {
                        tenant: context.tenant.to_string(),
                        existing_run: row.get(0),
                    });
                }
            }

            let mut stored = Vec::new();
            for (group, splits) in &report.groups {
                for (split, metrics) in splits {
                    let index_version = report.index_version.unwrap_or_default();
                    let row = tx
                        .query_opt(
                            "INSERT INTO rag.eval_run
                               (tenant_id, organisation_id, index_version, dataset, split, dataset_version,
                                dataset_digest, config_digest, embedder, thresholds, thresholds_version,
                                metrics, failures, is_baseline, pass, evaluated_by)
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::jsonb,$13::jsonb,$14,$15,$16)
                             ON CONFLICT (index_version, dataset, split, dataset_version, dataset_digest, config_digest, thresholds_version)
                             DO NOTHING
                             RETURNING eval_run_id",
                            &[
                                &context.tenant.as_uuid(),
                                &context.organisation.as_uuid(),
                                &index_version,
                                group,
                                split,
                                &report.dataset_version,
                                &report.dataset_digest,
                                &report.config_digest,
                                &report.embedder,
                                &report.thresholds.as_json(),
                                &report.thresholds.version,
                                &serde_json::to_value(metrics).unwrap_or(serde_json::Value::Null),
                                &failures,
                                // Only the gate row carries the baseline marker: one accepted baseline per
                                // tenant is enforced by a partial unique index, and `accepted_baseline()`
                                // reads exactly this row.
                                &(accept_baseline && group == "joint" && split == "heldout"),
                                &report.pass,
                                &evaluated_by,
                            ],
                        )
                        .map_err(|e| EvalStoreError::Database(e.to_string()))?;
                    let eval_run_id = match row {
                        Some(row) => row.get(0),
                        None => {
                            // Already stored: return the existing id, so a re-run is idempotent rather than an error.
                            tx.query_one(
                                "SELECT eval_run_id FROM rag.eval_run
                                  WHERE index_version = $1 AND dataset = $2 AND split = $3 AND dataset_version = $4
                                    AND dataset_digest = $5 AND config_digest = $6 AND thresholds_version = $7",
                                &[
                                    &index_version,
                                    &group,
                                    &split,
                                    &report.dataset_version,
                                    &report.dataset_digest,
                                    &report.config_digest,
                                    &report.thresholds.version,
                                ],
                            )
                            .map_err(|e| EvalStoreError::Database(e.to_string()))?
                            .get(0)
                        }
                    };
                    stored.push(StoredRun { group: group.clone(), split: split.clone(), eval_run_id });
                }
            }
            Ok(stored)
        })
}

/// The accepted baseline for a tenant: its joint/held-out metrics and the id that produced them.
pub fn accepted_baseline(database: &mut Database, context: &RunContext) -> Result<Option<(i64, GroupMetrics)>, EvalStoreError> {
    let scope = patia_persistence::scoped::Scope::organisation(context.tenant, context.organisation);
    database
        .scoped(&scope, |tx| -> Result<Option<(i64, GroupMetrics)>, EvalStoreError> {
            let row = tx
                .query_opt(
                    "SELECT eval_run_id, metrics FROM rag.eval_run
                      WHERE tenant_id = $1 AND is_baseline AND pass AND dataset = 'joint' AND split = 'heldout'
                      ORDER BY eval_run_id DESC LIMIT 1",
                    &[&context.tenant.as_uuid()],
                )
                .map_err(|e| EvalStoreError::Database(e.to_string()))?;
            match row {
                None => Ok(None),
                Some(row) => {
                    let id: i64 = row.get(0);
                    let metrics: GroupMetrics = serde_json::from_value(row.get(1))
                        .map_err(|e| EvalStoreError::Database(format!("stored baseline metrics do not parse: {e}")))?;
                    Ok(Some((id, metrics)))
                }
            }
        })
}

/// Every held-out group of the accepted baseline run, so a candidate can be measured against the reference's
/// own per-group floors rather than against the uncalibrated defaults.
pub fn baseline_groups(
    database: &mut Database,
    context: &RunContext,
) -> Result<std::collections::BTreeMap<String, GroupMetrics>, EvalStoreError> {
    let scope = patia_persistence::scoped::Scope::organisation(context.tenant, context.organisation);
    database.scoped(&scope, |tx| -> Result<std::collections::BTreeMap<String, GroupMetrics>, EvalStoreError> {
        let rows = tx
            .query(
                "WITH baseline AS (
                    SELECT index_version, dataset_version, dataset_digest, config_digest, thresholds_version
                      FROM rag.eval_run WHERE tenant_id = $1 AND is_baseline LIMIT 1
                 )
                 SELECT r.dataset, r.metrics FROM rag.eval_run r JOIN baseline b
                   ON r.index_version = b.index_version AND r.dataset_version = b.dataset_version
                  AND r.dataset_digest = b.dataset_digest AND r.config_digest = b.config_digest
                  AND r.thresholds_version = b.thresholds_version
                  WHERE r.tenant_id = $1 AND r.split = 'heldout'",
                &[&context.tenant.as_uuid()],
            )
            .map_err(|e| EvalStoreError::Database(patia_persistence::DbError::from(e).to_string()))?;
        let mut groups = std::collections::BTreeMap::new();
        for row in rows {
            let dataset: String = row.get(0);
            let metrics: GroupMetrics = serde_json::from_value(row.get(1))
                .map_err(|e| EvalStoreError::Database(format!("stored metrics for {dataset} do not parse: {e}")))?;
            groups.insert(dataset, metrics);
        }
        Ok(groups)
    })
}

/// Every stored run for a tenant, newest first — the audit view of "what was measured".
pub fn history(database: &mut Database, context: &RunContext) -> Result<Vec<serde_json::Value>, EvalStoreError> {
    let scope = patia_persistence::scoped::Scope::organisation(context.tenant, context.organisation);
    database
        .scoped(&scope, |tx| -> Result<Vec<serde_json::Value>, EvalStoreError> {
            let rows = tx
                .query(
                    "SELECT eval_run_id, index_version, dataset, split, dataset_version, embedder,
                            thresholds_version, is_baseline, pass, evaluated_at::text, evaluated_by
                       FROM rag.eval_run WHERE tenant_id = $1 ORDER BY eval_run_id DESC LIMIT 100",
                    &[&context.tenant.as_uuid()],
                )
                .map_err(|e| EvalStoreError::Database(e.to_string()))?;
            Ok(rows
                .iter()
                .map(|row| {
                    serde_json::json!({
                        "eval_run_id": row.get::<_, i64>(0),
                        "index_version": row.get::<_, i64>(1),
                        "dataset": row.get::<_, String>(2),
                        "split": row.get::<_, String>(3),
                        "dataset_version": row.get::<_, String>(4),
                        "embedder": row.get::<_, String>(5),
                        "thresholds_version": row.get::<_, String>(6),
                        "is_baseline": row.get::<_, bool>(7),
                        "pass": row.get::<_, bool>(8),
                        "evaluated_at": row.get::<_, String>(9),
                        "evaluated_by": row.get::<_, String>(10),
                    })
                })
                .collect())
        })
}

/// Convenience for the report: the held-out split name.
pub const HELDOUT: Split = Split::Heldout;
