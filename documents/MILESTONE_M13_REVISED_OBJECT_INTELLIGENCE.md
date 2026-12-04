# M13 (revised) — Object, tag, workflow and people intelligence

Supersedes the WS-2 section of `MILESTONE_M13_RAG_GROUNDED_QWEN_AND_OBJECT_INTELLIGENCE.md`.
Status: **proposed, implementation not started.** Base `c851cbd`, branch `m12-p0a-isolation`.

Correction that forced this revision: the previous milestone said the object tables were empty and implied the
capability was absent. **It is not absent — it is empty.** Creation already exists as authorised kernel tools,
and a demonstration must go through those tools, not SQL. Equally, creation does **not** imply tag or workflow
support: this document separates them explicitly.

---

## 1. Read-only verification (what actually exists)

All of the following was checked against `kernel/registry.js`, `server.js` and `pat.db` at `c851cbd`.

### 1.1 Existing, callable today

| tool | mode | scopes | note |
|---|---|---|---|
| `create_object` | write | procurement, warehouse, production, operations, ceo | object rows |
| `add_spec` | write | same | attributes on an object |
| `create_relation` | write | procurement, production, operations, ceo | parent/child with `relation_type` |
| `ingest_document` | write | accounting…ceo | documents into the pipeline |
| `start_workflow` | write | ceo, procurement, operations, warehouse, production, accounting… | **workflow-instance creation exists** |
| `advance_workflow` | write | same | transitions |
| `amend_workflow` | write | same | amendments |
| `list_people` | read | **admin only** | people listing |
| `list_amendments` | read | * | workflow amendments |
| `create_party`, `set_vendor_terms` | write | procurement/accounting | parties |

### 1.2 Missing read interfaces (the actual gap)

`find_objects`, `get_object`, `get_object_tags`, `find_objects_by_tag`, `get_object_relations`,
`get_workflow`, `get_workflow_history`, `find_people` (non-admin), `get_responsibilities` — **none exist**.
There are also **no HTTP routes** for objects or workflows (`/api/people*` exists, admin-scoped).

### 1.3 Missing data model

**Object tags do not exist.** There is no `object_tags` table and no `tag_definitions` table. Tags exist only on
`documents.tags`, `hs_register.tags`, `jurisdiction_bases.tags`/`legal_tags`, and `skills.tags`. So tag
intelligence is not a missing query — it is a missing model, and the smallest honest extension is a table pair,
not a heuristic over object names.

### 1.4 Identity resolution — partial, and correctly so

`create_party` **queues** a new party into `pending_parties` (`name`, `party_type`, `tax_id`,
`payment_terms_days`, `promotion_status`) for HIL review. There is **no automatic dedupe** and no object-level
identity resolution. That is consistent with the platform rule that a report is a claim until a human signs it:
the agent may *propose* "this looks like an existing supplier", never merge silently.

### 1.5 Data present but empty

`objects` = 0 rows, `object_specs` = 0, `object_relations` = 0, `workflow_instances` = 0,
`workflow_amendments` = 0; `persons` = 22, `person_scopes` = 1.

---

## 2. Revised approach

### 2.1 Fixtures through the authorised path

The demonstration creates its objects, specs, relations and workflow **by calling `create_object` /
`add_spec` / `create_relation` / `start_workflow`** through the kernel — the same PPR authorisation, the same
audit rows, no SQL inserts. Synthetic rows are marked `m13-fixture`:

- object name prefixed `[m13-fixture]`,
- `object_specs.source = 'm13-fixture'`,
- the audit rows carry the actor and the reason.

This is strictly better than the previous plan: it exercises the write path an agent would use in production,
and it makes the fixture identity visible in the very table an investigator would read.

### 2.2 Read tools to add (smallest compatible extension)

| proposed tool | returns | source columns |
|---|---|---|
| `find_objects` | id, name, type, status | `objects(object_id, name, object_type, status)` |
| `get_object` | object + specs | `objects`, `object_specs(attribute, value, unit, source)` |
| `get_object_relations` | parents/children | `object_relations(parent_object_id, child_object_id, relation_type, quantity_per_unit)` |
| `get_object_tags` / `find_objects_by_tag` | tag + definition | new tables (§2.3) |
| `get_workflow` | status, current_step, steps, assigned_to | `workflow_instances` |
| `get_workflow_history` | amendments + approvals | `workflow_amendments` |
| `get_responsibilities` | role + scopes + assignments | `persons.role`, `person_scopes`, `workflow_instances.assigned_to` |

All `mode: "read"`, tenant/organisation scoped from the session (never from arguments), audited with argument
hash and row **counts** — not row contents. `find_people` must expose only name/role/active unless the caller
holds a people scope.

### 2.3 Tag model (new, minimal)

```
tag_definitions(namespace, tag, category, description, semantics, scope, defined_by)
object_tags(object_id, namespace, tag, assigned_by, assigned_at, source)
```
`category ∈ descriptive | classification | workflow_state | responsibility | authorisation_hint`.
`authorisation_hint` is **inert**: it can never grant a permission, and PPR remains the only authority. A test
must prove that a tag named `approver` grants nothing.

### 2.4 What the agent may conclude

- May read and reason over objects, tags, workflow state, assignments and people.
- May **propose** an association or an identity match; may not merge, transition or approve.
- Workflow transitions remain `advance_workflow` under PPR, invoked by a human-authorized action, never by the
  model on its own.

---

## 3. Sequence and acceptance criteria

| step | content | acceptance |
|---|---|---|
| **M13.4a** | read tools + tests | two organisations: one sees rows, the other zero; audit rows written; no write tool reachable from the read path |
| **M13.4b** | tag model + migration + tests | unknown tag reported as *undefined*, not interpreted from its name; `approver` tag grants nothing |
| **M13.5** | fixture creation through kernel tools + multi-step demo | every fixture row traces to a kernel tool call; the 9-step trace is recorded; no SQL insert anywhere in the demo |
| **M13.6** | dashboard panels + browser test | object/tag/workflow views render real rows; isolation visible |

Non-goals: no duplicate object services, no Qwen SQL access, no automatic merges, no new write path, no
production fixture data, no activation.

---

## 4. Risks

| risk | control |
|---|---|
| tags mistaken for permissions | `authorisation_hint` inert; explicit test; PPR decides |
| fixture data leaking into production | `m13-fixture` markers in name and spec source; disposable DB only |
| identity merge without consent | agent proposes, HIL decides (matches `pending_parties` precedent) |
| read tools becoming a side channel | scope from session; counts not contents; audit per call |
