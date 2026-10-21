// ============================================================================
// Data schemas — machine-readable required fields per entity type.
// Sourced from operations-schema.md. These are DATA (HIL-editable), not code:
// adding a required field is a data edit, not a code change.
// ============================================================================

const SCHEMAS = {
  object: {
    label: "Object (product / part / material)",
    core_required: ["name", "object_type", "uom"],
    required_before_hil: ["sku", "specs"],
    required_before_promote: ["sku", "specs"],
    optional: ["reorder_point", "safety_stock"],
  },
  party: {
    label: "Party (vendor / customer)",
    core_required: ["name", "party_type"],
    required_before_hil: ["tax_id"],
    required_before_promote: ["tax_id", "payment_terms_days"],
    optional: ["bank_details", "credit_limit"],
  },
};

function getSchema(entityType) {
  return SCHEMAS[entityType] || null;
}

/** A field is "filled" if it's non-empty; arrays must be non-empty. */
function isFilled(value) {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Compute the completeness diff: schema.required − state.filled.
 * Returns { filled, missing_core, missing_for_hil, missing_for_promote, blocked, next_required }.
 */
function computeCompleteness(entityType, state) {
  const schema = getSchema(entityType);
  if (!schema) return null;
  const stateMap = state || {};

  const filled = Object.keys(stateMap).filter((k) => isFilled(stateMap[k]));
  const missingOf = (list) => list.filter((f) => !filled.includes(f));

  const missing_core = missingOf(schema.core_required);
  const missing_for_hil = missingOf(schema.required_before_hil);
  const missing_for_promote = missingOf(schema.required_before_promote);
  const blocked = missing_for_hil.length > 0;

  const next_required = missing_for_hil.length
    ? missing_for_hil[0]
    : missing_for_promote.length
      ? missing_for_promote[0]
      : null;

  return { filled, missing_core, missing_for_hil, missing_for_promote, blocked, next_required };
}

module.exports = { SCHEMAS, getSchema, isFilled, computeCompleteness };
