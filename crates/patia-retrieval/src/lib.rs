//! M12 retrieval: evidence, provenance, abstention — inside the platform's scope.
//!
//! The crate is deliberately small and depends only on the platform's existing pieces: `patia-persistence`
//! for scoped transactions, `patia-runtime` for the permission and policy vocabulary, `patia-audit` for the
//! canonical hash and the audit writer, `patia-domain` for the typed ids.
//!
//! It is not a runtime and not a second authentication path: it takes an already-authorised
//! `ScopeIds`/`ExecutionContext` and never resolves identity itself.

pub mod citation;
pub mod conflict;
pub mod embed;
pub mod eval;
pub mod index;
pub mod jobs;
pub mod engine;
pub mod packet;
pub mod query;
pub mod sufficiency;
pub mod promotion;
pub mod rank;

pub use citation::{resolve, CitationStatus, ResolvedCitation};
pub use embed::{cosine, EmbedError, Embedder, HashEmbedder, NoEmbedder};
pub use engine::{default_engine, Engine, RetrievalError};
pub use packet::{EvidenceItem, Integrity, Method, MethodHit, Outcome, Packet, Provenance, Request, RetrievalConfig, ScopeIds, Trust};
pub use promotion::{promote, rollback, PromotionRequest, PromotionResult};
