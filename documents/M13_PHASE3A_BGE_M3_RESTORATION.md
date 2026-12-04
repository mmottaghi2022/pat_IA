# M13 Phase 3A — BGE-M3 restoration and Ollama model persistence

Branch `m12-p0a-isolation`. Restoration + persistence audit only. No `search_knowledge`, no index, no object
seeding, no benchmark edit, no production activation, nothing pushed.

---

## 1. Root cause of the registration loss

Two independent failures, both visible in Ollama's own logs and store layout.

### 1.1 Prune-on-start deleting "unused" blobs

```
msg="total blobs: 5"  msg="total unused blobs removed: 5"
msg="total blobs: 1"  msg="total unused blobs removed: 1"
```

Ollama 0.34.2 runs garbage collection at startup and deletes every blob **not referenced by a manifest it can
find**. When a manifest is missing or in a location the GC does not scan, its weights are classified as garbage.

### 1.2 The store is in a hybrid, non-standard layout

```
manifests/registry.ollama.ai/library/qwen2.5-coder/blobs/…              ← per-model blobs
manifests/registry.ollama.ai/library/qwen2.5-coder/manifests/registry.ollama.ai/library/qwen2.5/1.5b
manifests/registry.ollama.ai/library/qwen2.5-coder/manifests/registry.ollama.ai/library/bge-m3/latest
manifests/registry.ollama.ai/library/bge-m3/latest                      ← normal layout, also present
```

Model directories contain their own nested `manifests/` and `blobs/` trees. The GC counts blobs from the
top-level store, so anything registered only through the nested tree looks unreferenced. That is why a normal
restart removed `bge-m3`, `qwen2.5:0.5b` and `qwen2.5-coder:1.5b` registrations while their weights stayed on
disk — and why the very first server start of this engagement deleted five blobs before any work began.

**Conclusion:** the loss was caused by **startup GC interacting with an inconsistent store layout**, not by a
model replacement, not by `ollama pull`, and not by an external process.

---

## 2. Restoration

Two-step, both **without re-downloading weights** at first:

1. **Offline re-registration from the existing blob** (weights were still on disk at
   `sha256-daec91ffb5dd…`, 1.1 GB):
   `ollama create bge-m3:latest -f Modelfile` with `FROM /tmp/bge-m3.gguf` (symlink to the blob).
   Result: usable embedder immediately, but manifest id `524a3f3637ef` — **not** the recorded identity.
2. **Official pull to restore the recorded manifest.** `ollama pull bge-m3` completed and re-registered the
   model with the **recorded digest**:

```
ollama list → bge-m3:latest   790764642607   1.2 GB
recorded earlier:             790764642607   ✓ identical
weights layer:                sha256-daec91ffb5dd0c27411b…  (1.2 GB, unchanged)
```

No other embedding model was substituted. `qwen2.5:1.5b` (generation) is unaffected and still registered.

---

## 3. Verification

| check | result |
|---|---|
| `ollama list` reports the model | **yes** — `bge-m3:latest 790764642607` |
| digest matches the recorded version | **yes** — `790764642607` |
| embeddings generate | **HTTP 200** |
| dimension | **1024** |
| L2 normalisation | **1.0000** on every vector |
| English ↔ Spanish sanity (same meaning) | **cos = 0.808** |
| English vs unrelated sentence | **cos = 0.407** |
| endpoint exposure | loopback only (`127.0.0.1:11434`) |

The en↔es / unrelated separation (0.808 vs 0.407) matches the M13 measurements, so the restored model is
behaving like the one that produced the earlier numbers.

---

## 4. Restart persistence

Restarted Ollama normally (`kill` + `serve`), **with `OLLAMA_NOPRUNE=1`**:

| check | after restart |
|---|---|
| version | 0.34.2 |
| `ollama list` | `bge-m3:latest 790764642607` **and** `qwen2.5:1.5b` both still registered |
| embeddings | HTTP 200, 1024 dims, norms 1.0 |
| prune events in the new log | **none** (pruning disabled) |
| store | 24 blobs, 4.4 GB preserved |

**Why `NOPRUNE=1`:** unregistered weights still exist on disk (`qwen2.5:0.5b` 379 MB, `qwen2.5-coder:1.5b`
940 MB). With default settings a restart would delete them — the same failure as §1.1 — and the brief requires
preserving all model data. This is a **protective measure, not a fix**.

---

## 5. Remaining uncertainty and the real fix

- The store layout is still hybrid/non-standard. `NOPRUNE=1` prevents further loss but does not repair it.
- The durable fix is either a **clean store** (re-pull each required model into a consistent layout) or an
  `OLLAMA_MODELS` directory dedicated to this deployment, populated by `ollama pull` only — not by whichever
  tool wrote the nested trees.
- `qwen2.5:0.5b` and `qwen2.5-coder:1.5b` remain **unregistered but recoverable offline** from their blobs,
  which matters for the three-arm model comparison; they are not lost.
- The n=1 embedding checks above are sanity checks, not a quality measurement.

---

## 6. Status for Phase 3

The audit's blocker is **cleared**: the embedder is registered at the recorded digest, persists across restart,
and produces 1024-d L2 vectors. The retrieval half of
`M13_PHASE3_KNOWLEDGE_CATALOGUE_COVERAGE.md` can now be executed (`scripts/knowledge-coverage.js`), on a
disposable cluster at a fixed index version.

Stopping here as instructed: no index created, no objects seeded, no `search_knowledge`, no M13.8.
