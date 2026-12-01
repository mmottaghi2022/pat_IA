# Xdoc assembly — the payload is derived, never dictated

**Status: built.** `documents/assemble.js`, wired into `propose_document_action`,
previewable at `GET /api/ingest/:documentId/xdoc-preview`. 19 tests
(`tests/assemble.test.js`) plus three in `tests/pipeline.test.js`.

---

## 1. The hole this closes

`propose_document_action` used to accept `payload` from the model. The model would
read a document, then hand back an envelope: net 232,200.00, tax 0.00, supplier
Meridian, legs Dr 2100 / Cr 2000. The catalog checked it — required fields present,
decimals well-formed, debits equal credits — and passed it. A human approved a
balanced entry.

Everything wrong with that is invisible in the output. A transposed digit produces a
*balanced* entry. A supplier name from a neighbouring paragraph produces a *valid*
payable to the wrong party. And every control downstream — three-way match, HIL
approval, the ledger — trusts the envelope it is handed, so none of them can catch
it. The balance check only proves the entry balances, which a wrong entry also does.

So the payload is now derived from the document's own extraction and its resolved
line items. The model's only remaining influence is `overrides`, and an override is
recorded **as** an override.

## 2. Every field declares its source

Four kinds of source, and no fifth:

| source | meaning | example |
|---|---|---|
| `fields.X` | the extractor read it, with page + quotation | `net_amount ← fields.subtotal` "Net Amount EUR 232,200.00" |
| `line_items(resolved)` | derived from the line items, summed in minor units | `line_items`, `net_amount` when no total is printed |
| `derived(rule)` | computed by a named, testable rule | `reverse_charge`, `match_result`, `posting_period` |
| `override` | a person supplied it | a corrected `due_date` |

The preview returns `provenance` per field, so the reviewer's question — *where did
this number come from* — has an answer that is not "the model said so":

```json
"provenance": {
  "net_amount":   { "source": "fields.subtotal", "page": 1, "quote": "Net Amount EUR 232,200.00" },
  "gross_amount": { "source": "fields.total",    "page": 1, "quote": "Total Due EUR 232,200.00" },
  "reverse_charge": { "source": "declared_statement", "supplier_country": "DE", "recipient_country": "NL" },
  "match_result": { "source": "po_grn_invoice", "po": "doc-PO…", "grn": "doc-GRN…" }
}
```

## 3. What cannot be sourced is a blocker, not a default

A field the document does not state produces `FIELD_NOT_SOURCED` with the catalog's
own `standard_ref` attached, and the proposal is refused. Three examples from the
tests, each of which used to be a plausible wrong number:

- **No VAT registrations and no declared treatment** → `REVERSE_CHARGE_UNDETERMINED`.
  Assuming `none` on a 0% invoice understates input tax by the whole VAT amount;
  assuming `intra_eu_b2b` books a deduction nobody claimed.
- **Line items that do not sum to the net** → `LINE_SUM_MISMATCH` with the
  difference. This is the check that catches a transposed digit while it is cheap.
- **Net + tax ≠ gross** → `ENVELOPE_MISMATCH`.

The distinction that took the most care is the one between *the paper is incomplete*
and *the posting is incomplete*:

| | who must supply it | effect |
|---|---|---|
| `blockers` | the document (obtain better evidence, or correct the file) | proposal refused, `XDOC_UNASSEMBLABLE` |
| `pending_envelope` | the filing step (`doc_number` from the sequence) | proposal refused, `XDOC_NOT_POSTABLE` |
| `needs_input` | treasury (`fx_rate`, `fx_rate_date`) | proposal refused, `XDOC_NOT_POSTABLE` |

A rejected proposal must not burn a sequence number, so `doc_number` is *never*
allocated by assembly. Assembly does not invent exchange rates either — a rate it
made up would be a fabricated price.

## 4. Reverse charge: three signals, conflicts reported

The VAT position of a purchase is not a preference; it decides whether input tax is
booked at all. Assembly collects three independent signals and they have to agree:

1. **What the document says** — "reverse charge (Art 196)", "intra-community supply",
   "import VAT".
2. **What the tax amount says** — a supplier who charged VAT did not reverse-charge.
   This is the signal every ordinary domestic invoice carries, and it is stronger
   than silence.
3. **What the registrations imply** — same country → domestic; two EU states →
   `intra_eu_b2b`; supplier outside the EU → `import`.

If all three agree, that is the position, and the provenance names which signal was
used. If two disagree, the result is `REVERSE_CHARGE_CONFLICT` listing every signal
— never a silent pick. The live supplier invoice resolves to `intra_eu_b2b` from
`declared_statement`, with `registration_countries` agreeing (DE → NL).

The registrations themselves are extracted by `extract.js`, and the roles are decided
by **proximity to the vendor's name**, not by order: a goods receipt prints our own
letterhead first, so "first VAT id = supplier" would name us as the supplier of our
own delivery. That was a real bug, caught by a test that compares all three purchase
documents.

## 5. Three-way match means three documents

`match_result` is not an opinion about plausibility. It is:

- no validated purchase order carrying this reference → `unmatched` (`no_po_on_file`)
- the order exists, no validated goods receipt → `unmatched` (`no_goods_receipt`)
- a line priced differently from the order → `price_variance`
- a line claiming more than was ordered or received → `quantity_variance`
- otherwise → `matched`, naming the PO and GRN it matched to

**Only validated paperwork counts.** A `needs_review` purchase order is not evidence
that the goods were ordered, and matching against unapproved paperwork is exactly the
trap three-way matching exists to avoid. Live, that means a freshly converted invoice
reports `unmatched` until its PO and GRN are approved — which is the correct answer,
not a bug.

## 6. Which document becomes which Xdoc

The source document's **declared type** binds to a candidate list
(`xdocs.classify`), and assembly refuses a type the document does not bind to
(`TYPE_NOT_BOUND_TO_DOCUMENT`) before it considers whether a recipe exists. Asking a
`packing_list` to become `ADOC.PUR.INVOICE` is a wrong question, and answering it
with "no recipe" would hide that.

A type with no recipe is refused with `NO_ASSEMBLY_RECIPE` and the list of types that
do have one. A half-invented recipe is worse than "not yet", because it looks
authoritative. Today: `ADOC.PUR.INVOICE`. `WRDOC.GRN` is next — it needs one movement
per line, which is a different shape of output (N documents from one source), not a
different kind of rule.

## 7. The envelope fields the paper never prints

An accounting Xdoc needs a posting period, a document number and a VAT tax point. A
supplier invoice prints the third and implies the first:

- `tax_point_date` ← `fields.tax_point_date` → `chargeable_event_date` → `invoice_date`
  → `document_date`, recorded as derived with its reasoning;
- `posting_period` ← the month of the tax point;
- `doc_number` ← nothing. It is allocated at filing.

## 8. What the tool now does

```
propose_document_action { document_id, action_type, xdoc_type, doc_number?, overrides? }
```

- assembles from the document; a `payload` argument cannot bypass this — its keys are
  folded into `overrides`, so an invented amount is checked against the real lines
  rather than trusted;
- returns `provenance`, `warnings` and the resolved legs;
- `XDOC_UNASSEMBLABLE` when the document is insufficient,
  `XDOC_NOT_POSTABLE` when only the envelope is missing;
- still records nothing but a **proposal**. The HIL gate and the ledger write are
  unchanged.

`GET /api/ingest/:documentId/xdoc-preview` returns the same assembly without
recording anything, `GET /api/ingest/assembly/types` lists the recipes.

## 9. Honest limits

- Extraction is heuristic. Assembly reports what it read; `NEEDS_REVIEW` still exists
  for a reason, and the preview is the surface where a human corrects it.
- `ADOC.SAL.INVOICE` has no recipe yet: a sales invoice's receivable depends on the
  customer master and the original order, which are ERP-side, not document-side.
- Assembly does not re-derive the tax split per line from a mixed-rate document; a
  single rate is applied to every line and the totals still have to reconcile, so a
  mixed-rate invoice will block rather than post a plausible-but-wrong split.
- The FX rate is deliberately absent. A rate is a price, and assembly does not
  invent prices.
