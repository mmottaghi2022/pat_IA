//! Citations resolve through the same scoped transaction as retrieval.
//!
//! A citation is not presentation metadata. If holding a citation id were enough to resolve it, the id
//! would be a capability — and ids are guessable, loggable and forwardable. So resolution re-reads the node
//! under the caller's scope: an id from another organisation resolves to `NotVisible`, and the answer does
//! not distinguish "exists but not yours" from "does not exist".

use patia_domain::{OrganisationId, TenantId};
use patia_persistence::scoped::Scope;
use patia_persistence::Database;

use crate::engine::RetrievalError;
use crate::packet::{Provenance, Trust};

/// What a citation resolved to. `NotVisible` is deliberately blunt and deliberate: the difference between
/// "revoked" and "never existed" is itself information about another organisation.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CitationStatus {
    Resolved(ResolvedCitation),
    NotVisible,
    /// The source existed in this index version when the packet was built but is gone now, or the version is
    /// no longer active: presented as unavailable rather than as current evidence.
    Unavailable { reason: String },
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ResolvedCitation {
    pub node_id: String,
    pub index_version: i64,
    pub kind: String,
    pub label: String,
    pub provenance: Provenance,
    pub trust: Trust,
    pub source_rev: Option<String>,
}

/// Resolve one citation for the caller's organisation.
///
/// `expected_version` is the index version the packet was built from: a citation must resolve inside that
/// version, so a newer build cannot be substituted for an older citation, and an older one cannot be used to
/// resurrect superseded evidence.
pub fn resolve(
    database: &mut Database,
    tenant: TenantId,
    organisation: OrganisationId,
    node_id: &str,
    expected_version: Option<i64>,
) -> Result<CitationStatus, RetrievalError> {
    let scope = Scope::organisation(tenant, organisation);
    database
        .scoped(&scope, |tx| -> Result<CitationStatus, RetrievalError> {
            let row = tx
                .query_opt(
                    // The column order is the hydrator's (`engine::NODE_COLUMNS` plus index_version): a second
                    // hand-written list is how a citation ends up reading `kind` out of an integer column.
                    "SELECT node_id, kind, label, text, organisation_id::text, source_table, source_id,
                            source_rev, trust, meta, index_version
                       FROM rag.node WHERE node_id = $1 AND ($2::bigint IS NULL OR index_version = $2)",
                    &[&node_id, &expected_version],
                )
                .map_err(|e| RetrievalError::Database(e.to_string()))?;

            let Some(row) = row else {
                // Either it does not exist, or it exists outside the caller's scope — the policy filtered it.
                // Both answer the same way on purpose.
                return Ok(CitationStatus::NotVisible);
            };

            let version: i64 = row.get(10);
            let active: bool = tx
                .query_opt(
                    "SELECT 1 FROM rag.index_version WHERE index_version = $1 AND state IN ('active','retired')",
                    &[&version],
                )
                .map_err(|e| RetrievalError::Database(e.to_string()))?
                .is_some();
            if !active {
                return Ok(CitationStatus::Unavailable {
                    reason: "the index version that produced this citation is no longer retained".into(),
                });
            }

            let node = super::engine::node_from_row(&row);
            let provenance = node.provenance();
            let trust = node.trust();
            Ok(CitationStatus::Resolved(ResolvedCitation {
                node_id: node.node_id,
                index_version: version,
                kind: node.kind,
                label: node.label,
                provenance,
                trust,
                source_rev: node.source_rev,
            }))
        })
}
