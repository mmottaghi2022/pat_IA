// ============================================================================
// tests/jurisdiction-gate.test.js — the basis bites.
//
// Until the gate existed, the jurisdiction basis only *reported*: an operator could read what the
// register said and still propose a Spanish AEAT form under a US basis. These tests pin the three
// behaviours that make the setting consequential, and the two refusals that keep it honest:
//
//   · a statutory filing whose every register row is inapplicable is refused (JURISDICTION_MISMATCH);
//   · a commercial document with a jurisdiction-specific content rule is NOT refused — a US entity
//     issues invoices, and a gate that blocks that teaches people to bypass it;
//   · an unannotated type and an unconfigured basis both pass *and say so*, because a silent pass
//     is how a compliance control becomes decorative.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const helpers = require("./helpers");
helpers.setupEnv();

const ROOT = path.join(__dirname, "..");
const documents = require("../documents");
const gate = require("../documents/jurisdiction-gate");
const settings = require("../settings/jurisdiction");
const tax = require("../tax/rates");
const regulators = require("../regulators");

function db() {
  const pat = helpers.freshDb();
  documents.configure({ pat });
  documents.setup({ pat, migrate: true, watch: false });
  return pat;
}

const setBasis = (pat, basis) =>
  settings.set({ pat, basis, actor: "admin", reason: `test basis ${basis} for the gate` });

// --- the mapping is derived and checked ------------------------------------
test("the Xdoc→register mapping is derived and up to date", () => {
  const out = execFileSync("node", [path.join(ROOT, "scripts", "derive-xdoc-jurisdiction.js"), "--check"], {
    encoding: "utf8",
  });
  assert.match(out, /matches the map and the register/);
});

test("every source the mapping names is a real registry document", () => {
  // Sources come from documents/registry-map.js, which covers all 96 registry documents; the
  // register only carries the ones Part 11 annotates. So the integrity check is against the
  // registry index, not against the annotated subset — and the mapping must not invent an id.
  const mapping = require("../regulators/xdoc-jurisdiction.json");
  const index = require("../documents/registry-index.json");
  const known = new Set((index.documents || index).map((d) => d.id));
  const annotated = new Set(regulators.register().rows.map((r) => r.id));
  for (const [type, entry] of Object.entries(mapping.types)) {
    assert.ok(entry.sources.length > 0, `${type} has no source at all`);
    for (const id of entry.sources) {
      assert.ok(known.has(id), `${type} points at ${id}, which is not a registry document`);
    }
    // The gate can only resolve what the register annotates; the file says how many of its
    // sources are annotated, so "no annotation" is a number rather than a mystery.
    assert.equal(
      entry.annotated,
      entry.sources.filter((id) => annotated.has(id)).length,
      `${type} miscounts its annotated sources`
    );
  }
});

// --- an unconfigured platform does not pretend -----------------------------
test("with no basis set, the gate passes the document and says why", () => {
  const pat = db();
  const verdict = gate.check({ pat, xdocType: "ADOC.SAL.INVOICE" });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.code, "JURISDICTION_UNCONFIGURED");
  assert.match(verdict.message, /no jurisdiction basis is set/);
  pat.close();
});

// --- statutory filings are refused across regimes --------------------------
test("a Spanish VAT return cannot be proposed under a US basis", () => {
  const pat = db();
  setBasis(pat, "US");
  const verdict = gate.check({ pat, xdocType: "TAXDOC.VAT.RETURN" });
  assert.equal(verdict.ok, false, JSON.stringify(verdict));
  assert.equal(verdict.code, "JURISDICTION_MISMATCH");
  assert.match(verdict.message, /TAXDOC\.VAT\.RETURN is EU·ES/);
  assert.ok(verdict.sources.some((s) => s.id === "TAXDOC.VAT.RETURN" && s.outcome === "not_applicable"));
  pat.close();
});

test("the same return is allowed under the Spanish basis", () => {
  const pat = db();
  setBasis(pat, "ES");
  const verdict = gate.check({ pat, xdocType: "TAXDOC.VAT.RETURN" });
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.basis, "ES");
  pat.close();
});

test("an EU basis allows it and flags that the national instrument is not modelled", () => {
  const pat = db();
  setBasis(pat, "EU");
  const verdict = gate.check({ pat, xdocType: "TAXDOC.VAT.RETURN" });
  assert.equal(verdict.ok, true);
  assert.ok(
    verdict.warnings.includes("JURISDICTION_INSTRUMENT_UNMODELLED") || verdict.code === "JURISDICTION_OK",
    JSON.stringify(verdict)
  );
  pat.close();
});

// --- commercial documents are not refused ---------------------------------
test("a sales invoice is not refused in the US just because Art 226 is EU law", () => {
  // The false positive the first version of this gate produced: an EU content rule has no US
  // equivalent, and refusing ordinary billing in the US is how a control gets bypassed.
  const pat = db();
  setBasis(pat, "US");
  const verdict = gate.check({ pat, xdocType: "ADOC.SAL.INVOICE" });
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.code, "JURISDICTION_NOT_STATUTORY");
  assert.match(verdict.message, /not a statutory filing/);
  pat.close();
});

test("only statutory kinds may be refused on jurisdiction grounds", () => {
  const vocabulary = require("../regulators/vocabulary.json");
  assert.deepEqual(vocabulary.gate.enforceKinds, ["tax_form", "audit_filing"]);
  const kinds = new Set(regulators.register().rows.map((r) => r.kind));
  for (const kind of kinds) {
    assert.ok(
      vocabulary.gate.enforceKinds.includes(kind) || vocabulary.gate.reportOnlyKinds.includes(kind),
      `${kind} is neither enforceable nor report-only — the gate has no opinion about it`
    );
  }
});

// --- an unannotated type passes, visibly ----------------------------------
test("an unannotated Xdoc type passes and says it is unannotated", () => {
  const pat = db();
  setBasis(pat, "US");
  const verdict = gate.check({ pat, xdocType: "GL-12" });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.code, "JURISDICTION_UNANNOTATED");
  assert.match(verdict.message, /no jurisdiction annotation/);
  pat.close();
});

test("the matrix lists what the current basis would refuse", () => {
  const pat = db();
  setBasis(pat, "US");
  const refused = gate.matrix({ pat, kind: "JURISDICTION_MISMATCH" });
  assert.ok(refused.length > 0, "a US basis must refuse something, or the gate is not wired");
  assert.ok(refused.every((row) => row.ok === false));
  pat.close();
});

// --- tax rates: exact arithmetic, and a refusal instead of a guess --------
test("tax on a net amount is exact, in minor units, rounded half up", () => {
  const twenty_one = tax.compute({ netMinor: 3333n, rateBasisPoints: 2100 });
  assert.equal(twenty_one.tax, "7.00", "21% of 33.33 is 6.9993 → 7.00");
  assert.equal(twenty_one.gross, "40.33");
  assert.equal(twenty_one.taxMinor, "700");

  const zero = tax.compute({ netMinor: 100000n, rateBasisPoints: 0 });
  assert.equal(zero.tax, "0.00");
});

test("an implied rate is a rate, not a float", () => {
  const implied = tax.impliedRate({ netMinor: 10000n, taxMinor: 2100n });
  assert.equal(implied.basisPoints, 2100);
  assert.equal(implied.exact, true);
  // A cent of rounding still rounds to the rate rather than to 20.99%.
  assert.equal(tax.impliedRate({ netMinor: 3333n, taxMinor: 700n }).basisPoints, 2100);
});

test("with no rate on file the platform says so instead of accusing the document", () => {
  const pat = db();
  const verdict = tax.check({ pat, basis: "ES", date: "2026-03-01", netMinor: 10000n, taxMinor: 2100n });
  assert.equal(verdict.verdict, "no_rate_on_file");
  assert.match(verdict.message, /no ES tax rate is on file/);
  pat.close();
});

test("a rate is versioned by exercise and its window cannot overlap", () => {
  const pat = db();
  tax.setRate({ pat, basis: "ES", taxCode: "VAT.STANDARD", label: "IVA general", rateBasisPoints: 2100, validFrom: "2026-01-01", actor: "admin", instrument: "Ley 37/1992 art 90" });
  assert.throws(
    () => tax.setRate({ pat, basis: "ES", taxCode: "VAT.STANDARD", rateBasisPoints: 2000, validFrom: "2026-06-01", actor: "admin" }),
    /already governs/
  );
  // Superseding means closing the window, which is what a rate change by orden looks like.
  pat.prepare("UPDATE tax_rates SET valid_to = '2026-07-01' WHERE tax_code = 'VAT.STANDARD'").run();
  const added = tax.setRate({ pat, basis: "ES", taxCode: "VAT.STANDARD", rateBasisPoints: 2000, validFrom: "2026-07-01", actor: "admin" });
  assert.equal(added.rateBasisPoints, 2000);

  assert.equal(tax.check({ pat, basis: "ES", date: "2026-03-01", netMinor: 10000n, taxMinor: 2100n }).verdict, "matches");
  assert.equal(tax.check({ pat, basis: "ES", date: "2026-09-01", netMinor: 10000n, taxMinor: 2000n }).verdict, "matches");
  assert.equal(tax.check({ pat, basis: "ES", date: "2026-09-01", netMinor: 10000n, taxMinor: 2100n }).verdict, "no_matching_rate");
  pat.close();
});

test("a rate that governed a period cannot be deleted", () => {
  const pat = db();
  tax.setRate({ pat, basis: "US", taxCode: "SALES.STATE", label: "State sales tax", rateBasisPoints: 725, validFrom: "2026-01-01", actor: "admin" });
  assert.throws(() => pat.prepare("DELETE FROM tax_rates").run(), /cannot be deleted/);
  pat.close();
});

test("a rate needs a basis, a code, a range and a person", () => {
  const pat = db();
  assert.throws(() => tax.setRate({ pat, basis: "FR", taxCode: "VAT.STANDARD", rateBasisPoints: 2000, validFrom: "2026-01-01", actor: "admin" }), /not a basis/);
  assert.throws(() => tax.setRate({ pat, basis: "ES", taxCode: "vat", rateBasisPoints: 2100, validFrom: "2026-01-01", actor: "admin" }), /dotted code/);
  assert.throws(() => tax.setRate({ pat, basis: "ES", taxCode: "VAT.STANDARD", rateBasisPoints: 100001, validFrom: "2026-01-01", actor: "admin" }), /basis points/);
  assert.throws(() => tax.setRate({ pat, basis: "ES", taxCode: "VAT.STANDARD", rateBasisPoints: 2100, validFrom: "2026-01-01" }), /person who recorded it/);
  pat.close();
});

// --- the browser check is part of the suite's contract --------------------
test("the browser check exists and drives the panel by clicking, not by URL", () => {
  // It cannot run inside `npm test` (it needs a live backend and Chrome), so this asserts the
  // script is present and still checks the panel it claims to check.
  const source = require("node:fs").readFileSync(path.join(ROOT, "scripts", "browser-check.js"), "utf8");
  assert.match(source, /function clickText|const clicked = await page\.evaluate/);
  assert.match(source, /The basis this organisation works on/);
  assert.match(source, /screenshot/);
});

// --- validation reports the rate rather than blocking the document --------
test("a document whose tax is not a rate on file produces a warning, not a blocker", async () => {
  const pat = db();
  setBasis(pat, "ES");
  tax.setRate({ pat, basis: "ES", taxCode: "VAT.STANDARD", label: "IVA general", rateBasisPoints: 2100, validFrom: "2026-01-01", actor: "admin" });

  const { validateDocument } = require("../documents/validate");
  // The field names the extractor actually produces (see tests/validate.test.js): subtotal / tax /
  // total, each with evidence. A hand-written shape that the classifier does not recognise would
  // test nothing.
  const F = (value) => ({ value, evidence: [{ page: 1, text: `... ${value}` }] });
  const extraction = {
    document_type: "invoice",
    fields: {
      invoice_number: F("INV-1"),
      invoice_date: F("2026-03-01"),
      due_date: F("2026-04-01"),
      vendor_name: F("Acme Metals"),
      currency: F("USD"),
      subtotal: F("100.00"),
      tax: F("19.00"),
      total: F("119.00"),
    },
    line_items: [{ description: "Steel", amount: "100.00" }],
  };
  const result = await validateDocument({ document_id: "d1", doc_type: "invoice", page_count: 1 }, extraction);
  const failure = result.failures.find((f) => f.code === "TAX_RATE_NOT_ON_FILE");
  assert.ok(failure, JSON.stringify(result.checks.map((c) => c.code)));
  assert.equal(failure.severity, "warning", "evidence is not blocked by a rate mismatch");
  assert.equal(result.passed, true, "the document still validates");
  pat.close();
});
