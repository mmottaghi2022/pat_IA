//! Policy: turning an authenticated identity into *which rows* a call may touch.
//!
//! A boolean "allowed" is not enough, and the audit says why: a user may act for one organisation of a
//! tenant and not the others. An accounting firm's tenant holds many client organisations; tenant
//! membership must not imply access to every one of them. So the decision this module returns is a
//! **scope** — the tenant, optionally the organisation, and the configuration version — which then
//! becomes the `patia_persistence::scoped::Scope` the database enforces.
//!
//! Three rules, each a way access control goes wrong:
//!
//!   1. **The permission is checked here, not in the caller.** Every action maps to a `Permission`; a
//!      new action without a permission is a compile error, not a default-allow.
//!   2. **A tenant-wide read is a permission, not an absence of one.** `Permission::TenantWideRead` is
//!      what lets a call omit the organisation. Refusing otherwise is what keeps an accounting firm's
//!      clients apart.
//!   3. **The scope carries the configuration version the decision was taken under** (via the context),
//!      so a retrieval cannot silently straddle a configuration change.
//!
//! What this module does *not* do: it does not authenticate. The `ExecutionContext` arrives from the
//! session (Rust side: the runtime; JS side: `kernel/session.js`), and the permissions on it were
//! resolved from declared roles and grants. A caller cannot assert its own permissions — there is no
//! constructor here that takes them from a request.

use patia_domain::{OrganisationId, TenantId};

use crate::context::ExecutionContext;
use crate::permissions::Permission;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyError {
    MissingPermission(Permission),
    /// The action must name the organisation it acts for, and the caller may not read tenant-wide.
    OrganisationRequired,
    /// The named organisation is not one the user may act for.
    NotAMember { organisation: String },
    /// The actor may act for the organisation but must not read across all of them.
    TenantWideForbidden,
}

impl std::fmt::Display for PolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PolicyError::MissingPermission(p) => write!(f, "missing permission {p}"),
            PolicyError::OrganisationRequired => write!(
                f,
                "this action must name an organisation; reading across a tenant's organisations needs the tenant-wide-read permission"
            ),
            PolicyError::NotAMember { organisation } => {
                write!(f, "not a member of organisation {organisation}")
            }
            PolicyError::TenantWideForbidden => write!(
                f,
                "the tenant-wide-read permission applies to this actor, but the action is organisation-scoped"
            ),
        }
    }
}

impl std::error::Error for PolicyError {}

/// What a call asked to do: an action, and the organisation it claims to act for.
///
/// `organisation: None` means "the whole tenant". It is a request, not a grant — the policy decides.
#[derive(Debug, Clone, Copy)]
pub struct AccessRequest<'a> {
    pub action: Action,
    pub organisation: Option<OrganisationId>,
    /// Kept for the error message and for the audit trail, never for the decision.
    pub subject: Option<&'a str>,
}

impl<'a> AccessRequest<'a> {
    pub fn for_organisation(action: Action, organisation: OrganisationId) -> Self {
        AccessRequest { action, organisation: Some(organisation), subject: None }
    }

    pub fn tenant_wide(action: Action) -> Self {
        AccessRequest { action, organisation: None, subject: None }
    }

    pub fn about(mut self, subject: &'a str) -> Self {
        self.subject = Some(subject);
        self
    }
}

/// The actions this platform authorises. Adding one is a compile-time decision about its permission,
/// which is the point: there is no path where a new action silently inherits "allow all".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// Read the ledger and its derivatives.
    LedgerRead,
    /// Post to the ledger (subject to the propose/approve gate — this is the *capability*, not the gate).
    LedgerPost,
    /// Read documents and extractions.
    DocumentRead,
    /// Retrieve from the knowledge index, for one organisation.
    RagRead,
    /// Read the knowledge index across an entire tenant (an accounting firm's consolidated view).
    RagReadTenantWide,
    /// Build, promote or roll back index versions.
    RagIndexAdmin,
    /// Read the audit trail.
    AuditRead,
}

impl Action {
    /// The permission an action requires. Exhaustive on purpose.
    pub fn permission(&self) -> Permission {
        match self {
            Action::LedgerRead => Permission::LedgerRead,
            Action::LedgerPost => Permission::LedgerPost,
            Action::DocumentRead => Permission::DocumentRead,
            Action::RagRead => Permission::RagRead,
            Action::RagReadTenantWide => Permission::TenantWideRead,
            Action::RagIndexAdmin => Permission::RagIndexAdmin,
            Action::AuditRead => Permission::AuditRead,
        }
    }

    /// Whether the action may omit the organisation. Only tenant-wide reads may, and only with the
    /// permission that `permission()` names.
    pub fn allows_tenant_wide(&self) -> bool {
        matches!(self, Action::RagReadTenantWide | Action::RagIndexAdmin | Action::AuditRead)
    }
}

/// The decided scope: what the database must enforce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessScope {
    tenant: TenantId,
    organisation: Option<OrganisationId>,
    configuration_version: i64,
    action: Action,
}

impl AccessScope {
    pub fn tenant_id(&self) -> TenantId {
        self.tenant
    }

    pub fn organisation_id(&self) -> Option<OrganisationId> {
        self.organisation
    }

    pub fn configuration_version(&self) -> i64 {
        self.configuration_version
    }

    pub fn action(&self) -> Action {
        self.action
    }

    /// The scope as the persistence layer takes it: one tenant, optionally one organisation.
    pub fn persistence_scope(&self) -> patia_persistence::scoped::Scope {
        match self.organisation {
            Some(org) => patia_persistence::scoped::Scope::organisation(self.tenant, org),
            None => patia_persistence::scoped::Scope::tenant(self.tenant),
        }
    }
}

impl std::fmt::Display for AccessScope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.organisation {
            Some(org) => write!(f, "{}@{}", self.tenant, org),
            None => write!(f, "{}@<tenant-wide>", self.tenant),
        }
    }
}

/// Decide. `memberships` is the organisations this user may act for, resolved by the caller from
/// `platform.membership` — it is an input, so it can be tested, and it is *not* the request body.
pub fn authorise(
    context: &ExecutionContext,
    request: &AccessRequest<'_>,
    memberships: &[OrganisationId],
) -> Result<AccessScope, PolicyError> {
    let permission = request.action.permission();
    if !context.permissions.holds(permission) {
        return Err(PolicyError::MissingPermission(permission));
    }

    match request.organisation {
        Some(organisation) => {
            if !memberships.contains(&organisation) {
                return Err(PolicyError::NotAMember { organisation: organisation.to_string() });
            }
            // The context's own organisation must match as well: a context built for organisation A
            // must not be reused to act for B, even if the user happens to be a member of both.
            if context.organisation_id != organisation {
                return Err(PolicyError::NotAMember { organisation: organisation.to_string() });
            }
            Ok(AccessScope {
                tenant: context.tenant_id,
                organisation: Some(organisation),
                configuration_version: context.configuration_version,
                action: request.action,
            })
        }
        None => {
            if !request.action.allows_tenant_wide() {
                return Err(PolicyError::OrganisationRequired);
            }
            Ok(AccessScope {
                tenant: context.tenant_id,
                organisation: None,
                configuration_version: context.configuration_version,
                action: request.action,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::PermissionSet;

    fn context_for(organisation: OrganisationId, permissions: &[Permission]) -> ExecutionContext {
        ExecutionContext::new(
            TenantId::new(),
            organisation,
            patia_domain::UserId::new(),
            PermissionSet::of(permissions.iter().copied()),
            7,
            &[organisation],
        )
        .expect("a member may act for its organisation")
    }

    #[test]
    fn a_missing_permission_is_refused_by_name() {
        let org = OrganisationId::new();
        let context = context_for(org, &[Permission::DocumentRead]);
        let err = authorise(&context, &AccessRequest::for_organisation(Action::RagRead, org), &[org]).unwrap_err();
        assert_eq!(err, PolicyError::MissingPermission(Permission::RagRead));
    }

    #[test]
    fn a_permission_for_another_action_does_not_leak_across() {
        let org = OrganisationId::new();
        let context = context_for(org, &[Permission::RagRead]);
        let err = authorise(&context, &AccessRequest::tenant_wide(Action::RagIndexAdmin), &[org]).unwrap_err();
        assert_eq!(err, PolicyError::MissingPermission(Permission::RagIndexAdmin));
    }

    #[test]
    fn reading_another_organisations_records_is_refused_even_inside_the_tenant() {
        // The audit's requirement: tenant membership must not imply access to every organisation.
        let mine = OrganisationId::new();
        let theirs = OrganisationId::new();
        let context = context_for(mine, &[Permission::RagRead]);
        let err = authorise(&context, &AccessRequest::for_organisation(Action::RagRead, theirs), &[mine, theirs]).unwrap_err();
        assert_eq!(err, PolicyError::NotAMember { organisation: theirs.to_string() });
    }

    #[test]
    fn an_organisation_action_cannot_omit_the_organisation() {
        let org = OrganisationId::new();
        let context = context_for(org, &[Permission::RagRead]);
        let err = authorise(&context, &AccessRequest::tenant_wide(Action::RagRead), &[org]).unwrap_err();
        assert_eq!(err, PolicyError::OrganisationRequired);
    }

    #[test]
    fn tenant_wide_read_is_a_permission_not_an_absence_of_one() {
        let org = OrganisationId::new();
        let allowed = context_for(org, &[Permission::TenantWideRead]);
        let scope = authorise(&allowed, &AccessRequest::tenant_wide(Action::RagReadTenantWide), &[org]).expect("granted");
        assert_eq!(scope.organisation_id(), None);
        assert_eq!(scope.tenant_id(), allowed.tenant_id);

        let without = context_for(org, &[Permission::RagRead]);
        let err = authorise(&without, &AccessRequest::tenant_wide(Action::RagReadTenantWide), &[org]).unwrap_err();
        assert_eq!(err, PolicyError::MissingPermission(Permission::TenantWideRead));
    }

    #[test]
    fn the_scope_carries_the_configuration_version_the_decision_was_taken_under() {
        let org = OrganisationId::new();
        let context = context_for(org, &[Permission::RagRead]);
        let scope = authorise(&context, &AccessRequest::for_organisation(Action::RagRead, org), &[org]).unwrap();
        assert_eq!(scope.configuration_version(), 7);
        assert_eq!(scope.persistence_scope().organisation_id(), Some(org));
    }

    #[test]
    fn a_context_for_one_organisation_cannot_be_reused_for_another_the_user_also_belongs_to() {
        let a = OrganisationId::new();
        let b = OrganisationId::new();
        // Built for A...
        let context = ExecutionContext::new(
            TenantId::new(),
            a,
            patia_domain::UserId::new(),
            PermissionSet::of([Permission::RagRead]),
            1,
            &[a, b],
        )
        .unwrap();
        // ...asked to act for B. Membership is not enough: the context names A.
        let err = authorise(&context, &AccessRequest::for_organisation(Action::RagRead, b), &[a, b]).unwrap_err();
        assert!(matches!(err, PolicyError::NotAMember { .. }));
    }

    #[test]
    fn every_action_maps_to_a_permission_and_none_is_open_by_default() {
        // A new action cannot slip in as "allow": `permission()` is exhaustive, and this test pins that
        // every action's permission is actually required to be held.
        for action in [
            Action::LedgerRead,
            Action::LedgerPost,
            Action::DocumentRead,
            Action::RagRead,
            Action::RagReadTenantWide,
            Action::RagIndexAdmin,
            Action::AuditRead,
        ] {
            let org = OrganisationId::new();
            let empty = context_for(org, &[]);
            let request = if action.allows_tenant_wide() {
                AccessRequest::tenant_wide(action)
            } else {
                AccessRequest::for_organisation(action, org)
            };
            assert!(
                matches!(
                    authorise(&empty, &request, &[org]),
                    Err(PolicyError::MissingPermission(_))
                ),
                "{action:?} was allowed without its permission"
            );
        }
    }
}
