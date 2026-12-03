//! Typed platform configuration, and the snapshot that makes it safe to use.
//!
//! Three rules, and they are the whole point of this module:
//!
//! 1. **Typed, not a bag of strings.** A value that cannot be validated (a rounding rule
//!    that is not a rule, a currency with no precision) fails at load, not at 3am.
//! 2. **Validated before activation.** `PlatformConfig::validate` runs on every candidate,
//!    including one read from the database — the database is authoritative about what was
//!    *saved*, not about whether it is coherent.
//! 3. **Immutable once active.** A posting reads a snapshot; a configuration change swaps a
//!    pointer. Nothing may mutate the rules halfway through a financial operation.
//!
//! The snapshot is shared behind an `Arc`, so handing it to an operation is a pointer copy,
//! not a query per variable (which is what makes a system "configurable" and slow at once).

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use patia_domain::{CurrencyCode, RoundingRule};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for ConfigError {}

/// Platform-wide settings. Organisation-specific overrides are a separate layer and are not
/// merged here: a platform default that silently becomes a tenant's rule is how two
/// organisations end up governed by one setting.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformConfig {
    /// The currency the books are kept in (IAS 21 functional currency).
    pub functional_currency: String,
    /// How financial arithmetic rounds. Named, not implied.
    pub rounding_rule: RoundingRule,
    /// First month of the fiscal year (1 = January).
    pub fiscal_year_start_month: u8,
    /// Upper bound on lines in one event. A guard against a runaway import.
    pub max_journal_lines: u32,
    /// How long an idempotency key stays reserved.
    pub idempotency_window_hours: u32,
    /// Feature flags: name → enabled. Absent means disabled, never "maybe".
    #[serde(default)]
    pub features: BTreeMap<String, bool>,
    /// Where the local converter runs. Loopback by default, as in the JS harness.
    #[serde(default = "default_docling_url")]
    pub docling_url: String,
    /// Refuse to send documents anywhere but a private host.
    #[serde(default = "default_true")]
    pub require_local_converter: bool,
}

fn default_docling_url() -> String {
    "http://127.0.0.1:5001".to_string()
}
fn default_true() -> bool {
    true
}

impl Default for PlatformConfig {
    /// Explicit defaults, so a deployment with an empty table is still coherent — and
    /// `Default` is what `validate` compares against when something looks wrong.
    fn default() -> Self {
        Self {
            functional_currency: "USD".to_string(),
            rounding_rule: RoundingRule::HalfUp,
            fiscal_year_start_month: 1,
            max_journal_lines: 500,
            idempotency_window_hours: 72,
            features: BTreeMap::new(),
            docling_url: default_docling_url(),
            require_local_converter: true,
        }
    }
}

impl PlatformConfig {
    /// Everything that must be true before this configuration is allowed to govern anything.
    ///
    /// The checks are deliberate about what they refuse: an unknown currency (no declared
    /// precision), a fiscal month outside 1–12, a journal limit that cannot hold a double
    /// entry, a converter URL that is not local when locality is required.
    pub fn validate(&self) -> Result<(), ConfigError> {
        let currency = CurrencyCode::parse(&self.functional_currency)
            .map_err(|e| ConfigError(format!("functional_currency: {e}")))?;
        let _ = currency.precision();

        if !(1..=12).contains(&self.fiscal_year_start_month) {
            return Err(ConfigError(format!(
                "fiscal_year_start_month {} is not between 1 and 12",
                self.fiscal_year_start_month
            )));
        }
        if self.max_journal_lines < 2 {
            return Err(ConfigError("max_journal_lines must allow at least a two-line entry".into()));
        }
        if self.idempotency_window_hours == 0 {
            return Err(ConfigError("idempotency_window_hours must be at least 1".into()));
        }
        if self.require_local_converter && !is_private_host(&self.docling_url) {
            return Err(ConfigError(format!(
                "docling_url {} is not a private address while require_local_converter is set — \
                 documents would leave this machine (Debug_1 K2/M9)",
                self.docling_url
            )));
        }
        for (name, _) in &self.features {
            if name.is_empty() || name.len() > 64 {
                return Err(ConfigError(format!("feature name {name:?} is not 1–64 characters")));
            }
        }
        Ok(())
    }

    pub fn feature(&self, name: &str) -> bool {
        self.features.get(name).copied().unwrap_or(false)
    }
}

/// Loopback and RFC1918 only — the same rule the JS harness applies to the converter.
fn is_private_host(url: &str) -> bool {
    let without_scheme = url.split("://").nth(1).unwrap_or(url);
    let host = without_scheme.split(['/', ':']).next().unwrap_or("").to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    if host == "localhost" || host == "::1" {
        return true;
    }
    // A single-label hostname resolves through the machine's search domains, which is where
    // Debug_1 M9 started: it is not local just because it has no dot.
    let octets: Vec<&str> = host.split('.').collect();
    if octets.len() != 4 {
        return false;
    }
    let parsed: Option<Vec<u8>> = octets.iter().map(|o| o.parse::<u8>().ok()).collect();
    match parsed {
        Some(v) => v[0] == 127 || v[0] == 10 || (v[0] == 192 && v[1] == 168) || (v[0] == 172 && (16..=31).contains(&v[1])),
        None => false,
    }
}

/// An immutable, versioned configuration snapshot.
#[derive(Debug, Clone)]
pub struct ConfigSnapshot {
    version: i64,
    config: Arc<PlatformConfig>,
    loaded_at: String,
}

impl ConfigSnapshot {
    pub fn new(version: i64, config: PlatformConfig) -> Result<Self, ConfigError> {
        if version < 0 {
            return Err(ConfigError("a configuration version cannot be negative".into()));
        }
        config.validate()?;
        Ok(Self { version, config: Arc::new(config), loaded_at: now_iso() })
    }

    pub fn version(&self) -> i64 {
        self.version
    }

    pub fn config(&self) -> &PlatformConfig {
        &self.config
    }

    /// A pointer copy: an operation holds the snapshot it started with, so a concurrent
    /// activation cannot change the rules underneath it.
    pub fn share(&self) -> Arc<PlatformConfig> {
        Arc::clone(&self.config)
    }

    pub fn loaded_at(&self) -> &str {
        &self.loaded_at
    }
}

fn now_iso() -> String {
    // Seconds since the epoch, formatted by hand: a date library for one timestamp is not a
    // dependency worth taking, and this value is only ever displayed and compared.
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("unix:{secs}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_defaults_are_coherent() {
        let config = PlatformConfig::default();
        assert!(config.validate().is_ok());
        assert_eq!(config.functional_currency, "USD");
        assert_eq!(config.rounding_rule, RoundingRule::HalfUp);
    }

    #[test]
    fn refuses_a_currency_without_precision() {
        let mut config = PlatformConfig::default();
        config.functional_currency = "XYZ".into();
        assert!(config.validate().is_err());
    }

    #[test]
    fn refuses_a_remote_converter_when_locality_is_required() {
        let mut config = PlatformConfig::default();
        config.docling_url = "https://docling.example.com".into();
        let err = config.validate().unwrap_err();
        assert!(err.to_string().contains("not a private address"), "{err}");

        config.require_local_converter = false;
        assert!(config.validate().is_ok(), "an operator may opt out explicitly");
    }

    #[test]
    fn a_dotless_host_is_not_local() {
        assert!(!is_private_host("http://docling:5001"), "Debug_1 M9");
        assert!(is_private_host("http://127.0.0.1:5001"));
        assert!(is_private_host("http://10.1.2.3:5001"));
        assert!(is_private_host("http://localhost:5001"));
    }

    #[test]
    fn refuses_a_journal_limit_that_cannot_hold_a_double_entry() {
        let mut config = PlatformConfig::default();
        config.max_journal_lines = 1;
        assert!(config.validate().is_err());
    }

    #[test]
    fn a_snapshot_validates_before_it_exists() {
        let mut config = PlatformConfig::default();
        config.fiscal_year_start_month = 13;
        assert!(ConfigSnapshot::new(1, config).is_err(), "an invalid config cannot become a snapshot");

        let ok = ConfigSnapshot::new(1, PlatformConfig::default()).unwrap();
        assert_eq!(ok.version(), 1);
        assert!(Arc::strong_count(&ok.share()) >= 2, "sharing is a pointer copy");
    }

    #[test]
    fn features_are_off_unless_declared() {
        let config = PlatformConfig::default();
        assert!(!config.feature("sif"), "absent is disabled, never 'maybe'");
        let mut with_sif = PlatformConfig::default();
        with_sif.features.insert("sif".into(), true);
        assert!(with_sif.feature("sif"));
    }
}
