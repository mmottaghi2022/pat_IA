//! The evidence packet: what retrieval returns, and the only thing the reasoning layer may consume.
//!
//! Three properties are structural rather than promised:
//!
//!   * **Provenance is typed.** A database fact cites a row and its version; a document fact cites a
//!     page. Demanding a page for a ledger balance was one of the audit's defects (D7) — it forces
//!     either a dropped fact or an invented citation.
//!   * **Trust is explicit.** Retrieved text is `Untrusted` unless the source is a signed,
//!     human-approved record; the packet labels it so a prompt can delimit it. Nothing in this file can
//!     express an instruction.
//!   * **The hash is an integrity hash, not a signature.** `NotVerified` is recorded, never implied.

use serde::{Deserialize, Serialize};

pub use crate::sufficiency::{Coverage, Sufficiency};
use patia_domain::{OrganisationId, RequestId, TenantId, UserId};

/// Where a fact came from. Every packet element carries exactly one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Provenance {
    /// A page of a converted document, with the hash of the conversion it was read from.
    DocumentPage { document_id: String, page: i32, self_ref: Option<String>, sha256: Option<String> },
    /// A row in an authoritative table: the record is the source, no page exists.
    DbRecord { table: String, primary_key: String, row_version: Option<String> },
    /// A regulatory register row, versioned by the register itself.
    Registry { registry_id: String, layer: Option<String> },
    /// A procedure and the version that was in force.
    Procedure { skill_id: String, version: i64 },
    /// A human decision that was signed off (approval, resolved review, validated report).
    SignedOutcome { source_table: String, source_id: String, actor: String, authority: String },
}

impl Provenance {
    /// A short, stable identity used to detect two evidence items citing the same thing.
    pub fn key(&self) -> String {
        match self {
            Provenance::DocumentPage { document_id, page, .. } => format!("doc:{document_id}:p{page}"),
            Provenance::DbRecord { table, primary_key, .. } => format!("row:{table}:{primary_key}"),
            Provenance::Registry { registry_id, .. } => format!("reg:{registry_id}"),
            Provenance::Procedure { skill_id, version } => format!("proc:{skill_id}:v{version}"),
            Provenance::SignedOutcome { source_table, source_id, .. } => format!("out:{source_table}:{source_id}"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Trust {
    /// Retrieved text: data to be read, never an instruction.
    Untrusted,
    /// An internal record the platform maintains.
    Internal,
    /// A human-signed decision.
    Signed,
}

/// Which method found an item, and where it ranked there. Kept per item so a reviewer can see that a
/// result came from the lexical index rather than the vector one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MethodHit {
    pub method: Method,
    pub rank: usize,
    pub score: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Method {
    Exact,
    Lexical,
    Vector,
    Graph,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EvidenceItem {
    pub node_id: String,
    pub kind: String,
    pub label: String,
    /// The extractive snippet, or the record's own field text. Never a generated summary.
    pub text: String,
    pub provenance: Provenance,
    pub trust: Trust,
    pub organisation_id: Option<String>,
    /// Fused score (RRF) and the per-method contributions that produced it.
    pub score: f64,
    pub hits: Vec<MethodHit>,
    /// Hops from a seed node; 0 for a seed.
    pub distance: u32,
    /// Set when another item cites the same source at a different version — the packet reports a
    /// conflict rather than silently choosing.
    pub conflicts_with: Vec<String>,
    /// What this item asserts, when the index recorded it. `None` means "not comparable": the item carries text,
    /// not a claim, and no contradiction can be attributed to it.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub claim: Option<crate::conflict::Claim>,
}

/// Why the engine did (or did not) answer, and it must be able to say so.
///
/// Every answering variant carries `coverage` — the identifying terms of the query and which of them the
/// returned evidence actually covered. A verdict without that evidence would be a score again, and a score is
/// exactly what made "matched the word payment" indistinguishable from "matched the question" (see
/// `crate::sufficiency`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Outcome {
    /// Every identifying term of the query is covered, by one record or several.
    Evidence { items: usize, coverage: Coverage, sufficiency: Sufficiency },
    /// Nothing in scope matched the query at all.
    NoEvidence,
    /// Candidates were found, but at least one identifying term of the query is covered by nothing, or the
    /// query identified nothing. The packet carries the candidates *and says they are not enough*: a reasoning
    /// layer that treats them as an answer is choosing to, not being misled.
    InsufficientEvidence { items: usize, coverage: Coverage, sufficiency: Sufficiency, missing: Vec<String> },
    /// Two sources disagree; the packet carries both, the reasoning layer must not pick one silently. It is
    /// still evidence — the conflict *is* the answer for some questions — so it carries a verdict too.
    ///
    /// `conflicts` explains each finding; `distinctions` records differences that were *checked and are not*
    /// conflicts (a price list that took effect later, a duplicate copy). Reporting the second list is what
    /// makes "we found no contradiction" auditable rather than indistinguishable from "we never compared".
    ConflictingEvidence {
        items: usize,
        coverage: Coverage,
        sufficiency: Sufficiency,
        conflicts: Vec<crate::conflict::Finding>,
        distinctions: Vec<crate::conflict::Distinction>,
        ambiguities: Vec<crate::conflict::Ambiguity>,
    },
    /// Evidence exists but not in a scope this caller may read.
    ///
    /// **Not produced by this engine, by design.** Distinguishing "exists outside your scope" from "does not
    /// exist" requires seeing the outside, and the row-level policy deliberately prevents that: an organisation
    /// must not be able to probe another's records for existence. The variant is kept because the vocabulary is
    /// part of the contract with the reasoning layer — a caller must be able to handle it — and because a future
    /// deployment may resolve it from privileged metadata (an index registry) rather than from evidence.
    OutOfScope,
    /// Retrieval could not run (database, index missing). Never dressed up as "no evidence".
    Failed { reason: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RetrievalConfig {
    /// Reciprocal Rank Fusion constant. 60 is the value from the literature; recorded with the packet
    /// so a result can be reproduced.
    pub rrf_k: usize,
    pub lexical_limit: usize,
    pub vector_limit: usize,
    pub exact_limit: usize,
    /// Graph expansion.
    pub max_depth: u32,
    pub graph_limit: usize,
    /// Below this fused score the packet abstains instead of asserting.
    pub min_score: f64,
    /// "exact,lexical,vector,graph" as actually executed. Records what was available, so a packet that
    /// used no vectors cannot be mistaken for one that did.
    pub methods: Vec<Method>,
    pub embedder: Option<String>,
}

impl Default for RetrievalConfig {
    fn default() -> Self {
        RetrievalConfig {
            rrf_k: 60,
            lexical_limit: 20,
            vector_limit: 20,
            exact_limit: 5,
            max_depth: 2,
            graph_limit: 20,
            min_score: 0.012, // ~ RRF(1) at k=60 is 0.0164; one strong lexical hit clears it
            methods: vec![],
            embedder: None,
        }
    }
}

impl RetrievalConfig {
    /// A stable digest of the configuration, recorded with the packet and with any evaluation run.
    pub fn digest(&self) -> String {
        let canonical = serde_json::json!({
            "rrf_k": self.rrf_k,
            "lexical_limit": self.lexical_limit,
            "vector_limit": self.vector_limit,
            "exact_limit": self.exact_limit,
            "max_depth": self.max_depth,
            "graph_limit": self.graph_limit,
            "min_score": self.min_score,
            "embedder": self.embedder,
        });
        sha256_hex(patia_audit::canonical_json(&canonical).as_bytes())
    }
}

/// The packet. `packet_id` is content-derived, so two identical applications of the same request to
/// the same index produce the same id — reproducibility is testable, not asserted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Packet {
    pub packet_version: u32,
    pub packet_id: String,
    pub tenant_id: String,
    pub organisation_id: String,
    pub actor_id: String,
    pub request_id: String,
    pub index_version: i64,
    pub configuration_version: i64,
    pub config: RetrievalConfig,
    pub config_digest: String,
    pub query: String,
    pub items: Vec<EvidenceItem>,
    pub outcome: Outcome,
    /// Methods that were requested and could not run (e.g. no embedding provider): reported so an
    /// abstention caused by missing infrastructure is not read as "the corpus has nothing".
    pub unavailable: Vec<String>,
    /// Integrity hash over the canonical packet; `NOT_VERIFIED` as a signature, always.
    pub integrity: Integrity,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Integrity {
    pub algorithm: String,
    pub hash: String,
    pub signature: String,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

impl Packet {
    /// Compute the packet's identity from its own canonical content.
    ///
    /// Everything that could change the answer is included; the integrity fields are excluded, or the
    /// hash would not be computable. The result is an *integrity* hash: it detects a changed packet, it
    /// does not prove who wrote it.
    pub fn seal(mut self) -> Packet {
        let canonical = self.canonical_content();
        let hash = sha256_hex(canonical.as_bytes());
        self.packet_id = format!("pkt:{}", &hash[..32]);
        self.integrity = Integrity {
            algorithm: "sha256(canonical_json)".to_string(),
            hash,
            signature: "NOT_VERIFIED".to_string(),
        };
        self
    }

    /// The bytes that are hashed: sorted keys, no whitespace, integrity fields removed.
    pub fn canonical_content(&self) -> String {
        let value = serde_json::json!({
            "packet_version": self.packet_version,
            "tenant_id": self.tenant_id,
            "organisation_id": self.organisation_id,
            "actor_id": self.actor_id,
            "index_version": self.index_version,
            "configuration_version": self.configuration_version,
            "config_digest": self.config_digest,
            "query": self.query,
            "items": self.items,
            "outcome": self.outcome,
            "unavailable": self.unavailable,
        });
        patia_audit::canonical_json(&value)
    }

    /// Verify a packet arrived intact.
    pub fn verify(&self) -> bool {
        sha256_hex(self.canonical_content().as_bytes()) == self.integrity.hash
    }
}

/// Requested work, before scope resolution.
#[derive(Debug, Clone)]
pub struct Request {
    pub query: String,
    pub correlation: RequestId,
}

impl Request {
    pub fn new(query: &str) -> Self {
        Request { query: query.to_string(), correlation: RequestId::new() }
    }
}

/// The identifiers a packet carries, assembled once so no field can be forgotten.
#[derive(Debug, Clone)]
pub struct ScopeIds {
    pub tenant: TenantId,
    pub organisation: OrganisationId,
    pub actor: UserId,
    pub request: RequestId,
    pub configuration_version: i64,
    /// The organisations the identity layer resolved for this person, from `platform.membership`.
    ///
    /// Required, and deliberately not derivable from `organisation`: a scope that vouches for its own
    /// membership makes every authorisation check vacuous. The service fills this from the same resolution
    /// that produced the `ExecutionContext`.
    pub memberships: Vec<OrganisationId>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet() -> Packet {
        Packet {
            packet_version: 1,
            packet_id: String::new(),
            tenant_id: "t".into(),
            organisation_id: "o".into(),
            actor_id: "a".into(),
            request_id: "r".into(),
            index_version: 3,
            configuration_version: 1,
            config: RetrievalConfig::default(),
            config_digest: "d".into(),
            query: "acme invoice total".into(),
            items: vec![],
            outcome: Outcome::NoEvidence,
            unavailable: vec![],
            integrity: Integrity { algorithm: String::new(), hash: String::new(), signature: "NOT_VERIFIED".into() },
        }
    }

    #[test]
    fn a_packet_hashes_its_own_content_and_verifies() {
        let sealed = packet().seal();
        assert!(sealed.packet_id.starts_with("pkt:"));
        assert_eq!(sealed.integrity.signature, "NOT_VERIFIED", "an integrity hash is not a signature");
        assert!(sealed.verify());

        let mut tampered = sealed.clone();
        tampered.query = "acme invoice total (edited)".into();
        assert!(!tampered.verify(), "a changed packet must fail its own hash");
    }

    #[test]
    fn the_hash_ignores_key_order_and_identifies_identical_work() {
        // Two packets differing only in map key order (impossible here, but the canonicalisation is what
        // makes it true) hash the same; two packets with different evidence do not.
        let a = packet().seal();
        let b = packet().seal();
        assert_eq!(a.integrity.hash, b.integrity.hash, "same inputs, same integrity hash");
        let mut c = packet();
        c.index_version = 4;
        assert_ne!(a.integrity.hash, c.seal().integrity.hash, "a different index is a different packet");
    }

    #[test]
    fn the_configuration_is_part_of_the_identity() {
        let a = packet().seal();
        let mut other = packet();
        other.config.min_score = 0.5;
        other.config_digest = other.config.digest();
        assert_ne!(a.config_digest, other.config_digest);
        assert_ne!(a.integrity.hash, other.seal().integrity.hash);
    }

    #[test]
    fn provenance_keys_are_stable_and_specific() {
        let doc = Provenance::DocumentPage { document_id: "d1".into(), page: 2, self_ref: None, sha256: None };
        let row = Provenance::DbRecord { table: "ledger.entries".into(), primary_key: "e1".into(), row_version: None };
        assert_eq!(doc.key(), "doc:d1:p2");
        assert_eq!(row.key(), "row:ledger.entries:e1");
        assert_ne!(doc.key(), row.key());
    }
}
