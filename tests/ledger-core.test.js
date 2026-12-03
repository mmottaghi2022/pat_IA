// ============================================================================
// tests/ledger-core.test.js — the switch, and the property that makes it safe.
//
// Debug_1 D-CORE-1d. Two cores now agree on a corpus, so traffic can be routed. What these
// tests protect is not "routing works" (that is the conformance gate's job) but the rule that
// makes routing safe:
//
//   a posting is never retried across cores.
//
// A fallback from Rust to JS after a failed call would double-post whenever the service
// committed the operation and the answer was lost on the wire. So a failure must be a failure.
//
// Gated tests (needing PostgreSQL) are marked; the rest need nothing but a stub server.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const PG = process.env.PAT_TEST_PG || "";
const skipPg = PG ? false : "set PAT_TEST_PG (see scripts/ci-postgres.sh --contract)";

// The module reads its configuration at call time, so each test can set the environment.
const core = require("../ledger/core");

const withEnv = (vars, fn) => async () => {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

/** A stub service: records what it was asked, replies however the test says. */
function stubService(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const record = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
        requests.push(record);
        const { status, payload } = handler(record);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const OP = {
  operation_type: "journal_entry",
  entry_type: "routing_test",
  source_ref: "ROUTE-1",
  created_by: "test",
  lines: [
    { account_code: "1200", debit: "1.00", credit: "0.00" },
    { account_code: "2100", debit: "0.00", credit: "1.00" },
  ],
};

test("the default mode is js, so nothing changes until an operator says so", () => {
  const saved = process.env.PAT_LEDGER_CORE;
  delete process.env.PAT_LEDGER_CORE;
  try {
    assert.equal(core.mode(), "js");
  } finally {
    if (saved !== undefined) process.env.PAT_LEDGER_CORE = saved;
  }
});

test("an unknown mode is refused instead of silently acting like js", withEnv({ PAT_LEDGER_CORE: "ruts" }, () => {
  // A typo must not quietly leave the platform on the old core while the operator believes
  // it moved: that is the difference between a switch and a coin toss.
  assert.throws(() => core.mode(), /is not a mode/);
}));

test("rust mode without a token refuses before sending anything", withEnv(
  { PAT_LEDGER_CORE: "rust", PAT_LEDGER_TOKEN: undefined },
  async () => {
    await assert.rejects(() => core.apply(OP), /PAT_LEDGER_TOKEN is not set/);
  }
));

test("rust mode posts through the service and returns its result", withEnv(
  { PAT_LEDGER_CORE: "rust", PAT_LEDGER_TOKEN: "tok", PAT_LEDGER_URL: undefined },
  async () => {
    const stub = await stubService(() => ({ status: 200, payload: { ok: true, result: { eventId: "evt-1" } } }));
    process.env.PAT_LEDGER_URL = stub.url;
    try {
      const result = await core.apply(OP);
      assert.deepEqual(result, { eventId: "evt-1" });
      assert.equal(stub.requests.length, 1);
      assert.equal(stub.requests[0].headers.authorization, "Bearer tok");
      assert.equal(stub.requests[0].body.op.operation_type, "journal_entry");
    } finally {
      await stub.close();
    }
  }
));

test("a refusal from the service is a refusal here, with the service's own words", withEnv(
  { PAT_LEDGER_CORE: "rust", PAT_LEDGER_TOKEN: "tok" },
  async () => {
    const stub = await stubService(() => ({
      status: 422,
      payload: { ok: false, error: "Journal entry does not balance: debit 1.00 vs credit 0.00" },
    }));
    process.env.PAT_LEDGER_URL = stub.url;
    try {
      await assert.rejects(() => core.apply(OP), /does not balance/);
      assert.equal(stub.requests.length, 1, "a refusal is not retried");
    } finally {
      await stub.close();
    }
  }
));

test("an unreachable service fails, and does NOT fall back to the JS core", withEnv(
  { PAT_LEDGER_CORE: "rust", PAT_LEDGER_TOKEN: "tok" },
  async () => {
    // Port 1 on loopback: nothing listens there, and a fallback would be a second posting.
    process.env.PAT_LEDGER_URL = "http://127.0.0.1:1";
    const err = await core.apply(OP).then(
      () => null,
      (e) => e
    );
    assert.ok(err, "a transport failure must be an error, not a silent JS posting");
    assert.match(err.message, /unreachable/);
    assert.match(err.message, /nothing was retried/);
  }
));

test("a non-JSON reply is reported as such, not as an empty success", withEnv(
  { PAT_LEDGER_CORE: "rust", PAT_LEDGER_TOKEN: "tok" },
  async () => {
    const stub = await new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>proxy error</html>");
      });
      server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((d) => server.close(d)) }));
    });
    process.env.PAT_LEDGER_URL = stub.url;
    try {
      await assert.rejects(() => core.apply(OP), /non-JSON body/);
    } finally {
      await stub.close();
    }
  }
));

test("shadow mode lets the JS result stand and only reports a failure", withEnv(
  { PAT_LEDGER_CORE: "shadow", PAT_LEDGER_TOKEN: "tok", PAT_LEDGER_URL: undefined },
  async () => {
    const stub = await stubService(() => ({ status: 200, payload: { ok: true, result: { eventId: "shadow" } } }));
    process.env.PAT_LEDGER_URL = stub.url;

    // The JS core needs a database; stub its module so the test stays about routing.
    const postingPath = require.resolve("../ledger/posting");
    const original = require.cache[postingPath];
    require.cache[postingPath] = {
      id: postingPath,
      filename: postingPath,
      loaded: true,
      exports: { apply: async () => ({ eventId: "js-result" }) },
    };
    try {
      const result = await core.apply(OP);
      assert.deepEqual(result, { eventId: "js-result" }, "shadow mode does not change behaviour");
      assert.equal(stub.requests.length, 1, "and it does shadow the call");
    } finally {
      if (original) require.cache[postingPath] = original;
      else delete require.cache[postingPath];
      await stub.close();
    }
  }
));

test("shadow mode survives an unreachable service, because the JS result stands", withEnv(
  { PAT_LEDGER_CORE: "shadow" },
  async () => {
    const postingPath = require.resolve("../ledger/posting");
    const original = require.cache[postingPath];
    require.cache[postingPath] = {
      id: postingPath,
      filename: postingPath,
      loaded: true,
      exports: { apply: async () => ({ eventId: "js-result" }) },
    };
    const warnings = [];
    const realError = console.error;
    console.error = (msg) => warnings.push(String(msg));
    process.env.PAT_LEDGER_URL = "http://127.0.0.1:1";
    process.env.PAT_LEDGER_TOKEN = "tok";
    try {
      const result = await core.apply(OP);
      assert.deepEqual(result, { eventId: "js-result" });
      assert.ok(warnings.some((w) => w.includes("shadow call failed")), warnings.join("\n"));
    } finally {
      console.error = realError;
      if (original) require.cache[postingPath] = original;
      else delete require.cache[postingPath];
    }
  }
));

test("rust mode says out loud that a reversal still runs in the JS core", withEnv(
  { PAT_LEDGER_CORE: "rust" },
  async () => {
    const postingPath = require.resolve("../ledger/posting");
    const original = require.cache[postingPath];
    require.cache[postingPath] = {
      id: postingPath,
      filename: postingPath,
      loaded: true,
      exports: { reverse: async () => ({ reversed: true }) },
    };
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (msg) => warnings.push(String(msg));
    try {
      const result = await core.reverse({ eventId: "e", reason: "r" });
      assert.deepEqual(result, { reversed: true });
      assert.ok(warnings.some((w) => w.includes("reversals still execute in the JS core")), warnings.join("\n"));
    } finally {
      console.warn = realWarn;
      if (original) require.cache[postingPath] = original;
      else delete require.cache[postingPath];
    }
  }
));

test("the service health probe reports unreachable instead of throwing", withEnv(
  { PAT_LEDGER_URL: "http://127.0.0.1:1" },
  async () => {
    const health = await core.serviceHealth({ timeoutMs: 500 });
    assert.equal(health.reachable, false);
  }
));

// --- against a real database, when one is provided -------------------------
test("js mode still posts through the local core", { skip: skipPg }, async () => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: PG });
  require("../documents/config").configure({ pool });
  process.env.PAT_LEDGER_CORE = "js";
  try {
    const result = await core.apply({ ...OP, source_ref: `ROUTE-JS-${Date.now()}` });
    assert.ok(result.eventId, JSON.stringify(result));
  } finally {
    await pool.end();
    delete process.env.PAT_LEDGER_CORE;
  }
});
