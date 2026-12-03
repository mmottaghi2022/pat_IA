//! Permissions are a set, not a hierarchy of ifs.
//!
//! The JavaScript kernel enforces scope on tool calls (Debug_1 K3/N8). This is the same idea
//! for the Rust platform: a small, explicit vocabulary, a set carried by the execution
//! context, and a check that runs in the service rather than in the frontend.
//!
//! Deliberately not a role tree: roles are a *mapping* from a person to a set of
//! permissions, and putting the tree here would make "why can this user post?" a graph
//! traversal instead of a lookup.

use std::collections::BTreeSet;
use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    /// Read ledger balances and entries.
    LedgerRead,
    /// Post an event (subject to the propose/approve gate in production).
    LedgerPost,
    /// Reverse a posting.
    LedgerReverse,
    /// Propose a posting without releasing it.
    PostingPropose,
    /// Release a posting proposed by someone else.
    PostingApprove,
    /// Read and propose invoices.
    InvoiceRead,
    InvoiceWrite,
    /// Movements of stock.
    InventoryRead,
    InventoryMove,
    /// Documents: read evidence, ingest, approve a document review.
    DocumentRead,
    DocumentIngest,
    DocumentApprove,
    /// Workflow: advance a step, or approve an amendment.
    WorkflowAdvance,
    WorkflowAmend,
    /// Configuration and administrative actions. The only permission that changes the rules.
    PlatformConfigure,
    /// Read the audit trail.
    AuditRead,
    /// Retrieve from the knowledge index for one organisation.
    RagRead,
    /// Read the knowledge index across an entire tenant — for a firm's consolidated view, not for
    /// every member of that tenant. See `policy::Action::RagReadTenantWide`.
    TenantWideRead,
    /// Build, promote or roll back index versions.
    RagIndexAdmin,
    /// Release a proposed index version to production (separate from building it).
    RagPromote,
}

impl Permission {
    /// Every permission, for "does the operator hold everything?" checks and for tests.
    pub const ALL: &'static [Permission] = &[
        Permission::LedgerRead, Permission::LedgerPost, Permission::LedgerReverse,
        Permission::PostingPropose, Permission::PostingApprove,
        Permission::InvoiceRead, Permission::InvoiceWrite,
        Permission::InventoryRead, Permission::InventoryMove,
        Permission::DocumentRead, Permission::DocumentIngest, Permission::DocumentApprove,
        Permission::WorkflowAdvance, Permission::WorkflowAmend,
        Permission::PlatformConfigure, Permission::AuditRead,
        Permission::RagRead, Permission::TenantWideRead, Permission::RagIndexAdmin, Permission::RagPromote,
    ];

    /// Parse a permission from the string a membership row stores (e.g. `"rag:read"`).
    ///
    /// An unrecognised string is `None`, not a default: a permission that cannot be understood must
    /// not become "no permission granted" silently *or* "everything allowed" accidentally.
    pub fn from_scope(scope: &str) -> Option<Permission> {
        Permission::ALL.iter().copied().find(|p| p.as_str() == scope.trim().to_ascii_lowercase())
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Permission::LedgerRead => "ledger:read",
            Permission::LedgerPost => "ledger:post",
            Permission::LedgerReverse => "ledger:reverse",
            Permission::PostingPropose => "posting:propose",
            Permission::PostingApprove => "posting:approve",
            Permission::InvoiceRead => "invoice:read",
            Permission::InvoiceWrite => "invoice:write",
            Permission::InventoryRead => "inventory:read",
            Permission::InventoryMove => "inventory:move",
            Permission::DocumentRead => "document:read",
            Permission::DocumentIngest => "document:ingest",
            Permission::DocumentApprove => "document:approve",
            Permission::WorkflowAdvance => "workflow:advance",
            Permission::WorkflowAmend => "workflow:amend",
            Permission::PlatformConfigure => "platform:configure",
            Permission::AuditRead => "audit:read",
            Permission::RagRead => "rag:read",
            Permission::TenantWideRead => "rag:tenant-wide-read",
            Permission::RagIndexAdmin => "rag:index-admin",
            Permission::RagPromote => "rag:promote",
        }
    }
}

impl fmt::Display for Permission {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.as_str())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PermissionSet(BTreeSet<Permission>);

impl PermissionSet {
    pub fn empty() -> Self {
        Self(BTreeSet::new())
    }

    /// The operator account: everything. It exists as a constructor rather than as a wildcard
    /// so that "who has every permission?" is a question with one answer.
    pub fn all() -> Self {
        Self(Permission::ALL.iter().copied().collect())
    }

    pub fn of(permissions: impl IntoIterator<Item = Permission>) -> Self {
        Self(permissions.into_iter().collect())
    }

    pub fn grant(&mut self, permission: Permission) {
        self.0.insert(permission);
    }

    pub fn revoke(&mut self, permission: Permission) {
        self.0.remove(&permission);
    }

    pub fn holds(&self, permission: Permission) -> bool {
        self.0.contains(&permission)
    }

    /// The check a service calls before doing the work.
    pub fn require(&self, permission: Permission) -> Result<(), String> {
        if self.holds(permission) {
            Ok(())
        } else {
            Err(format!("missing permission {permission}"))
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = &Permission> {
        self.0.iter()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_permission_must_be_granted_to_be_held() {
        let mut set = PermissionSet::empty();
        assert!(!set.holds(Permission::LedgerPost));
        assert!(set.require(Permission::LedgerPost).is_err());
        set.grant(Permission::LedgerPost);
        assert!(set.require(Permission::LedgerPost).is_ok());
    }

    #[test]
    fn the_operator_holds_every_permission() {
        let all = PermissionSet::all();
        for permission in Permission::ALL {
            assert!(all.holds(*permission), "operator is missing {permission}");
        }
    }

    #[test]
    fn posting_and_approving_are_separate() {
        // The two halves of a posting are different permissions: the assistant may propose,
        // only a person may approve (Debug_1 H1).
        let proposer = PermissionSet::of([Permission::PostingPropose, Permission::LedgerRead]);
        assert!(proposer.holds(Permission::PostingPropose));
        assert!(!proposer.holds(Permission::PostingApprove));
    }

    #[test]
    fn a_scope_string_round_trips_and_junk_is_refused() {
        for permission in Permission::ALL {
            assert_eq!(Permission::from_scope(permission.as_str()), Some(*permission));
        }
        assert_eq!(Permission::from_scope("rag:read"), Some(Permission::RagRead));
        assert_eq!(Permission::from_scope(" RAG:READ "), Some(Permission::RagRead));
        assert_eq!(Permission::from_scope("rag:everything"), None, "an unknown scope grants nothing");
        assert_eq!(Permission::from_scope(""), None);
    }

    #[test]
    fn sets_are_comparable_after_serialisation() {
        let set = PermissionSet::of([Permission::LedgerRead, Permission::AuditRead]);
        let json = serde_json::to_string(&set).unwrap();
        let back: PermissionSet = serde_json::from_str(&json).unwrap();
        assert_eq!(set, back);
    }
}
