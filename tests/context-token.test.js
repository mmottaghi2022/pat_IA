// ============================================================================
// tests/context-token.test.js — the assertion the gateway mints and the API verifies.
//
// The pair is only safe if it agrees byte for byte across two languages. These tests pin the format
// and the four properties that make it safe, and the Rust suite
// (`crates/patia-api/tests/context.rs`) verifies a token minted here, so a silent divergence fails a
// test rather than opening the API.
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");

const { sign, verify, ContextTokenError, MAX_TTL_SECONDS } = require("../kernel/context-token");

const SECRET = "unit-test-context-secret-0123456789";
const PERSON = "99999999-0000-0000-0000-0000000000a1";
const TENANT = "11111111-1111-1111-1111-111111111111";
const ORG = "aaaaaaaa-0000-0000-0000-00000000000a";

test("the wire format is v1.payload.signature and carries no permissions", () => {
  const { token } = sign({ person: PERSON, tenant: TENANT, organisation: ORG, secret: SECRET, now: 1000 });
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "v1");
  assert.match(parts[2], /^[0-9a-f]{64}$/, "HMAC-SHA256, lowercase hex");

  const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  assert.deepEqual(Object.keys(payload).sort(), ["exp", "jti", "org", "sub", "ten"]);
  assert.equal(payload.sub, PERSON);
  assert.equal(payload.exp, 1000 + 120, "default life is two minutes");
  assert.equal(Object.keys(payload).includes("permissions"), false, "authority is never in the token");
});

test("a token verifies, and a single flipped character does not", () => {
  const { token } = sign({ person: PERSON, tenant: TENANT, organisation: ORG, secret: SECRET });
  assert.equal(verify(token, { secret: SECRET }).sub, PERSON);

  const parts = token.split(".");
  const tampered = `${parts[0]}.${parts[1].slice(0, -1)}${parts[1].endsWith("A") ? "B" : "A"}.${parts[2]}`;
  assert.throws(() => verify(tampered, { secret: SECRET }), (err) => err.code === "CONTEXT_BAD_SIGNATURE");

  const badSig = `${parts[0]}.${parts[1]}.${"0".repeat(64)}`;
  assert.throws(() => verify(badSig, { secret: SECRET }), (err) => err.code === "CONTEXT_BAD_SIGNATURE");
});

test("an expired token is refused", () => {
  const { token } = sign({ person: PERSON, tenant: TENANT, organisation: ORG, secret: SECRET, now: 1000, ttlSeconds: 30 });
  assert.throws(() => verify(token, { secret: SECRET, now: 1031 }), (err) => err.code === "CONTEXT_EXPIRED");
  assert.ok(verify(token, { secret: SECRET, now: 1029 }));
});

test("the TTL ceiling matches the API's maximum", () => {
  assert.throws(
    () => sign({ person: PERSON, tenant: TENANT, organisation: ORG, ttlSeconds: MAX_TTL_SECONDS + 1, secret: SECRET }),
    (err) => err.code === "CONTEXT_TTL_INVALID"
  );
});

test("a missing secret refuses to sign rather than signing with an empty key", () => {
  const saved = process.env.PAT_CONTEXT_SECRET;
  delete process.env.PAT_CONTEXT_SECRET;
  try {
    assert.throws(
      () => sign({ person: PERSON, tenant: TENANT, organisation: ORG }),
      (err) => err.code === "CONTEXT_SECRET_MISSING"
    );
  } finally {
    if (saved !== undefined) process.env.PAT_CONTEXT_SECRET = saved;
  }
});

test("identifiers must be UUIDs: a name or a slug is refused", () => {
  for (const bad of [{ person: "Ana" }, { tenant: "core" }, { organisation: "" }]) {
    assert.throws(
      () => sign({ person: PERSON, tenant: TENANT, organisation: ORG, secret: SECRET, ...bad }),
      (err) => err instanceof ContextTokenError
    );
  }
});

test("the payload is base64url without padding, so it survives a header value", () => {
  const { token } = sign({ person: PERSON, tenant: TENANT, organisation: ORG, secret: SECRET });
  const [, payload] = token.split(".");
  assert.equal(/[+/=]/.test(payload), false, "a header value must not need escaping");
  assert.equal(token, token.trim());
});
