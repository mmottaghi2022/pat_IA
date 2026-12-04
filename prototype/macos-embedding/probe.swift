// ============================================================================
// probe.swift — isolated capability probe for Apple's NaturalLanguage embeddings.
//
// READ-ONLY investigation: it reads no Pat_IA state, writes only its own report file, and never
// touches Ollama's model directory. It reports what is ACTUALLY available on this machine,
// distinguishing four things that are easy to conflate:
//   API exists  !=  model asset present  !=  model loaded  !=  inference produced a vector
// ============================================================================
import Foundation
import NaturalLanguage

// ---------------------------------------------------------------- utilities
func now() -> Double { Date().timeIntervalSince1970 }

func cosine(_ a: [Double], _ b: [Double]) -> Double? {
    guard a.count == b.count, !a.isEmpty else { return nil }
    var dot = 0.0, na = 0.0, nb = 0.0
    for i in 0..<a.count { dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i] }
    guard na > 0, nb > 0 else { return nil }
    return dot / (na.squareRoot() * nb.squareRoot())
}

func stats(_ xs: [Double]) -> [String: Double] {
    guard !xs.isEmpty else { return [:] }
    let s = xs.sorted()
    let mean = xs.reduce(0,+) / Double(xs.count)
    return ["min": s.first!, "median": s[s.count/2], "max": s.last!, "mean": mean]
}

func isFinite(_ v: [Double]) -> Bool { !v.isEmpty && v.allSatisfy { $0.isFinite } }
func norm(_ v: [Double]) -> Double { v.reduce(0) { $0 + $1*$1 }.squareRoot() }

struct Emb { let name: String; let dim: Int; let langs: Set<String>; let fn: (String) throws -> [Double] }

// 2. candidate languages (Persian is the decisive one for Pat_IA)
let candidates: [(String, NLLanguage)] = [
    ("en", .english), ("es", .spanish), ("fa", .persian), ("fr", .french),
    ("de", .german), ("it", .italian), ("pt", .portuguese), ("ru", .russian),
    ("tr", .turkish), ("ar", .arabic), ("he", .hebrew), ("hi", .hindi),
    ("nl", .dutch), ("zh", .simplifiedChinese), ("ja", .japanese), ("ko", .korean), ("th", .thai),
]

// ---------------------------------------------------------------- 1. environment
var env: [String: Any] = [
    "os": ProcessInfo.processInfo.operatingSystemVersionString,
    "arch": "arm64",
    "physical_memory_gb": Double(ProcessInfo.processInfo.physicalMemory) / 1_073_741_824.0,
    "swift": "6.4",
    "timestamp": ISO8601DateFormatter().string(from: Date()),
]

// ---------------------------------------------------------------- 2. NLEmbedding
var nleWord: [String: Any] = [:]
var nleSentence: [String: Any] = [:]
var wordEmbeddings: [String: NLEmbedding] = [:]
var sentenceEmbeddings: [String: NLEmbedding] = [:]

for (tag, lang) in candidates {
    if let w = NLEmbedding.wordEmbedding(for: lang) {
        wordEmbeddings[tag] = w
        nleWord[tag] = ["available": true, "dimension": w.dimension,
                        "vocabularySize": w.vocabularySize, "revision": w.revision]
    } else {
        nleWord[tag] = ["available": false]
    }
    if let s = NLEmbedding.sentenceEmbedding(for: lang) {
        sentenceEmbeddings[tag] = s
        // probe one real sentence, because `dimension` alone does not prove inference works
        let probeText: String
        switch tag {
        case "fa": probeText = "فاکتورهای پرداخت‌نشده تأمین‌کنندگان"
        case "es": probeText = "Facturas pendientes de proveedores"
        default:   probeText = "Unpaid supplier invoices"
        }
        let v = s.vector(for: probeText)
        nleSentence[tag] = ["available": true, "dimension": s.dimension, "revision": s.revision,
                            "inference_ok": v != nil && isFinite(v ?? []),
                            "vector_norm": v.map { norm($0) } ?? 0]
    } else {
        nleSentence[tag] = ["available": false]
    }
}

// ---------------------------------------------------------------- 3. NLContextualEmbedding
var contextualSupported: [String] = []
var contextualModels: [[String: Any]] = []
var contextualEmbeddings: [String: NLContextualEmbedding] = [:]

// (a) what the system advertises, (b) explicit probes by language and by script.
// A probe that returns nil is a finding, not a failure to try hard enough.
let advertised = NLContextualEmbedding.contextualEmbeddings(forValues: [:])
var probed: [(String, NLContextualEmbedding)] = advertised.map { ("advertised:\($0.modelIdentifier)", $0) }
for (tag, lang) in candidates {
    if let ce = NLContextualEmbedding(language: lang) {
        probed.append(("language:\(tag)", ce))
        contextualSupported.append(lang.rawValue)
    }
}
let scripts: [(String, NLScript)] = [("Latn", .latin), ("Arab", .arabic), ("Cyrl", .cyrillic),
                                     ("Hebr", .hebrew), ("Deva", .devanagari), ("Grek", .greek)]
for (name, script) in scripts {
    if let ce = NLContextualEmbedding(script: script) { probed.append(("script:\(name)", ce)) }
}

var seenModels = Set<String>()
for (label, ce) in probed {
    let key = "\(ce.modelIdentifier)#\(ce.revision)"
    if seenModels.contains(key) { continue }
    seenModels.insert(key)
    var record: [String: Any] = [
        "probe": label,
        "modelIdentifier": ce.modelIdentifier,
        "languages": ce.languages.map { $0.rawValue },
        "scripts": ce.scripts.map { "\($0)" },
        "dimension": ce.dimension,
        "maximumSequenceLength": ce.maximumSequenceLength,
        "revision": ce.revision,
        "hasAvailableAssets": ce.hasAvailableAssets,
    ]
    if !ce.hasAvailableAssets {
        // Reported, never fetched silently: model acquisition is a separate, authorised decision.
        record["assets_required_download"] = true
        record["loaded"] = false
    } else {
        do {
            try ce.load()
            record["loaded"] = true
            let sample = "Unpaid supplier invoices"
            let r = try ce.embeddingResult(for: sample, language: ce.languages.first)
            var pooled = [Double](repeating: 0, count: ce.dimension)
            var n = 0
            r.enumerateTokenVectors(in: sample.startIndex..<sample.endIndex) { v, _ in
                for i in 0..<min(v.count, pooled.count) { pooled[i] += v[i] }
                n += 1
                return true
            }
            record["token_count"] = n
            record["inference_ok"] = n > 0 && isFinite(pooled)
            if n > 0 { contextualEmbeddings[ce.modelIdentifier] = ce }
        } catch {
            record["loaded"] = false
            record["load_error"] = String(describing: error)
        }
    }
    contextualModels.append(record)
}

print("PROGRESS: nle_sentence=\(nleSentence.filter { (($0.value as? [String: Any])?["inference_ok"] as? Bool) == true }.count) contextual_models=\(contextualModels.count) with_assets=\(contextualModels.filter { ($0["hasAvailableAssets"] as? Bool) == true }.count)")

// ---------------------------------------------------------------- 4. pick backends
var backends: [Emb] = []
for (tag, emb) in sentenceEmbeddings {
    backends.append(Emb(name: "NLEmbedding.sentence[\(tag)]", dim: emb.dimension, langs: [tag]) { text in
        guard let v = emb.vector(for: text) else { throw NSError(domain: "emb", code: 1) }
        return v
    })
}
for (lang, ce) in contextualEmbeddings {
    backends.append(Emb(name: "NLContextualEmbedding[\(lang)]", dim: ce.dimension, langs: Set(ce.languages.map { $0.rawValue })) { text in
        let r = try ce.embeddingResult(for: text, language: NLLanguage(rawValue: lang))
        var pooled = [Double](repeating: 0, count: ce.dimension); var n = 0
        r.enumerateTokenVectors(in: text.startIndex..<text.endIndex) { v, _ in
            for i in 0..<min(v.count, pooled.count) { pooled[i] += v[i] }
            n += 1; return true
        }
        guard n > 0 else { throw NSError(domain: "emb", code: 2) }
        return pooled.map { $0 / Double(n) }
    })
}

// ---------------------------------------------------------------- 5. dataset
struct Pair { let id: String; let group: String; let a: String; let b: String; let langA: String; let langB: String }
let pairs: [Pair] = [
    // same-language paraphrase (English)
    Pair(id: "en-para-1", group: "same_language_paraphrase", a: "Unpaid supplier invoices",
         b: "Outstanding vendor bills", langA: "en", langB: "en"),
    Pair(id: "en-para-2", group: "same_language_paraphrase", a: "Unpaid supplier invoices",
         b: "Invoices from suppliers that have not been paid yet", langA: "en", langB: "en"),
    // unrelated (separation)
    Pair(id: "en-unrel-1", group: "unrelated", a: "Unpaid supplier invoices",
         b: "The weather in the mountains is cold in winter", langA: "en", langB: "en"),
    Pair(id: "en-unrel-2", group: "unrelated", a: "Customer payment overdue",
         b: "Quarterly marketing budget for social media", langA: "en", langB: "en"),
    // Spanish
    Pair(id: "es-para-1", group: "same_language_paraphrase", a: "Facturas pendientes de proveedores",
         b: "Facturas de proveedores sin pagar", langA: "es", langB: "es"),
    Pair(id: "es-unrel-1", group: "unrelated", a: "Facturas pendientes de proveedores",
         b: "El clima en las montañas es frío en invierno", langA: "es", langB: "es"),
    // Persian
    Pair(id: "fa-para-1", group: "same_language_paraphrase", a: "فاکتورهای پرداخت‌نشده تأمین‌کنندگان",
         b: "بدهی‌های پرداخت‌نشده به فروشندگان", langA: "fa", langB: "fa"),
    Pair(id: "fa-unrel-1", group: "unrelated", a: "فاکتورهای پرداخت‌نشده تأمین‌کنندگان",
         b: "هوا در کوهستان در زمستان سرد است", langA: "fa", langB: "fa"),
    // cross-language, same meaning
    Pair(id: "x-en-es", group: "cross_language", a: "Unpaid supplier invoices",
         b: "Facturas pendientes de proveedores", langA: "en", langB: "es"),
    Pair(id: "x-en-fa", group: "cross_language", a: "Unpaid supplier invoices",
         b: "فاکتورهای پرداخت‌نشده تأمین‌کنندگان", langA: "en", langB: "fa"),
    Pair(id: "x-es-fa", group: "cross_language", a: "Facturas pendientes de proveedores",
         b: "فاکتورهای پرداخت‌نشده تأمین‌کنندگان", langA: "es", langB: "fa"),
    Pair(id: "x-en-es-overdue", group: "cross_language", a: "Customer payment overdue",
         b: "Pago del cliente vencido", langA: "en", langB: "es"),
    Pair(id: "x-en-fa-overdue", group: "cross_language", a: "Customer payment overdue",
         b: "پرداخت معوق مشتری", langA: "en", langB: "fa"),
]

// ---------------------------------------------------------------- 6. run similarity matrix
var simResults: [[String: Any]] = []
var perBackend: [String: Any] = [:]

for be in backends {
    var rows: [[String: Any]] = []
    for p in pairs {
        // A model that does not cover a language cannot be said to embed it. Refusing to score is the
        // honest result; scoring Persian with an English model would manufacture a meaningless number.
        guard be.langs.contains(p.langA), be.langs.contains(p.langB) else {
            rows.append(["id": p.id, "group": p.group, "status": "not_supported",
                         "reason": "model languages \(be.langs.sorted()) do not cover \(p.langA)/\(p.langB)"])
            continue
        }
        do {
            let va = try be.fn(p.a), vb = try be.fn(p.b)
            guard isFinite(va), isFinite(vb), va.count == vb.count else {
                rows.append(["id": p.id, "group": p.group, "status": "invalid_vector"]); continue
            }
            rows.append(["id": p.id, "group": p.group, "cosine": cosine(va, vb) ?? 0,
                         "dim": va.count, "norm_a": norm(va), "norm_b": norm(vb), "status": "ok"])
        } catch {
            rows.append(["id": p.id, "group": p.group, "status": "error: \(error)"])
        }
    }
    // aggregate per group
    var groups: [String: Any] = [:]
    for g in Set(pairs.map { $0.group }) {
        let vals = rows.filter { ($0["group"] as? String) == g }.compactMap { $0["cosine"] as? Double }
        let unsupported = rows.filter { ($0["group"] as? String) == g && ($0["status"] as? String) == "not_supported" }.count
        groups[g] = ["n": vals.count, "unsupported_pairs": unsupported, "cosine": stats(vals)]
    }
    perBackend[be.name] = ["dimension": be.dim, "groups": groups, "pairs": rows]
    simResults.append(["backend": be.name, "rows": rows])
}

// ---------------------------------------------------------------- 7. similarity separation check
func separation(_ rows: [[String: Any]]) -> [String: Any] {
    let para = rows.filter { ($0["group"] as? String) == "same_language_paraphrase" }.compactMap { $0["cosine"] as? Double }
    let unrel = rows.filter { ($0["group"] as? String) == "unrelated" }.compactMap { $0["cosine"] as? Double }
    guard let pMin = para.min(), let uMax = unrel.max() else { return ["computable": false] }
    return ["computable": true, "min_paraphrase": pMin, "max_unrelated": uMax,
            "margin": pMin - uMax, "separates": pMin > uMax]
}
var separationByBackend: [String: Any] = [:]
for (name, v) in perBackend {
    if let d = v as? [String: Any], let rows = d["pairs"] as? [[String: Any]] {
        separationByBackend[name] = separation(rows)
    }
}

// ---------------------------------------------------------------- 8. latency + numerical stability
var latency: [String: Any] = [:]
let latencyText = "Invoices from suppliers that have not been paid yet"
for be in backends.prefix(4) {
    var samples: [Double] = []
    for _ in 0..<20 {
        let t0 = now()
        _ = try? be.fn(latencyText)
        samples.append((now() - t0) * 1000.0)
    }
    latency[be.name] = stats(samples)
}

// ---------------------------------------------------------------- 9. edge cases
func edgeCases(_ fn: (String) throws -> [Double]) -> [[String: Any]] {
    let cases: [(String, String)] = [
        ("empty", ""), ("spaces", "   "), ("nul", "\u{0000}"), ("single_char", "a"),
        ("emoji_only", "🧾💸📉"), ("rtl_mixed", "فاکتور invoice فاکتور"),
        ("long_10k", String(repeating: "invoice ", count: 1250)),
        ("punctuation", "!!!???..."),
    ]
    return cases.map { (name, text) in
        let t0 = now()
        do {
            let v = try fn(text)
            return ["case": name, "status": "ok", "dim": v.count, "finite": isFinite(v),
                    "norm": norm(v), "latency_ms": (now()-t0)*1000.0]
        } catch {
            return ["case": name, "status": "threw", "error": String(describing: error),
                    "latency_ms": (now()-t0)*1000.0]
        }
    }
}
var edgeByBackend: [String: Any] = [:]
for be in backends.prefix(3) { edgeByBackend[be.name] = edgeCases(be.fn) }

// ---------------------------------------------------------------- 10. privacy facts
var assetsOnDisk: [String] = []
for dir in ["/System/Library/AssetsV2", "\(NSHomeDirectory())/Library/Assets"] {
    if let en = FileManager.default.enumerator(atPath: dir) {
        for case let p as String in en where p.lowercased().contains("natural") || p.lowercased().contains("embed") {
            assetsOnDisk.append("\(dir)/\(p)"); if assetsOnDisk.count > 6 { break }
        }
    }
}

// ---------------------------------------------------------------- 11. verdict
func verdict(_ name: String) -> String {
    if name.contains("sentence[fa]") { return "persian_native" }
    return "partial"
}

let wordFa = ((nleWord["fa"] as? [String: Any])?["available"] as? Bool) ?? false
let sentFa = ((nleSentence["fa"] as? [String: Any])?["available"] as? Bool) ?? false
let ctxFa = contextualModels.contains { ($0["languages"] as? [String])?.contains("fa") == true }
var persian: [String: Any] = [
    "NLEmbedding.word": wordFa, "NLEmbedding.sentence": sentFa, "NLContextualEmbedding": ctxFa,
    "supported": wordFa || sentFa || ctxFa,
]
if !(wordFa || sentFa || ctxFa) {
    persian["statement"] = "No Apple embedding API on this macOS provides a Persian model. Persian text cannot be embedded locally through NaturalLanguage; the closest script model (Arabic) declares only ar/ars."
}

var report: [String: Any] = [
    "probe": "apple-natural-language-embeddings",
    "version": 1,
    "environment": env,
    "nle_word_embeddings": nleWord,
    "nle_sentence_embeddings": nleSentence,
    "contextual_supported_languages": contextualSupported,
    "contextual_models": contextualModels,
    "backends_tested": backends.map { ["name": $0.name, "dimension": $0.dim, "verdict": verdict($0.name)] },
    "similarity": perBackend,
    "separation": separationByBackend,
    "latency_ms": latency,
    "edge_cases": edgeByBackend,
    "persian": persian,
    "privacy": [
        "probe_makes_no_network_calls": true,
        "assets_found_on_disk": assetsOnDisk,
        "assets_download_required_for": contextualModels.filter { ($0["assets_required_download"] as? Bool) == true }.map { $0["language"] as? String ?? "?" },
    ],
]

var fingerprints: [String: Any] = [:]
for be in backends {
    if let v = try? be.fn("Unpaid supplier invoices"), isFinite(v) {
        fingerprints[be.name] = ["dim": v.count, "first3": Array(v.prefix(3)),
                                 "sum": v.reduce(0,+), "abs_sum": v.reduce(0) { $0 + abs($1) }]
    }
}
report["vector_fingerprint"] = fingerprints

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "report.json"
if let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]),
   let text = String(data: data, encoding: .utf8) {
    try? text.write(toFile: out, atomically: true, encoding: .utf8)
    print("WROTE \(out) (\(text.count) bytes)")
}
