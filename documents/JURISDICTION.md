# JURISDICTION — the basis of working: US, EU and Spain

**Status:** implemented end to end. Register, resolver, gate, setting, tax-rate arithmetic, API,
tools, settings screen — and a browser check that drives the screen.
**Companions:** `documents/AUDIT_FORMS_REGISTRY.md` (v1.1, 73 annotated rows + the Spain block),
`documents/ACCOUNTING_DOCUMENTS_REGISTRY.md` Part 11, `documents/FX_TRANSLATION_RULES.md`.

---

## 1. The question, and why a two-value field cannot answer it

"In settings we need to locate on which basis we are working" — and the platform must work on
all three of US, EU and Spain.

The registries annotate every accounting and audit document with one or more of five tags:

| Tag | Means | Binds |
|---|---|---|
| `US` | US federal law or a US standards body (SEC, PCAOB, AICPA) | issuers, brokers, US-registered firms |
| `EU` | directly applicable EU law, or a Directive obligation | all member states |
| `EU·ES` | **an EU obligation whose operative instrument in Spain is Spanish law** | Spain |
| `ES` | Spain only — no US or EU equivalent | Spain |
| `INTL` | IAASB/IESBA standards; no jurisdiction of their own | everywhere, through adoption |

Three jurisdictions, not two, and one of the tags is a *transposition* tag. A `jurisdiction` column
with two values (`US` / `EU`) cannot express `EU·ES`, and cannot say "this document exists only
because Spain legislated it". The audit registry's own count makes the loss concrete:

| | rows |
|---|---|
| `US` alone | 14 |
| `INTL·US` | 24 |
| **`EU·ES`** | **13** |
| `INTL·US·ES` | 5 |
| `INTL·US·EU` | 5 |
| `US·EU·ES` | 2 |
| `US·EU·ES·INTL` | 2 |
| `INTL·US·EU·ES` | 2 |
| `US·INTL` | 4 |
| `ES` alone | 1 |
| **`EU` alone** | **0** |
| `INTL` alone | 1 |

The last row is the finding: **no EU obligation reaches a practitioner unmediated.** It always
arrives as a national instrument (in Spain, the LAC) or as a standard. So "the EU requires X" is
shorthand for "the EU requires X, and Spain says how" — and an EU-only model silently drops the
13 `EU·ES` and the 1 `ES` obligation, which are exactly the ones filed in Madrid.

---

## 2. The three bases

| Code | Label | Tags | National instrument modelled |
|---|---|---|---|
| `US` | United States | `US` · `INTL` | yes — the US layer is inline (PCAOB/AS, GAAP, Reg S-X) |
| `EU` | European Union (member state not modelled) | `EU` · `INTL` | **no** — the Union legislates, the member state operates |
| `ES` | España | `EU` · `EU·ES` · `ES` · `INTL` | yes — LAC (Ley 22/2015), RD 2/2021, PGC, NOFCAC, ICAC, AEAT |

Each basis carries its frameworks, so the settings screen and the prompt can say *what* work is
being done, not only *where*:

* `US` — accounting: US GAAP / Reg S-X · audit: PCAOB AS for issuers, AU-C otherwise · tax: IRC forms.
* `EU` — accounting: IFRS as adopted + Directive 2013/34/EU · audit: Dir. 2006/43/EC + Reg. 537/2014 · tax: VAT Directive, national forms.
* `ES` — accounting: PGC (RD 1514/2007) + NOFCAC · audit: NIA-ES / NIGC + LAC + RD 2/2021 · tax: AEAT models (200/202, 303/390, 349, 111/190, 115/180, 216/296, 232, SII).

There is no fourth basis. "EU + another member state" would be a guess about a national layer
nobody has written down, and a guess is what this platform keeps refusing to make.

---

## 3. How a requirement meets a basis

Six outcomes, because "applies" and "not applicable" are not enough:

| Outcome | Meaning |
|---|---|
| `applies` | every regime the requirement names is in the basis |
| `applies_partially` | the requirement exists under several regimes and only some bind here (e.g. an `INTL·US·EU` engagement letter under `ES`) |
| `applies_by_adoption` | standard-only: binds through adoption, no jurisdiction involved |
| `national_instrument_unmodelled` | the EU rule binds and its operative text is national, which this basis does not model |
| `eu_without_national_instrument` | the row is tagged `EU` alone: it binds, and the register holds no instrument for it |
| `not_applicable` | no overlap |

Two rules make this honest, and both are tested:

1. **`EU·ES` expands to `EU` + `ES`.** A row carrying only the transposition tag still binds an
   EU entity — reading it literally would make those obligations invisible outside Spain, which is
   the same loss as an EU-only model, arrived at from the other side.
2. **`EU` alone is never treated as satisfied.** It is reported as a gap. The register contains
   zero such rows today, and `scripts/parse-regulators.js` fails the build if one appears without
   its national text.

Current numbers, computed from the register (`node scripts/set-jurisdiction.js --coverage ES`):

| Basis | applicable | unresolved | not applicable |
|---|---|---|---|
| `US` | 65 | 0 | 45 |
| `EU` | 78 | **36** | 32 |
| `ES` | 94 | 0 | 16 |

The 36 under `EU` are the point of the column: they are owed and the platform cannot name the
law. Spain binds 29 more documents than the US on this register, because it inherits the EU layer
and adds its own.

---

## 4. Where the register comes from, and why it cannot drift

```
documents/AUDIT_FORMS_REGISTRY.md  ─┐
documents/ACCOUNTING_DOCUMENTS_REGISTRY.md (Part 11) ─┤
                                                     ├─ scripts/parse-regulators.js
regulators/vocabulary.json  (what a tag means) ──────┘        │
                                                              ▼
                                                    regulators/registry.json
                                                              │
                                              regulators/index.js (resolution)
                                                              │
                          settings/jurisdiction.js (the setting) · settings screen · tools
```

The markdown stays the source of truth — it carries the article numbers, the ✔/○ verification
markers and the reasoning. The parser derives `registry.json` and then **checks itself**:

1. every J-cell tag must be declared in the vocabulary;
2. the derived counts must equal the counts the audit registry states about its own §0 (73 rows,
   `US` 14, `EU·ES` 13, `EU` alone 0, …) — compared as *sets*, because §0 spells the same tag set
   in more than one order;
3. no row may be `EU` alone.

`node scripts/parse-regulators.js --check` runs in the test suite, so a registry edit that is not
re-parsed fails CI rather than silently leaving the platform resolving against yesterday's tables.

Three parser defects were found and fixed while building it, each kept as a comment: `### 6.1`
was being read as section `6` (dropping 21 filing rows), `EU·ES` was being split into `EU`+`ES`
(collapsing the transposition tag), and a row describing one document under two regimes
(`AUD-REP-02`: KAM in the EU, CAM in the US) needed an explicit declaration rather than a guess
from punctuation — it is declared in `vocabulary.json` under `alternatives`.

The Rust side (`crates/patia-domain/src/jurisdiction.rs`) implements the same model, and its tests
`include_str!` the vocabulary file: if the two ever disagree about a tag, a basis or an
implication, the build fails.

---

## 5. The setting

* Stored in SQLite: `platform_settings` (one row per key, versioned) — the platform's workflow
  layer, which is where configuration belongs in this architecture.
* `platform_settings_history` is **append-only**, enforced by triggers that raise on UPDATE and
  DELETE. "Who changed the jurisdictional basis, when, and why" is the first question an auditor
  asks, so it cannot be editable.
* A change needs **an identified person and a reason of at least 8 characters.** The person comes
  from the session, never from the request body.
* **There is no default.** A fresh deployment reports `configured: false` and says so. A default
  of `US` would tell a Spanish company it owes nothing Spanish, which is worse than saying
  "choose".
* Changing it is a governance act: the API requires the `ceo` scope, and the tool `set_jurisdiction_basis`
  declares `scope: ["ceo"]`. `scripts/start.sh` grants the operator account every scope, so the
  admin account can act; an ordinary accounting user cannot.

```bash
node scripts/set-jurisdiction.js --coverage ES     # what a basis obliges, without writing
node scripts/set-jurisdiction.js --show            # the current basis and its unresolved rows
node scripts/set-jurisdiction.js --history
node scripts/set-jurisdiction.js --basis ES --by admin --reason "Spanish entity; accounts filed at the Registro Mercantil"
```

HTTP surface (all reads open to any signed-in person; the write needs the scope):

```
GET  /api/settings/jurisdictions                     the three options, with frameworks
GET  /api/settings/jurisdiction                      the current basis, or configured:false
GET  /api/settings/jurisdiction/obligations?outcome= the register resolved against it
GET  /api/settings/jurisdiction/history              append-only change log
PUT  /api/settings/jurisdiction                      { basis, reason }  ← requires ceo
```

Settings screen: **Jurisdiction** in the left navigation. It shows the three bases, what each one
obliges, and — for a basis that does not model the national layer — the exact rows that are owed
but unresolvable, rather than a reassuring green tick.

---

## 6. The gate: the basis refuses, it does not only report

`documents/jurisdiction-gate.js` runs inside `propose_document_action`, next to the filing gate,
because that is where an internal document becomes a claim about what the company owes.

| Verdict | When | Effect |
|---|---|---|
| `JURISDICTION_MISMATCH` | every register row covering the Xdoc type is `not_applicable`, **and** one of them is a statutory kind (`tax_form`, `audit_filing`) | the proposal is refused, with the register row named |
| `JURISDICTION_NOT_STATUTORY` | same, but no statutory kind is involved | allowed — an EU invoice in the US is ordinary commerce |
| `JURISDICTION_UNANNOTATED` | the type has no annotated source | allowed and named; 78 of 88 types are in this state |
| `JURISDICTION_UNCONFIGURED` | no basis set | allowed and named |
| `JURISDICTION_INSTRUMENT_UNMODELLED` | owed, but the basis lacks the national text (EU basis) | allowed with a warning |

Two refusals are deliberate. **Intake stays open**: a Spanish invoice arriving at a US group is
evidence, and refusing to store it is refusing to read your own post. **Commercial documents pass**:
the first version of this gate refused `ADOC.SAL.INVOICE` under a US basis, which would have blocked
ordinary billing in the United States and taught everyone to work around the control.

The Xdoc → register join is derived by `scripts/derive-xdoc-jurisdiction.js` from
`documents/registry-map.js` plus the register, and `--check` runs in the test suite. It stores the
mapping only — never a verdict — because a pre-computed answer would be wrong the moment the basis
changes.

## 7. Tax arithmetic: exact, versioned, and it refuses to guess

`tax/rates.js` + `migrations/023_tax_rates.sql`. The register says *which* filings exist; a rate is
set by an orden ministerial or an IRS notice, changes by exercise, and is therefore **data, not
code**:

```
tax.compute({ netMinor: 3333n, rateBasisPoints: 2100 })
  → net 33.33, tax 7.00, gross 40.33        (6.9993 rounded half-up, on BigInt minor units)
```

* rates are rows: `(basis, tax_code, valid_from, valid_to, instrument, created_by)`, one window at a
  time — an overlapping window is refused, and a rate that governed a filed period cannot be deleted;
* `tax.check` compares a document's implied rate with the rates on file for the basis and date, and
  returns `no_rate_on_file` rather than accusing the document when nothing is configured;
* `documents/validate.js` raises `TAX_RATE_NOT_ON_FILE` as a **warning**: evidence is not blocked by
  a rate mismatch, but it is not silently accepted either.

There is no rate compiled into the repository. A deployment records its own, with the instrument
that set it, and a rate change is a new window rather than an edit.

## 8. What this does and does not do

**Does**

* tells the operator, and the assistant, which basis the books and the audit are being prepared on;
* refuses a statutory filing under a basis that does not require it, and names the register row;
* computes tax exactly from versioned rates, and refuses when no rate is on file;
* resolves every annotated register row into `applies` / `applies_partially` / `applies_by_adoption` /
  `national_instrument_unmodelled` / `eu_without_national_instrument` / `not_applicable`;
* refuses an incoherent basis (`EU·ES` without `EU` and `ES`), an unknown tag, a reason-less change,
  and an anonymous change;
* keeps the change history append-only and attributed;
* fails the build when the markdown registries and the machine-readable register disagree.

**Does not**

* **compute a tax return.** It computes tax on an amount, exactly, and checks a document against the
  rates on file. Box-level return preparation (Modelo 303 boxes, Form 1120 lines) is not built;
* **model a member state other than Spain.** `EU` is a coherent basis and it reports its own gap;
  France or Germany would each need their national layer written down first;
* **refuse at intake.** The gate sits at proposal, deliberately — see §6;
* **map every Xdoc type to a register row.** 10 of 88 types carry row-level annotation; 78 are
  `JURISDICTION_UNANNOTATED` and pass. Part 11 annotates the accounting registry by family, and this
  is the honest limit of it. `GL-16` (the FX boundary register) is mapped `partial` against
  `ADOC.FX.REVAL`, and says what is missing.

---

## 9. The FX case, as the first test of the model

`documents/FX_TRANSLATION_RULES.md` arrived with the same annotation problem in miniature, and it
reads well against this model: IAS 21, PGC NRV 11ª, ASC 830 and IRC §985–988 say the same thing
structurally — record in the original currency, measure once into the functional currency, re-measure
only monetary items at closing. Under `ES` those are `EU` (IAS 21 as adopted), `ES` (PGC NRV 11ª)
and `US` (ASC 830 / IRC) obligations of *one* register. Its register row (`GL-16`) is `partial`:
the closing revaluation exists as a document (`ADOC.FX.REVAL`), the per-boundary register does not.

---

## 10. Verification

```bash
node scripts/parse-regulators.js            # derive registry.json from the registries
node scripts/parse-regulators.js --check    # fail if the commit is stale (runs in npm test)
node scripts/derive-xdoc-jurisdiction.js    # Xdoc → register mapping (and --check)
node --test tests/jurisdiction.test.js      # 24 tests: register, resolution, setting
node --test tests/jurisdiction-gate.test.js # 18 tests: gate, tax rates, validation wiring
cargo test -p patia-domain                  # vocabulary-agreement + kind-rule tests
node scripts/set-jurisdiction.js --coverage US|EU|ES
npm run browser:check                       # headless Chrome drives the settings screen
```

### The browser check

The dashboard is transpiled **in the browser** by Babel standalone and holds its session in
`sessionStorage`, so no unit test can tell you whether the panel appears. `scripts/browser-check.js`
drives headless Chrome over the DevTools Protocol (`scripts/lib/cdp.js`, a 120-line WebSocket client
so the project does not grow a 300 MB puppeteer dependency):

1. the sign-in gate renders, and is not bypassed;
2. sign in through the real `POST /api/session`, as an operator does;
3. **click** "Jurisdiction" in the navigation — a click, not a hash;
4. assert the three bases, the current one, the frameworks and the history all render;
5. pick `EU`, type a reason, press **Set basis**, and assert the panel reports the change and lists
   the obligations it cannot resolve;
6. set it back, navigate away, and leave three screenshots in `var/browser-check/`.

It found a real defect on its first run: `get()` returned the basis options only when *no* basis was
set, so a configured platform rendered a selector with no choices. It also exposed markdown leaking
into the obligation titles (`**Modelo 303**`) and duplicate titles with no way to tell the rows
apart — both fixed, and the register id is now shown under every title.


`tests/jurisdiction.test.js` covers: the derived register reproduces §0's counts; `EU` alone is
zero; `ES` is not a subset of `EU`; a transposition tag binds the EU entity too; an unmodelled
member state reports rather than resolves; the setting's version, actor, reason, refusal paths and
append-only history; the tools' scopes; and that the stored bases agree with the vocabulary file.
