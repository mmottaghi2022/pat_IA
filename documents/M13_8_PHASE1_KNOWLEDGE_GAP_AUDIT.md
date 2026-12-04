# M13.8 Phase 1 — knowledge-gap source audit and catalogue completion

Branch `m12-p0a-isolation`. Phase 1 only. No model, retrieval-weight, extraction or production change.

---

## 1. Source audit — what was found, and what was not

| required knowledge id | source | type justified? |
|---|---|---|
| `organisation_configuration:role-scopes` | `documents/PEOPLE_AND_PERMISSIONS.md` ("Roles, scopes and session revocation") + `security/people.js`; corroborated by `security_roles` / `security_scopes` (10 roles, 10 scopes) | yes — configuration, documented |
| `organisation_configuration:workflow-steps` | `hs_workflow_kinds` rows (`custody`, steps with roles) + `skills` (`Purchase Procedure` steps) | yes — configuration **data**, provenance is the hashed rows, not a file |
| `document_procedure:purchase-three-way-match` | `documents/XDOCS.md`, `ADOC.PUR.INVOICE` and `XDOC.PO`: "match invoice to PO and receipt" | yes — documented procedure |
| `document_procedure:object-identity` | `documents/XDOCS.md`, `XDOC.OBJ.APPROVAL` (`hil_required`) + the `pending_parties` queue | yes — documented procedure |
| `authoritative_policy:source-authority` | `documents/AGENT_CAPABILITY_REPORT.md` — PostgreSQL authoritative, AI never the source of truth, signed outcomes are the evidence that counts | yes — stated as a rule |
| **`authoritative_policy:approval-thresholds`** | **none** | **UNRESOLVED** |

### The unresolved one, stated plainly

There is **no approval threshold, amount band, or approver-by-amount rule** anywhere in the repository: not in
`PEOPLE_AND_PERMISSIONS.md`, not in `security/people.js`, not in any configuration table, not in any code path.
The scopes are permission *labels*; they carry no monetary authority.

**This means three of my own benchmark tasks (T1, T2, H1) assumed a policy that does not exist.** Their expected
answers ("amount band determines approver", "finance approves 5417.28") are unsupported. I am not inventing a
threshold to make them pass, and I am **not** editing the tasks to make validation green — both would be
fabrication. They are recorded as `RETRIEVAL_GAP`/unsupported and must be re-specified or withdrawn by whoever
owns the approval policy.

## 2. Catalogue after Phase 1

| type | items | notes |
|---|---|---|
| `authoritative_policy` | 3 | + `source-authority` |
| `organisation_configuration` | 3 | + `role-scopes`, `workflow-steps` |
| `document_procedure` | 5 | + `purchase-three-way-match`, `object-identity` |
| `reference_material` | 1 | unchanged |
| **total** | **12** | was 7 |

Unavailable categories are still reported, now including the unresolved approval policy with its reason.

## 3. Validator result (M13.7, unchanged tasks)

```
catalogue: 12 items | dev 8 tasks, heldout 4 tasks
dev: ok   heldout: ok
INDEX GAPS: 1 — authoritative_policy:approval-thresholds
verdict: task set structurally valid — gaps reported separately
```

`index_gaps: 1`, not 0. The brief permits that only when a gap is genuine; it is.

## 4. Embedding and retrieval verification — measured

Bootstrap ran against a **disposable cluster** (schema + proposed 004–007, `pat_app`, RLS active), index version
**2102**, model `bge-m3:latest` (1024 dims, L2 norms 1.000000), 12 items indexed. Each item was then used as its
own query against the real index, through the application role under RLS:

| required id | retrieval |
|---|---|
| `organisation_configuration:role-scopes` | **rank 1/12**, score 0.947 |
| `authoritative_policy:source-authority` | **rank 1/12**, score 1.000 |
| `organisation_configuration:workflow-steps` | **rank 1/12**, score 0.927 |
| `document_procedure:purchase-three-way-match` | **rank 1/12**, score 0.991 |
| `document_procedure:object-identity` | **rank 1/12**, score 0.992 |
| `authoritative_policy:approval-thresholds` | **NOT INDEXED** — the reported gap |

Self-retrieval at rank 1 proves reachability, which is what Phase 1 had to establish. It is **not** a quality
measure: a query identical to the document is the easiest possible case, and no relevance claim follows from it.

## 5. Discipline record

- No policy, threshold, permission or workflow rule was invented.
- Implemented behaviour (code) was typed as **configuration**, never as authoritative policy; only a document
  that states a rule was typed `authoritative_policy`.
- `source_path` + `source_section` + `source_hash` are recorded per item; for the workflow definitions the hash
  covers the database rows, because there is no file.
- No expected answers or held-out labels entered the catalogue; the leakage validator still passes.
- Nothing was written to a production database; knowledge went into a disposable cluster through the
  application role under RLS.

## 6. Consequence for M13.8

Five of six gaps are closed and retrievable. The sixth cannot be measured until the approval policy is actually
decided. T1/T2/H1 are therefore excluded from any retrieval-quality conclusion — a `RETRIEVAL_GAP` is not a
model failure, and here it is not even an index failure: it is a **missing business decision**.
