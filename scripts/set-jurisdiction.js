#!/usr/bin/env node
// ============================================================================
// set-jurisdiction.js — choose the basis the platform works on, from a terminal.
//
//   node scripts/set-jurisdiction.js --show
//   node scripts/set-jurisdiction.js --basis ES --by admin --reason "Spanish entity; accounts filed at the Registro Mercantil"
//   node scripts/set-jurisdiction.js --basis EU --by admin --reason "Portuguese subsidiary; national layer not modelled yet"
//   node scripts/set-jurisdiction.js --coverage ES        # what the basis obliges, without writing
//   node scripts/set-jurisdiction.js --history
//
// Why a script: the basis must be chosen before the dashboard is useful, and a deployment
// script is how a machine is readied. It is not a back door — it writes the same versioned,
// attributed, reasoned record the API writes, and the history is append-only either way.
// ============================================================================

const path = require("path");
const Database = require("better-sqlite3");

const ROOT = path.join(__dirname, "..");
const regulators = require(path.join(ROOT, "regulators"));
const settings = require(path.join(ROOT, "settings", "jurisdiction"));

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

function open() {
  const file = process.env.PAT_DB || path.join(ROOT, "pat.db");
  const pat = new Database(file);
  pat.pragma("foreign_keys = ON");
  return pat;
}

function printCoverage(coverage, { showUnresolved = true } = {}) {
  // Join with " · " rather than "·": one of the tags is itself `EU·ES`, and `EU·EU·ES·ES·INTL`
  // reads like a typo rather than a transposition layer.
  console.log(`${coverage.label ?? coverage.basis} — ${coverage.tags?.join(" · ") ?? ""}`);
  console.log(
    `  register ${coverage.totals.register} rows · applicable ${coverage.totals.applicable} · unresolved ${coverage.totals.unresolved} · not applicable ${coverage.totals.notApplicable}`
  );
  const byOutcome = Object.entries(coverage.byOutcome || {}).sort((a, b) => b[1] - a[1]);
  for (const [outcome, count] of byOutcome) console.log(`    ${String(count).padStart(3)}  ${outcome}`);
  if (showUnresolved && coverage.unresolved?.length) {
    console.log(`  owed but not resolvable to an instrument (${coverage.unresolved.length}):`);
    for (const row of coverage.unresolved.slice(0, 12)) {
      console.log(`    · ${row.id} [${row.jurisdiction}] ${row.title.slice(0, 70)}`);
    }
    if (coverage.unresolved.length > 12) console.log(`    … ${coverage.unresolved.length - 12} more`);
  }
}

function main() {
  if (flag("help") || args.length === 0) {
    console.log(
      [
        "usage:",
        "  node scripts/set-jurisdiction.js --show",
        "  node scripts/set-jurisdiction.js --basis <US|EU|ES> --by <person> --reason \"<why>\"",
        "  node scripts/set-jurisdiction.js --coverage <US|EU|ES>",
        "  node scripts/set-jurisdiction.js --history",
        "  node scripts/set-jurisdiction.js --options",
      ].join("\n")
    );
    return 0;
  }

  if (flag("options")) {
    for (const option of settings.options()) {
      console.log(`${option.code}  ${option.label}`);
      console.log(`     accounting: ${option.frameworks.accounting}`);
      console.log(`     audit:      ${option.frameworks.audit}`);
      console.log(`     tax:        ${option.frameworks.tax}`);
      console.log(`     obligations: ${option.coverage.applicable} applicable, ${option.coverage.unresolved} unresolvable`);
    }
    return 0;
  }

  if (flag("coverage")) {
    printCoverage(regulators.coverage(value("coverage")));
    return 0;
  }

  const pat = open();
  try {
    if (flag("show")) {
      const current = settings.get({ pat });
      if (!current.configured) {
        console.log(`✗ ${current.message}`);
        for (const option of current.options) console.log(`   ${option.code}  ${option.label}`);
        return 1;
      }
      console.log(`basis ${current.basis} — ${current.label} (version ${current.version})`);
      console.log(`  tags: ${current.tags.join(" · ")}`);
      console.log(`  set by ${current.updatedBy} at ${current.updatedAt}`);
      console.log(`  reason: ${current.reason}`);
      // `get()` returns the totals; the per-outcome breakdown comes from the resolver, so ask
      // it rather than printing a half-empty object.
      printCoverage({ ...regulators.coverage(current.basis), label: current.label, tags: current.tags });
      return 0;
    }

    if (flag("history")) {
      const history = settings.history({ pat });
      if (!history.length) {
        console.log("no basis has been set yet");
        return 1;
      }
      for (const entry of history) {
        console.log(`v${entry.version}  ${entry.basis}${entry.previousBasis ? ` (was ${entry.previousBasis})` : ""}  by ${entry.changedBy} at ${entry.changedAt}`);
        console.log(`     ${entry.reason}`);
      }
      return 0;
    }

    const basis = value("basis");
    const by = value("by") || process.env.PAT_OPERATOR || null;
    const reason = value("reason");
    if (!basis) {
      console.error("--basis is required (US, EU or ES); --coverage <X> shows what a basis obliges without writing");
      return 2;
    }
    const result = settings.set({ pat, basis, actor: by, reason });
    console.log(`✓ basis set to ${result.basis} — ${result.label} (version ${result.version}, by ${result.changedBy})`);
    for (const warning of result.warnings) console.log(`  ! ${warning}`);
    if (result.unresolved.length) {
      console.log(`  ${result.unresolved.length} obligation(s) apply but cannot be resolved to a national instrument:`);
      for (const row of result.unresolved.slice(0, 8)) console.log(`    · ${row.id} ${row.why}`);
    }
    return 0;
  } finally {
    pat.close();
  }
}

process.exitCode = main();
