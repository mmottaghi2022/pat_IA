//! Query processing for lexical retrieval: what counts as a meaningful term, and how a broader query is
//! built without ever letting user text become SQL.
//!
//! Why this module exists: `websearch_to_tsquery('simple', …)` **conjoins** the terms it parses and keeps
//! stopwords, because `simple` has no stopword list. A question like
//!
//! ```text
//! match the Acme invoice to its receipt and PO
//! ```
//!
//! therefore requires one node to contain *match, the, acme, invoice, to, its, receipt, and, po*. Nothing
//! does, so strict retrieval returns nothing and a joint question is answered with an abstention.
//!
//! The original JavaScript retriever (`documents/search.js`) handled this with an AND-then-OR retry. That
//! behaviour was lost in the Rust port. This module restores it, and does **not** copy two defects of the
//! JavaScript version:
//!
//!   * `queryTerms` filters on `/[a-z0-9]/i`, so a Persian query yields no terms at all and `search()` returns
//!     `strategy: "none"` — Persian documents are simply unsearchable. Here a term is kept when it contains
//!     any alphanumeric character in the Unicode sense.
//!   * the JavaScript OR expression keeps duplicates (`"de" OR "la" … OR "de"`). Terms are deduplicated here,
//!     preserving first-occurrence order so the expression is deterministic.
//!
//! What this module deliberately does **not** do: stem, translate, embed, or claim any semantic ability. It
//! is lexical retrieval, and a term matches only when its lexeme is present.

/// Upper bound on the number of terms in a generated expression, matching the JavaScript implementation's
/// `slice(0, 12)`. A 40-word pasted paragraph should not turn into a 40-way OR that matches the corpus.
pub const MAX_TERMS: usize = 12;

/// A short token, or one that is a pure number, is still meaningful: `po`, `grn`, `104`, `eu`.
fn too_short(term: &str) -> bool {
    term.chars().count() < 2
}

/// Whether a token looks like an identifier rather than a word: it carries a digit, or an inner connector
/// (`acm-1001`, `stl_2201`). Such a token is *never* removed as a stopword: `A` in "Grade A" is noise, but
/// `PO` or `A-100` is the thing the user is asking about.
fn looks_like_identifier(term: &str) -> bool {
    term.chars().any(|c| c.is_ascii_digit()) || term.contains('-') || term.contains('_')
}

/// Punctuation stripped from both ends of a token. Quote and bracket characters must go: in
/// `websearch_to_tsquery` a double quote starts a phrase and a leading `-` negates the following term, so
/// leaving either in place would let a query change the meaning of the generated expression.
fn strip_punctuation(raw: &str) -> String {
    let trimmed: String = raw
        .chars()
        .filter(|c| {
            !matches!(
                c,
                '"' | '\'' | '(' | ')' | '[' | ']' | '{' | '}' | '?' | '!' | '.' | ',' | ';' | ':' | '*' | '\\' | '/' | '|' | '&' | '<' | '>' | '='
            )
        })
        .collect();
    // A leading hyphen is websearch negation (`-foo`), never part of a bare term.
    trimmed.trim_start_matches('-').trim_matches(|c: char| c.is_whitespace()).to_string()
}

/// Split a query into candidate tokens: lowercase, punctuation stripped, at most `MAX_TERMS`.
///
/// Lowercasing is for comparison only (`simple` does not lowercase-stem, it does lower-case lexemes); the
/// generated expression is passed to PostgreSQL as a parameter, so this text is never interpolated into SQL.
pub fn tokenise(query: &str) -> Vec<String> {
    query
        .split_whitespace()
        .map(strip_punctuation)
        .filter(|t| !t.is_empty() && !too_short(t))
        .filter(|t| t.chars().any(|c| c.is_alphanumeric()))
        .map(|t| t.to_lowercase())
        .take(MAX_TERMS)
        .collect()
}

/// Stopwords for the languages this system actually holds documents in.
///
/// Kept in one place, and applied **only** when building the broader OR expression: the strict AND pass still
/// uses the query text as typed, so removing a word here can never remove evidence from the precise pass.
///
/// The English list is the one the JavaScript retriever has used in production (`documents/search.js`).
/// Spanish and Persian entries are function words only — articles, prepositions, conjunctions, copulas —
/// chosen because an OR over them matches nearly every node in the corpus and fills the packet with noise
/// that looks like evidence. No content word is included, and identifiers bypass the list entirely (§`looks_like_identifier`).
const STOPWORDS: &[&str] = &[
    // English — as in documents/search.js
    "the", "a", "an", "and", "or", "of", "to", "in", "on", "at", "by", "for", "from", "with", "is", "are",
    "was", "were", "be", "been", "being", "do", "does", "did", "done", "what", "which", "who", "whom",
    "whose", "when", "where", "why", "how", "we", "our", "us", "i", "me", "my", "you", "your", "it", "its",
    "this", "that", "these", "those", "show", "tell", "give", "please", "can", "could", "should", "would",
    "will", "shall", "may", "might", "there", "here", "about", "into", "any", "all", "some", "not", "no",
    "yes", "if", "then", "than", "have", "has", "had", "so", "as", "but", "also", "just", "very", "more",
    "most", "much", "many",
    // Spanish — function words only
    "el", "la", "los", "las", "un", "una", "unos", "unas", "de", "del", "al", "y", "o", "que", "en", "con",
    "por", "para", "es", "son", "se", "su", "sus", "lo", "como", "mas", "pero", "si", "este", "esta",
    "estos", "estas", "hay", "fue", "ser", "ha", "han", "nos", "les",
    // Persian — function words only (ZWNJ is normalised before comparison, see `normalise`)
    "و", "در", "از", "به", "با", "که", "را", "این", "آن", "برای", "است", "بود", "شد", "می", "شود", "تا",
    "یا", "هم", "بر", "هر", "یک", "های", "هایی", "شده", "کرد", "کند",
    // "می‌شود" written as one word after ZWNJ normalisation: a copula, not content
    "میشود", "میشوند", "میکند",
];

/// Normalise a token for stopword comparison: lowercase, and Persian/Arabic variants folded.
///
/// Only used for the *comparison*: the term itself is passed through unchanged, so the lexeme PostgreSQL sees
/// is the one the user typed.
fn normalise(term: &str) -> String {
    term.to_lowercase()
        .replace('\u{200c}', "") // ZWNJ: "می‌شود" → "میشود"
        .replace('\u{064a}', "\u{06cc}") // Arabic yeh → Persian yeh
        .replace('\u{0643}', "\u{06a9}") // Arabic kaf → Persian kaf
}

fn is_stopword(term: &str) -> bool {
    if looks_like_identifier(term) {
        return false;
    }
    let normalised = normalise(term);
    STOPWORDS.iter().any(|s| normalise(s) == normalised)
}

/// The terms worth a broader (OR) pass: tokens, deduplicated, stopwords removed, order preserved.
///
/// Deduplication is by normalised form but keeps the first spelling seen, so the expression is stable and
/// the caller's wording survives.
pub fn content_terms(query: &str) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<String> = Vec::new();
    for term in tokenise(query) {
        let key = normalise(&term);
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        if !is_stopword(&term) {
            out.push(term);
        }
    }
    out
}

/// The broader query expression, or `None` when running one would be reckless.
///
/// Returns `None` when fewer than two content terms remain. Two is the JavaScript retriever's rule and it is
/// the right one: a single content term cannot be "broadened" — an OR over one term is the same query — and a
/// query whose only remaining term came from a stopword-heavy sentence ("what did we pay for") has no
/// business matching the corpus.
///
/// The result is a `websearch_to_tsquery` input: terms joined by the `or` operator. It is passed to
/// PostgreSQL **as a bind parameter**, never concatenated into SQL, and `websearch_to_tsquery` cannot raise
/// on any input, so no user text can become a syntax error or an injection.
pub fn or_expression(query: &str) -> Option<String> {
    let terms = content_terms(query);
    if terms.len() < 2 {
        return None;
    }
    Some(terms.join(" or "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_joint_question_reduces_to_its_content_terms() {
        // The exact query Stage 6 measured at zero: strict AND needs all eight words in one node.
        assert_eq!(
            content_terms("match the Acme invoice to its receipt and PO"),
            vec!["match", "acme", "invoice", "receipt", "po"]
        );
        assert_eq!(
            or_expression("match the Acme invoice to its receipt and PO").unwrap(),
            "match or acme or invoice or receipt or po"
        );
    }

    #[test]
    fn a_stopword_heavy_question_keeps_only_its_meaning() {
        assert_eq!(content_terms("what did we pay for the chargers"), vec!["pay", "chargers"]);
        assert_eq!(content_terms("show me all of the invoices"), vec!["invoices"]);
    }

    #[test]
    fn spanish_function_words_are_dropped_but_spanish_content_is_kept() {
        assert_eq!(
            content_terms("precio de la hoja de acero STL-2201"),
            vec!["precio", "hoja", "acero", "stl-2201"]
        );
    }

    #[test]
    fn persian_terms_survive_processing_where_the_javascript_version_dropped_them() {
        // documents/search.js filters on /[a-z0-9]/i, so this query produced `terms: []` and strategy "none".
        let terms = content_terms("فاکتور خرید شماره ۱۰۴");
        assert_eq!(terms, vec!["فاکتور", "خرید", "شماره", "۱۰۴"], "{terms:?}");
        assert!(or_expression("فاکتور خرید شماره ۱۰۴").is_some());
    }

    #[test]
    fn persian_function_words_are_recognised_across_arabic_letter_variants() {
        // "كتاب" with Arabic kaf must be treated as the same word as "کتاب" with Persian kaf.
        assert_eq!(content_terms("كتاب در انبار"), vec!["كتاب", "انبار"]);
        // ZWNJ inside "میشود" must not prevent it being recognised as a function word.
        assert_eq!(content_terms("میشود در انبار"), vec!["انبار"]);
    }

    #[test]
    fn identifiers_are_never_removed_as_stopwords() {
        // "no" and "a" are stopwords; as soon as they are part of an identifier they are kept.
        assert_eq!(content_terms("No. 1234 invoice"), vec!["1234", "invoice"]);
        assert_eq!(content_terms("invoice A-100"), vec!["invoice", "a-100"]);
        assert_eq!(content_terms("PO 4471"), vec!["po", "4471"]);
        // A bare two-letter business abbreviation is not a stopword at all.
        assert_eq!(content_terms("po grn"), vec!["po", "grn"]);
    }

    #[test]
    fn punctuation_and_negation_cannot_change_the_generated_expression() {
        // A leading hyphen would negate a term in websearch syntax; quotes would open a phrase.
        assert_eq!(content_terms("-acme \"metals\" (invoice)"), vec!["acme", "metals", "invoice"]);
        let expression = or_expression("-acme \"metals\" (invoice)").unwrap();
        assert_eq!(expression, "acme or metals or invoice");
        assert!(!expression.contains('-'), "no negation reaches the expression: {expression}");
        assert!(!expression.contains('"'), "no phrase quoting reaches the expression: {expression}");
    }

    #[test]
    fn mixed_alphanumeric_codes_are_preserved_intact() {
        assert_eq!(content_terms("205/55R16 tyres"), vec!["20555r16", "tyres"]);
        assert_eq!(content_terms("SKU STL-2201 rev 2026-01"), vec!["sku", "stl-2201", "rev", "2026-01"]);
    }

    #[test]
    fn duplicate_terms_are_removed_in_first_occurrence_order() {
        assert_eq!(
            or_expression("po PUR-2026-0007 po PUR-2026-0007 invoice").unwrap(),
            "po or pur-2026-0007 or invoice"
        );
    }

    #[test]
    fn a_query_with_fewer_than_two_content_terms_gets_no_broader_expression() {
        // The whole point of the threshold: an OR over one term is the same query, and an OR over nothing
        // would match the entire corpus.
        assert_eq!(or_expression("invoice"), None);
        assert_eq!(or_expression("the of and to"), None);
        assert_eq!(or_expression(""), None);
        assert_eq!(or_expression("   "), None);
        assert_eq!(or_expression("؟"), None, "bare punctuation has no content terms");
    }

    #[test]
    fn the_expression_is_bounded() {
        let query = (1..=40).map(|i| format!("term{i}")).collect::<Vec<_>>().join(" ");
        let terms = content_terms(&query);
        assert_eq!(terms.len(), MAX_TERMS, "a 40-term paste does not become a 40-way OR");
        assert!(terms.iter().all(|t| query.contains(t.as_str())));
    }

    #[test]
    fn processing_is_deterministic() {
        let query = "match the Acme invoice to its receipt and PO";
        assert_eq!(content_terms(query), content_terms(query));
        assert_eq!(or_expression(query), or_expression(query));
    }
}
