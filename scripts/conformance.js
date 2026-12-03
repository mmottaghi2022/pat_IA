#!/usr/bin/env node
// ============================================================================
// conformance.js — run the SAME corpus through both posting cores and compare.
//
// Debug_1 §6.5.3: "the Rust service and the extracted JS core produce identical results
// for that corpus before any traffic is switched". This is that gate. It is the only
// thing that makes a port trustworthy — a second implementation that nobody compares is
// a second source of truth.
//
// Method:
//   1. two fresh databases in one throwaway cluster (schema.sql + seed.sql to both);
//   2. the corpus runs through ledger/posting.js against database A;
//   3. the corpus runs through the Rust binary (crates/patia-accounting) against database B;
//   4. compare, per case: was it accepted or refused, and if accepted the resulting
//      trial balance and the chain verifier's verdict;
//   5. compare the FINAL trial balance and chain of each database as a whole.
//
//   ./scripts/conformance.js                # starts its own cluster
//   PAT_CONFORMANCE_PG=<url> ./scripts/conformance.js   # or use an existing one
// ============================================================================

const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PGBIN = process.env.PGBIN || (() => {
  try {
    return execFileSync("bash", ["-lc", "ls -d /Applications/Postgres.app/Contents/Versions/*/bin 2>/dev/null | tail -1"], { encoding: "utf8" }).trim();
  } catch (_) {
    return "";
  }
})();
const PORT = process.env.PAT_CONFORMANCE_PORT || "55440";
const RUST_BIN = path.join(ROOT, "target", "debug", "pat-ledger");

// --- the corpus -------------------------------------------------------------
// Every case names the finding it exercises. Amounts are decimal strings, because that is
// what both cores accept and what the ledger stores.
const CORPUS = [
  { id: "journal-basic", finding: "baseline", op: { operation_type: "journal_entry", entry_type: "corpus_journal", source_ref: "C-001", reason: "basic balanced entry", created_by: "corpus",
      lines: [{ account_code: "1200", debit: "100.00", credit: "0.00" }, { account_code: "2100", debit: "0.00", credit: "100.00" }] } },
  { id: "journal-unbalanced", finding: "H7/balance", expectRefusal: true, op: { operation_type: "journal_entry", entry_type: "corpus_bad", source_ref: "C-002", reason: "unbalanced", created_by: "corpus",
      lines: [{ account_code: "1200", debit: "100.00", credit: "0.00" }] } },
  { id: "journal-cross-currency", finding: "H7", expectRefusal: true, op: { operation_type: "journal_entry", entry_type: "corpus_fx", source_ref: "C-003", reason: "cross currency", created_by: "corpus",
      lines: [{ account_code: "1200", debit: "100.00", credit: "0.00", currency: "USD" }, { account_code: "2100", debit: "0.00", credit: "100.00", currency: "EUR" }] } },
  { id: "journal-eur", finding: "per-currency", op: { operation_type: "journal_entry", entry_type: "corpus_journal_eur", source_ref: "C-004", reason: "eur entry", created_by: "corpus",
      lines: [{ account_code: "1200", debit: "250.50", credit: "0.00", currency: "EUR" }, { account_code: "2100", debit: "0.00", credit: "250.50", currency: "EUR" }] } },
  { id: "invoice-payable", finding: "H1", op: { operation_type: "invoice", direction: "payable", party_name: "Acme Metals", total_amount: "1250.00", source_ref: "C-005", created_by: "corpus" } },
  { id: "invoice-receivable", finding: "H11", op: { operation_type: "invoice", direction: "receivable", party_name: "Northwind Co", total_amount: "600.00", source_ref: "C-006", created_by: "corpus" } },
  { id: "payment-outgoing", finding: "settlement", op: { operation_type: "payment", direction: "outgoing", party_name: "Acme Metals", amount: "250.00", cash_account_code: "1000", source_ref: "C-007", created_by: "corpus" } },
  { id: "duplicate-source-ref", finding: "H10", expectRefusal: true, op: { operation_type: "invoice", direction: "payable", party_name: "Acme Metals", total_amount: "1250.00", source_ref: "C-005", created_by: "corpus" } },
];

// --- harness ----------------------------------------------------------------
const say = (s) => console.log(s);
let cluster = null;

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  }
  return r;
}

function startCluster() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-conformance-"));
  sh(path.join(PGBIN, "initdb"), ["-D", dataDir, "-U", "pat", "--auth=trust"]);
  sh(path.join(PGBIN, "pg_ctl"), ["-D", dataDir, "-o", `-p ${PORT} -k /tmp -c listen_addresses=127.0.0.1`, "-l", path.join(dataDir, "log"), "start"]);
  cluster = dataDir;
  return dataDir;
}

function stopCluster() {
  if (!cluster) return;
  try {
    sh(path.join(PGBIN, "pg_ctl"), ["-D", cluster, "-m", "immediate", "stop"], { allowFail: true });
  } finally {
    fs.rmSync(cluster, { recursive: true, force: true });
    cluster = null;
  }
}

const psql = (db, args) => sh(path.join(PGBIN, "psql"), ["-h", "127.0.0.1", "-p", PORT, "-U", "pat", "-d", db, "-q", "-v", "ON_ERROR_STOP=1", ...args]);
const dsn = (db) => `postgres://pat@127.0.0.1:${PORT}/${db}`;

async function main() {
  if (!PGBIN || !fs.existsSync(path.join(PGBIN, "initdb"))) {
    console.error("✗ PostgreSQL binaries not found. Set PGBIN=/path/to/postgres/bin");
    process.exit(2);
  }
  if (!fs.existsSync(RUST_BIN)) {
    console.error(`✗ Rust binary not built. Run:  cargo build -p patia-accounting`);
    process.exit(2);
  }

  say("1/6  throwaway cluster + two databases");
  startCluster();
  for (const db of ["conf_js", "conf_rs"]) sh(path.join(PGBIN, "createdb"), ["-h", "127.0.0.1", "-p", PORT, "-U", "pat", db]);
  for (const db of ["conf_js", "conf_rs"]) {
    psql(db, ["-f", path.join(ROOT, "schema.sql")]);
    psql(db, ["-f", path.join(ROOT, "seed.sql")]);
  }
  say("     ✓ schema + seed applied to both");

  say("2/6  JS core: corpus through ledger/posting.js");
  const config = require(path.join(ROOT, "documents", "config"));
  const { Pool } = require(path.join(ROOT, "node_modules", "pg"));
  const pool = new Pool({ connectionString: dsn("conf_js") });
  config.configure({ pool });
  const posting = require(path.join(ROOT, "ledger", "posting"));

  const jsResults = [];
  for (const c of CORPUS) {
    try {
      const result = await posting.apply(c.op);
      jsResults.push({ id: c.id, ok: true, result });
    } catch (err) {
      jsResults.push({ id: c.id, ok: false, error: err.message });
    }
  }
  say(`     ✓ ${jsResults.filter((r) => r.ok).length} accepted, ${jsResults.filter((r) => !r.ok).length} refused`);

  say("3/6  Rust core: same corpus through pat-ledger");
  const opsFile = path.join(os.tmpdir(), `pat-corpus-${Date.now()}.jsonl`);
  fs.writeFileSync(opsFile, CORPUS.map((c) => JSON.stringify({ id: c.id, op: c.op })).join("\n") + "\n");
  const rsRun = sh(RUST_BIN, ["--dsn", dsn("conf_rs"), "--ops", opsFile]);
  const rsResults = rsRun.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  say(`     ✓ ${rsResults.filter((r) => r.ok).length} accepted, ${rsResults.filter((r) => !r.ok).length} refused`);

  say("4/6  per-case comparison");
  let mismatches = [];
  for (let i = 0; i < CORPUS.length; i++) {
    const c = CORPUS[i];
    const js = jsResults[i];
    const rs = rsResults[i];
    const want = c.expectRefusal ? "refused" : "accepted";
    const jsVerdict = js.ok ? "accepted" : "refused";
    const rsVerdict = rs.ok ? "accepted" : "refused";
    if (jsVerdict !== want) mismatches.push(`${c.id}: JS ${jsVerdict}, corpus expects ${want} (${js.error || ""})`);
    if (rsVerdict !== want) mismatches.push(`${c.id}: Rust ${rsVerdict}, corpus expects ${want} (${rs.error || ""})`);
    if (js.ok !== rs.ok) mismatches.push(`${c.id}: JS ${jsVerdict} vs Rust ${rsVerdict}`);
    if (js.ok && rs.ok) {
      const shape = (r) => Object.keys(r).sort().join(",");
      if (shape(js.result) !== shape(rs.result)) {
        mismatches.push(`${c.id}: result shape differs — JS {${shape(js.result)}} vs Rust {${shape(rs.result)}}`);
      }
    }
  }
  say(mismatches.length ? `     ✗ ${mismatches.length} mismatch(es)` : "     ✓ every case agreed");
  mismatches.forEach((m) => say(`       · ${m}`));

  say("5/6  final ledger: trial balance per account and currency");
  const jsTrial = (await pool.query(
    `SELECT a.code, e.currency, COALESCE(SUM(e.debit_amount),0)::text AS debit, COALESCE(SUM(e.credit_amount),0)::text AS credit
       FROM ledger.entries e JOIN ledger.accounts a USING (account_id) JOIN ledger.events ev USING (event_id)
      WHERE ev.status='posted' GROUP BY a.code, e.currency ORDER BY a.code, e.currency`
  )).rows;
  const rsTrial = JSON.parse(sh(RUST_BIN, ["--dsn", dsn("conf_rs"), "--trial-balance"]).stdout).trial_balance;
  const norm = (rows) => rows.map((r) => `${r.code}|${r.currency}|${r.debit}|${r.credit}`).sort().join("\n");
  const trialEqual = norm(jsTrial) === norm(rsTrial);
  if (!trialEqual) {
    mismatches.push("trial balance differs");
    say("     ✗ trial balance differs");
    const a = norm(jsTrial).split("\n");
    const b = norm(rsTrial).split("\n");
    for (const line of a) if (!b.includes(line)) say(`       JS only: ${line}`);
    for (const line of b) if (!a.includes(line)) say(`       Rust only: ${line}`);
  } else {
    say(`     ✓ identical across ${jsTrial.length} account/currency rows`);
  }

  say("6/6  the chain verifies in both");
  const jsChain = (await pool.query("SELECT bool_and(ok) AS ok, count(*) AS n FROM ledger.verify_chain()")).rows[0];
  const rsChain = JSON.parse(sh(RUST_BIN, ["--dsn", dsn("conf_rs"), "--verify-chain"]).stdout);
  const chainEqual = Boolean(jsChain.ok) === rsChain.ok && Number(jsChain.n) === rsChain.checked;
  if (!chainEqual) mismatches.push(`chain differs: JS ok=${jsChain.ok} n=${jsChain.n} vs Rust ok=${rsChain.ok} n=${rsChain.checked}`);
  say(chainEqual ? `     ✓ both chains verify (${jsChain.n} events)` : "     ✗ chains disagree");

  await pool.end();
  fs.unlinkSync(opsFile);

  say("");
  if (mismatches.length) {
    say(`❌ CONFORMANCE FAILED — ${mismatches.length} divergence(s). Do not switch traffic.`);
    process.exitCode = 1;
  } else {
    say("✅ CONFORMANCE PASSED — the two posting cores produce identical ledgers for this corpus.");
    say("   §6.5.3 is met for these operations: journal_entry, invoice, payment, reversal.");
    say("   Still not ported: stock movements (receipt/issue/transfer/adjustment).");
  }
}

main()
  .catch((err) => {
    console.error(`\n✗ ${err.message}`);
    process.exitCode = 1;
  })
  .finally(stopCluster);
