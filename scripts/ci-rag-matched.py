#!/usr/bin/env python3
"""Matched English/Spanish retrieval experiment: original vs structured-preamble representation.

Configurations, all on identical queries and evidence:
  A  lexical, original text
  B  semantic, original text
  C  hybrid = RRF(A, B)             (existing behaviour)
  D  semantic, structured preamble + original text
  E  hybrid = RRF(A, D)             (lexical stays on the real text; preamble is embedding-only)

The preamble is never authoritative evidence: it is a second embedding of the same node, and only the original
text is ever returned. No fusion weight or threshold is changed.
"""
import json, math, os, re, subprocess, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
V5 = os.path.join(ROOT, "tests/fixtures/rag/v5")
TENANT = "11111111-1111-1111-1111-111111111111"
ORG_A = "aaaaaaaa-0000-0000-0000-00000000000a"
STOP = {"the","a","an","of","for","from","and","or","to","in","on","with","de","la","el","los","las","por","para","con","y","o","del","al","un","una","en","que","is","are","was","were"}
CACHE = {}
CACHE_PATH = "/tmp/matched-vec-cache.json"
if os.path.exists(CACHE_PATH):
    CACHE = json.load(open(CACHE_PATH))

def embed(texts):
    missing = [t for t in texts if t not in CACHE]
    for i in range(0, len(missing), 32):
        batch = missing[i:i+32]
        req = urllib.request.Request("http://127.0.0.1:11434/api/embed",
            data=json.dumps({"model": "bge-m3:latest", "input": batch}).encode(),
            headers={"Content-Type": "application/json"})
        for t, v in zip(batch, json.load(urllib.request.urlopen(req, timeout=300))["embeddings"]):
            CACHE[t] = v
    if missing:
        json.dump(CACHE, open(CACHE_PATH, "w"))
    return [CACHE[t] for t in texts]

def cos(a, b):
    d = sum(x*y for x, y in zip(a, b))
    return d / (math.sqrt(sum(x*x for x in a))*math.sqrt(sum(x*x for x in b)) + 1e-12)

def rrf(lists, k=60):
    s = {}
    for lst in lists:
        for r, nid in enumerate(lst, 1):
            s[nid] = s.get(nid, 0.0) + 1.0/(k + r)
    return [nid for nid, _ in sorted(s.items(), key=lambda kv: (-kv[1], kv[0]))]

def hit5(ids, exp): return any(i in exp for i in ids[:5])
def rr(ids, exp):
    for r, i in enumerate(ids, 1):
        if i in exp: return 1.0/r
    return 0.0
def p5(ids, exp):
    top = ids[:5]
    return (sum(1 for i in top if i in exp)/5.0) if top else 0.0
def r5(ids, exp): return sum(1 for i in ids[:5] if i in exp)/len(exp)
def ndcg5(ids, exp):
    dcg = sum(1/math.log2(r+1) for r, i in enumerate(ids[:5], 1) if i in exp)
    ideal = sum(1/math.log2(r+1) for r in range(1, min(len(exp), 5)+1))
    return dcg/ideal if ideal else 0.0

def preamble_text(node):
    p = node.get("preamble") or {}
    lines = [f"{k.replace('_', ' ').capitalize()}: {v}" for k, v in p.items() if v]
    return "\n".join(lines) + "\nEvidence: " + node["text"]

def main():
    data = json.load(open(os.path.join(V5, "corpus.json")))
    psql = os.environ["SCALE_PSQL"].split()
    sql = []
    for si, (nodes, cases) in enumerate(zip(data["corpora"], data["cases"])):
        version = 900 + si
        sql.append(f"INSERT INTO rag.index_version (index_version,tenant_id,organisation_id,build_inputs_digest,state,created_by,eval_snapshot) OVERRIDING SYSTEM VALUE VALUES ({version},'{TENANT}',NULL,'v5-{si}','candidate','matched','{{}}'::jsonb) ON CONFLICT DO NOTHING;")
        for n in nodes:
            text = n["text"].replace("'", "''"); label = n["entity"].replace("'", "''")
            meta = json.dumps({"superseded": "false", "lang": n["lang"]}).replace("'", "''")
            sql.append(f"INSERT INTO rag.node (index_version,node_id,tenant_id,organisation_id,kind,source_table,source_id,label,text,trust,meta) VALUES ({version},'{n['node_id']}','{TENANT}','{ORG_A}','{n['kind']}','synthetic','{label}','{label}','{text}','untrusted','{meta}'::jsonb);")
    open("/tmp/matched-seed.sql", "w").write("\n".join(sql))
    subprocess.run(psql + ["-f", "/tmp/matched-seed.sql"], check=True, stdout=subprocess.DEVNULL)

    rows = []
    for si, (nodes, cases) in enumerate(zip(data["corpora"], data["cases"])):
        version = 900 + si
        t0 = time.time()
        orig = dict(zip([n["node_id"] for n in nodes], embed([n["text"] for n in nodes])))
        pre = dict(zip([n["node_id"] for n in nodes], embed([preamble_text(n) for n in nodes])))
        embed_s = time.time() - t0
        for c in cases:
            q = c["query"].replace("'", "''")
            qv = embed([c["query"]])[0]
            t = time.time()
            # Lexical PROXY, not the SQL tsquery path: token AND, then OR when the strict pass is thin —
            # the engine's rule. It is labelled a proxy because replicating tsquery in this harness proved
            # brittle (identifier tokens and quoting); the engine's own lexical arm is measured by patia-eval.
            def lex(text):
                toks = [t for t in re.findall(r"[a-z0-9][a-z0-9\-_.]*", text.lower()) if t not in STOP and len(t) > 2]
                if not toks:
                    return []
                def score(n):
                    body = (n["text"] + " " + n["entity"]).lower()
                    return sum(1 for t in toks if t in body) / len(toks)
                strict = [n for n in nodes if all(t in (n["text"] + " " + n["entity"]).lower() for t in toks)]
                pool = strict if len(strict) >= 2 else [n for n in nodes if score(n) > 0]
                pool.sort(key=lambda n: (-score(n), n["node_id"]))
                return [n["node_id"] for n in pool[:20]]
            t_lex = time.time()
            lexical = lex(c["query"])
            lex_ms = (time.time() - t_lex) * 1000
            t = time.time()
            sem_orig = [nid for _, nid in sorted(((cos(qv, v), nid) for nid, v in orig.items()), reverse=True)[:20]]
            sem_pre = [nid for _, nid in sorted(((cos(qv, v), nid) for nid, v in pre.items()), reverse=True)[:20]]
            sem_ms = (time.time()-t)*1000
            lists = {"A": lexical, "B": sem_orig, "C": rrf([lexical, sem_orig]), "D": sem_pre, "E": rrf([lexical, sem_pre])}
            for cfg, ids in lists.items():
                rows.append({"size": len(nodes), "case": c["case_id"], "dim": c["kind"],
                             "q_lang": c["q_lang"], "e_lang": c["e_lang"], "cfg": cfg,
                             "hit5": hit5(ids, c["expect"]), "rr": rr(ids, c["expect"]),
                             "p5": p5(ids, c["expect"]), "r5": r5(ids, c["expect"]),
                             "ndcg5": ndcg5(ids, c["expect"]),
                             "cand20": 1.0 if any(i in c["expect"] for i in ids[:20]) else 0.0,
                             "lat": lex_ms + sem_ms})
        print(f"size {len(nodes)}: embedded (2 representations) in {embed_s:.1f}s", flush=True)
    json.dump({"rows": rows}, open("/tmp/matched-results.json", "w"))

    def agg(rs, key):
        v = [r[key] for r in rs]
        return round(sum(v)/len(v), 3) if v else None
    print(f"\n{'size':>5} {'dim':>10} {'cfg':>4} {'cand@20':>8} {'hit@5':>7} {'mrr':>6} {'p@5':>6} {'r@5':>6} {'ndcg':>6} {'ms':>6}")
    for size in sorted({r["size"] for r in rows}):
        for dim in ("semantic", "cross", "identifier"):
            for cfg in ("A", "B", "C", "D", "E"):
                rs = [r for r in rows if r["size"] == size and r["dim"] == dim and r["cfg"] == cfg]
                if not rs: continue
                print(f"{size:>5} {dim:>10} {cfg:>4} {agg(rs,'cand20'):>8} {agg(rs,'hit5'):>7} {agg(rs,'rr'):>6} {agg(rs,'p5'):>6} {agg(rs,'r5'):>6} {agg(rs,'ndcg5'):>6} {agg(rs,'lat'):>6.0f}")
    print("\n--- by language pair (all sizes, cross cases) ---")
    for pair, (ql, el) in {"en->en": ("en", "en"), "es->es": ("es", "es"), "en->es": ("en", "es"), "es->en": ("es", "en")}.items():
        for cfg in ("A", "B", "C", "D", "E"):
            rs = [r for r in rows if r["q_lang"] == ql and r["e_lang"] == el and r["cfg"] == cfg]
            if rs: print(f"  {pair} {cfg}: hit@5 {agg(rs,'hit5')} mrr {agg(rs,'rr')} p@5 {agg(rs,'p5')}")

if __name__ == "__main__":
    main()
