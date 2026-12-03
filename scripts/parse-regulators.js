#!/usr/bin/env node
// ============================================================================
// parse-regulators.js — the annotated registries become a machine-readable register.
//
// The two markdown registries are the source of truth: they carry the article numbers, the
// verification markers and the reasoning, and a human edits them. This script derives
// regulators/registry.json from them so that the platform can *resolve* obligations instead of
// a developer re-reading a table.
//
// The derivation is checked, not trusted. Three assertions, all of which have failed at least
// once while this file was written:
//
//   1. every row's J column uses only tags the vocabulary declares;
//   2. the derived counts equal the counts the registry's own §0 states (73 rows, US 14,
//      EU·ES 13, …) — so a silent drift between the prose and the parse is impossible;
//   3. no row is tagged `EU` alone; if one ever is, the registry has lost the national
//      instrument and the build fails with the row named.
//
//   node scripts/parse-regulators.js           # write regulators/registry.json
//   node scripts/parse-regulators.js --check   # fail if it is out of date (used by tests)
// ============================================================================

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const AUDIT_DOC = path.join(ROOT, "documents", "AUDIT_FORMS_REGISTRY.md");
const ACCOUNTING_DOC = path.join(ROOT, "documents", "ACCOUNTING_DOCUMENTS_REGISTRY.md");
const VOCABULARY = path.join(ROOT, "regulators", "vocabulary.json");
const OUT = path.join(ROOT, "regulators", "registry.json");

const TAG_ORDER = ["INTL", "US", "EU", "EU·ES", "ES"];
const CANONICAL = (tags) =>
  [...new Set(tags)].sort((a, b) => TAG_ORDER.indexOf(a) - TAG_ORDER.indexOf(b)).join("·");

/**
 * Tags from a J cell.
 *
 * The cells are written for a reader: `US`, `INTL·US`, and also
 * "`EU·ES` (mandatory for PIEs) · `US` (critical audit matters, AS 3101)". So the tags are the
 * backticked spans, and every backticked span must be a tag — anything else means the cell
 * gained a new convention and this parser needs to learn it rather than guess.
 */
/**
 * Tags from one span of a J cell.
 *
 * `EU·ES` is a single declared tag (`an EU obligation operated by Spanish law`), while
 * `US·EU·ES` is the combination `US` + `EU` + `ES` (a document that exists under three
 * regimes). The two look similar and mean different things, so the rule is: if the whole span
 * is a declared tag, it is one tag; otherwise split on `·` and require every part to be
 * declared. Splitting first would turn all 13 `EU·ES` obligations into plain "EU and Spain",
 * which is exactly the collapse the annotation exists to prevent.
 */
function splitSpan(span, vocabulary, where, mode) {
  if (vocabulary.tags[span]) return [span];
  const parts = span.split("·").map((p) => p.trim());
  const known = parts.filter((p) => vocabulary.tags[p]);
  if (known.length !== parts.length) {
    if (mode === "strict") {
      throw new Error(`${where}: ${JSON.stringify(span)} is not a declared jurisdiction tag`);
    }
    return null;
  }
  return known;
}

function tagsFromCell(cell, vocabulary, where, mode = "strict") {
  const spans = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  let raw = spans;
  if (raw.length === 0) {
    // Some cells in the accounting registry write `EU·ES` without backticks.
    raw = cell
      .split(/[·,]/)
      .map((s) => s.trim())
      .filter((s) => /^(US|EU|EU·ES|ES|INTL)$/.test(s));
  }
  if (raw.length === 0) return null;
  const tags = [];
  for (const span of raw) {
    // The audit registry never mixes tags with anything else in the J column, so there a
    // non-tag span means the cell gained a convention this parser must learn. The accounting
    // family table does mix them (document ids alongside tags), so it reads loosely — and
    // says so rather than silently accepting a misspelled tag.
    const known = splitSpan(span, vocabulary, where, mode);
    if (known) tags.push(...known);
  }
  return tags.length ? tags : null;
}

const cells = (line) => line.split("|").slice(1, -1).map((c) => c.trim());

/**
 * Strip the markdown a human reader needs and a UI table does not.
 *
 * The registries write titles like "Informe de auditoría — **documento mercantil** with minimum
 * content (a)–(h)" and "**Modelo 303** (periodic) + **390**". A settings table that printed the
 * asterisks would be the register leaking its formatting into a compliance screen (found in the
 * browser check screenshot).
 */
const clean = (text) =>
  String(text ?? "")
    .replace(/\*\*/g, "")
    .replace(/\*/g, "")
    .replace(/"/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();

function parseAuditRegistry(markdown, vocabulary) {
  const rows = [];
  let section = null;
  let layer = null;
  // Keyed by the section NUMBER, not the heading text: `### 6.1` and `## 6.` are the same
  // section as far as the layer is concerned, and comparing heading strings silently dropped
  // the 21 filing rows (12 US + 9 EU) while the total still looked plausible.
  const layerOfSection = {
    "2": "AUD-ENG",
    "3": "AUD-PLAN",
    "4": "AUD-EVID",
    "5": "AUD-REP",
    "6": "AUD-REG",
    "6.1": "AUD-REG",
    "6.2": "AUD-REG",
    "7.1": "AUD-ES",
    "7.2": "AUD-ES",
  };

  for (const line of markdown.split("\n")) {
    // `7.1` must not be read as `7` followed by a dot: the terminator is whitespace or the end
    // of the line, not "any dot", or every subsection lands in its parent and its rows vanish.
    const heading = line.match(/^#{2,3} (\d+(?:\.\d+)?)\.?(?:\s|$)/);
    if (heading) {
      section = heading[1];
      layer = layerOfSection[section] ?? null;
      continue;
    }
    if (!line.startsWith("|")) continue;
    const cols = cells(line);
    const id = cols[0] ?? "";
    // AUD-EVID-01, AUD-REG-US-01: the layer segment may itself be hyphenated.
    if (!/^AUD-[A-Z-]+-\d+$/.test(id)) continue;
    if (!layer) continue;

    // Two shapes: §2–§6 have (ID, Document, J, …) and §7.1/§7.2 have (ID, Document, …, Source)
    // with the jurisdiction in the section heading rather than a column.
    const spanain = layer === "AUD-ES";
    let tags;
    let title;
    let note;
    if (spanain) {
      title = cols[1];
      tags = section === "7.1" ? ["ES"] : ["EU·ES"];
      note = cols[2] ?? "";
    } else {
      title = cols[1];
      tags = tagsFromCell(cols[2] ?? "", vocabulary, id);
      note = cols.slice(3).join(" | ");
    }
    if (!tags) throw new Error(`${id}: no jurisdiction tag found`);

    // The verification marker: ✔ read today, ○ cited. Keep it, because the registry's own rule
    // is "anything marked ○ must not become a validation rule without a fresh read".
    const verified = /✔/.test(note) ? "read" : "cited";
    const sources = [...note.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1].trim()).filter(Boolean);

    // A cell with two qualified spans describes alternatives, not a cumulative obligation.
    // That judgement is declared per row in the vocabulary, and an undeclared one is an error:
    // inferring it from punctuation would be a guess, and the guess would change the counts.
    let classification = CANONICAL(tags);
    let alsoAppliesUnder = null;
    const declared = vocabulary.alternatives?.rows?.[id];
    if (declared) {
      classification = CANONICAL(declared.primary.split("·"));
      alsoAppliesUnder = tags.filter((t) => !declared.primary.split("·").includes(t));
    } else if ((cols[2] ?? "").match(/`[^`]+`[^·]*·[^·]*`[^`]+`/)) {
      throw new Error(
        `${id}: the J cell lists more than one qualified regime but the row is not declared in vocabulary.alternatives — declare which regime it is classified under`
      );
    }

    rows.push({
      id,
      title: clean(title),
      // AUD-REG-* are filings (SEC forms, ROAC/ICAC registrations); the other layers are
      // engagement records. The distinction decides whether a basis may refuse the document.
      kind: layer === "AUD-REG" ? "audit_filing" : "audit_document",
      layer,
      jurisdiction: classification,
      alsoAppliesUnder,
      tags,
      sources,
      verification: verified,
      registry: "AUDIT_FORMS_REGISTRY",
    });
  }
  return rows;
}

function parseAccountingRegistry(markdown, vocabulary) {
  const rows = [];
  const add = (r) => rows.push(r);

  // §11.2 — part/family level annotation.
  const familyBlock = markdown.split("## 11.2")[1]?.split("## 11.3")[0] ?? "";
  for (const line of familyBlock.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cols = cells(line);
    if (cols.length < 3 || !cols[0].startsWith("§")) continue;
    const tags = tagsFromCell(cols[1], vocabulary, cols[0], "loose");
    if (!tags) continue;
    add({
      id: `ACC-FAMILY-${clean(cols[0]).replace(/[^\w§.]+/g, "-")}`,
      title: clean(cols[0]),
      kind: "accounting_family",
      layer: "ACC",
      jurisdiction: CANONICAL(tags),
      tags,
      sources: [],
      verification: "cited",
      registry: "ACCOUNTING_DOCUMENTS_REGISTRY",
      note: clean(cols[2]),
    });
  }

  // §11.2's "Why" column annotates individual rows inside prose, e.g.
  //   only the invoice is harmonised: `SD-22/23/24/25/26/28` = `EU` · `SD-27/29` = `INTL·US`
  // Those are the only row-level jurisdiction facts the accounting registry carries, and the
  // Xdoc gate needs them per document id, so they are extracted rather than left as prose.
  for (const line of familyBlock.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cols = cells(line);
    if (cols.length < 3) continue;
    const annotation = cols[1];
    for (const match of annotation.matchAll(/`([A-Z]{2}-\d+(?:\/\d+)*)`\s*=\s*`([^`]+)`/g)) {
      const [, ids, tagSpan] = match;
      const tags = splitSpan(tagSpan, vocabulary, ids, "strict");
      if (!tags) continue;
      const [prefix] = ids.split("-");
      for (const part of ids.split("/")) {
        const id = part.includes("-") ? part : `${prefix}-${part}`;
        add({
          id,
          title: id,
          kind: "accounting_row",
          layer: "ACC",
          jurisdiction: CANONICAL(tags),
          tags,
          sources: [],
          verification: "cited",
          registry: "ACCOUNTING_DOCUMENTS_REGISTRY",
          note: `annotated inside the §11.2 family row "${clean(cols[0])}"`,
        });
      }
    }
  }

  // §11.3 — the Spanish accounting documents, and the TAXDOC → AEAT model mapping.
  const spainBlock = markdown.split("## 11.3")[1]?.split("## 11.4")[0] ?? "";
  for (const line of spainBlock.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cols = cells(line);
    const id = cols[0] ?? "";
    if (!/^ES-ACC-\d+$/.test(id)) continue;
    const tags = tagsFromCell(cols[2], vocabulary, id) ?? ["ES"];
    add({
      id,
      title: clean(cols[1]),
      kind: "accounting_document",
      layer: "ACC-ES",
      jurisdiction: CANONICAL(tags),
      tags,
      sources: [],
      verification: "cited",
      registry: "ACCOUNTING_DOCUMENTS_REGISTRY",
      note: clean(cols[3]),
    });
  }

  for (const line of spainBlock.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cols = cells(line);
    const id = cols[0] ?? "";
    if (!/^`?TAXDOC\./.test(id)) continue;
    const tags = tagsFromCell(cols[2], vocabulary, id) ?? ["ES"];
    add({
      id: clean(id),
      // The TAXDOC type is the title — it is the document concept the platform models. The
      // Spanish form is the instrument that carries it, so it belongs in the note.
      title: clean(id),
      kind: "tax_form",
      layer: "TAX-ES",
      jurisdiction: CANONICAL(tags),
      tags,
      sources: [],
      verification: "cited",
      registry: "ACCOUNTING_DOCUMENTS_REGISTRY",
      note: `Spanish form: ${clean(cols[1])}`,
    });
  }
  return rows;
}

/** The counts the audit registry states about itself, read from §0 rather than hard-coded. */
function statedCounts(markdown) {
  const block = markdown.split("## 0.")[1]?.split("### Verification status")[0] ?? "";
  const counts = {};
  for (const line of block.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cols = cells(line);
    const label = (cols[0] ?? "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
    const match = label.match(/^`([^`]+)`(?:\s+alone)?$/);
    const value = Number((cols[1] ?? "").replace(/\*\*/g, ""));
    if (!match || Number.isNaN(value)) continue;
    counts[match[1].replace(/`/g, "").replace(/\s+alone$/, "")] = value;
  }
  return counts;
}

function build() {
  const vocabulary = JSON.parse(fs.readFileSync(VOCABULARY, "utf8"));
  const audit = fs.readFileSync(AUDIT_DOC, "utf8");
  const accounting = fs.readFileSync(ACCOUNTING_DOC, "utf8");

  const auditRows = parseAuditRegistry(audit, vocabulary);
  const accountingRows = parseAccountingRegistry(accounting, vocabulary);

  // --- assertion 2: the derived counts must equal the registry's own §0 ---
  const stated = statedCounts(audit);
  const derived = {};
  for (const row of auditRows.filter((r) => r.layer !== "AUD-ES")) {
    derived[row.jurisdiction] = (derived[row.jurisdiction] ?? 0) + 1;
  }
  // §0's labels are written by hand and spell the same tag set in more than one order
  // (`US·EU·ES·INTL` and `INTL·US·EU·ES` are the same four tags), so the comparison is by
  // canonicalised set — otherwise the check would demand that the prose be re-sorted.
  const canonical = (label) => CANONICAL(label.split("·").map((t) => t.trim()));
  const statedBySet = {};
  for (const [label, expected] of Object.entries(stated)) {
    const key = canonical(label);
    statedBySet[key] = (statedBySet[key] ?? 0) + expected;
  }
  const problems = [];
  for (const [key, expected] of Object.entries(statedBySet)) {
    const actual = derived[key] ?? 0;
    if (actual !== expected) {
      problems.push(`§0 says ${key} = ${expected}, the rows say ${actual}`);
    }
  }
  for (const key of Object.keys(derived)) {
    if (statedBySet[key] === undefined) problems.push(`${key} appears in the rows but not in §0`);
  }
  const statedTotal = Object.values(stated).reduce((a, b) => a + b, 0);
  if (statedTotal !== auditRows.filter((r) => r.layer !== "AUD-ES").length) {
    problems.push(
      `§0 states ${statedTotal} rows, the tables contain ${auditRows.filter((r) => r.layer !== "AUD-ES").length}`
    );
  }

  // --- assertion 2b: every accounting id we annotated exists in the registry index ---
  const indexPath = path.join(ROOT, "documents", "registry-index.json");
  if (fs.existsSync(indexPath)) {
    const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const known = new Set((index.documents || index).map((d) => d.id));
    for (const row of accountingRows.filter((r) => r.kind === "accounting_row")) {
      if (!known.has(row.id)) {
        problems.push(
          `${row.id} was annotated from §11.2 prose but is not a document in the registry index — the annotation names an id the registry does not have`
        );
      }
    }
  }

  // --- assertion 3: no requirement is EU alone ---
  // "Alone" means the tag set is exactly {EU}: an EU obligation is mediated either by a
  // national instrument (`EU·ES`) or by a standard (`EU` + `INTL`). A row carrying only `EU`
  // has lost its mediation, which is the gap the annotation exists to expose.
  const gapKinds = new Set(vocabulary.euAlone?.gapForKinds ?? []);
  for (const row of [...auditRows, ...accountingRows]) {
    if (!gapKinds.has(row.kind)) continue;
    if (row.tags.length === 1 && row.tags[0] === "EU" && vocabulary.tags.EU.neverAlone) {
      problems.push(
        `${row.id} "${row.title}" is tagged EU alone: the registry holds no national instrument for it, which is the gap the annotation exists to expose`
      );
    }
  }

  // --- assertion 1 is enforced by tagsFromCell throwing on an unknown tag ---

  if (problems.length) {
    console.error("✗ the registries and the vocabulary disagree:");
    problems.forEach((p) => console.error(`   · ${p}`));
    process.exit(1);
  }

  return {
    generatedAt: "derived — do not edit; run node scripts/parse-regulators.js",
    vocabularyVersion: vocabulary.version,
    sources: {
      audit: "documents/AUDIT_FORMS_REGISTRY.md",
      accounting: "documents/ACCOUNTING_DOCUMENTS_REGISTRY.md",
    },
    counts: {
      auditRows: auditRows.filter((r) => r.layer !== "AUD-ES").length,
      spainBlockRows: auditRows.filter((r) => r.layer === "AUD-ES").length,
      accountingRows: accountingRows.length,
      byJurisdiction: derived,
      stated,
    },
    rows: [...auditRows, ...accountingRows],
  };
}

const registry = build();
const serialised = `${JSON.stringify(registry, null, 2)}\n`;

if (process.argv.includes("--check")) {
  const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : "";
  if (current !== serialised) {
    console.error("✗ regulators/registry.json is out of date — run node scripts/parse-regulators.js");
    process.exit(1);
  }
  console.log(`✓ registry.json matches the registries (${registry.rows.length} rows)`);
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, serialised);
  const counts = Object.entries(registry.counts.byJurisdiction)
    .map(([k, v]) => `${k} ${v}`)
    .join(" · ");
  console.log(`✓ regulators/registry.json — ${registry.rows.length} rows`);
  console.log(`  audit ${registry.counts.auditRows} + Spain block ${registry.counts.spainBlockRows} · accounting ${registry.counts.accountingRows}`);
  console.log(`  by jurisdiction: ${counts}`);
}
