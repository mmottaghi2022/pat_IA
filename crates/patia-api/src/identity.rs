//! From an authenticated HTTP request to a validated `ExecutionContext`.
//!
//! `patia-api` authenticated its *caller* (a service bearer token) and nothing else: there was no
//! principal, no tenant, no organisation, and therefore no way for the database to know whose rows it
//! was reading. This module closes that gap with the smallest mechanism that does not become a second
//! authentication system.
//!
//! ## The two-part rule
//!
//! 1. **Identity is asserted by the layer that owns sessions.** The JavaScript gateway already
//!    authenticates people (PIN → scrypt → HMAC session). It mints a short-lived *context assertion*
//!    naming the person, the tenant and the organisation it resolved for them, signed with a shared
//!    secret. This module verifies that signature. It does not check a PIN, and it must not: two
//!    credential systems would be two answers to "who is this".
//!
//! 2. **Authority is resolved here, from the database.** The assertion says *who* and *for which
//!    organisation*; it deliberately carries **no permissions**. This module reads
//!    `platform.membership` (active rows only) and takes the permissions from there. So a stale or
//!    tampered assertion cannot escalate: the worst it can do is name a person and an organisation,
//!    and the membership row decides the rest.
//!
//! Consequences, which are the properties the audit asked for:
//!
//! * a tenant or organisation id in the request body, query string or a plain header is **never read**;
//! * an assertion for a tenant the person does not belong to resolves to nothing → 401;
//! * an organisation the person is not an active member of → 403, not an empty result;
//! * revoking a membership takes effect on the next request, because permissions are read per request
//!   (there is no cache to expire — see the test `revocation_is_a_row_update`).
//!
//! ## What the token is not
//!
//! It is a *bearer assertion*, not a signature over the request. It proves the gateway minted it
//! recently; it does not prove the bearer is the person. Transport security and the short expiry are
//! the mitigations, and the token is single-purpose: it authorises context resolution, nothing else.

use std::collections::BTreeSet;

use hmac::{Hmac, Mac};
use patia_domain::{OrganisationId, RequestId, TenantId, UserId};
use patia_persistence::{scoped::Scope, Database};
use patia_runtime::policy::{self, AccessRequest, AccessScope, Action};
use patia_runtime::{ExecutionContext, Permission, PermissionSet};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

/// Token lifetime ceiling. A context assertion outliving the work it authorises is a credential.
pub const MAX_TTL_SECONDS: i64 = 300;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContextError {
    Missing,
    Malformed(&'static str),
    BadSignature,
    Expired,
    /// The person named by the assertion does not exist in that tenant.
    UnknownPrincipal,
    /// No active membership for the asserted organisation.
    NotAMember { organisation: String },
    MissingPermission(Permission),
    Database(String),
    Unconfigured,
}

impl std::fmt::Display for ContextError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ContextError::Missing => write!(f, "no context assertion was presented"),
            ContextError::Malformed(what) => write!(f, "the context assertion is malformed: {what}"),
            ContextError::BadSignature => write!(f, "the context assertion is not signed by this deployment"),
            ContextError::Expired => write!(f, "the context assertion has expired"),
            ContextError::UnknownPrincipal => write!(f, "the asserted person is not known in that tenant"),
            ContextError::NotAMember { organisation } => write!(f, "not an active member of organisation {organisation}"),
            ContextError::MissingPermission(p) => write!(f, "missing permission {p}"),
            ContextError::Database(m) => write!(f, "cannot resolve the context: {m}"),
            ContextError::Unconfigured => write!(f, "PAT_CONTEXT_SECRET is not set, so no assertion can be verified"),
        }
    }
}

impl std::error::Error for ContextError {}

impl From<patia_persistence::DbError> for ContextError {
    fn from(err: patia_persistence::DbError) -> Self {
        ContextError::Database(err.to_string())
    }
}

pub fn status_for(error: &ContextError) -> u16 {
    match error {
        ContextError::Missing | ContextError::Malformed(_) | ContextError::BadSignature | ContextError::Expired | ContextError::UnknownPrincipal => 401,
        ContextError::NotAMember { .. } | ContextError::MissingPermission(_) => 403,
        ContextError::Unconfigured | ContextError::Database(_) => 503,
    }
}

pub fn code_for(error: &ContextError) -> &'static str {
    match error {
        ContextError::Missing => "CONTEXT_REQUIRED",
        ContextError::Malformed(_) => "CONTEXT_MALFORMED",
        ContextError::BadSignature => "CONTEXT_BAD_SIGNATURE",
        ContextError::Expired => "CONTEXT_EXPIRED",
        ContextError::UnknownPrincipal => "CONTEXT_UNKNOWN_PRINCIPAL",
        ContextError::NotAMember { .. } => "CONTEXT_NOT_A_MEMBER",
        ContextError::MissingPermission(_) => "CONTEXT_MISSING_PERMISSION",
        ContextError::Database(_) => "CONTEXT_DB_UNAVAILABLE",
        ContextError::Unconfigured => "CONTEXT_UNCONFIGURED",
    }
}

/// The verified content of an assertion: who, for which tenant, for which organisation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextToken {
    pub person: UserId,
    pub tenant: TenantId,
    pub organisation: OrganisationId,
    pub expires_at: i64,
    pub nonce: String,
}

fn b64url_decode(input: &str) -> Option<Vec<u8>> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buffer: u32 = 0;
    let mut bits = 0u32;
    for byte in input.bytes() {
        if byte == b'=' {
            continue;
        }
        let value = ALPHABET.iter().position(|c| *c == byte)? as u32;
        buffer = (buffer << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

fn hmac_hex(secret: &str, message: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(message);
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Verify the signature and the expiry, and return the claims.
///
/// The signature covers the *encoded payload verbatim* (`v1.<payload>`), so re-encoding tricks
/// (duplicate keys, alternative escapes) do not survive: the bytes that were signed are the bytes
/// that are parsed.
pub fn verify(raw: &str, secret: &str, now_epoch: i64) -> Result<ContextToken, ContextError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(ContextError::Missing);
    }
    let mut parts = raw.split('.');
    let version = parts.next().ok_or(ContextError::Malformed("no version"))?;
    let payload_b64 = parts.next().ok_or(ContextError::Malformed("no payload"))?;
    let signature = parts.next().ok_or(ContextError::Malformed("no signature"))?;
    if parts.next().is_some() {
        return Err(ContextError::Malformed("too many segments"));
    }
    if version != "v1" {
        return Err(ContextError::Malformed("unknown version"));
    }

    let expected = hmac_hex(secret, format!("v1.{payload_b64}").as_bytes());
    // Constant-time comparison: a byte-by-byte early exit reports the shared prefix.
    let given = signature.trim().to_ascii_lowercase();
    if given.len() != expected.len() {
        return Err(ContextError::BadSignature);
    }
    let mut diff = 0u8;
    for (a, b) in given.bytes().zip(expected.bytes()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return Err(ContextError::BadSignature);
    }

    let payload = b64url_decode(payload_b64).ok_or(ContextError::Malformed("payload is not base64url"))?;
    let claims: serde_json::Value = serde_json::from_slice(&payload).map_err(|_| ContextError::Malformed("payload is not JSON"))?;
    let field = |name: &str| claims.get(name).and_then(|v| v.as_str()).map(|s| s.to_string());

    let person = field("sub").and_then(|v| UserId::parse(&v).ok()).ok_or(ContextError::Malformed("sub"))?;
    let tenant = field("ten").and_then(|v| TenantId::parse(&v).ok()).ok_or(ContextError::Malformed("ten"))?;
    let organisation = field("org").and_then(|v| OrganisationId::parse(&v).ok()).ok_or(ContextError::Malformed("org"))?;
    let expires_at = claims.get("exp").and_then(|v| v.as_i64()).ok_or(ContextError::Malformed("exp"))?;
    let nonce = field("jti").ok_or(ContextError::Malformed("jti"))?;

    if expires_at <= now_epoch {
        return Err(ContextError::Expired);
    }
    if expires_at - now_epoch > MAX_TTL_SECONDS {
        // A token minted with a long life defeats the point of short-lived context.
        return Err(ContextError::Malformed("expiry is further away than the allowed lifetime"));
    }

    Ok(ContextToken { person, tenant, organisation, expires_at, nonce })
}

/// What resolution produced: the runtime context, the authorisation decision, and the raw scopes as
/// the database stores them (useful in an audit record and in the `/api/context` response).
#[derive(Debug, Clone)]
pub struct ResolvedContext {
    pub context: ExecutionContext,
    pub scope: AccessScope,
    pub role: Option<String>,
    pub scopes: Vec<String>,
    pub memberships: Vec<OrganisationId>,
}

/// Read the person, the memberships and the permissions, then authorise the action.
///
/// Every query runs inside a transaction scoped to the asserted tenant, so the reads themselves are
/// subject to row-level security: a forged tenant in a validly signed token (which only the gateway
/// could produce) still yields no rows, and therefore no context.
pub fn resolve(database: &mut Database, token: &ContextToken, action: Action) -> Result<ResolvedContext, ContextError> {
    let scope = Scope::organisation(token.tenant, token.organisation);
    let resolved = database
        .scoped(&scope, |tx| {
            let person = tx
                .query_opt(
                    "SELECT name FROM platform.person WHERE user_id = $1 AND tenant_id = $2 AND is_active",
                    &[&token.person.as_uuid(), &token.tenant.as_uuid()],
                )
                .map_err(|e| ContextError::Database(e.to_string()))?;
            if person.is_none() {
                return Err(ContextError::UnknownPrincipal);
            }

            // The role and the permissions live on the membership row, not on the person: a person is
            // one human, and their authority differs per organisation.
            let memberships = tx
                .query(
                    "SELECT organisation_id, role, permissions FROM platform.membership
                      WHERE tenant_id = $1 AND user_id = $2 AND is_active",
                    &[&token.tenant.as_uuid(), &token.person.as_uuid()],
                )
                .map_err(|e| ContextError::Database(e.to_string()))?;
            if memberships.is_empty() {
                return Err(ContextError::NotAMember { organisation: token.organisation.to_string() });
            }

            let mut orgs: Vec<OrganisationId> = Vec::new();
            let mut permissions = BTreeSet::new();
            let mut raw_scopes: Vec<String> = Vec::new();
            let mut role: Option<String> = None;
            let mut in_organisation = false;
            for row in &memberships {
                let organisation: uuid::Uuid = row.get(0);
                let organisation = OrganisationId::parse(&organisation.to_string())
                    .map_err(|_| ContextError::Database("membership carries a malformed organisation id".into()))?;
                orgs.push(organisation);
                if organisation == token.organisation {
                    in_organisation = true;
                    role = row.get(1);
                    let scopes: Vec<String> = row.get(2);
                    for scope in scopes {
                        raw_scopes.push(scope.clone());
                        if let Some(permission) = Permission::from_scope(&scope) {
                            permissions.insert(permission);
                        }
                    }
                }
            }
            if !in_organisation {
                return Err(ContextError::NotAMember { organisation: token.organisation.to_string() });
            }

            let config_version: i64 = tx
                .query_opt(
                    "SELECT version FROM platform.platform_config_versions
                      WHERE (tenant_id = $1 OR tenant_id IS NULL) AND state = 'active'
                      ORDER BY tenant_id NULLS LAST, version DESC LIMIT 1",
                    &[&token.tenant.as_uuid()],
                )
                .map_err(|e| ContextError::Database(e.to_string()))?
                .map(|row| row.get::<_, i64>(0))
                .unwrap_or(0);

            Ok((role, orgs, permissions, raw_scopes, config_version))
        })?;

    let (role, memberships, permissions, raw_scopes, configuration_version) = resolved;
    let permission_set = PermissionSet::of(permissions);
    let context = ExecutionContext::new(
        token.tenant,
        token.organisation,
        token.person,
        permission_set,
        configuration_version,
        &memberships,
    )
    .map_err(|_| ContextError::NotAMember { organisation: token.organisation.to_string() })?;

    // The policy layer decides *which* action is allowed and returns the scope the database enforces.
    // Authorising here rather than in the handler is what keeps "did this request check its scope?" a
    // property of one function.
    let request = AccessRequest::for_organisation(action, token.organisation);
    let access = match policy::authorise(&context, &request, &memberships) {
        Ok(access) => access,
        Err(policy::PolicyError::MissingPermission(permission)) => return Err(ContextError::MissingPermission(permission)),
        Err(_) => return Err(ContextError::NotAMember { organisation: token.organisation.to_string() }),
    };

    Ok(ResolvedContext { context, scope: access, role, scopes: raw_scopes, memberships })
}

/// The correlation id of a request, for the audit trail. Derived from the assertion nonce so it ties
/// the HTTP request to the audit event without trusting a header the client controls.
pub fn correlation(token: &ContextToken) -> RequestId {
    // A UUID-shaped id derived deterministically from the nonce: the nonce is unique per mint, so the
    // correlation is too, and it needs no extra storage.
    let digest = hmac_hex(&token.nonce, token.tenant.as_uuid().as_bytes());
    let hex = &digest[..32];
    let formatted = format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32]);
    RequestId::parse(&formatted).unwrap_or_else(|_| RequestId::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "test-context-secret-0123456789abcdef";

    fn mint(person: &str, tenant: &str, organisation: &str, exp: i64, secret: &str) -> String {
        let payload = serde_json::json!({
            "sub": person, "ten": tenant, "org": organisation, "exp": exp, "jti": "nonce-1"
        });
        let encoded = base64url(payload.to_string().as_bytes());
        let signature = hmac_hex(secret, format!("v1.{encoded}").as_bytes());
        format!("v1.{encoded}.{signature}")
    }

    fn base64url(bytes: &[u8]) -> String {
        const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
            let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
            out.push(ALPHABET[(n >> 18) as usize & 63] as char);
            out.push(ALPHABET[(n >> 12) as usize & 63] as char);
            if chunk.len() > 1 {
                out.push(ALPHABET[(n >> 6) as usize & 63] as char);
            }
            if chunk.len() > 2 {
                out.push(ALPHABET[n as usize & 63] as char);
            }
        }
        out
    }

    const PERSON: &str = "99999999-0000-0000-0000-000000000001";
    const TENANT: &str = "11111111-1111-1111-1111-111111111111";
    const ORG: &str = "aaaaaaaa-0000-0000-0000-000000000001";

    #[test]
    fn a_well_formed_assertion_verifies_and_carries_no_permissions() {
        let token = mint(PERSON, TENANT, ORG, 1_000, SECRET);
        let verified = verify(&token, SECRET, 900).expect("valid");
        assert_eq!(verified.person.to_string(), PERSON);
        assert_eq!(verified.tenant.to_string(), TENANT);
        assert_eq!(verified.organisation.to_string(), ORG);
        // There is no place in the claims for a permission: authority is read from the database.
        assert!(!token.contains("permission"), "the assertion must not carry authority");
    }

    #[test]
    fn a_tampered_payload_is_refused_even_with_a_valid_signature_format() {
        let token = mint(PERSON, TENANT, ORG, 1_000, SECRET);
        let mut parts: Vec<&str> = token.split('.').collect();
        let forged_payload = base64url(br#"{"sub":"99999999-0000-0000-0000-000000000002","ten":"11111111-1111-1111-1111-111111111111","org":"aaaaaaaa-0000-0000-0000-000000000001","exp":1000,"jti":"n"}"#);
        parts[1] = &forged_payload;
        let forged = parts.join(".");
        assert_eq!(verify(&forged, SECRET, 900), Err(ContextError::BadSignature));
    }

    #[test]
    fn a_token_signed_with_another_secret_is_refused() {
        let token = mint(PERSON, TENANT, ORG, 1_000, "another-secret-entirely-000000");
        assert_eq!(verify(&token, SECRET, 900), Err(ContextError::BadSignature));
    }

    #[test]
    fn an_expired_token_is_refused() {
        let token = mint(PERSON, TENANT, ORG, 1_000, SECRET);
        assert_eq!(verify(&token, SECRET, 1_001), Err(ContextError::Expired));
    }

    #[test]
    fn a_token_with_an_absurd_lifetime_is_refused() {
        let token = mint(PERSON, TENANT, ORG, 10_000, SECRET);
        assert!(matches!(verify(&token, SECRET, 900), Err(ContextError::Malformed(_))));
    }

    #[test]
    fn malformed_input_is_refused_without_panicking() {
        for bad in ["", "v1", "v1.payload", "v2.a.b.c", "v1..signature", "v1.!!!.abc"] {
            assert!(verify(bad, SECRET, 900).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_status_codes_separate_auth_from_authorisation() {
        assert_eq!(status_for(&ContextError::BadSignature), 401);
        assert_eq!(status_for(&ContextError::Expired), 401);
        assert_eq!(status_for(&ContextError::NotAMember { organisation: "x".into() }), 403);
        assert_eq!(status_for(&ContextError::Unconfigured), 503);
    }
}
