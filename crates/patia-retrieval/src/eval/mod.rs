//! Stage 6: the evaluation harness.
//!
//! Measures the *real* engine — real scoped transactions, real packets — against versioned datasets with a
//! dev/held-out separation, stores each run in `rag.eval_run`, and decides pass/fail against versioned
//! thresholds. It is the gate `rag.promote()` was narrowed to require, not a second opinion about quality.

pub mod dataset;
pub mod metrics;
pub mod persist;
pub mod runner;
pub mod thresholds;

pub use dataset::{Case, CaseFile, Corpus, Dataset, DatasetError, Split};
pub use metrics::{aggregate, CaseOutcome, GroupMetrics};
pub use persist::{accepted_baseline, baseline_groups, history, store, EvalStoreError, StoredRun};
pub use runner::{run_corpus, run_corpus_calibrated, run_group, RunContext, RunReport};
pub use thresholds::{ThresholdCheck, Thresholds};
