//! Embedding provider: an interface, a refusal, and a test double.
//!
//! The platform rule is that document content does not leave the machine. An "OpenAI-compatible" client
//! is not evidence of local inference — it is an HTTP call to whatever base URL it is given — so the
//! provider is behind a trait and the *caller* decides which implementation it supplies. A deployment
//! that wants vectors supplies a local model; one that does not gets lexical retrieval and a packet that
//! says so.
//!
//! `NoEmbedder` is the default: vector retrieval is reported *unavailable*, never silently empty, so an
//! abstention caused by missing infrastructure cannot be mistaken for "the corpus has nothing".

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EmbedError {
    /// No provider is configured for this deployment.
    Unavailable,
    /// The provider is configured but failed. Distinct from `Unavailable`: one is a decision, the other is
    /// an incident.
    Failed(String),
}

impl std::fmt::Display for EmbedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EmbedError::Unavailable => write!(f, "no embedding provider is configured"),
            EmbedError::Failed(m) => write!(f, "the embedding provider failed: {m}"),
        }
    }
}

pub trait Embedder: Send + Sync {
    /// The model identity, recorded with every packet and with the index version's vectors.
    fn model_id(&self) -> &str;
    fn dims(&self) -> usize;
    fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError>;
}

/// The default: no vectors. Honest about it.
pub struct NoEmbedder;

impl Embedder for NoEmbedder {
    fn model_id(&self) -> &str {
        "none"
    }
    fn dims(&self) -> usize {
        0
    }
    fn embed(&self, _texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        Err(EmbedError::Unavailable)
    }
}

/// A deterministic bag-of-words embedder for **tests only**.
///
/// It is not a language model and makes no claim to semantic understanding; it exists so the vector
/// retrieval path, its fusion and its isolation can be exercised without shipping a model or calling a
/// network. Because it is deterministic, the "reproducible packet" test is meaningful.
pub struct HashEmbedder {
    dims: usize,
}

impl HashEmbedder {
    pub fn new(dims: usize) -> Self {
        HashEmbedder { dims }
    }
}

impl Embedder for HashEmbedder {
    fn model_id(&self) -> &str {
        "test-hash-embedder"
    }
    fn dims(&self) -> usize {
        self.dims
    }
    fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        let mut out = Vec::with_capacity(texts.len());
        for text in texts {
            let mut vector = vec![0f32; self.dims];
            for word in text.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.len() > 2) {
                // FNV-1a, folded into the dimensions. Deterministic across runs and platforms.
                let mut hash: u64 = 0xcbf29ce484222325;
                for byte in word.as_bytes() {
                    hash ^= u64::from(*byte);
                    hash = hash.wrapping_mul(0x100000001b3);
                }
                let slot = (hash % self.dims as u64) as usize;
                let sign = if hash & 1 == 0 { 1.0 } else { -1.0 };
                vector[slot] += sign;
            }
            let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
            if norm > 0.0 {
                for value in &mut vector {
                    *value /= norm;
                }
            }
            out.push(vector);
        }
        Ok(out)
    }
}

/// Cosine similarity of two unit-ish vectors, in [-1, 1]. Zero if either is empty.
pub fn cosine(a: &[f32], b: &[f32]) -> f64 {
    if a.is_empty() || b.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0f32;
    let mut na = 0f32;
    let mut nb = 0f32;
    for (x, y) in a.iter().zip(b.iter()) {
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na == 0.0 || nb == 0.0 {
        return 0.0;
    }
    f64::from(dot) / (f64::from(na).sqrt() * f64::from(nb).sqrt())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_embedder_refuses_and_names_itself() {
        let embedder = NoEmbedder;
        assert_eq!(embedder.embed(&["anything"]), Err(EmbedError::Unavailable));
        assert_eq!(embedder.model_id(), "none");
    }

    #[test]
    fn the_test_embedder_is_deterministic_and_normalised() {
        let embedder = HashEmbedder::new(32);
        let a = embedder.embed(&["steel sheet invoice"]).unwrap();
        let b = embedder.embed(&["steel sheet invoice"]).unwrap();
        assert_eq!(a, b, "same text, same vector");
        let norm: f32 = a[0].iter().map(|v| v * v).sum();
        assert!((norm - 1.0).abs() < 1e-5, "unit vector");
        // Different text produces a different vector — otherwise the path would be untested.
        let c = embedder.embed(&["forklift lease"]).unwrap();
        assert_ne!(a[0], c[0]);
    }

    #[test]
    fn cosine_is_bounded_and_symmetric() {
        let embedder = HashEmbedder::new(16);
        let v = embedder.embed(&["steel", "steel sheet", "forklift"]).unwrap();
        assert!((cosine(&v[0], &v[0]) - 1.0).abs() < 1e-6);
        assert!((cosine(&v[0], &v[1]) - cosine(&v[1], &v[0])).abs() < 1e-9);
        assert!(cosine(&v[0], &v[2]).abs() <= 1.0);
        assert_eq!(cosine(&[], &v[0]), 0.0);
        assert_eq!(cosine(&v[0], &[1.0, 2.0]), 0.0, "dimension mismatch is not a similarity");
    }
}

// ============================================================================
// A local provider: Ollama's /api/embed.
//
// Why this shape: the platform rule is that document text never leaves the machine, so the endpoint is
// validated as loopback at construction and a non-local URL is a hard error rather than a warning. The
// dimension is declared up front and every returned vector is checked against it, because two different
// vector spaces silently mixed in one index is a data corruption that looks like a ranking problem.
//
// There is no fallback. If the provider is down the caller gets `Failed`, never a silent lexical swap —
// the same rule that governs the ledger cores applies here: a lost answer is worse than a visible error.
// ============================================================================

/// An embedder backed by a **local** Ollama server.
pub struct OllamaEmbedder {
    addr: String,
    host_header: String,
    model: String,
    dims: usize,
}

impl OllamaEmbedder {
    /// `base_url` must be loopback. `dims` is the provider's declared dimension and is enforced on every
    /// response; pass the value the model actually produces (BGE-M3: 1024).
    pub fn new(base_url: &str, model: &str, dims: usize) -> Result<Self, EmbedError> {
        let stripped = base_url.trim().trim_end_matches('/');
        let stripped = stripped.strip_prefix("http://").ok_or_else(|| {
            EmbedError::Failed(format!("embedding endpoint must be http:// on loopback, got {base_url}"))
        })?;
        let host = stripped.split('/').next().unwrap_or(stripped);
        let host_only = host.split(':').next().unwrap_or(host);
        let is_local = matches!(host_only, "127.0.0.1" | "localhost" | "::1" | "[::1]");
        if !is_local {
            return Err(EmbedError::Failed(format!(
                "refusing non-local embedding endpoint {base_url}: document text must not leave the machine"
            )));
        }
        if dims == 0 {
            return Err(EmbedError::Failed("the embedding dimension must be declared".into()));
        }
        let addr = if host.contains(':') { host.to_string() } else { format!("{host}:80") };
        Ok(OllamaEmbedder { addr, host_header: host.to_string(), model: model.to_string(), dims })
    }
}

impl Embedder for OllamaEmbedder {
    fn model_id(&self) -> &str {
        &self.model
    }
    fn dims(&self) -> usize {
        self.dims
    }
    fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let body = serde_json::json!({ "model": self.model, "input": texts }).to_string();
        let raw = http_post(&self.addr, "/api/embed", &self.host_header, &body)?;
        let parsed: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|e| EmbedError::Failed(format!("unparseable provider response: {e}")))?;
        let rows = parsed
            .get("embeddings")
            .and_then(|v| v.as_array())
            .ok_or_else(|| EmbedError::Failed(format!("provider response has no embeddings: {}", truncate(&raw, 200))))?;
        if rows.len() != texts.len() {
            return Err(EmbedError::Failed(format!(
                "provider returned {} vectors for {} inputs",
                rows.len(),
                texts.len()
            )));
        }
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let values = row
                .as_array()
                .ok_or_else(|| EmbedError::Failed("a vector in the response is not an array".into()))?;
            if values.len() != self.dims {
                // The whole point of declaring dims: refuse to mix vector spaces.
                return Err(EmbedError::Failed(format!(
                    "provider returned {} dimensions, this embedder declares {} for model {} — refusing to mix vector spaces",
                    values.len(),
                    self.dims,
                    self.model
                )));
            }
            let mut v = Vec::with_capacity(self.dims);
            for x in values {
                let f = x.as_f64().ok_or_else(|| EmbedError::Failed("a vector component is not a number".into()))?;
                if !f.is_finite() {
                    return Err(EmbedError::Failed("a vector component is not finite".into()));
                }
                v.push(f as f32);
            }
            out.push(v);
        }
        Ok(out)
    }
}

fn truncate(s: &str, n: usize) -> String {
    let t: String = s.chars().take(n).collect();
    if s.chars().count() > n { format!("{t}…") } else { t }
}

/// Minimal HTTP/1.1 POST over a loopback socket: no client dependency, no proxy, no TLS — which is exactly
/// the constraint (a loopback call cannot be silently redirected by a proxy setting).
fn http_post(addr: &str, path: &str, host_header: &str, body: &str) -> Result<String, EmbedError> {
    use std::io::{Read, Write};
    use std::net::{TcpStream, ToSocketAddrs};
    use std::time::Duration;

    let target = addr
        .to_socket_addrs()
        .map_err(|e| EmbedError::Failed(format!("cannot resolve {addr}: {e}")))?
        .next()
        .ok_or_else(|| EmbedError::Failed(format!("{addr} resolved to nothing")))?;
    let mut stream = TcpStream::connect_timeout(&target, Duration::from_secs(5))
        .map_err(|e| EmbedError::Failed(format!("cannot reach the embedding provider at {addr}: {e}")))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(120)))
        .map_err(|e| EmbedError::Failed(format!("socket timeout cannot be set: {e}")))?;
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| EmbedError::Failed(format!("cannot send the embedding request: {e}")))?;
    let mut buf = Vec::new();
    stream
        .read_to_end(&mut buf)
        .map_err(|e| EmbedError::Failed(format!("cannot read the embedding response: {e}")))?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, rest) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| EmbedError::Failed("malformed HTTP response from the embedding provider".into()))?;
    let status = head.lines().next().unwrap_or_default().to_string();
    if !status.contains(" 200") {
        return Err(EmbedError::Failed(format!("provider returned {status}: {}", truncate(rest, 200))));
    }
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        decode_chunked(rest)
    } else {
        Ok(rest.to_string())
    }
}

fn decode_chunked(body: &str) -> Result<String, EmbedError> {
    let mut out = String::new();
    let mut rest = body;
    loop {
        let (size_line, tail) = rest
            .split_once("\r\n")
            .ok_or_else(|| EmbedError::Failed("truncated chunked response".into()))?;
        let size = usize::from_str_radix(size_line.trim().split(';').next().unwrap_or(""), 16)
            .map_err(|_| EmbedError::Failed("invalid chunk size".into()))?;
        if size == 0 {
            return Ok(out);
        }
        if tail.len() < size {
            return Err(EmbedError::Failed("truncated chunk payload".into()));
        }
        out.push_str(&tail[..size]);
        rest = tail[size..].strip_prefix("\r\n").unwrap_or(&tail[size..]);
    }
}

// ============================================================================
// Model identity and vector validation.
//
// A vector without its producing model is not evidence: 1024 numbers from bge-m3 and 1024 numbers from
// something else are both "valid" and incomparable. The identity travels with the vectors, is written to
// `rag.embedding_model`, and is enforced per index version by a database trigger as well as here.
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelIdentity {
    pub provider: String,
    /// The stable model id written to the index (e.g. `bge-m3:latest`).
    pub model_id: String,
    /// The resolved content digest where the provider exposes one. `latest` is a *tag*, not an identity.
    pub revision: String,
    pub dims: usize,
    /// `l2` when the provider returns unit vectors; `none` otherwise.
    pub normalization: String,
}

impl ModelIdentity {
    /// Typed as JSON, not a String: `jsonb` parameters must be bound as `serde_json::Value`, and a String
    /// here fails at runtime with "cannot convert between String and jsonb" — which is how this was found.
    pub fn preprocessing_value(&self) -> serde_json::Value {
        serde_json::json!({
            "normalization": self.normalization,
            "truncation": "provider-default",
            "prefixes": "none"
        })
    }

    pub fn preprocessing_json(&self) -> String {
        format!(
            r#"{{"normalization":"{}","truncation":"provider-default","prefixes":"none"}}"#,
            self.normalization
        )
    }

    /// Validate a batch before it can be persisted. Rejects what would otherwise become silent corruption:
    /// wrong dimension, non-finite values, a zero vector, or a vector that claims L2 normalisation and is not.
    pub fn validate(&self, vectors: &[Vec<f32>]) -> Result<(), EmbedError> {
        if self.dims == 0 {
            return Err(EmbedError::Failed("model identity declares no dimension".into()));
        }
        for (i, v) in vectors.iter().enumerate() {
            if v.len() != self.dims {
                return Err(EmbedError::Failed(format!(
                    "vector {i} has {} dimensions, model {} declares {}",
                    v.len(),
                    self.model_id,
                    self.dims
                )));
            }
            let mut norm_sq = 0f64;
            for x in v {
                if !x.is_finite() {
                    return Err(EmbedError::Failed(format!("vector {i} contains a non-finite component")));
                }
                norm_sq += f64::from(*x) * f64::from(*x);
            }
            let norm = norm_sq.sqrt();
            if norm == 0.0 {
                return Err(EmbedError::Failed(format!("vector {i} is all zeros")));
            }
            if self.normalization == "l2" && (norm - 1.0).abs() > 1e-3 {
                return Err(EmbedError::Failed(format!(
                    "vector {i} is not L2-normalised (norm {norm:.6}) but model {} declares l2",
                    self.model_id
                )));
            }
        }
        Ok(())
    }
}

impl OllamaEmbedder {
    /// Resolve the model's content digest from `/api/tags`. `latest` is a mutable tag, so the digest is what
    /// identifies the vectors; a missing model is an explicit failure, never a silently different model.
    pub fn resolve_identity(&self) -> Result<ModelIdentity, EmbedError> {
        let raw = http_get(&self.addr, "/api/tags", &self.host_header)?;
        let parsed: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|e| EmbedError::Failed(format!("unparseable /api/tags response: {e}")))?;
        let models = parsed
            .get("models")
            .and_then(|m| m.as_array())
            .ok_or_else(|| EmbedError::Failed("/api/tags has no models array".into()))?;
        let wanted = &self.model;
        let without_tag = wanted.split(':').next().unwrap_or(wanted);
        let found = models.iter().find(|m| {
            m.get("name").and_then(|n| n.as_str()).map(|n| n == wanted).unwrap_or(false)
                || m.get("model").and_then(|n| n.as_str()).map(|n| n == wanted).unwrap_or(false)
                || m.get("name").and_then(|n| n.as_str()).map(|n| n.split(':').next() == Some(without_tag)).unwrap_or(false)
        });
        let entry = found.ok_or_else(|| {
            EmbedError::Failed(format!(
                "model {} is not present in the local provider; refusing to substitute another model",
                wanted
            ))
        })?;
        let digest = entry
            .get("digest")
            .and_then(|d| d.as_str())
            .ok_or_else(|| EmbedError::Failed(format!("provider reports no digest for {}", wanted)))?;
        Ok(ModelIdentity {
            provider: "ollama".to_string(),
            model_id: wanted.clone(),
            revision: digest.to_string(),
            dims: self.dims,
            normalization: "l2".to_string(),
        })
    }
}

fn http_get(addr: &str, path: &str, host_header: &str) -> Result<String, EmbedError> {
    use std::io::{Read, Write};
    use std::net::{TcpStream, ToSocketAddrs};
    use std::time::Duration;
    let target = addr
        .to_socket_addrs()
        .map_err(|e| EmbedError::Failed(format!("cannot resolve {addr}: {e}")))?
        .next()
        .ok_or_else(|| EmbedError::Failed(format!("{addr} resolved to nothing")))?;
    let mut stream = TcpStream::connect_timeout(&target, Duration::from_secs(5))
        .map_err(|e| EmbedError::Failed(format!("cannot reach the local provider at {addr}: {e}")))?;
    stream.set_read_timeout(Some(Duration::from_secs(30))).ok();
    let request = format!("GET {path} HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .map_err(|e| EmbedError::Failed(format!("cannot send the request: {e}")))?;
    let mut buf = Vec::new();
    stream
        .read_to_end(&mut buf)
        .map_err(|e| EmbedError::Failed(format!("cannot read the response: {e}")))?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, rest) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| EmbedError::Failed("malformed HTTP response".into()))?;
    if !head.lines().next().unwrap_or_default().contains(" 200") {
        return Err(EmbedError::Failed(format!("provider returned {}", head.lines().next().unwrap_or_default())));
    }
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        decode_chunked(rest)
    } else {
        Ok(rest.to_string())
    }
}
