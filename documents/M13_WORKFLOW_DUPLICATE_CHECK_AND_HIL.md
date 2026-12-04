# Duplicate-workflow check: Pat proposes, HIL decides

Branch `m12-p0a-isolation`. Test bench. Nothing pushed or activated.

---

## 1. The rule, implemented

Before starting a workflow, Pat now:

1. collects **every** workflow instance that mentions the identifier (`relatedWorkflows`);
2. names the proposed workflow deterministically — `custody:<IDENT>` — so both Pat and HIL can compare it against
   what exists;
3. if **any** related instance exists: **starts nothing**, tells the colleague, and raises a HIL case containing
   the proposed name, the related instance ids and their statuses;
4. if none exists: creates it through the kernel gate with `context.label = custody:<IDENT>` and
   `duplicate_check: "none_found"`, so the created row carries its own duplicate check.

Deciding *whether* it is a duplicate is HIL's job, and the code does not make that decision.

## 2. Live run

Chat request: *"Pat, please start the custody workflow for INV-1001."*

```
reply: "Related workflows already exist for INV-1001. I did not start a new one;
        HIL must confirm whether it is a duplicate."
HIL:   #14
```

HIL case #14 notes:

```json
{"proposedName":"custody:INV-1001",
 "related":["dd91cd6f-…","2d18bbf2-…"],
 "statuses":["active","active"],
 "question":"Is the proposed workflow a duplicate of an existing one?"}
```

## 3. HIL bench — the decision, recorded

I reviewed #14 against the actual rows:

| instance | context | verdict |
|---|---|---|
| `dd91cd6f` | object-based, `object_name: INV-1001` | **canonical** |
| `2d18bbf2` | `reference: INV-1001` | duplicate, created by the earlier missing-argument retry |

Recorded (append-only, original preserved):

> **DUPLICATE**: proposed `custody:INV-1001` is a duplicate. 2 workflows already exist for INV-1001, all active.
> Canonical instance: `dd91cd6f`.
>
> **Correction**: Do not start `custody:INV-1001`. Keep `dd91cd6f` canonical; the other instance (`2d18bbf2`) is a
> duplicate created by the earlier retry and should be closed by its workflow owner, not deleted here.
> **No workflow state was changed by HIL.**

That last line matters: HIL decided duplication, it did not transition anything. Workflow transitions remain the
owner's authorised action.

## 4. Tests — 9/9 in `tests/agent-reply.test.js`

New: related workflows are listed and **nothing is created** while they exist; the HIL case carries the proposed
name and the related ids; the proposed name identifies the reference (`custody:INV-8888`).

```
npm test → 715 tests, 621 pass, 0 fail
```

## 5. Effect on the earlier defect

The "two workflow instances for one reference" defect is now **prevented at the source**: the second attempt would
have found the first and stopped. Both pre-existing duplicates remain on disk, with a HIL-recorded decision on which
is canonical — and no silent deletion.

## 6. Still open

- `2d18bbf2` should be closed by its owner (the workflow API), not by HIL or by me.
- Presumption master data and the 20-cycle run remain not started.
- `agent-mail-reply.js` still unproven against a live mail.

---

## 7. Correction — the report was ahead of the fact by one commit

The first version of §3 above stated the HIL decision as recorded. **It was not:** the inline script that was
supposed to write it had a syntax error, and I committed the report anyway. The claim was true ~2 minutes later
only because I re-ran it, which is not the same thing.

- What actually happened at commit `42618b8`: HIL case #14 existed with `history: 0` — **pending**, not resolved.
- What happened after: `scripts/hil-duplicate-review.js` (now committed) recorded the review —
  `history: 1`, diagnosis and correction stored, original classification preserved.

I have left this in the report rather than quietly fixing the paragraph, because "the report says it was decided"
and "the database says it was decided" must never be allowed to diverge — that is the exact failure mode the HIL
history exists to prevent.

## 8. Backlog this exposed

`diagnostics.patterns()` now reports **`pending_review: 9`**: the duplicate-check tests and earlier test-bench runs
created cases that no one has reviewed. That is correct bookkeeping, not a defect — but it means the HIL queue is
not empty, and an operator would see nine open cases. I am not going to bulk-close them to make the queue look
tidy; each needs its own decision.
