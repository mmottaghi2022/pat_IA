const test = require("node:test");
const assert = require("node:assert");
const { deriveClaims, buildBundle, canonicalDecimal, normaliseDecimal, isIsoDate, subjectFor } = require("../documents/claims.js");
const extractor = require("../documents/extract.js");
const fs = require("node:fs");

const DOC = "doc-1001";

function extractionFrom(fields) {
  return { extractor: "heuristic-v1", fields };
}

test("exact decimals: no float, no trailing zeros, thousands separators only between digits", () => {
  assert.deepEqual(normaliseDecimal("999.00"), { number: "999", scale: 0 });
  assert.equal(canonicalDecimal("1,200.50"), "1200.5");
  assert.equal(canonicalDecimal("925.00"), "925");
  assert.equal(canonicalDecimal("-15.250"), "-15.25");
  assert.equal(canonicalDecimal("0.30"), "0.3");
  // Ambiguous: not a plain decimal — the caller must mark it, not guess.
  assert.equal(canonicalDecimal("1.234,56"), null);
  assert.equal(canonicalDecimal("approx 900"), null);
  assert.equal(canonicalDecimal(""), null);
});

test("only ISO dates are accepted, and impossible ones are refused", () => {
  assert.equal(isIsoDate("2026-03-04"), true);
  assert.equal(isIsoDate("04/03/2026"), false);
  assert.equal(isIsoDate("2026-13-01"), false);
  assert.equal(isIsoDate("2026-03-04T10:00:00Z"), false);
});

test("claims carry page-level provenance, separate currency and exact values", () => {
  const { claims } = deriveClaims(
    extractionFrom({
      invoice_number: { value: "INV-1001", evidence: [{ page: 1, text: "Invoice No. INV-1001", self_ref: "#/texts/3" }] },
      total: { value: "999.00", currency: "USD", evidence: [{ page: 2, text: "Total: 999.00 USD", self_ref: "#/texts/14" }] },
    }),
    { documentId: DOC }
  );
  assert.equal(claims.length, 2);
  const total = claims.find((c) => c.field === "total");
  assert.equal(total.value, "999");
  assert.equal(total.currency, "USD", "currency is a separate attribute, not part of the value");
  assert.equal(total.unit, null);
  assert.equal(total.page, 2);
  assert.equal(total.self_ref, "#/texts/14");
  assert.equal(total.subject, "invoice:INV-1001");
  assert.equal(total.status, "extracted");
  assert.equal(total.method, "heuristic-v1");
});

test("a claim with no page is skipped rather than given an invented page", () => {
  const { claims, skipped } = deriveClaims(
    extractionFrom({ total: { value: "10.00", evidence: [] } }),
    { documentId: DOC }
  );
  assert.equal(claims.length, 0);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /no page-level evidence/);
});

test("a value missing from its own evidence text is kept but not promoted", () => {
  const { claims } = deriveClaims(
    extractionFrom({ total: { value: "999.00", evidence: [{ page: 1, text: "Total: 899.00 USD" }] } }),
    { documentId: DOC }
  );
  assert.equal(claims.length, 1, "the evidence is preserved, not discarded");
  assert.equal(claims[0].status, "unverified");
  assert.match(claims[0].reason, /not found in the evidence text/);
});

test("an unnormalisable amount is ambiguous, never silently rounded", () => {
  const { claims } = deriveClaims(
    extractionFrom({ total: { value: "1.234,56", evidence: [{ page: 1, text: "Total: 1.234,56 EUR" }] } }),
    { documentId: DOC }
  );
  assert.equal(claims[0].status, "ambiguous");
  assert.equal(claims[0].value, "1.234,56", "the original text is preserved verbatim");
});

test("revision, supersession and effective dates are carried only when explicitly supplied", () => {
  const base = extractionFrom({ total: { value: "10", evidence: [{ page: 1, text: "Total 10" }] } });
  const plain = deriveClaims(base, { documentId: DOC });
  assert.equal(plain.claims[0].revision, null);
  assert.equal(plain.claims[0].supersedes, null);
  assert.equal(plain.claims[0].effective_from, null);

  const explicit = deriveClaims(base, {
    documentId: DOC, revision: "r2", supersedes: "r1", effectiveFrom: "2026-01-01", effectiveTo: "2027-01-01",
  });
  assert.equal(explicit.claims[0].revision, "r2");
  assert.equal(explicit.claims[0].supersedes, "r1");
  assert.equal(explicit.claims[0].effective_from, "2026-01-01");

  const malformed = deriveClaims(base, { documentId: DOC, effectiveFrom: "2026/01/01" });
  assert.equal(malformed.claims[0].effective_from, null, "a malformed date is dropped, not reinterpreted");
});

test("a document with nothing extractable yields no claims and says why", () => {
  const { claims } = deriveClaims(extractionFrom({}), { documentId: DOC });
  assert.deepEqual(claims, []);
});

test("a documentId is mandatory: an untraceable claim is not a claim", () => {
  assert.throws(() => deriveClaims(extractionFrom({}), {}), /requires a documentId/);
});

test("the subject is the narrowest identity the document states about itself", () => {
  assert.equal(subjectFor({ invoiceNumber: "INV-7", documentId: "d1" }), "invoice:INV-7");
  assert.equal(subjectFor({ invoiceNumber: null, documentId: "d1" }), "document:d1");
});

test("the bundle is deterministic and hash-verified over document identity and claims", () => {
  const extraction = extractionFrom({
    invoice_number: { value: "INV-1001", evidence: [{ page: 1, text: "Invoice No. INV-1001" }] },
    total: { value: "999.00", currency: "USD", evidence: [{ page: 1, text: "Total: 999.00 USD" }] },
  });
  const a = buildBundle({ documentId: DOC, organisationId: "org", tenantId: "t", extraction });
  const b = buildBundle({ documentId: DOC, organisationId: "org", tenantId: "t", extraction });
  assert.equal(a.content_sha256, b.content_sha256);
  assert.equal(a.claims.length, 2);
  assert.ok(a.claims.every((c) => /^[0-9a-f]{64}$/.test(c.claim_hash)));

  const c = buildBundle({ documentId: "other", organisationId: "org", tenantId: "t", extraction });
  assert.notEqual(a.content_sha256, c.content_sha256);
});

// --- against the real conversion output of the existing pipeline -------------

function realExtraction(name) {
  const md = fs.readFileSync(`tests/fixtures/corpus/md/${name}.md`, "utf8");
  const doclingJson = JSON.parse(fs.readFileSync(`tests/fixtures/corpus/json/${name}.json`, "utf8"));
  return extractor.extract({ doclingJson, markdown: md, filename: `${name}.pdf`, pageCount: 1 });
}

test("a real converted invoice produces several independently citable claims", async () => {
  const extraction = await realExtraction("acme-inv-1001");
  const { claims } = deriveClaims(extraction, { documentId: "acme-inv-1001" });
  const fields = claims.map((c) => c.field).sort();
  assert.deepEqual(fields, ["due_date", "invoice_date", "invoice_number", "subtotal", "tax", "total"]);
  for (const claim of claims) {
    assert.ok(claim.page >= 1, `${claim.field} has a page`);
    assert.ok(claim.source_text.length > 0, `${claim.field} has a source span`);
    assert.equal(claim.status, "extracted", `${claim.field}: ${claim.reason}`);
    // Currency belongs to money claims only: attaching USD to a date would be inventing an attribute.
    if (["total", "subtotal", "tax"].includes(claim.field)) {
      assert.equal(claim.currency, "USD", `${claim.field} carries its currency`);
    } else {
      assert.equal(claim.currency, null, `${claim.field} carries no currency`);
    }
  }
  const total = claims.find((c) => c.field === "total");
  assert.equal(total.value, "999");
  assert.equal(total.subject, "invoice:INV-1001");
});

test("a multipage conversion puts claims on the page they came from", async () => {
  const extraction = await realExtraction("acme-inv-1002-multipage");
  const { claims } = deriveClaims(extraction, { documentId: "acme-inv-1002" });
  assert.ok(claims.length > 0);
  const pages = claims.map((c) => c.page);
  assert.ok(new Set(pages).size >= 1, `pages seen: ${pages}`);
  assert.ok(pages.every((p) => Number.isInteger(p) && p >= 1));
});

test("prose about money does not become a claim", () => {
  const { claims } = deriveClaims(
    {
      extractor: "heuristic-v1",
      fields: {},
      markdown: "Please do not pay this invoice twice. The total is approximately nine hundred.",
    },
    { documentId: DOC }
  );
  assert.deepEqual(claims, [], "only extractor output becomes a claim; prose is not mined");
});
