//! `patia-eval` — the Stage 6 harness, as a command.
//!
//!   patia-eval --dsn … --datasets tests/fixtures/rag --split dev
//!   patia-eval --dsn … --datasets tests/fixtures/rag --split heldout --accept-baseline
//!   patia-eval --dsn … --split heldout                     # compare against the accepted baseline
//!
//! Exit code: 0 when the run passes every applicable threshold, 1 when it fails, 2 when it cannot run.
//!
//! The embedder is `NoEmbedder`: this harness measures the lexical engine the deployment actually has, and
//! every packet says so. `HashEmbedder` is not reachable from here — it is a test double, not a deployment.

use std::path::PathBuf;

use patia_domain::{OrganisationId, TenantId, UserId};
use patia_persistence::Database;
use patia_retrieval::embed::{Embedder, ModelIdentity, NoEmbedder, OllamaEmbedder};
use patia_retrieval::engine::Engine;
use patia_retrieval::eval::{accepted_baseline, run_corpus, store, Corpus, RunContext, Split, Thresholds};

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    let index = args.iter().position(|a| a == name)?;
    args.get(index + 1).cloned()
}

fn flag(name: &str) -> bool {
    std::env::args().any(|a| a == name)
}

fn fmt(value: Option<f64>) -> String {
    match value {
        Some(v) => format!("{v:.3}"),
        None => "n/e".to_string(),
    }
}

fn main() {
    let dsn = match arg("--dsn").or_else(|| std::env::var("PAT_TEST_PG").ok()) {
        Some(dsn) => dsn,
        None => {
            eprintln!("usage: patia-eval --dsn <postgres url> [--datasets <dir>] [--split dev|heldout] [--accept-baseline] [--show-cases]");
            std::process::exit(2);
        }
    };
    let datasets = PathBuf::from(arg("--datasets").unwrap_or_else(|| "tests/fixtures/rag".to_string()));
    let split = match arg("--split").as_deref() {
        Some("dev") => Split::Dev,
        Some("heldout") | None => Split::Heldout,
        Some(other) => {
            eprintln!("--split must be dev or heldout, got {other:?}");
            std::process::exit(2);
        }
    };
    let accept_baseline = flag("--accept-baseline");
    let show_cases = flag("--show-cases");
    // Print the returned node ids per case: the difference between "P@5 is low" and "the ranking is
    // wrong" is only visible with ids.
    let ids = flag("--show-ids");
    // Measure against the configured thresholds only: no accepted baseline is read, and none is written. Used
    // when a second dataset is measured in a database that already holds a baseline for a different dataset —
    // comparing across datasets would be comparing two different rulers.
    let no_baseline = flag("--no-baseline");
    let evaluated_by = arg("--by").unwrap_or_else(|| "patia-eval".to_string());

    let tenant = TenantId::parse(&arg("--tenant").unwrap_or_else(|| "11111111-1111-1111-1111-111111111111".to_string()))
        .expect("tenant id");
    let organisation = OrganisationId::parse(
        &arg("--organisation").unwrap_or_else(|| "aaaaaaaa-0000-0000-0000-00000000000a".to_string()),
    )
    .expect("organisation id");
    let actor = UserId::parse(&arg("--actor").unwrap_or_else(|| "99999999-0000-0000-0000-0000000000a1".to_string()))
        .expect("actor id");

    let corpus = match Corpus::load_dir(&datasets) {
        Ok(corpus) => corpus,
        Err(err) => {
            eprintln!("cannot load datasets from {}: {err}", datasets.display());
            std::process::exit(2);
        }
    };

    let mut database = match Database::connect(&dsn) {
        Ok(database) => database,
        Err(err) => {
            eprintln!("cannot connect: {err}");
            std::process::exit(2);
        }
    };

    // Memberships are read from the register, exactly as the service does — the harness does not get to
    // vouch for its own scope.
    let memberships: Vec<OrganisationId> = database
        .scoped(&patia_persistence::scoped::Scope::tenant(tenant), |tx| {
            let rows = tx.query(
                "SELECT organisation_id FROM platform.membership WHERE tenant_id = $1 AND user_id = $2 AND is_active",
                &[&tenant.as_uuid(), &actor.as_uuid()],
            )?;
            let mut out = Vec::new();
            for row in rows {
                let id: uuid::Uuid = row.get(0);
                if let Ok(org) = OrganisationId::parse(&id.to_string()) {
                    out.push(org);
                }
            }
            Ok::<_, patia_persistence::DbError>(out)
        })
        .unwrap_or_default();

    let context = RunContext { tenant, organisation, actor, memberships, configuration_version: 0 };
    // Configuration A (lexical), B (semantic-only) and C (hybrid) are chosen here, never by the engine
    // guessing. `--embedder none` is the accepted-baseline configuration and stays the default.
    let choice = arg("--embedder").unwrap_or_else(|| "none".to_string());
    let semantic_only = flag("--semantic-only");
    let mut ollama: Option<OllamaEmbedder> = None;
    let mut identity: Option<ModelIdentity> = None;
    match choice.as_str() {
        "none" => {}
        "ollama" => {
            let model = arg("--embed-model").unwrap_or_else(|| "bge-m3:latest".to_string());
            let dims: usize = arg("--embed-dims").and_then(|d| d.parse().ok()).unwrap_or(1024);
            let url = arg("--ollama-url").unwrap_or_else(|| "http://127.0.0.1:11434".to_string());
            let e = match OllamaEmbedder::new(&url, &model, dims) {
                Ok(e) => e,
                Err(err) => {
                    eprintln!("cannot construct the embedder: {err}");
                    std::process::exit(2);
                }
            };
            match e.resolve_identity() {
                Ok(id) => identity = Some(id),
                Err(err) => {
                    eprintln!("embedding model unavailable: {err}");
                    std::process::exit(2);
                }
            }
            ollama = Some(e);
        }
        other => {
            eprintln!("--embedder must be none or ollama, got {other:?}");
            std::process::exit(2);
        }
    }

    // Populate the version's vectors once, before measuring, so B and C have something to retrieve from.
    let mut embedded_nodes = 0usize;
    if let (Some(e), Some(id)) = (ollama.as_ref(), identity.as_ref()) {
        let version = patia_retrieval::engine::active_version_for(&mut database, tenant, organisation);
        match version {
            Ok(Some(version)) => {
                let report = database.scoped(&patia_persistence::scoped::Scope::organisation(tenant, organisation), |tx| {
                    patia_retrieval::index::embed_version_nodes(
                        tx,
                        version,
                        e,
                        id,
                        arg("--embed-batch").and_then(|b| b.parse().ok()).unwrap_or(32),
                        arg("--embed-max").and_then(|b| b.parse().ok()).unwrap_or(4096),
                    )
                });
                match report {
                    Ok(r) => {
                        embedded_nodes = r.embedded;
                        eprintln!(
                            "embedded {} node(s) with {} ({} remaining, revision {})",
                            r.embedded,
                            id.model_id,
                            r.remaining,
                            &id.revision[..id.revision.len().min(12)]
                        );
                    }
                    Err(err) => {
                        eprintln!("index embedding failed: {err}");
                        std::process::exit(2);
                    }
                }
            }
            Ok(None) => {
                eprintln!("no active index version: nothing to embed");
                std::process::exit(2);
            }
            Err(err) => {
                eprintln!("cannot read the active index version: {err}");
                std::process::exit(2);
            }
        }
    }

    let no: NoEmbedder = NoEmbedder;
    let embedder: &dyn Embedder = match ollama.as_ref() {
        Some(e) => e,
        None => &no,
    };
    let engine = if semantic_only { Engine::new(embedder).semantic_only() } else { Engine::new(embedder) };
    let engine = &engine;
    let thresholds = Thresholds::default();
    if let Some(id) = identity.as_ref() {
        eprintln!("embedding identity: {} rev {} dims {} norm {} (nodes embedded now: {})",
                  id.model_id, &id.revision[..id.revision.len().min(12)], id.dims, id.normalization, embedded_nodes);
    }

    let baseline = if no_baseline { None } else { accepted_baseline(&mut database, &context).ok().flatten() };
    let baseline_label = baseline.as_ref().map(|(id, _)| format!("eval run {id}"));
    // When a baseline exists, its own per-group measurements are the floors a candidate is held to.
    let reference = if baseline.is_some() {
        patia_retrieval::eval::baseline_groups(&mut database, &context).unwrap_or_default()
    } else {
        Default::default()
    };
    let mut report = if baseline.is_some() {
        let mut reference_thresholds = patia_retrieval::eval::Thresholds::default();
        reference_thresholds.version = "v2-calibrated-on-lexical-baseline".to_string();
        patia_retrieval::eval::run_corpus_calibrated(
            &mut database,
            &engine,
            &context,
            &corpus,
            &reference_thresholds,
            baseline.as_ref().map(|(_, metrics)| metrics),
            baseline_label.as_deref(),
            Some(&reference),
        )
    } else {
        run_corpus(
            &mut database,
            &engine,
            &context,
            &corpus,
            &thresholds,
            None,
            None,
        )
    };

    // Accepting the first baseline: the absolutes must pass on their own, then the quality floors are
    // calibrated on what was measured. Uncalibrated floors are a starting guess, not a verdict.
    if accept_baseline && !no_baseline && baseline.is_none() {
        let absolute_failed = report.checks.iter().any(|c| {
            c.is_fail() && matches!(c.metric.as_str(), "isolation_violations" | "execution_failures" | "invalid_cases")
        });
        if absolute_failed || !report.execution_failures.is_empty() {
            eprintln!("refusing to accept a baseline while an absolute check fails (isolation, execution, invalid cases)");
            std::process::exit(1);
        }
        // Per-group calibration from this very measurement: floors become each group's value minus 5 %.
        let mut calibration: std::collections::BTreeMap<String, patia_retrieval::eval::GroupMetrics> =
            std::collections::BTreeMap::new();
        for (group, splits) in &report.groups {
            if let Some(metrics) = splits.get("heldout") {
                calibration.insert(group.clone(), metrics.clone());
            }
        }
        let mut calibrated = patia_retrieval::eval::Thresholds::default();
        calibrated.version = "v2-calibrated-on-lexical-baseline".to_string();
        report = patia_retrieval::eval::run_corpus_calibrated(
            &mut database,
            &engine,
            &context,
            &corpus,
            &calibrated,
            None,
            None,
            Some(&calibration),
        );
        println!("calibrated thresholds: {} (per-group floors = measured − 5 %)", calibrated.version);
    }

    println!(
        "split: {} · embedder: {} · index version: {:?}",
        split.as_str(),
        report.embedder,
        report.index_version
    );
    if show_cases {
        for (group, splits) in &report.groups {
            let Some(summary) = splits.get(split.as_str()) else { continue };
            println!("  -- {group} --");
            for case in report.cases.get(group).and_then(|s| s.get(split.as_str())).map(|c| c.as_slice()).unwrap_or(&[]) {
                println!(
                    "     {:<14} {:<8} returned {:<2} {:<22} {}",
                    case.case_id,
                    if case.abstained { "abstain" } else { "answer" },
                    case.returned,
                    case.sufficiency.as_deref().unwrap_or("-"),
                    match case.expect_sufficient {
                        Some(expected) => {
                            if case.answerable == expected { "ok" } else { "MISMATCH" }
                        }
                        None => "",
                    }
                );
                if ids {
                    for (rank, id) in case.returned_ids.iter().enumerate() {
                        let mark = if id.starts_with("11111111-1111-1111-1111-111111111111:") { "" } else { "" };
                        println!("        {}{:>2}. {}", mark, rank + 1, id);
                    }
                }
            }
        }
    }
    for (group, splits) in &report.groups {
        if let Some(metrics) = splits.get(split.as_str()) {
            println!(
                "  {:<18} cases {:<3} p@5 {:<6} hit@5 {:<6} mrr {:<6} ndcg@5 {:<6} recall@5 {:<6} abstain P/R {}/{} isolate {}",
                group,
                metrics.cases,
                fmt(metrics.precision_at_5),
                fmt(metrics.hit_rate_at_5),
                fmt(metrics.mrr),
                fmt(metrics.ndcg_at_5),
                fmt(metrics.recall_at_5),
                fmt(metrics.abstention_precision),
                fmt(metrics.abstention_recall),
                metrics.isolation_violations,
            );
            println!(
                "  {:<18} conflict P/R {}/{} false {} missed {} amb {} | suff {} falseA {} falseAbs {} | rev {} cite {}",
                "",
                fmt(metrics.conflict_precision),
                fmt(metrics.conflict_recall),
                metrics.false_conflicts,
                metrics.missed_conflicts,
                metrics.ambiguities,
                fmt(metrics.sufficiency_correctness),
                metrics.false_answers,
                metrics.false_abstentions,
                fmt(metrics.revision_identification),
                fmt(metrics.citation_correctness),
            );
        }
    }
    let failed: Vec<_> = report.checks.iter().filter(|c| c.is_fail()).collect();
    let unevaluable = report.checks.iter().filter(|c| c.status == "not_evaluable").count();
    for check in &failed {
        println!("  ✗ {}/{}: {}", check.group, check.metric, check.detail);
    }
    for failure in &report.execution_failures {
        println!("  ✗ execution: {failure}");
    }
    println!(
        "  checks: {} passed, {} failed, {} not evaluable",
        report.checks.len() - failed.len() - unevaluable,
        failed.len(),
        unevaluable
    );

    let storage = if no_baseline {
        // Nothing is stored in this mode: the run is a measurement, not a claim about a dataset's reference.
        Ok(Vec::new())
    } else {
        store(&mut database, &context, &report, &evaluated_by, accept_baseline)
    };
    match storage {
        Ok(stored) => {
            for run in &stored {
                println!("  stored {}/{} as eval run {}", run.group, run.split, run.eval_run_id);
            }
        }
        Err(err) => {
            eprintln!("could not store the run: {err}");
            std::process::exit(2);
        }
    }
    println!("{}", if report.pass { "PASS" } else { "FAIL" });
    std::process::exit(if report.pass { 0 } else { 1 });
}
