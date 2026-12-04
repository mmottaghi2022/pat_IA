// ============================================================================
// Knowledge model for RAG-grounded prompts (M13.1).
//
// Two rules this module exists to enforce, not document:
//
//  1. Authority. A validated example or a historical observation is EVIDENCE, never a rule. Each type carries a
//     rank, and the assembler treats rank >= 4 as quoted data that cannot be framed as an instruction.
//  2. Leakage. Knowledge derived from a document must never be retrieved into that document's own prompt.
//     Every item therefore declares `related_document_ids`, and the bootstrap excludes the evaluated set.
//     The supplier-profile and validated-example categories are dropped entirely in this corpus because the
//     vendors of the four evaluated invoices are themselves scored fields — including them would answer the
//     question being asked.
// ============================================================================

const TYPES = Object.freeze({
  AUTHORITATIVE_POLICY: "authoritative_policy",
  ORGANISATION_CONFIGURATION: "organisation_configuration",
  SUPPLIER_PROFILE: "supplier_profile",
  CUSTOMER_PROFILE: "customer_profile",
  VALIDATED_EXAMPLE: "validated_example",
  DOCUMENT_PROCEDURE: "document_procedure",
  REFERENCE_MATERIAL: "reference_material",
  HISTORICAL_OBSERVATION: "historical_observation",
  HUMAN_CORRECTION: "human_correction",
  EXPERIMENTAL_HYPOTHESIS: "experimental_hypothesis",
});

/** Lower is more authoritative. Rank >= 4 may never be phrased as an instruction. */
const AUTHORITY = Object.freeze({
  [TYPES.AUTHORITATIVE_POLICY]: 1,
  [TYPES.ORGANISATION_CONFIGURATION]: 1,
  [TYPES.DOCUMENT_PROCEDURE]: 2,
  [TYPES.REFERENCE_MATERIAL]: 3,
  [TYPES.SUPPLIER_PROFILE]: 3,
  [TYPES.CUSTOMER_PROFILE]: 3,
  [TYPES.VALIDATED_EXAMPLE]: 4,
  [TYPES.HUMAN_CORRECTION]: 4,
  [TYPES.HISTORICAL_OBSERVATION]: 5,
  [TYPES.EXPERIMENTAL_HYPOTHESIS]: 6,
});

const rankOf = (type) => AUTHORITY[type] ?? 6;
const isRule = (type) => rankOf(type) <= 2;

module.exports = { TYPES, AUTHORITY, rankOf, isRule };
