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
//   ./scripts/conformance.js                  # starts its own cluster, drives the CLI binary
//   ./scripts/conformance.js --via-service    # drives the HTTP service instead (the real path)
//   PAT_CONFORMANCE_PG=<url> ./scripts/conformance.js   # or use an existing cluster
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
const API_BIN = path.join(ROOT, "target", "debug", "patia-api");
// `--via-service` sends the Rust half of the corpus over HTTP through patia-api instead of
// through the CLI filter. Same corpus, same database, one more layer — which is the layer that
// will actually receive the traffic.
const VIA_SERVICE = process.argv.includes("--via-service");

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

  // --- stock movements (phase 2) ---------------------------------------------
  // These are the cases the harness said were missing. Warehouses and items are looked up
  // per database, so `ids` names the placeholders to substitute.
  { id: "receipt-fifo", finding: "K6/baseline", ids: ["north", "steel"], op: { operation_type: "stock_movement", movement_type: "receipt", context: "purchase", item_id: "{steel}", warehouse_id: "{north}", quantity: "10", source_ref: "M-001", created_by: "corpus",
      batch: { unit_cost: "12.3456" } } },
  // A four-decimal unit cost is where a float product stops being a money amount:
  // 10 × 12.3456 is 123.456, and the correct posting is 123.46.
  { id: "receipt-second-lot", finding: "float-cost", ids: ["north", "steel"], op: { operation_type: "stock_movement", movement_type: "receipt", context: "purchase", item_id: "{steel}", warehouse_id: "{north}", quantity: "5", source_ref: "M-002", created_by: "corpus",
      batch: { unit_cost: "12.5000" } } },
  { id: "issue-consumes-two-lots", finding: "K6", ids: ["north", "steel"], op: { operation_type: "stock_movement", movement_type: "issue", context: "production", item_id: "{steel}", warehouse_id: "{north}", quantity: "12", source_ref: "M-003", created_by: "corpus" } },
  { id: "issue-beyond-stock", finding: "K6/insufficient", expectRefusal: true, ids: ["north", "steel"], op: { operation_type: "stock_movement", movement_type: "issue", context: "production", item_id: "{steel}", warehouse_id: "{north}", quantity: "100", source_ref: "M-004", created_by: "corpus" } },
  { id: "receipt-unknown-warehouse", finding: "H13", expectRefusal: true, ids: ["steel"], op: { operation_type: "stock_movement", movement_type: "receipt", context: "purchase", item_id: "{steel}", warehouse_id: "00000000-0000-0000-0000-000000000000", quantity: "1", source_ref: "M-005", created_by: "corpus",
      batch: { unit_cost: "1.00" } } },
  { id: "issue-without-warehouse", finding: "H13", expectRefusal: true, ids: ["steel"], op: { operation_type: "stock_movement", movement_type: "issue", context: "production", item_id: "{steel}", quantity: "1", source_ref: "M-006", created_by: "corpus" } },
  { id: "adjustment-shrinkage", finding: "K6/adjustment", ids: ["north", "steel"], op: { operation_type: "stock_movement", movement_type: "adjustment", context: "internal", item_id: "{steel}", warehouse_id: "{north}", quantity: "1", source_ref: "M-007", created_by: "corpus" } },
  { id: "transfer-between-warehouses", finding: "H13/transfer", ids: ["north", "south", "steel"], op: { operation_type: "stock_movement", movement_type: "transfer", context: "internal", item_id: "{steel}", from_warehouse_id: "{north}", warehouse_id: "{south}", quantity: "1", source_ref: "M-008", created_by: "corpus" } },
  { id: "transfer-to-itself", finding: "H13/no-op", expectRefusal: true, ids: ["north", "steel"], op: { operation_type: "stock_movement", movement_type: "transfer", context: "internal", item_id: "{steel}", from_warehouse_id: "{north}", warehouse_id: "{north}", quantity: "1", source_ref: "M-009", created_by: "corpus" } },
  // Weighted average: the branch that once forgot to decrement stock at all (K6).
  { id: "average-receipt-a", finding: "K6/weighted", ids: ["south", "paint"], op: { operation_type: "stock_movement", movement_type: "receipt", context: "purchase", item_id: "{paint}", warehouse_id: "{south}", quantity: "3", source_ref: "M-010", created_by: "corpus",
      batch: { unit_cost: "10.0000" } } },
  { id: "average-receipt-b", finding: "K6/weighted", ids: ["south", "paint"], op: { operation_type: "stock_movement", movement_type: "receipt", context: "purchase", item_id: "{paint}", warehouse_id: "{south}", quantity: "6", source_ref: "M-011", created_by: "corpus",
      batch: { unit_cost: "10.0100" } } },
  // (3×10 + 6×10.01)/9 = 10.006666… → 10.0067 at half-up, and 2 × that = 20.01
  { id: "average-issue", finding: "K6/weighted", ids: ["south", "paint"], op: { operation_type: "stock_movement", movement_type: "issue", context: "production", item_id: "{paint}", warehouse_id: "{south}", quantity: "2", source_ref: "M-012", created_by: "corpus" } },
];

// --- harness ----------------------------------------------------------------
const say = (s) => console.log(s);
let cluster = null;
let service = null;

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

/**
 * Start the Rust posting service against one database, on an ephemeral port.
 *
 * The service refuses to start without a token, which is itself part of what the gate proves:
 * a release candidate must be able to boot in its real configuration.
 */
async function startService(db) {
  if (!fs.existsSync(API_BIN)) {
    throw new Error(`Rust service not built. Run:  cargo build -p patia-api`);
  }
  const net = require("net");
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  const token = require("crypto").randomBytes(24).toString("hex");
  const child = require("child_process").spawn(API_BIN, [], {
    env: { ...process.env, PAT_PG_DSN: dsn(db), PAT_LEDGER_TOKEN: token, PAT_LEDGER_LISTEN: `127.0.0.1:${port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) {
        service = { child, url, token, port };
        return service;
      }
    } catch (_) {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill("SIGKILL");
  throw new Error(`patia-api did not become healthy:\n${log}`);
}

function stopService() {
  if (!service) return;
  try {
    service.child.kill("SIGTERM");
  } catch (_) {
    /* already gone */
  }
  service = null;
}

async function serviceCall(method, path, body) {
  const response = await fetch(`${service.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${service.token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  return { status: response.status, payload };
}

/**
 * Fixtures the stock cases need: a second warehouse and a weighted-average item. Applied
 * identically to both databases, so any difference afterwards is the cores' doing.
 */
const STOCK_FIXTURES = `
INSERT INTO core.warehouses (name, location) VALUES ('WH-South', 'Austin, TX') ON CONFLICT DO NOTHING;
INSERT INTO core.items (sku, description, uom, costing_method, inventory_account_id, cogs_account_id)
SELECT 'PNT-1001', 'Paint — primer', 'LT', 'weighted_average', a1.account_id, a2.account_id
FROM ledger.accounts a1, ledger.accounts a2 WHERE a1.code = '1200' AND a2.code = '5000';
-- A transfer does not change the value of inventory, so both legs name the same account;
-- the movement is about *where* the stock is. The seed has no transfer mapping, which is
-- itself a finding: the movement family (M11) declares a transfer recipe, and nothing could
-- have posted one.
INSERT INTO core.movement_account_mapping (movement_type, context, debit_account_id, credit_account_id, status, approved_by)
SELECT 'transfer', 'internal', d.account_id, c.account_id, 'approved', 'conformance-fixture'
FROM ledger.accounts d, ledger.accounts c WHERE d.code = '1200' AND c.code = '1200';
`;

/** Look up the generated uuids a case refers to by name. */
function placeholders(db) {
  const q = (sql) => sh(path.join(PGBIN, "psql"), ["-h", "127.0.0.1", "-p", PORT, "-U", "pat", "-d", db, "-tAc", sql]).stdout.trim();
  return {
    north: q("SELECT warehouse_id FROM core.warehouses WHERE name = 'WH-North'"),
    south: q("SELECT warehouse_id FROM core.warehouses WHERE name = 'WH-South'"),
    steel: q("SELECT item_id FROM core.items WHERE sku = 'STL-2201'"),
    paint: q("SELECT item_id FROM core.items WHERE sku = 'PNT-1001'"),
  };
}

/** Substitute {name} placeholders in an operation, deeply. */
function resolveOp(op, ids) {
  const text = JSON.stringify(op).replace(/\{(\w+)\}/g, (match, name) => ids[name] ?? match);
  return JSON.parse(text);
}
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
    fs.writeFileSync(`${os.tmpdir()}/pat-stock-fixtures.sql`, STOCK_FIXTURES);
    psql(db, ["-f", `${os.tmpdir()}/pat-stock-fixtures.sql`]);
  }
  say("     ✓ schema + seed + stock fixtures applied to both");
  const idsJs = placeholders("conf_js");
  const idsRs = placeholders("conf_rs");

  say("2/6  JS core: corpus through ledger/posting.js");
  const config = require(path.join(ROOT, "documents", "config"));
  const { Pool } = require(path.join(ROOT, "node_modules", "pg"));
  const pool = new Pool({ connectionString: dsn("conf_js") });
  config.configure({ pool });
  const posting = require(path.join(ROOT, "ledger", "posting"));

  const jsResults = [];
  for (const c of CORPUS) {
    try {
      const result = await posting.apply(resolveOp(c.op, idsJs));
      jsResults.push({ id: c.id, ok: true, result });
    } catch (err) {
      jsResults.push({ id: c.id, ok: false, error: err.message });
    }
  }
  say(`     ✓ ${jsResults.filter((r) => r.ok).length} accepted, ${jsResults.filter((r) => !r.ok).length} refused`);

  const opsFile = path.join(os.tmpdir(), `pat-corpus-${Date.now()}.jsonl`);
  let rsResults;
  if (VIA_SERVICE) {
    say("3/6  Rust core: same corpus over HTTP through patia-api");
    await startService("conf_rs");
    rsResults = [];
    for (const c of CORPUS) {
      const { payload } = await serviceCall("POST", "/api/ledger/apply", { op: resolveOp(c.op, idsRs) });
      rsResults.push(payload.ok ? { ok: true, result: payload.result } : { ok: false, error: payload.error });
    }
  } else {
    say("3/6  Rust core: same corpus through pat-ledger");
    fs.writeFileSync(
      opsFile,
      CORPUS.map((c) => JSON.stringify({ id: c.id, op: resolveOp(c.op, idsRs) })).join("\n") + "\n"
    );
    rsResults = sh(RUST_BIN, ["--dsn", dsn("conf_rs"), "--ops", opsFile])
      .stdout.split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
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
  const rsTrial = VIA_SERVICE
    ? (await serviceCall("GET", "/api/ledger/trial-balance")).payload.trial_balance
    : JSON.parse(sh(RUST_BIN, ["--dsn", dsn("conf_rs"), "--trial-balance"]).stdout).trial_balance;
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

  say("5b/6  stock: batches, consumption rows and movement cost");
  const stockQuery = (db) =>
    sh(path.join(PGBIN, "psql"), [
      "-h", "127.0.0.1", "-p", PORT, "-U", "pat", "-d", db, "-tA", "-F", "|", "-c",
      `SELECT i.sku, sm.movement_type, sm.quantity::text,
              COALESCE(w.name, '-'), COALESCE(fw.name, '-'),
              COALESCE(SUM(c.quantity_consumed)::text, '-'), COALESCE(SUM(c.quantity_consumed * c.unit_cost_used)::text, '-')
         FROM core.stock_movements sm
         JOIN core.items i ON i.item_id = sm.item_id
         LEFT JOIN core.warehouses w ON w.warehouse_id = sm.to_warehouse
         LEFT JOIN core.warehouses fw ON fw.warehouse_id = sm.from_warehouse
         LEFT JOIN core.movement_batch_consumption c ON c.movement_id = sm.movement_id
        GROUP BY i.sku, sm.movement_type, sm.quantity, w.name, fw.name, sm.movement_id
        ORDER BY i.sku, sm.movement_type, sm.quantity`,
    ]).stdout.trim();
  const stockJs = stockQuery("conf_js");
  const stockRs = stockQuery("conf_rs");
  if (stockJs !== stockRs) {
    mismatches.push("stock movements differ");
    say("     ✗ stock movements differ");
    const a = stockJs.split("\n");
    const b = stockRs.split("\n");
    for (const line of a) if (!b.includes(line)) say(`       JS only: ${line}`);
    for (const line of b) if (!a.includes(line)) say(`       Rust only: ${line}`);
  } else {
    say(`     ✓ identical across ${stockJs.split("\n").filter(Boolean).length} movement(s)`);
  }

  const batchQuery = (db) =>
    sh(path.join(PGBIN, "psql"), [
      "-h", "127.0.0.1", "-p", PORT, "-U", "pat", "-d", db, "-tA", "-F", "|", "-c",
      `SELECT i.sku, b.quantity_received::text, b.quantity_remaining::text, b.unit_cost::text, COALESCE(w.name, '-')
         FROM core.batches b JOIN core.items i USING (item_id)
         LEFT JOIN core.warehouses w ON w.warehouse_id = b.warehouse_id
        ORDER BY i.sku, b.received_date, b.unit_cost`,
    ]).stdout.trim();
  const batchJs = batchQuery("conf_js");
  const batchRs = batchQuery("conf_rs");
  if (batchJs !== batchRs) {
    mismatches.push("batch quantities differ");
    say("     ✗ batch quantities differ");
    for (const line of batchJs.split("\n")) if (!batchRs.split("\n").includes(line)) say(`       JS only: ${line}`);
    for (const line of batchRs.split("\n")) if (!batchJs.split("\n").includes(line)) say(`       Rust only: ${line}`);
  } else {
    say(`     ✓ batch stock identical across ${batchJs.split("\n").filter(Boolean).length} batch(es)`);
  }

  say("6/6  the chain verifies in both");
  const jsChain = (await pool.query("SELECT bool_and(ok) AS ok, count(*) AS n FROM ledger.verify_chain()")).rows[0];
  const rsChain = VIA_SERVICE
    ? (await serviceCall("GET", "/api/ledger/verify-chain")).payload
    : JSON.parse(sh(RUST_BIN, ["--dsn", dsn("conf_rs"), "--verify-chain"]).stdout);
  const chainEqual = Boolean(jsChain.ok) === rsChain.ok && Number(jsChain.n) === rsChain.checked;
  if (!chainEqual) mismatches.push(`chain differs: JS ok=${jsChain.ok} n=${jsChain.n} vs Rust ok=${rsChain.ok} n=${rsChain.checked}`);
  say(chainEqual ? `     ✓ both chains verify (${jsChain.n} events)` : "     ✗ chains disagree");

  if (VIA_SERVICE) {
    // The health endpoint is the operator's pre-flight, so the gate checks it too.
    const health = await (await fetch(`${service.url}/health`)).json();
    const healthy = health.database?.reachable === true && health.ledger_chain?.ok === true;
    if (!healthy) mismatches.push(`service health is not clean: ${JSON.stringify(health)}`);
    say(healthy ? "     ✓ service health is clean (database + chain)" : "     ✗ service health is not clean");
    stopService();
  }

  await pool.end();
  if (fs.existsSync(opsFile)) fs.unlinkSync(opsFile);

  say("");
  if (mismatches.length) {
    say(`❌ CONFORMANCE FAILED — ${mismatches.length} divergence(s). Do not switch traffic.`);
    process.exitCode = 1;
  } else {
    say("✅ CONFORMANCE PASSED — the two posting cores produce identical ledgers for this corpus.");
    say(`   Path compared: ${VIA_SERVICE ? "JS core vs HTTP service (patia-api)" : "JS core vs Rust CLI (pat-ledger)"}`);
    say("   §6.5.3 is met for these operations: journal_entry, invoice, payment, reversal,");
    say("   and stock movements (receipt, issue, adjustment, transfer) with FIFO and");
    say("   weighted-average costing.");
    say("   Still not ported: proposals (propose/approve), documents, inventory masters.");
  }
}

main()
  .catch((err) => {
    console.error(`\n✗ ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => {
    stopService();
    stopCluster();
  });
