//! Promotion: measured, audited, and refused when either is missing.
//!
//! Two of the audit's conditions meet here:
//!
//!   * **promotion requires a passing held-out run** (enforced in `rag.promote()` by migration 007), so
//!     "measured" cannot mean "measured on the data we tuned on";
//!   * **the audit event is written in the same transaction as the state change.** If the audit insert
//!     fails, the promotion rolls back — the system never ends up with an active index whose promotion was
//!     never recorded. There is no outbox to reconcile because there is nothing outside the transaction.
//!
//! The database deliberately does not write the audit event itself (it cannot compute the chain over the
//! canonical payload); the service does, and this module is that service call.

use patia_audit::{AuditRecord, SignatureStatus};
use patia_domain::{OrganisationId, TenantId, UserId};
use patia_persistence::scoped::Scope;
use patia_persistence::Database;

use crate::engine::RetrievalError;

#[derive(Debug, Clone, PartialEq)]
pub struct PromotionRequest {
    pub tenant: TenantId,
    pub organisation: OrganisationId,
    pub actor: UserId,
    pub index_version: i64,
    /// The evaluation run that justifies this promotion. Required, and re-checked by the database.
    pub eval_run_id: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PromotionResult {
    pub promoted: i64,
    pub previous: Option<i64>,
    pub audit_event_id: String,
}

/// Promote a candidate version, atomically with its audit event.
pub fn promote(database: &mut Database, request: &PromotionRequest) -> Result<PromotionResult, RetrievalError> {
    let scope = Scope::organisation(request.tenant, request.organisation);
    database.scoped(&scope, |tx| -> Result<PromotionResult, RetrievalError> {
        // The previous active version, for the audit record and for rollback expectations.
        let previous: Option<i64> = tx
            .query_opt(
                "SELECT index_version FROM rag.index_version
                  WHERE tenant_id = $1 AND state = 'active' AND index_version <> $2 LIMIT 1",
                &[&request.tenant.as_uuid(), &request.index_version],
            )
            .map_err(|e| RetrievalError::Database(e.to_string()))?
            .map(|r| r.get::<_, i64>(0));

        // The evaluation the promotion cites: it must exist, be a held-out pass, and belong to this version.
        let metrics = tx
            .query_opt(
                // Stage 6 moved the split out of `dataset` into its own column; a held-out pass is
                // `split = 'heldout'`, and the gate group is the one whose dataset is `joint`.
                "SELECT metrics FROM rag.eval_run
                  WHERE eval_run_id = $1 AND index_version = $2 AND split = 'heldout' AND pass",
                &[&request.eval_run_id, &request.index_version],
            )
            .map_err(|e| RetrievalError::Database(e.to_string()))?;
        let Some(metrics) = metrics else {
            return Err(RetrievalError::Denied(format!(
                "eval run {} is not a passing held-out run for index version {}",
                request.eval_run_id, request.index_version
            )));
        };
        let metrics: serde_json::Value = metrics.get(0);

        // The state machine. It refuses an unmeasured version on its own as well; the checks above are what
        // turns a refusal into a specific message.
        tx.query("SELECT rag.promote($1, $2)", &[&request.index_version, &request.actor.to_string()])
            .map_err(|e| RetrievalError::Denied(e.to_string()))?;

        // The audit event, in the same transaction: if this fails, the promotion above is rolled back.
        let record = AuditRecord::new(request.tenant, "rag.index.promoted", &request.index_version.to_string())
            .actor(request.actor, "session+scope:rag-index-admin")
            .organisation(request.organisation)
            .payload(serde_json::json!({
                "previous_version": previous,
                "new_version": request.index_version,
                "eval_run_id": request.eval_run_id,
                "metrics": metrics,
                "configuration_version": 0,
                "signature": SignatureStatus::NotVerified.as_str(),
            }));
        let event = patia_audit::record(tx, &record).map_err(RetrievalError::Database)?;

        Ok(PromotionResult { promoted: request.index_version, previous, audit_event_id: event.event_id })
    })
}

/// Roll back to a retained version, atomically with its audit event.
pub fn rollback(database: &mut Database, tenant: TenantId, organisation: OrganisationId, actor: UserId, target: i64) -> Result<PromotionResult, RetrievalError> {
    let scope = Scope::organisation(tenant, organisation);
    database.scoped(&scope, |tx| -> Result<PromotionResult, RetrievalError> {
        let scope_key: String = tx
            .query_opt("SELECT scope_key FROM rag.index_version WHERE index_version = $1", &[&target])
            .map_err(|e| RetrievalError::Database(e.to_string()))?
            .map(|r| r.get(0))
            .ok_or_else(|| RetrievalError::Denied(format!("index version {target} does not exist")))?;

        let current: Option<i64> = tx
            .query_opt(
                "SELECT index_version FROM rag.index_version WHERE scope_key = $1 AND state = 'active'",
                &[&scope_key],
            )
            .map_err(|e| RetrievalError::Database(e.to_string()))?
            .map(|r| r.get(0));

        tx.query("SELECT rag.rollback($1, $2, $3)", &[&scope_key, &target, &actor.to_string()])
            .map_err(|e| RetrievalError::Denied(e.to_string()))?;

        let record = AuditRecord::new(tenant, "rag.index.rolled_back", &target.to_string())
            .actor(actor, "session+scope:rag-promote")
            .organisation(organisation)
            .payload(serde_json::json!({ "restored_version": target, "previous_version": current }));
        let event = patia_audit::record(tx, &record).map_err(RetrievalError::Database)?;

        Ok(PromotionResult { promoted: target, previous: current, audit_event_id: event.event_id })
    })
}
