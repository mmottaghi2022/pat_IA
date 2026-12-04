# Pat answers people — with RAG, and without being blocked by missing master data

Branch `m12-p0a-isolation`. Test bench. Nothing pushed or activated.

---

## 1. What was built

`documents/agent-reply.js` — one function that turns "Pat answers a person" into a real code path:

1. **retrieve** organisational knowledge (`rag-context.js`, real bge-m3 + PostgreSQL + RLS) and pass it as data;
2. **detect** object/workflow identifiers in the message (`INV-…`, `PO-…`, `GRN-…`, `CINV-…`);
3. **create** what is missing through the kernel tool gate (`create_object`, `start_workflow`) — PPR checks,
   scopes and audit rows included;
4. **answer** with the model, told exactly what it created and what it could not create;
5. **route to HIL** anything that failed, and **always produce a reply**.

Wired to both channels:

- `POST /api/pat/conversations/:id/reply` — appends Pat's turn to the thread (the dashboard reads this).
- `scripts/agent-mail-reply.js` — takes the newest inbound mail, replies with the model, sends over SMTP,
  marks it processed. No kernel creation there by design: an email must not create master data as a side effect.

## 2. The requirement you set: missing object/workflow must not be a blocker

Verified in three ways.

**(a) A failing creation still produces a reply.** First live attempt, with wrong arguments, returned:

> *"I cannot check INV-1001 because it could not be created as an object or a workflow. The object creation failed
> because 'object_type' must be one of: product, part, material, service, assembly. The workflow creation failed due
> to a missing required argument: skill_id. Please resolve these issues…"*

The reply was produced, the errors were returned in the response **and** recorded as a HIL case. Not a blocker.

**(b) The arguments were then corrected from the tool schema, not guessed.** `object_type` comes from the enum
(`service` for an invoice), and `skill_id` is resolved from the skills catalogue.

**(c) Second live attempt:**

```
reply:   "I created INV-1001 and its workflow. However, I have no organisational knowledge about payment
          policies or approval authorities for this invoice. I cannot confirm if it can be paid…"
created: [('object','INV-1001'), ('workflow','INV-1001')]
errors:  []
objects: 0 → 1        workflow_instances: 0 → 2
```

So the missing master data **stopped being a blocker**, through the authorised path, and the agent still refused
to invent an approval authority — which is the behaviour the whole M13 line has been aiming at.

## 3. Tests — 7/7

`tests/agent-reply.test.js`: identifiers in prose; missing object + workflow created and the reply still happens;
creation failure does not block the reply and routes to HIL; a throwing kernel tool is caught; existing object /
workflow are **not** re-created; a malformed model answer still yields a usable reply; no model at all still
yields an honest reply.

```
npm test → 713 tests, 619 pass, 0 fail
```

## 4. What this changes about earlier findings

Phase 3C concluded that with sufficient evidence the binding constraint was the model's *evidence selection*.
That still holds for knowledge questions, but for **operational** requests the system is no longer stuck: Pat can
create the object and start the workflow, then say plainly what it still does not know. The remaining gap is the
knowledge itself (approval policy, workflow transitions, VAT rule), not the plumbing.

## 5. Still open

- **One workflow instance per creation attempt**: two runs created two instances for INV-1001 — the same
  idempotency problem as HIL routing, now in workflow creation. Needs a dedupe key (reference + skill).
- **The presumption master data and the 20-cycle run are still not done.**
- **`agent-mail-reply.js` was written but not yet executed against a live mail** — the chat path is verified
  end to end; the mail path is one command away but unproven, and I will not call it verified until it runs.
- `object_type: "service"` for an invoice is a placeholder choice; a real classification belongs to a human.
