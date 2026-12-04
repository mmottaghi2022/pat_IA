#!/usr/bin/env python3
"""Retrieval scaling experiment over the synthetic v4 corpus.

A (lexical) runs the *same* predicate the engine uses (websearch_to_tsquery + ts_rank_cd, superseded excluded);
B (semantic) is cosine over BGE-M3 vectors of the same node text; C is the engine's RRF (k=60) over A and B.
No fusion weight, floor or threshold is changed anywhere.

Isolation: every query is restricted to organisation A and tenant T; organisation B rows exist in the corpus and
must never appear in any candidate list (checked, not assumed).
"""
import json, math, os, random, subprocess, sys, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
V4 = os.path.join(ROOT, "tests/fixtures/rag/v4")
SIZES = [100, 500, 1000, 4800]
ORG_A = "aaaaaaaa-0000-0000-0000-00000000000a"
ORG_B = "bbbbbbbb-0000-0000-0000-00000000000b"
TENANT = "11111111-1111-1111-1111-111111111111"

CACHE = {}
CACHE_PATH = "/tmp/scale-vec-cache.json"
if os.path.exists(CACHE_PATH):
    CACHE = json.load(open(CACHE_PATH))

def embed(texts):
    missing = [t for t in texts if t not in CACHE]
    if missing:
        for i in range(0, len(missing), 32):
            batch = missing[i:i+32]
            req = urllib.request.Request("http://127.0.0.1:11434/api/embed",
                data=json.dumps({"model": "bge-m3:latest", "input": batch}).encode(),
                headers={"Content-Type": "application/json"})
            for t, v in zip(batch, json.load(urllib.request.urlopen(req, timeout=300))["embeddings"]):
                CACHE[t] = v
        json.dump(CACHE, open(CACHE_PATH, "w"))
    return [CACHE[t] for t in texts]

def _unused(texts):
    req = urllib.request.Request("http://127.0.0.1:11434/api/embed",
        data=json.dumps({"model": "bge-m3:latest", "input": texts}).encode(),
        headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=300))["embeddings"]

def cos(a, b):
    d = sum(x*y for x, y in zip(a, b))
    return d / (math.sqrt(sum(x*x for x in a)) * math.sqrt(sum(x*x for x in b)) + 1e-12)

def rrf(lists, k=60):
    score = {}
    for lst in lists:
        for rank, nid in enumerate(lst, 1):
            score[nid] = score.get(nid, 0.0) + 1.0/(k + rank)
    return sorted(score.items(), key=lambda kv: (-kv[1], kv[0]))

def hit_at(ids, expect, k=5): return any(i in expect for i in ids[:k])
def rr(ids, expect):
    for rank, i in enumerate(ids, 1):
        if i in expect: return 1.0/rank
    return 0.0
def p_at(ids, expect, k=5):
    top = ids[:k]
    return (sum(1 for i in top if i in expect)/len(top)) if top else 0.0
def recall_at(ids, expect, k=5):
    return sum(1 for i in ids[:k] if i in expect)/len(expect) if expect else None
def ndcg_at(ids, expect, k=5):
    dcg = sum(1/math.log2(r+1) for r, i in enumerate(ids[:k], 1) if i in expect)
    ideal = sum(1/math.log2(r+1) for r in range(1, min(len(expect), k)+1))
    return dcg/ideal if ideal else None

def main():
    corpus = json.load(open(os.path.join(V4, "corpus.json")))
    cases = json.load(open(os.path.join(V4, "cases.json")))["cases"]
    nodes = corpus["nodes"]
    dsn = os.environ["SCALE_DSN"]
    psql = os.environ["SCALE_PSQL"].split()

    # --- load prefixes into one version per size (disposable cluster only)
    sql = ["SET session_replication_role = replica;"]
    for size in SIZES:
        prefix = nodes[:size]
        sql.append(f"INSERT INTO rag.index_version (index_version, tenant_id, organisation_id, build_inputs_digest, state, created_by, eval_snapshot) VALUES ({size}, '{TENANT}', NULL, 'v4-{size}', 'candidate', 'scale', '{{}}'::jsonb) ON CONFLICT DO NOTHING;")
        for n in prefix:
            org = "NULL" if n["org"] != ORG_A else f"'{ORG_A}'"
            if n["org"] == ORG_B: org = f"'{ORG_B}'"
            text = n["text"].replace("'", "''")
            label = (n["entity"] or n["node_id"]).replace("'", "''")
            meta = json.dumps({"superseded": "true" if n["superseded"] else "false", "page": n["page"], "lang": n["lang"]}).replace("'", "''")
            sql.append(f"INSERT INTO rag.node (index_version,node_id,tenant_id,organisation_id,kind,source_table,source_id,label,text,trust,meta) VALUES ({size},'{n['node_id']}','{TENANT}',{org},'{n['kind']}','synthetic','{label}','{label}','{text}','untrusted','{meta}'::jsonb);")
    open("/tmp/scale-seed.sql", "w").write("\n".join(sql))
    subprocess.run(psql + ["-f", "/tmp/scale-seed.sql"], check=True, stdout=subprocess.DEVNULL)

    results = []
    for size in SIZES:
        prefix = nodes[:size]
        t0 = time.time()
        vectors = {}
        for i in range(0, len(prefix), 32):
            batch = prefix[i:i+32]
            for n, v in zip(batch, embed([n["text"] for n in batch])):
                vectors[n["node_id"]] = v
        embed_s = time.time() - t0
        visible = [n for n in prefix if n["org"] == ORG_A and not n["superseded"]]
        for case in cases:
            if case["min_size"] > size or size not in ([case["min_size"]] + SIZES):
                if case["min_size"] > size: continue
            t1 = time.time()
            qv = embed([case["query"]])[0]
            embed_ms = (time.time() - t1) * 1000
            # B: semantic
            t2 = time.time()
            scored = sorted(((cos(qv, vectors[n["node_id"]]), n["node_id"]) for n in visible), reverse=True)
            semantic = [nid for _, nid in scored[:20]]
            sem_ms = (time.time() - t2) * 1000
            # A: lexical, same predicate as the engine
            t3 = time.time()
            q = case["query"].replace("'", "''")
            out = subprocess.run(psql + ["-At", "-F", "|", "-c",
                f"SELECT node_id, ts_rank_cd(search, websearch_to_tsquery('simple','{q}')) FROM rag.node "
                f"WHERE index_version={size} AND organisation_id='{ORG_A}' AND search @@ websearch_to_tsquery('simple','{q}') "
                f"AND coalesce(meta->>'superseded','false')<>'true' ORDER BY 2 DESC LIMIT 20"],
                capture_output=True, text=True)
            lexical = [l.split("|")[0] for l in out.stdout.strip().splitlines() if l]
            lex_ms = (time.time() - t3) * 1000
            # C: existing RRF over both lists
            fused = [nid for nid, _ in rrf([lexical, semantic])]
            for cfg, ids, lat in (("A", lexical, lex_ms), ("B", semantic, embed_ms + sem_ms), ("C", fused, embed_ms + sem_ms + lex_ms)):
                expect = case["expect"]
                leak = [i for i in ids if i in {n["node_id"] for n in prefix if n["org"] == ORG_B}]
                results.append({"size": size, "case": case["case_id"], "lang": case["lang"], "type": case["type"],
                                "config": cfg, "hit5": hit_at(ids, expect) if expect else None,
                                "rr": rr(ids, expect) if expect else None, "p5": p_at(ids, expect) if expect else None,
                                "r5": recall_at(ids, expect), "ndcg5": ndcg_at(ids, expect),
                                "cand20": (1.0 if any(i in expect for i in ids[:20]) else 0.0) if expect else None,
                                "ret": len(ids), "latency_ms": round(lat, 2), "leak": len(leak)})
        print(f"size {size}: nodes={len(prefix)} visible_A={len(visible)} embed_time={embed_s:.1f}s", flush=True)
    json.dump({"results": results, "sizes": SIZES, "synthetic": True}, open("/tmp/scale-results.json", "w"))

    # ---- summary
    def agg(rows):
        def m(key):
            vals = [r[key] for r in rows if r[key] is not None]
            return round(sum(vals)/len(vals), 3) if vals else None
        return {"n": len(rows), "hit5": m("hit5"), "mrr": m("rr"), "p5": m("p5"), "r5": m("r5"),
                "ndcg5": m("ndcg5"), "cand20": m("cand20"), "lat_ms": m("latency_ms"),
                "leaks": sum(r["leak"] for r in rows)}
    print(f"\n{'size':>5} {'cfg':>3} {'n':>3} {'hit@5':>6} {'mrr':>6} {'p@5':>6} {'r@5':>6} {'ndcg':>6} {'cand@20':>8} {'ms':>7} {'leaks':>6}")
    for size in SIZES:
        for cfg in ("A", "B", "C"):
            rows = [r for r in results if r["size"] == size and r["config"] == cfg]
            if not rows: continue
            a = agg(rows)
            print(f"{size:>5} {cfg:>3} {a['n']:>3} {str(a['hit5']):>6} {str(a['mrr']):>6} {str(a['p5']):>6} {str(a['r5']):>6} {str(a['ndcg5']):>6} {str(a['cand20']):>8} {a['lat_ms']:>7} {a['leaks']:>6}")
    print("\n--- by language and size (regressions must not hide in an average) ---")
    for size in SIZES:
        for lang in ("en", "es", "fa"):
            cells = []
            for cfg in ("A", "B", "C"):
                rows = [r for r in results if r["size"] == size and r["lang"] == lang and r["config"] == cfg]
                vals = [r["hit5"] for r in rows if r["hit5"] is not None]
                cells.append(f"{cfg} {round(sum(vals)/len(vals),3) if vals else 'n/e'}")
            print(f"size {size:>5} {lang}: " + "  ".join(cells))
    print("\n--- Persian diagnosis (semantic ranks of expected evidence) ---")
    for size in SIZES:
        fa = [r for r in results if r["size"] == size and r["lang"] == "fa" and r["config"] == "B"]
        for r in fa:
            if r["rr"]:
                print(f"  size {size:>5} {r['case']:12} expected rank {round(1/r['rr']) if r['rr'] else '>20'}  hit5={r['hit5']}")
    print("\n--- by language (all sizes) ---")
    for lang in ("en", "fa", "es"):
        for cfg in ("A", "B", "C"):
            rows = [r for r in results if r["lang"] == lang and r["config"] == cfg]
            if rows:
                a = agg(rows)
                print(f"{lang} {cfg} n={a['n']:>3} hit@5 {a['hit5']} mrr {a['mrr']} p@5 {a['p5']}")
    print("\n--- by query type (all sizes) ---")
    for typ in sorted({r["type"] for r in results}):
        for cfg in ("A", "B", "C"):
            rows = [r for r in results if r["type"] == typ and r["config"] == cfg]
            if rows:
                a = agg(rows)
                print(f"{typ:16} {cfg} n={a['n']:>3} hit@5 {a['hit5']} mrr {a['mrr']} cand@20 {a['cand20']}")

if __name__ == "__main__":
    main()
