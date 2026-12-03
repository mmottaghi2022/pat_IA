//! The operation shapes. These mirror the objects `ledger/posting.js` accepts, so a
//! corpus written for one implementation runs unchanged against the other.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Line {
    pub account_code: String,
    #[serde(default)]
    pub debit: Option<serde_json::Value>,
    #[serde(default)]
    pub credit: Option<serde_json::Value>,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub tags: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Operation {
    pub operation_type: String,
    #[serde(default)]
    pub direction: Option<String>,
    #[serde(default)]
    pub party_id: Option<String>,
    #[serde(default)]
    pub party_name: Option<String>,
    #[serde(default)]
    pub total_amount: Option<serde_json::Value>,
    #[serde(default)]
    pub amount: Option<serde_json::Value>,
    #[serde(default)]
    pub cash_account_code: Option<String>,
    #[serde(default)]
    pub linked_invoice_ids: Vec<String>,
    #[serde(default)]
    pub linked_operation_id: Option<String>,
    #[serde(default)]
    pub source_ref: Option<String>,
    #[serde(default)]
    pub entry_type: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub created_by: Option<String>,
    #[serde(default)]
    pub approved_by: Option<String>,
    #[serde(default)]
    pub lines: Vec<Line>,
    #[serde(default)]
    pub tags: Option<serde_json::Value>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub next_move: Option<serde_json::Value>,
}

/// A decimal-ish JSON value (string or number) as minor units.
pub fn as_minor(value: Option<&serde_json::Value>) -> Option<i64> {
    match value? {
        serde_json::Value::String(s) => crate::money::parse_minor(s),
        serde_json::Value::Number(n) => crate::money::parse_minor(&n.to_string()),
        _ => None,
    }
}
