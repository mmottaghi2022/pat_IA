# Organisation isolation and the deployment model — the decision

**Status:** decided and implemented as a proposal (`migrations/pg/proposed/006_organisation_isolation.sql`),
tested on disposable PostgreSQL (9 tests). Nothing applied to a live database.

---

## 1. The question

The M12 audit established **tenant** isolation and recorded **organisation** isolation as
"policy-only": a policy layer that returned a scope, but no database predicate anywhere. The
requirement is explicit: *tenant membership must not grant access to every organisation's records*, and
cross-organisation access must fail closed for retrieval, graph expansion, packets, citations, caches
and feedback.

## 2. The three options, against the data model as it is

| Option | What it means | Fit with Pat_IA |
|---|---|---|
| **A. Explicit ownership only** | every evidence row carries `organisation_id`; the service filters | necessary but **insufficient on its own** — a filter is what "policy-only" already meant; a forgotten `WHERE` leaks |
| **B. Policy from membership only** | no ownership column; the database derives the allowed set from `platform.membership` | impossible for evidence: a ledger line or a `rag.node` has no way to say which organisation it belongs to |
| **C. Ownership + policy** *(chosen)* | rows carry `organisation_id`; `FORCE` RLS compares it against the transaction's declared organisation **and** a live membership row | matches the model: tenants own organisations, organisations own evidence, membership is the authority record |

**Decision: C.** The work is split so that neither half is load-bearing alone:

* **ownership** (`rag.node.organisation_id`, `platform.organisation_settings.organisation_id`):
  `NULL` means *tenant-shared reference material* — the regulatory register, the Xdoc catalogue, the
  jurisdiction basis — readable by every organisation of the tenant, writable by none through the
  application role. A non-NULL value names the owner.
* **policy** (`platform.may_read_organisation`, `may_write_organisation`): the row is visible only if
  its owner is the organisation this transaction declared **and** the actor has an active membership of
  it; or if the actor holds the tenant-wide read permission (proved by a flag the service sets *after*
  `patia_runtime::policy` authorised `RagReadTenantWide`); or if the row is shared reference material.
* **reads and writes differ**: reading shared material is allowed, writing it is not. A build writes
  evidence for one organisation; only a reviewed administrative path could publish reference material.

### Why the ledger is not part of this

`ledger` (6 tables) and `core` (12) have **no** `tenant_id` and **no** `organisation_id` (measured in the
impact map). Adding them is a schema change across 18 tables plus a backfill plus every query — for a
requirement that does not exist under the deployment model in §3. The ledger's isolation is
**deployment-level**. This is stated, not implied.

## 3. Deployment model (recorded decision)

**Pat_IA deploys one PostgreSQL database per customer.** `setup.sh` builds a single `core` database;
the ledger, the operational core and the audit trail are single-tenant by construction.

| Aspect | Implication |
|---|---|
| Ledger and accounting isolation | by deployment: two customers are two databases. No `tenant_id` is added to accounting tables without a reviewed migration and a demonstrated requirement. |
| Tenant identity | exists in `platform` because one firm (tenant) may serve many client organisations. The tenant is not "a customer's data slice"; it is the firm running the deployment. |
| Organisation permissions | derived from `platform.membership` (active rows), never from a request. One firm, many clients, per-client authority. |
| RLS policies | tenant predicate on platform/rag; organisation predicate on organisation-owned rows; `FORCE` so the owner is not exempt; `pat_app` has no `BYPASSRLS`. |
| M12 index scope | per tenant, with per-organisation ownership inside it (one index version serves the tenant; the rows decide which organisation may read what). A shared multi-customer index would need the same predicates and would be strictly harder to prove — not needed. |
| Migrations / operations | run as the administrative role per database (one per deployment). The application role never migrates. |

If Pat_IA later serves several customers from one database, that is a **new migration programme**:
`tenant_id` on 18 tables, a backfill, RLS on the ledger, and a review of every query — not a flag.

## 4. What the tests prove (`tests/org-isolation.test.js`, 9 tests, as `pat_app`)

| Property | Result |
|---|---|
| an organisation sees its own evidence + tenant-shared reference | ✅ |
| a member of another organisation in the same tenant sees none of it | ✅ |
| a valid tenant with no organisation reads only shared material | ✅ |
| tenant-wide read is a permission (flag), not an absence of one | ✅ |
| not a member of the declared organisation → filtered, not leaked | ✅ |
| a deactivated membership loses access on the next request (no cache) | ✅ |
| graph traversal from A's evidence cannot reach B's | ✅ |
| writing evidence for another organisation is refused (`WITH CHECK`) | ✅ |
| organisation settings follow the same boundary; another tenant sees nothing | ✅ |

## 5. Stale access and caches

The design has no cache that can go stale:

* permissions are read from `platform.membership` **per request**, inside the transaction, so a
  revocation applies to the next request (tested);
* the context assertion lives ≤300 s and carries **no permissions** — a revoked member with a valid
  assertion is refused (tested in `crates/patia-api/tests/context.rs`);
* a future packet cache would need the key `(tenant, organisation, user, index_version,
  config_version, permission_digest, query)`; the audit already requires it, and no cache exists yet.

## 6. Known gaps, stated

1. `rag.feedback` has no `organisation_id`; its boundary is the tenant today, with the organisation
   carried by the node it references. A follow-up migration should add the column and the predicate
   rather than rely on the consumer.
2. `platform.person`, `feature_flag`, `policy_versions`, `module_registry`, `event_outbox` remain
   outside RLS (no tenant column or no reader yet) — listed in the impact map.
3. The organisation predicate costs a membership lookup per row; the indexes added in 006 make it a
   lookup rather than a scan, but a plan-level check on realistic data is still owed.
