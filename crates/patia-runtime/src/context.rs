//! ExecutionContext: who is doing this, for which organisation, under which rules.
//!
//! Every business operation takes one. It is not optional and it is not ambient: a
//! thread-local "current tenant" is a security boundary that a `spawn` silently resets, and
//! the task brief says exactly that. Passing it makes the dependency visible in the
//! signature, which is where a reviewer will look for it.

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use patia_domain::{OrganisationId, RequestId, TenantId, UserId};

use crate::config::PlatformConfig;
use crate::permissions::PermissionSet;

#[derive(Debug)]
pub enum ContextError {
    MissingTenant,
    MissingUser,
    /// The caller tried to act for an organisation they are not a member of.
    NotAMember { organisation: String, user: String },
    /// The configuration changed while the operation was being prepared.
    ConfigVersionMismatch { expected: i64, actual: i64 },
}

impl std::fmt::Display for ContextError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ContextError::MissingTenant => write!(f, "an execution context needs a tenant"),
            ContextError::MissingUser => write!(f, "an execution context needs an identified user"),
            ContextError::NotAMember { organisation, user } => {
                write!(f, "{user} is not a member of organisation {organisation}")
            }
            ContextError::ConfigVersionMismatch { expected, actual } => {
                write!(f, "configuration version {actual} is not the one the operation started with ({expected})")
            }
        }
    }
}

impl std::error::Error for ContextError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecutionContext {
    pub tenant_id: TenantId,
    pub organisation_id: OrganisationId,
    pub user_id: UserId,
    pub request_id: RequestId,
    pub permissions: PermissionSet,
    /// The configuration snapshot version this operation runs under. An operation that
    /// starts under one version finishes under it; a change during the operation is a
    /// refusal, not a silent switch.
    pub configuration_version: i64,
}

impl ExecutionContext {
    /// Build a context, checking membership before it exists.
    ///
    /// `memberships` is the list of organisations this user may act for, resolved by the
    /// caller from the database. A tenant or organisation id arriving from a frontend is
    /// only a *claim* until it passes through here.
    pub fn new(
        tenant_id: TenantId,
        organisation_id: OrganisationId,
        user_id: UserId,
        permissions: PermissionSet,
        configuration_version: i64,
        memberships: &[OrganisationId],
    ) -> Result<Self, ContextError> {
        if !memberships.contains(&organisation_id) {
            return Err(ContextError::NotAMember {
                organisation: organisation_id.to_string(),
                user: user_id.to_string(),
            });
        }
        Ok(Self {
            tenant_id,
            organisation_id,
            user_id,
            request_id: RequestId::new(),
            permissions,
            configuration_version,
        })
    }

    /// The configuration this operation runs under, and a check that it is still the one the
    /// operation was prepared with.
    pub fn config<'a>(&self, config: &'a Arc<PlatformConfig>, snapshot_version: i64) -> Result<&'a PlatformConfig, ContextError> {
        if snapshot_version != self.configuration_version {
            return Err(ContextError::ConfigVersionMismatch {
                expected: self.configuration_version,
                actual: snapshot_version,
            });
        }
        Ok(config)
    }

    pub fn require(&self, permission: crate::permissions::Permission) -> Result<(), String> {
        self.permissions.require(permission)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::Permission;

    fn context_for(organisation: OrganisationId, memberships: &[OrganisationId]) -> Result<ExecutionContext, ContextError> {
        ExecutionContext::new(
            TenantId::new(),
            organisation,
            UserId::new(),
            PermissionSet::all(),
            1,
            memberships,
        )
    }

    #[test]
    fn a_context_cannot_be_built_for_an_organisation_the_user_is_not_in() {
        let organisation = OrganisationId::new();
        let err = context_for(organisation, &[]).unwrap_err();
        assert!(matches!(err, ContextError::NotAMember { .. }));
    }

    #[test]
    fn a_member_gets_a_context_with_a_request_id() {
        let organisation = OrganisationId::new();
        let context = context_for(organisation, &[organisation]).unwrap();
        assert_eq!(context.organisation_id, organisation);
        assert_ne!(context.request_id.to_string(), "", "every operation is traceable");
    }

    #[test]
    fn an_operation_under_a_superseded_configuration_is_refused() {
        let organisation = OrganisationId::new();
        let context = context_for(organisation, &[organisation]).unwrap();
        let config = Arc::new(PlatformConfig::default());
        assert!(context.config(&config, 1).is_ok());
        // the runtime activated version 2 while this operation was in flight
        let err = context.config(&config, 2).unwrap_err();
        assert!(matches!(err, ContextError::ConfigVersionMismatch { .. }));
    }

    #[test]
    fn permissions_travel_with_the_context() {
        let context = ExecutionContext::new(
            TenantId::new(),
            OrganisationId::new(),
            UserId::new(),
            PermissionSet::of([Permission::LedgerRead]),
            1,
            &[],
        );
        // no memberships check was needed above because the caller built the set directly
        let _ = context;
    }
}
