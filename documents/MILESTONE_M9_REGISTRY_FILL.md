# M9 — Registry fill: 26 documents with no home, and the e-invoice path

**Status: built.** 24 new Xdoc types, 2 remapped, 1 new input format.
Registry coverage **61.5% → 90.1%**, and **0 missing** — every document the registry
names now has a type. 25 tests (`tests/registry-fill.test.js`) plus 8 for the
structured invoice path (`tests/einvoice.test.js`).

---

## 1. What "missing" meant, and why it had to stop meaning it

`registry-map.js` had 26 documents marked `missing` — no Xdoc type represented them
at all. A registry that lists obligations the system cannot represent is honest, but
it is not usable: the accounting copilot could not be asked "where is the W-3?" and
answer with a document.

The mapping is now:

| closed | type | the invariant that makes it real |
|---|---|---|
| SD-02 | `XDOC.SALES_ORDER` | lines sum to net; delivery cannot precede the order |
| SD-09 | `XDOC.STOCK_COUNT` | variance = Σ (counted − book) × cost; stock frozen at the count date |
| SD-12 | `XDOC.ORIGIN.DECL` | a preference claim needs an origin criterion; HS code must be classifiable |
| SD-17 | `XDOC.PAY.INPUT` | employee_count, hours and gross must equal the lines |
| SD-20 | `ADOC.IMPAIRMENT` *(remap)* | recoverable vs carrying amount — the type already existed |
| SD-21 | `XDOC.BOARD.RESOLUTION` | quorum, votes carried, effective ≥ meeting date |
| SD-24 | `ADOC.PUR.SELF_BILLED` | Art 224 agreement reference, valid at the invoice date |
| SD-25 | `ADOC.SAL.SUMMARY_INVOICE` | the covered supplies must sum to the totals and lie inside the period |
| SD-26 | `ADOC.SAL.SIMPLIFIED` | gross ≤ threshold; reverse-charge categories refused (Art 220a/226b) |
| SD-28 | `ADOC.PUR.INVOICE` *(remap)* | UBL/CII rendered as data, not OCR'd — see §3 |
| SD-29 | `XDOC.SOA` | opening + charges − payments = closing; aging sums to closing |
| GL-12 | `GL-12` | members − eliminations = consolidated; NCI derived from ownership |
| FS-06 | `FS-06` | the narrative's own figures must agree with each other |
| FS-07 | `FS-07` | every datapoint reported, or judged not material *with a justification* |
| FS-08 | `FS-08` | ISA 705 basis for modification; KAMs for listed; representations before signature |
| FS-09 | `FS-09` | package identified by SHA-256, traceable to the ledger extract |
| FS-10 | `FS-10` | contents enumerated with per-item hashes and filing dates |
| TX-EU-06 | `TAXDOC.VAT.REFUND` | eligible lines only; period ≤ 1 year; deadline enforced |
| TX-EU-09 | `TAXDOC.DAC7.REPORT` | seller count, consideration and fees must equal the records |
| TX-US-06 | `TAXDOC.US.W2` | the W-3 equals the sum of the statements; SS wage base enforced |
| TX-US-07 | `TAXDOC.US.1095C` | offer codes validated; premium required for anything but 1A |
| TX-US-08 | `TAXDOC.US.CASH_REPORT` | > $10,000, filed within 15 days, identification refusal recorded |
| TX-US-10 | `TAXDOC.US.FOREIGN.ASSET` | maximum (not year-end) aggregate vs the regime's threshold |
| TX-US-11 | `TAXDOC.US.WHT.RETURN` | withheld = base × rate per recipient; treaty rate needs a W-8 |
| TX-US-12 | `TAXDOC.US.STATE` | jurisdiction lines sum to the amount due, each rate checked |
| RT-02 | `XDOC.AUDIT.PACKAGE` | every workpaper reviewed, every assertion covered, exceptions resolved |

**The rule applied throughout: a type that refuses nothing is decoration.** Each one
above has a violation that a plausible-looking document commits — a W-3 that is 100
over, an ESRS datapoint silently blank, an elimination that does not balance, a
consolidation that ignores non-controlling interest. `tests/registry-fill.test.js`
asserts both halves: the clean document passes, and the specific violation is caught
with its own code.

Two things this deliberately does *not* claim:

- **`FS-07` does not validate ESRS taxonomy correctness.** It enforces that nothing
  is silently absent and that every not-material judgement is justified. Whether the
  datapoint code means what the standard says is a taxonomy question.
- **No schematron.** `TX-US-*` fields mirror the forms' boxes, not the IRS's
  business rules (e.g. penalty computation under §4980H).

## 2. Two families of "partial" that stayed partial

18 documents remain `partial`, and none of them is a missing type — each is a
missing *view* or a field-level gap:

- **Registers** (BE-06 movement register, BE-07 asset register, BE-11 GRNI, BE-12
  contract assets, BE-13 leases, BE-06): the documents exist, the derived listing
  does not. These are queries, not types.
- **FS-03/04/05**: the statement type exists; the comparative prior-year column
  does not.
- **SD-13/14/15/18/22**: the document exists; a sub-document (remittance advice,
  payslip) or a field (per-line discount on a sales invoice) is absent.

Saying "partial" with the reason attached is the point of the map. Turning them
`covered` without closing the gap would make the number meaningless.

## 3. Structured e-invoices: `SD-28`, and why not OCR

A UBL/EN 16931 or CII invoice arrives as **data**. Running it through Docling would:

- invent uncertainty the file does not have (an OCR confidence on a value that was
  typed into it);
- throw away the one thing a PDF never carries — the **per-line VAT category**;
- add a network hop and a conversion artifact for a format that needs neither.

So `documents/einvoice.js` **renders** the structured facts into the same
DoclingDocument shape the rest of the harness consumes: text blocks using the labels
the heuristic extractor already knows, plus a table the line-item scanner reads. One
extraction path, two input formats:

```
PDF  ──Docling ──┐
                 ├──> texts[] + tables[] ──> extract.js ──> validate ──> assemble
UBL  ──einvoice──┘                                   (same code, same catalog)
```

Verified live: a Peppol BIS 3.0 invoice uploaded over HTTP is stored with
`converter: einvoice-ubl`, `parser_version: ubl_invoice:urn:fdc:peppol.eu:2017:poacc:billing:3.0`,
extracts 11 fields and 2 resolved lines, and assembles to
`ADOC.PUR.INVOICE` with `reverse_charge: intra_eu_b2b` from `declared_statement`
(the `K` category is rendered as "INTRA-COMMUNITY SUPPLY · REVERSE CHARGE") and
legs `Dr 1200 232,200.00 / Cr 2000 232,200.00`.

What it refuses: an XML whose root is not `Invoice`, `CreditNote` or
`CrossIndustryInvoice` returns `NOT_A_STRUCTURED_INVOICE`. Unknown XML is not
guessed at.

Not done: **schematron validation** against the EN 16931 rule set. That is a separate
gate with a large rule set; today the file is read and its content validated, not its
conformance to the profile's business rules. Also absent: CII `ApplicableHeaderTradeDelivery`
line-level delivery dates, and Peppol `AdditionalDocumentReference` attachments.

## 4. What the numbers say now

```
registry:  95 documents · 73 covered · 18 partial · 0 missing · 4 n/a  =  90.1%
catalog:   90 Xdoc types  (accounting 31 · operations 12 · reporting 17 · tax 22 · warehouse 8)
```

The coverage formula counts a partial as half, so the 90.1% is not 73/91 — it is
`(73 + 18×0.5) / 91`. That is the honest arithmetic when a partial still leaves a
document unusable for its purpose.

## 5. Two supporting decisions

- **Workflow skills are real or absent.** `XDOC.SALES_ORDER` and `XDOC.STOCK_COUNT`
  declare `workflow_skill_id`, so `Sales Order Procedure` and `Stock Count Procedure`
  are now seeded in `server.js` alongside the purchase cycle. A declared workflow
  that resolves to no skill is a dangling reference, and `xdocs.workflow()` is
  checked for exactly that.
- **`registry.dependencies()` always returns all four counts.** It used to omit
  `missing: 0`, so `deps.own.missing` was `undefined` rather than zero — "no gaps"
  and "this key does not exist" are different answers, and a caller should not have
  to tell them apart.

## 6. Files

| File | Change |
|---|---|
| `documents/xdoc-catalog.js` | 24 new types (fields, legs where they post, workflows) |
| `documents/xdocs.js` | 24 `TYPE_RULES` invariants |
| `documents/registry-map.js` | 26 documents mapped, each with its justification |
| `documents/einvoice.js` | UBL/CII → DoclingDocument rendering (new) |
| `documents/pipeline.js` | structured invoices bypass the converter |
| `documents/intake.js`, `documents/config.js` | `xml` accepted, with its own MIME set |
| `server.js` | two workflow skills seeded |
| `documents/registry.js` | stable `dependencies()` shape |
| `tests/registry-fill.test.js`, `tests/einvoice.test.js`, `tests/fixtures/peppol-invoice.xml` | new |

**378/379 tests pass** (1 skipped: real-docling).
