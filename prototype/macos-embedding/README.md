# macOS embedding capability probe (isolated)

Investigation only. Nothing here is imported by Pat_IA, and no production code, schema, retrieval path or
evaluation dataset is touched.

## What it does

`probe.swift` asks Apple's NaturalLanguage framework, on the machine it runs on:

1. which embedding APIs exist (`NLEmbedding` word/sentence, `NLContextualEmbedding`);
2. which languages the framework will actually produce a vector for;
3. which models are present and which would require an asset download;
4. vector dimensions, sequence limits, revisions, model identifiers;
5. cosine similarity for same-language paraphrase, cross-language equivalence and unrelated sentences;
6. separation margin (min paraphrase vs max unrelated) — the property retrieval actually needs;
7. latency, numerical validity, and edge-case behaviour (empty, whitespace, NUL, emoji, 10k chars);
8. whether inference works with the network denied.

It **never downloads assets** (`requestAssets` is reported, not called) and never writes outside this directory.

## Run

```sh
swiftc -O probe.swift -o probe -framework NaturalLanguage
./probe report.json                       # normal
sandbox-exec -p '(version 1)(allow default)(deny network*)' ./probe report_sandboxed.json
```

Compare `vector_fingerprint` in the two reports: identical numbers under a network-denied sandbox is the
evidence that inference is local (a claim about "local" that is not measured is not a claim).

## Results

`report.json` and `report_sandboxed.json` are the machine-readable output on the audited machine
(macOS 27.0, build 26A428, Apple M2, 8 GB). `dataset.json` is the input set. `bge_m3_report.json` is the same
dataset measured with **BGE-M3** (installed after authorisation), which is the comparison that decided the
matter. The written analysis is `documents/MACOS_EMBEDDING_AUDIT.md` in the repository root.

## Status

- Capability probe: **implemented and run**
- Persian: **not supported** by any NaturalLanguage embedding API on this OS (measured)
- BGE-M3 comparison: **measured** (`bge_m3_report.json`); Persian supported, margin +0.517
- Production integration: **not implemented** (deliberate; recommendation only)
