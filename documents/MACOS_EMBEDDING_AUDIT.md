# macOS native embedding audit — can Apple's NaturalLanguage replace BGE-M3 for Pat_IA?

Investigation and isolated prototype only. No production code, schema, migration, RAG path, evaluation dataset or
threshold was changed. No model was downloaded.

Machine audited: **macOS 27.0 (build 26A428)**, Apple **M2**, 8 GB unified memory, Swift 6.4, arm64.
Prototype: `prototype/macos-embedding/` (`probe.swift`, `dataset.json`, `report.json`, `report_sandboxed.json`).

---

## 1. Headline finding

**Persian is not supported by any Apple embedding API on this OS.** Not word, not sentence, not contextual.
Pat_IA requires Persian. That alone disqualifies NaturalLanguage as the primary backend.

| API | Persian (`fa`) |
|---|---|
| `NLEmbedding.wordEmbedding(for: .persian)` | returns **nil** |
| `NLEmbedding.sentenceEmbedding(for: .persian)` | returns **nil** |
| `NLContextualEmbedding(language: .persian)` | returns **nil** — no model exists |
| `NLContextualEmbedding(script: .arabic)` | exists, but declares only `ar`, `ars` — **not fa** |

So "the API accepts a string" and "the model can represent the language" are two different things here, and only
the second one matters. Text in an unsupported language is *still* embedded when a language-specific model is
loaded (see §6), which produces a vector that looks valid and means nothing.

---

## 2. What is actually installed (measured, not assumed)

### 2.1 NLEmbedding word and sentence models

Only three languages are present on this machine. Everything else returns `nil`.

| language | word | word dim | vocabulary | sentence | sentence dim | inference verified |
|---|---|---:|---:|---|---:|---|
| en | yes | 300 | 57,171 | yes | **512** | yes |
| es | yes | 300 | 42,337 | yes | **640** | yes |
| it | yes | 200 | 49,620 | yes | **640** | yes |
| fa, fr, de, pt, ru, tr, ar, he, hi, nl, zh, ja, ko, th | **no** | — | — | **no** | — | — |

Two facts that matter for integration:

* **Dimensions differ per model** (512 for en, 640 for es/it; word dims 300/300/200). Vectors from different
  models are not comparable and cannot share a column, a cache or an index.
* Sentence models are **monolingual**: the English model cannot embed Spanish, so cross-lingual retrieval is
  impossible with them (measured: every cross-language pair is `not_supported`).

### 2.2 NLContextualEmbedding models

`NLContextualEmbedding.contextualEmbeddings(forValues: [:])` advertises **0 models**; models are found only by
explicit language/script probe. Six exist, all **512-dim, `maximumSequenceLength` 256, revision 1**:

| model | languages | scripts | assets present | loaded | inference |
|---|---|---|---|---|---|
| `5C45D94E-…` | cs, da, de, en, es, fi, fr, it, … (Latin) | Latn | **yes** | yes | yes |
| `12784592-…` | ja, ko, zh-Hans, zh-Hant | Hans/Hant/Jpan | **yes** | yes | yes |
| `FCDCF262-…` | bg, uk, ru, kk | Cyrl | **no** | no | — |
| `8D8CD1B6-…` | ar, ars | Arab | **no** | no | — |
| `FC4A7469-…` | hi, mr, bn, ur | Beng/Deva/Gujr | **no** | no | — |
| `54877656-…` | th | Thai | **no** | no | — |

Asset-gated models report `hasAvailableAssets = false` and `requestEmbeddingAssets` would start a download. **I did
not call it**: model acquisition is a separate, authorised decision, and downloading the Arabic model would still
not add Persian.

---

## 3. Quality: the property retrieval needs is separation, and it is weak

Cosine similarity alone says nothing. What matters is whether paraphrases score **above** unrelated sentences.

| backend | paraphrase mean | unrelated mean | min paraphrase | max unrelated | **margin** | separates? |
|---|---:|---:|---:|---:|---:|---|
| `NLContextualEmbedding` [Latin, en/es] | 0.929 | 0.793 | 0.901 | 0.819 | **+0.082** | yes (barely) |
| `NLEmbedding.sentence[en]` | 0.453 | 0.291 | 0.408 | 0.557 | **−0.149** | **no** |
| `NLEmbedding.sentence[es]` | 0.857 | 0.275 | 0.857 | 0.275 | **+0.582** | yes |
| `NLEmbedding.sentence[it]` | — | — | — | — | — | no English/Persian coverage |

Per pair (Latin contextual model): `en-para-1` 0.901, `en-para-2` 0.913, `en-unrel-1` 0.762, `en-unrel-2` 0.819,
`es-para-1` 0.972, `es-unrel-1` 0.797, `en↔es` 0.787 and 0.807.

Interpretation: Apple's sentence embeddings for English **do not separate** paraphrase from unrelated content on
this set (an unrelated sentence scored 0.557 while a paraphrase scored 0.408). The contextual Latin model does
separate, but with a margin of 0.08 — thin for a retrieval gate, and it needs mean-pooling over ≤256 tokens that
I implemented myself, which is not Apple's own sentence representation.

`NLEmbedding.sentence[en]` also produced a **negative** margin with cosine compressed into a narrow band — exactly
the failure mode that makes a fixed similarity threshold meaningless. Pat_IA's sufficiency layer uses presence and
coverage, not similarity cutoffs, so this would not silently corrupt it — but it would make vector recall poor.

Cross-language (en↔es) works with the contextual Latin model (0.787, 0.807), because one model covers both. No
cross-language capability exists **to Persian** from any model.

---

## 4. Latency, dimensions, memory

| backend | dim | median latency (10-token sentence) | max |
|---|---:|---:|---:|
| `NLEmbedding.sentence[en]` | 512 | **3.44 ms** | 3.83 ms |
| `NLEmbedding.sentence[es]` | 640 | 3.22 ms | 3.43 ms |
| `NLEmbedding.sentence[it]` | 640 | 4.07 ms | 4.39 ms |
| `NLContextualEmbedding` [Latin] | 512 | **10.34 ms** | 10.85 ms |

Fast, and the models are owned by the OS (no separate model process, no weight file to ship). `NLContextualEmbedding`
loads in-process and exposes a token-level result, so a sentence vector is a pooling decision the caller makes.

Memory: not separately measurable here beyond process RSS; no GPU/VRAM report is exposed for these models, unlike
Ollama's `/api/ps`. **Unverified**: resident set attributable to the models.

---

## 5. Privacy — measured, not asserted

Two separate questions, kept separate:

**Storage.** Models ship in the OS asset store, some as downloadable assets (`/System/Library/AssetsV2/...` —
`com.apple.MobileAsset.UAF.AppleEmbeddingModel.plist` is present). Presence is verifiable per model via
`hasAvailableAssets`.

**Inference.** The probe itself makes no network calls. To prove the *framework* does not either, the same binary
was run twice and the vector fingerprints compared:

```
run A (normal)                          report.json
run B (sandbox-exec '(allow default)(deny network*)')   report_sandboxed.json
result: all 5 backends produced byte-identical vectors (dim, first3, sum)
```

Identical numbers with the network denied is evidence that inference is local.

An earlier attempt to measure this with `lsof` was **wrong and I record it as such**: it reported 59 established
sockets, but a do-nothing control binary reported 57 — the sockets were inherited file descriptors from the
calling shell, not network calls by NaturalLanguage. The sandbox test replaced the bad measurement.

What remains unverified: whether *asset acquisition* (`requestAssets`) contacts Apple, since I did not call it.

---

## 6. Edge cases and failure behaviour

| input | `NLEmbedding.sentence` | `NLContextualEmbedding` |
|---|---|---|
| `""`, `"   "`, `"\0"` | **throws** (explicit) | throws |
| emoji only, punctuation only | returns a vector | returns a vector |
| 10,000 characters | returns a vector (512/640-d) | truncated to 256 tokens |
| mixed RTL + Latin (`فاکتور invoice فاکتور`) | **returns a vector** — no language check | returns a vector |

Two hazards for Pat_IA:

1. **No language validation on input.** Text in an unsupported language is silently embedded by whatever model is
   loaded. A Persian query against an English sentence model returns a finite, plausible-looking vector. Any
   integration must reject unsupported languages *before* embedding, or the failure is invisible.
2. **Scale differs per model** (English sentence vectors have norm ≈ 8–13; Spanish/Italian ≈ 0.04–0.06). Cosine
   normalises this away, but any code that uses raw dot products or Euclidean distance would be silently wrong, and
   the dimensions differ anyway (512 vs 640).

---

## 7. BGE-M3 comparison — measured (was NOT_EVALUABLE, now authorised and run)

Installed locally after explicit authorisation (`ollama pull bge-m3`, 1.2 GB) and measured on the **same**
`dataset.json`, with the same metrics and the same cosine definition. Report: `prototype/macos-embedding/bge_m3_report.json`.

| metric | Apple best (`NLContextualEmbedding` Latin) | **BGE-M3** |
|---|---|---|
| dimension | 512 (mean-pooled, caller-implemented) | **1024**, L2-normalised (‖v‖ = 1.000000 ± 5e-7) |
| Persian representable | **no** | **yes** |
| Persian paraphrase vs unrelated | not supported | **0.763 vs 0.246** (margin +0.517) |
| English paraphrase vs unrelated | 0.929 vs 0.793 (margin +0.082) | 0.745 vs 0.384 (margin +0.361) |
| Spanish paraphrase vs unrelated | 0.972 vs 0.797 (margin +0.175) | 0.897 vs 0.285 (margin +0.612) |
| separation margin (all pairs) | +0.082 | **+0.168** |
| cross-lingual en↔es | 0.787 / 0.807 | 0.801 / 0.786 |
| cross-lingual **en↔fa** | not supported | **0.764 / 0.819** |
| fa sentence vs unrelated fa sentence | not supported | 0.246 |
| cross-lingual probe: fa vs en same meaning / unrelated | not supported | **0.764 / 0.280** |
| latency, single call (median) | 10.34 ms (contextual) / 3.44 ms (sentence) | 14.73 ms |
| deployment | OS-provided, in-process | separate local model, localhost HTTP |
| model identity exposed | `modelIdentifier` + `revision` | tag + digest |

What this establishes, with numbers rather than assertion:

* BGE-M3 **separates meaning in all three languages**, including Persian, where Apple has no model at all.
  This is the capability Pat_IA actually needs.
* Apple's Latin contextual model is not disgraced on English/Spanish — its margin is real but five times
  smaller (+0.082 vs +0.361), and it cannot reach Persian, which decides the choice.
* Apple's `NLEmbedding.sentence[en]` remains the weakest option (negative margin, measured earlier).
* Apple is faster (3–10 ms vs ~15 ms) and needs no model download, which is why it stays useful as a
  development/control backend for English — not as the production embedder.

Not claimed: BGE-M3 retrieval **quality inside Pat_IA's eval harness**. That requires wiring the embedder into
the index and running `ci-eval`; the previous stage's held-out baseline was measured with `NoEmbedder`, so no
lift can be attributed yet.

## 8. Rust integration architecture — recommendation

**Recommended: a subprocess boundary with a strict JSON protocol**, not Swift/C interop, not a local HTTP service.

Why:

* Swift↔Rust FFI requires a C ABI shim, memory ownership rules across runtimes, and a Swift runtime link into the
  Rust binary — a large surface for a capability that may not be adopted.
* A local HTTP service adds a port, a supervisor, lifecycle and failure modes (the stage's constraints forbid
  introducing another inference server).
* A subprocess (`swift-embed --model nl.contextual.latn --stdin-json`) keeps the Rust retrieval engine authoritative,
  fails explicitly, and can be killed cleanly. It matches what the indexer already does with `node -e`.

Contract requirements for any future implementation:

1. Typed result: `{ model_identifier, revision, dimension, languages, vector }` — the caller must never have to
   guess which vector space it received.
2. Refuse unsupported languages explicitly (`fa` → error, never a vector).
3. Store `model_identifier + revision + dimension` in the index metadata and **refuse to mix** vectors from a
   different tuple in the same index version.
4. Fail closed: no embedding → `NoEmbedder` behaviour, never a silent fallback to a different backend.
5. Capability probe at startup; a missing asset is a startup failure for that backend, not a per-query error.
6. Keep `NoEmbedder` as the default until a held-out evaluation shows a lift.

Sketch (not implemented):

```
Embedder trait (existing)
  └── AppleNlEmbedder  (feature = "apple-nl")
        spawns prototype binary, one request per line, validates tuple before returning
```

---

## 9. Final decision

**Not suitable as Pat_IA's primary embedding backend.**

| option | verdict |
|---|---|
| Suitable as primary backend | **no** — Persian unsupported; weak separation for English sentence embeddings; no cross-lingual reach beyond Latin |
| Suitable for selected languages only | **yes, in principle** — English and Spanish, with `NLContextualEmbedding` (Latin) as the better separator, revision-pinned |
| Suitable as a development backend | **yes** — zero install, 3–10 ms, in-process, useful for English/Spanish experiments and as a control |
| Suitable replacement for BGE-M3 | **no** |

**BGE-M3 is the selected embedding model** and is now installed locally (`bge-m3:latest`, 1.2 GB, 1024-d) and
implemented behind the existing `Embedder` trait as `OllamaEmbedder` (see §11). The three local capabilities stay
distinct: embeddings (**BGE-M3**), language generation (`qwen2.5:0.5b`), coding assistance
(`qwen2.5-coder:1.5b`). Apple's framework does not provide the first, and is retained only as an
English/Spanish development backend.

What would change this verdict: evidence that a Persian-capable Apple model exists on a target OS (none does here —
the Arabic-script model declares `ar`/`ars` only), or that Pat_IA drops Persian from its document set.

---

## 10. Capability classification

| capability | status |
|---|---|
| API enumeration on this OS | **implemented and measured** |
| Model/asset availability detection (`hasAvailableAssets`) | **implemented and measured** |
| Vector generation, dims, latency, edge cases | **implemented and measured** |
| Local-inference proof (network-denied, identical vectors) | **implemented and measured** |
| Persian support | **measured: absent** |
| Asset download (`requestAssets`) | **not done** (requires authorisation) |
| BGE-M3 comparison | **NOT_EVALUABLE** |
| Rust integration (Apple) | **proposed, not implemented** |
| BGE-M3 installed and measured | **done** (authorised) |
| `OllamaEmbedder` behind the existing `Embedder` trait | **implemented and tested** |
| BGE-M3 wired into the index / eval harness | **not done** — no lift measured yet |
| Production readiness | **no** — investigation only |

---

## 11. Local BGE-M3 embedder (implemented)

`crates/patia-retrieval/src/embed.rs` gained `OllamaEmbedder`, behind the existing `Embedder` trait. Nothing in
the retrieval path changed; `NoEmbedder` remains the default.

Design decisions, and why they are enforced in code rather than documented:

| requirement | how |
|---|---|
| text must not leave the machine | construction **refuses** any non-loopback URL (`http://example.com`, `10.0.0.5`, `https://`), so a misconfiguration cannot silently ship documents to a remote endpoint |
| no silent model switching | there is no fallback: provider failure returns `Failed`, never a lexical swap |
| no mixed vector spaces | `dims` is declared and every returned vector is length-checked; a mismatch is an error naming the model |
| typed identity | `model_id()` (= the Ollama tag) is recorded with the packet, as `NoEmbedder`'s `"none"` already was |
| no new dependency | a hand-written HTTP/1.1 POST over a loopback `TcpStream`, with Content-Length **and** chunked responses handled — no client library, no proxy, no TLS |

Tests (`crates/patia-retrieval/tests/embedder.rs`, 10): non-local refusal (3 URLs), undeclared dimension, loopback
acceptance, real-socket embed, wrong-dimension refusal, non-200 handling, chunked decoding, unreachable provider,
empty input, and an **opt-in live test** (`PAT_TEST_OLLAMA=1`) that embeds Persian and asserts
`fa↔en same meaning > 0.7`, `fa vs unrelated < 0.5`, and a separation gap of at least 0.3.

Measured live: `fa↔en` 0.764, `fa vs unrelated` 0.280 — passing.

Not done, deliberately: wiring the embedder into the index, changing the eval harness default, or claiming a
retrieval lift. Those change measured baselines and need their own stage.
