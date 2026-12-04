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
