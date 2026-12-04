// ============================================================================
// Query Kernel — TOOL REGISTRY (single source of truth)
// Every tool an LLM agent may call is defined here: JSON schema, mode
// (read/write), scope (which agent may call it), and category.
// Both OpenAI function-calling (today) and MCP (later) read from this list.
// ============================================================================

const TOOLS = [
  // --- Objects / BOM -----------------------------------------------------
  {
    name: "create_object",
    description: "Create a new product, part, material, or assembly in the system",
    mode: "write", scope: ["procurement", "warehouse", "production", "operations", "ceo"], category: "object",
    required: ["name", "object_type"],
    properties: {
      name: { type: "string", description: "Name of the object" },
      object_type: { type: "string", enum: ["product","part","material","service","assembly"], description: "Type of object" },
      sku: { type: "string", description: "Stock keeping unit code (optional)" },
      created_by: { type: "string", description: "Who created this" },
    },
  },
  {
    name: "add_spec",
    description: "Add a technical specification attribute to an existing object",
    mode: "write", scope: ["procurement", "warehouse", "production", "operations", "ceo"], category: "object",
    required: ["object_id", "attribute", "value"],
    properties: {
      object_id: { type: "string", description: "The object ID (UUID)" },
      attribute: { type: "string", description: "Attribute name, e.g. wattage, voltage, material" },
      value: { type: "string", description: "Attribute value" },
      unit: { type: "string", description: "Unit of measurement, e.g. W, V, mm" },
    },
  },
  {
    name: "create_relation",
    description: "Link two objects together (BOM edge: product contains part)",
    mode: "write", scope: ["procurement", "production", "operations", "ceo"], category: "object",
    required: ["parent_object_id", "child_object_id", "relation_type"],
    properties: {
      parent_object_id: { type: "string", description: "The parent/container object ID" },
      child_object_id: { type: "string", description: "The child/component object ID" },
      relation_type: { type: "string", enum: ["contains","requires","alternate_of","replaces"], description: "Type of relationship" },
      quantity_per_unit: { type: "number", description: "How many children per parent (optional)" },
      notes: { type: "string", description: "Any notes about this relationship" },
    },
  },

  // --- Documents (offline ingestion harness) -----------------------------
  {
    name: "ingest_document",
    description: "Queue a business document for local conversion. Takes a bare filename already placed in the watched intake folder — never a filesystem path. Returns a document_id.",
    mode: "write", scope: ["accounting", "finance", "warehouse", "procurement", "production", "operations", "ceo"], category: "document",
    required: ["intake_file"],
    properties: {
      intake_file: { type: "string", description: "Bare filename from the intake folder, e.g. 'invoice-1001.pdf'" },
      uploaded_by: { type: "string", description: "Who is submitting the document" },
    },
  },
  {
    name: "get_document_status",
    description: "Check conversion/validation status of a document: uploaded, queued, converting, converted, needs_review, validated or failed.",
    mode: "read", scope: "*", category: "document",
    required: ["document_id"],
    properties: { document_id: { type: "string", description: "Document UUID" } },
  },
  {
    name: "get_document_summary",
    description: "Evidence-linked summary of a document: classified type, extracted fields, and page citations for every value. Use this before discussing document content.",
    mode: "read", scope: "*", category: "document",
    required: ["document_id"],
    properties: {
      document_id: { type: "string", description: "Document UUID" },
      max_chars: { type: "number", description: "Max length of the summary string (default 4000)" },
    },
  },
  {
    name: "get_document_artifact",
    description: "Fetch converted text inline: kind=markdown (readable), docling_json (lossless parse) or extraction (normalized fields). No file paths are exposed.",
    mode: "read", scope: "*", category: "document",
    required: ["document_id", "kind"],
    properties: {
      document_id: { type: "string", description: "Document UUID" },
      kind: { type: "string", enum: ["markdown", "docling_json", "extraction"], description: "Which artifact to return" },
      max_chars: { type: "number", description: "Truncation limit (default 4000, max 50000)" },
    },
  },
  {
    name: "search_document_content",
    description: "Search converted document text and return page-cited snippets (full-text, offline). Optionally scope to one document or one document type.",
    mode: "read", scope: "*", category: "document",
    required: ["query"],
    properties: {
      query: { type: "string", description: "Text to find (min 2 chars)" },
      document_id: { type: "string", description: "Restrict the search to one document" },
      document_type: { type: "string", enum: ["invoice", "receipt", "bank_statement", "contract", "report"], description: "Restrict to one document type" },
      limit: { type: "number", description: "Max hits (default 10, max 50)" },
    },
  },
  {
    name: "get_financial_extraction",
    description: "Return the normalized financial extraction (invoice number, dates, vendor, amounts as decimal strings, line items) with evidence per field.",
    mode: "read", scope: "*", category: "document",
    required: ["document_id"],
    properties: { document_id: { type: "string", description: "Document UUID" } },
  },
  {
    name: "validate_financial_document",
    description: "Run deterministic finance checks (subtotal+tax=total, line-item arithmetic, duplicate invoice, vendor match, dates, currency, bank reconciliation). Failures open review items and never auto-correct data.",
    mode: "write", scope: ["accounting", "finance"], category: "document",
    required: ["document_id"],
    properties: {
      document_id: { type: "string", description: "Document UUID" },
      validated_by: { type: "string", description: "Who triggered the run (audit trail)" },
    },
  },
  {
    name: "list_xdoc_types",
    description: "List the internal document (Xdoc) types — Adoc (accounting, proves a transaction), wrdoc (warehouse movement), Xdoc (operations commitment). Each carries its required fields, double-entry legs and the workflow it belongs to.",
    mode: "read", scope: "*", category: "document",
    required: [],
    properties: {
      family: { type: "string", enum: ["accounting", "warehouse", "operations"], description: "Filter by family" },
    },
  },
  {
    name: "get_accounting_registry",
    description: "Coverage of the standard accounting documents (95 across six layers: evidence, prime entry, ledger, statements, tax filings, retention). Says which documents the books can already produce or receive, which are partial, and which are missing — with the legal obligation behind each gap.",
    mode: "read", scope: "*", category: "document",
    required: [],
    properties: {
      layer: { type: "number", description: "Only this layer (1 evidence, 2 prime entry, 3 ledger, 4 statements, 5 tax filings, 6 retention)" },
      coverage: { type: "string", enum: ["covered", "partial", "missing", "not_applicable"], description: "Only documents in this coverage state" },
      registry_id: { type: "string", description: "One document, e.g. SD-22 or TX-EU-01" },
    },
  },
  {
    name: "render_financial_statement",
    description: "Derive a financial statement from the trial balance: FS-01 balance sheet, FS-02 profit or loss, FS-03 changes in equity, FS-04 cash flows. Returns the rendered lines and articulation checks as a payload ready for propose_document_action. Never posts, and never plugs a difference.",
    mode: "read", scope: "*", category: "document",
    required: ["statement"],
    properties: {
      statement: { type: "string", enum: ["FS-01", "FS-02", "FS-03", "FS-04"], description: "Which statement to derive" },
      entity: { type: "string", description: "Reporting entity" },
      presentation_basis: { type: "string", enum: ["management", "ifrs", "eu_2013_34", "us_gaap"], description: "Defaults to management, which is the only basis that allows known gaps" },
      period_start: { type: "string", description: "YYYY-MM-DD (FS-02, FS-04)" },
      period_end: { type: "string", description: "YYYY-MM-DD" },
      trial_balance: { type: "array", description: "Optional: [{code,name,account_type,balance}] in decimal strings. Fetched from the ledger when omitted and Postgres is available" },
    },
  },
  {
    name: "hs_lookup",
    description: "Look up the house secretary register: every document that entered or left, with its immutable ID, custodian, state, tags and trace. Read-only — filing, forwarding and delivery happen on the secretary's own surface, not through Pat.",
    mode: "read", scope: "*", category: "secretary",
    required: [],
    properties: {
      hs_id: { type: "string", description: "One register entry, e.g. IN-ACME-CEO-20260304-001-7F" },
      corridor: { type: "string", enum: ["in", "out", "internal"], description: "Filter by corridor" },
      state: { type: "string", description: "Filter by state (stored, forwarded, held, linked, closed, …)" },
      assignee: { type: "string", description: "Filter by who holds it" },
      limit: { type: "number", description: "Max entries (default 25)" },
    },
  },
  {
    name: "hs_status",
    description: "Where a document is now and what happened to it: state, assignee, open workflow, deliveries and the hash-chained trace.",
    mode: "read", scope: "*", category: "secretary",
    required: ["hs_id"],
    properties: { hs_id: { type: "string", description: "Register ID" } },
  },
  {
    name: "mail_summary",
    description: "The day's production reports by station: what was validated, what still awaits a signature, and the conversion cost of the validated minutes. Read-only — validation is a named human's act and is not available to Pat.",
    mode: "read", scope: "*", category: "document",
    required: [],
    properties: {
      date: { type: "string", description: "YYYY-MM-DD (default: today)" },
    },
  },
  {
    name: "mail_inbox",
    description: "Read the local catch-all mailbox, or the log of what Pat decided about each message (including refusals). Read-only: Pat never sends, validates or files mail on someone's behalf.",
    mode: "read", scope: "*", category: "document",
    required: [],
    properties: {
      view: { type: "string", enum: ["inbox", "log"], description: "inbox (messages) or log (intake decisions); default inbox" },
      limit: { type: "number", description: "Max rows (default 25)" },
      unseen_only: { type: "boolean", description: "Only unseen messages (inbox view)" },
    },
  },
  {
    name: "get_cost_breakdown",
    description: "Explain the finished cost of an item layer by layer: material (BOM), machine (BOW), labour (BOA) and overhead, per work centre, from versioned rates and the routing. Deterministic — the model does not compute costs.",
    mode: "read", scope: "*", category: "document",
    required: ["item_id"],
    properties: {
      item_id: { type: "string", description: "Object id of the item to cost" },
      lot_size: { type: "number", description: "Batch size; amortises setup minutes (default: the routing's)" },
      material_cost: { type: "string", description: "Material cost per unit as a decimal string (from BOM/batches)" },
      as_of: { type: "string", description: "YYYY-MM-DD — which rate version to use" },
    },
  },
  {
    name: "get_workstation_benchmark",
    description: "Compare standard minutes (routing) against measured minutes (production reports) per workstation for a work order: efficiency variance in money, and the station that lost the most.",
    mode: "read", scope: "*", category: "document",
    required: ["work_order_id"],
    properties: { work_order_id: { type: "string", description: "Work order code, e.g. WO-2026-0142" } },
  },
  {
    name: "record_production_report",
    description: "Turn a workstation's production report into a measured booking: units produced/scrapped and machine/labour minutes against a work order. The field input for cost of conversion.",
    mode: "write", scope: ["production", "operations"], category: "document",
    required: [],
    properties: {
      text: { type: "string", description: "The report body (Workstation:, Date:, Produced:, Machine minutes:, Labour minutes:, …)" },
      document_id: { type: "string", description: "Or: an ingested document whose converted text is the report" },
      item_id: { type: "string", description: "Override the item the report names" },
      lot_size: { type: "number", description: "Lot size for setup amortisation" },
    },
  },
  {
    name: "render_register",
    description: "Build a Layer-2 register from its population: VAT.SALES / VAT.PURCHASE (per-line output or input VAT, reconciled to the GL movement) or AR.AGING / AP.AGING (balances by aging bucket, reconciled to the control account). Derived, posts nothing, never plugs a difference.",
    mode: "read", scope: "*", category: "document",
    required: ["register"],
    properties: {
      register: { type: "string", enum: ["VAT.SALES", "VAT.PURCHASE", "AR.AGING", "AP.AGING"] },
      entity: { type: "string", description: "Reporting entity" },
      vat_id: { type: "string", description: "Filer's VAT identification number (VAT registers)" },
      as_of: { type: "string", description: "YYYY-MM-DD for aging registers" },
      control_balance: { type: "string", description: "Control account balance (1100 for AR, 2000 for AP) to reconcile against" },
      lines: { type: "array", description: "VAT registers: [{reference, tax_point_date, party, vat_category_code, rate, base_amount, tax_amount}]" },
      items: { type: "array", description: "Aging registers: [{party, due_date, amount}]" },
    },
  },
  {
    name: "export_audit_file",
    description: "Build the hashed, machine-readable audit export for a period (documents, artifacts, the audit chain, catalog and registry coverage) and verify it. This is the artefact an authority or auditor receives: its SHA-256 is recorded, so what was handed over cannot be disputed later.",
    mode: "write", scope: ["accounting", "finance"], category: "document",
    required: ["period_start", "period_end"],
    properties: {
      period_start: { type: "string", description: "YYYY-MM-DD" },
      period_end: { type: "string", description: "YYYY-MM-DD" },
      standard: { type: "string", description: "Label for the export, e.g. oecd_saft, fec_fr, gobd_de, pat_native" },
      persist: { type: "boolean", description: "Write the export immutably to the evidence store (default true)" },
    },
  },
  {
    name: "get_retention_status",
    description: "Retention posture: which policy each class of document falls under, what expires within 90 days, and what is unassigned. Evidence is never deleted — this reports, it does not purge.",
    mode: "read", scope: "*", category: "document",
    required: [],
    properties: { as_of: { type: "string", description: "YYYY-MM-DD (defaults to today)" } },
  },
  {
    name: "close_period",
    description: "Close and lock an accounting period against a checklist: refuses while items are open, refuses a waiver without a named approver, and locks the period (with the trial-balance hash) so a later VAT return can only be filed against the books as they were at close.",
    mode: "write", scope: ["accounting"], category: "document",
    required: ["period_key", "checklist", "trial_balance_hash"],
    properties: {
      period_key: { type: "string", description: "YYYY-MM" },
      entity: { type: "string", description: "Reporting entity" },
      checklist: { type: "array", description: "[{item, owner, status: open|done|waived, evidence_ref}]" },
      trial_balance_hash: { type: "string", description: "Hash of the extract the close was performed against" },
      approved_by: { type: "string", description: "Required when any item is waived" },
    },
  },
  {
    name: "propose_document_action",
    description: "Propose a downstream action (record_invoice, record_payment, create_purchase_order, send_supplier_message) for a VALIDATED document. When xdoc_type is given the payload is ASSEMBLED from the document's own extraction and resolved line items — you cannot supply the amounts, the counterparty or the reverse-charge position yourself; corrections go in `overrides` and are recorded as corrections. Records a proposal only — never writes to the ledger, creates a PO, or messages a supplier.",
    mode: "write", scope: ["accounting", "finance"], category: "document",
    required: ["document_id", "action_type"],
    properties: {
      document_id: { type: "string", description: "Document UUID (must be validated)" },
      action_type: { type: "string", enum: ["record_invoice", "record_payment", "create_purchase_order", "send_supplier_message"], description: "Proposed downstream action" },
      payload: { type: "object", description: "Only for actions with no Xdoc recipe. For an Xdoc, the payload is derived from the document — see overrides" },
      overrides: { type: "object", description: "Reviewer corrections to assembled fields (e.g. {due_date:'2027-01-15'}). Each one is recorded as an override, never as something the document said" },
      doc_number: { type: "string", description: "Document number to allocate to the Xdoc (e.g. AP-INV-2026-0101); assembly never invents one" },
      rationale: { type: "string", description: "Why this action is appropriate" },
      proposed_by: { type: "string", description: "Who is proposing" },
      xdoc_type: { type: "string", description: "Internal document type code (e.g. ADOC.PUR.INVOICE) from list_xdoc_types. The payload is assembled from the document and validated against the type's required fields and double-entry template" },
    },
  },

  // --- Communication / tasks ---------------------------------------------
  {
    name: "send_message",
    description: "Send a message to ANYONE's inbox — internal staff, vendors, customers, anyone. Use this to communicate purchase orders, RFQs, or any notice to external parties.",
    mode: "write", scope: ["ceo", "finance", "accounting", "operations", "warehouse", "production", "procurement", "hil", "vendor"], category: "communication",
    required: ["to_role", "body"],
    properties: {
      to_role: { type: "string", description: "Who to send to (full name, company name, or role — e.g. 'Bosch Inc', 'Acme Metals', 'Jane Lee')" },
      subject: { type: "string", description: "Subject line" },
      body: { type: "string", description: "Message content" },
      from_role: { type: "string", description: "Who the message is from (defaults to the current persona)" },
      linked_workflow_id: { type: "string", description: "Workflow instance ID to link this message to (optional)" },
    },
  },
  {
    name: "execute_sourcing_plan",
    description: "ONE-PANE GATE: read the workflow's pre-matched sourcing plan (components + suppliers), send RFQs to every matched vendor in a single action, and advance the workflow. Use when the responsible person confirms the pre-filled plan on their pane — no manual vendor matching needed.",
    mode: "write", scope: ["procurement", "operations", "ceo"], category: "workflow",
    required: ["workflow_id"],
    properties: {
      workflow_id: { type: "string", description: "Workflow instance ID whose context holds the pre-matched components" },
      notes: { type: "string", description: "Extra instructions to include in each RFQ (e.g. delivery terms, specs)" },
    },
  },
  {
    name: "create_followup",
    description: "Create a task/followup assigned to someone",
    mode: "write", scope: ["ceo", "finance", "accounting", "operations", "warehouse", "production", "procurement", "hil"], category: "task",
    required: ["task_type", "assigned_role"],
    properties: {
      task_type: { type: "string", description: "Type of task, e.g. get_quotation, review_spec, match_invoice" },
      assigned_role: { type: "string", description: "Who this task is assigned to" },
      description: { type: "string", description: "Details about the task" },
      due_in_days: { type: "integer", minimum: 0, maximum: 3650, description: "Due in this many days (integer, 0–3650)" },
      linked_workflow_id: { type: "string", description: "Workflow instance ID to link this task to (optional)" },
    },
  },

  // --- Workflows / learning ----------------------------------------------
  {
    name: "start_workflow",
    description: "Start a workflow from a known skill/procedure",
    mode: "write", scope: ["ceo", "procurement", "operations", "warehouse", "production", "accounting", "finance"], category: "workflow",
    required: ["skill_id", "context"],
    properties: {
      skill_id: { type: "string", description: "The skill ID (UUID) or skill name to start from" },
      context: { type: "object", description: "Context data for the workflow (e.g. { item, quantity, vendor })" },
      created_by: { type: "string", description: "Who initiated this" },
    },
  },
  {
    name: "advance_workflow",
    description: "Advance a workflow to the next step and reassign to the next role",
    mode: "write", scope: ["ceo", "procurement", "operations", "warehouse", "production", "accounting", "finance", "hil"], category: "workflow",
    required: ["workflow_id"],
    properties: {
      workflow_id: { type: "string", description: "The workflow instance ID to advance" },
    },
  },
  {
    name: "amend_workflow",
    description: "Propose a change to a running workflow's route (insert/remove/reorder/change a step). Applies immediately to the instance so work keeps moving, and records an amendment for HIL (Ink) to approve retroactively (which promotes it to the skill as a new version).",
    mode: "write", scope: ["ceo", "procurement", "operations", "warehouse", "production", "accounting", "finance", "hil"], category: "workflow",
    required: ["workflow_id", "type", "position"],
    properties: {
      workflow_id: { type: "string", description: "The workflow instance ID to amend" },
      type: { type: "string", enum: ["insert_step","remove_step","reorder","change_role","change_action"], description: "Kind of change" },
      position: { type: "number", description: "Step index to insert/remove/change (0-based, or the step to move for reorder)" },
      new_step: { type: "object", description: "For insert_step: { role, action }. For change_role: { role }. For change_action: { action }. For reorder: { to_position }" },
      reason: { type: "string", description: "Why the route changed — recorded for HIL" },
    },
  },
  {
    name: "list_amendments",
    description: "List proposed (or approved/rejected) workflow amendments — used by HIL (Ink) to review route changes",
    mode: "read", scope: "*", category: "workflow",
    required: [],
    properties: {
      status: { type: "string", enum: ["proposed","approved","rejected"], description: "Filter by status (default: proposed)" },
    },
  },
  {
    name: "approve_amendment",
    description: "Approve or reject a workflow amendment. Approving promotes the amended route to the skill as a new version.",
    mode: "write", scope: ["hil"], category: "workflow",
    required: ["amendment_id", "decision"],
    properties: {
      amendment_id: { type: "string", description: "The amendment ID to review" },
      decision: { type: "string", enum: ["approved","rejected"], description: "HIL decision" },
    },
  },
  {
    name: "hil_approve_all",
    description: "Bulk HIL approval — approve every proposed amendment (promotes to skill) and hil_approve every pending object + party, in one pass. Use when Ink says 'all confirmed' or 'approve everything'.",
    mode: "write", scope: ["hil"], category: "workflow",
    required: [],
    properties: {},
  },


  // --- People, roles and permissions --------------------------------------
  {
    name: "list_people",
    description:
      "List the people declared in this platform: role, effective permissions, whether a credential exists, when they last signed in. Reads the declaration layer, not a directory service.",
    mode: "read", scope: ["admin"], category: "settings",
    required: [],
    properties: {
      include_inactive: { type: "boolean", description: "Include deactivated people (default true)" },
    },
  },
  {
    name: "declare_person",
    description:
      "Declare a person: name, role, address, an optional PIN and optional extra permissions. A person without a PIN exists but cannot sign in. Roles and permissions are declared in the product, so this is how a colleague is added.",
    mode: "write", scope: ["admin"], category: "settings",
    required: ["name", "role"],
    properties: {
      name: { type: "string", description: "The person's full name (unique)" },
      role: { type: "string", description: "A declared role code, e.g. accounting, hil, admin" },
      email: { type: "string", description: "Optional address; the mail intake resolves senders by it" },
      pin: { type: "string", description: "Optional sign-in PIN (at least 4 characters). Never echoed back" },
      scopes: { type: "array", description: "Extra permissions for this person only, beyond the role" },
      reason: { type: "string", description: "Why this person is being declared with these permissions" },
    },
  },
  {
    name: "set_person_role",
    description:
      "Move a person to a different declared role. Their sessions are revoked, because a role change is a change of authority. Refused if it would leave nobody able to administer the platform.",
    mode: "write", scope: ["admin"], category: "settings",
    required: ["person", "role"],
    properties: {
      person: { type: "string", description: "The person's name" },
      role: { type: "string", description: "The declared role code to move them to" },
      reason: { type: "string", description: "Why the role is changing" },
    },
  },
  {
    name: "grant_person_permission",
    description:
      "Grant or revoke one extra permission for one person, with a reason. This is the named, logged, removable grant — it does not invent a role. Refused if it would leave no administrator.",
    mode: "write", scope: ["admin"], category: "settings",
    required: ["person", "scope", "granted", "reason"],
    properties: {
      person: { type: "string", description: "The person's name" },
      scope: { type: "string", description: "A declared permission code, e.g. hil, accounting, admin" },
      granted: { type: "boolean", description: "true to grant, false to revoke" },
      reason: { type: "string", description: "Why — recorded in the append-only declaration log" },
    },
  },

  // --- Jurisdiction: which body of law this organisation works on ---------
  {
    name: "describe_jurisdiction",
    description:
      "Report the jurisdiction basis this organisation works on (US, EU or ES), what it means, and how many register obligations apply and cannot be resolved to an instrument. Read-only: the basis is a governance setting, not a chat decision.",
    mode: "read", scope: "*", category: "settings",
    required: [],
    properties: {
      outcome: {
        type: "string",
        description: "Optional filter on the resolution outcome, e.g. national_instrument_unmodelled, applies, not_applicable",
      },
    },
  },
  {
    name: "set_jurisdiction_basis",
    description:
      "Change the jurisdiction basis (US / EU / ES). It decides which accounting and audit obligations the platform says this organisation owes, so it is versioned, attributed and needs a reason. Never infer it from a document.",
    mode: "write", scope: ["ceo"], category: "settings",
    required: ["basis", "reason"],
    properties: {
      basis: { type: "string", enum: ["US", "EU", "ES"], description: "The basis of working" },
      reason: { type: "string", description: "Why the basis is being set or changed — recorded in the append-only history" },
    },
  },
  // --- Parties / orders / documents --------------------------------------
  {
    name: "set_vendor_terms",
    description: "Record a vendor's delivery terms (incoterm), freight cost and notes, so landed cost is not silently the quoted price. The prompt instructs Pat to learn this; before this tool it had no way to store it (Debug_1 N4).",
    mode: "write", scope: ["procurement", "accounting", "operations", "ceo"], category: "party",
    required: ["vendor_name", "incoterm"],
    properties: {
      vendor_name: { type: "string", description: "Vendor company name" },
      incoterm: { type: "string", enum: ["EXW", "FCA", "FOB", "CFR", "CIF", "CPT", "CIP", "DAP", "DPU", "DDP"], description: "Incoterms 2020 code" },
      item_sku: { type: "string", description: "Optional: terms for one item rather than the vendor" },
      freight_cost: { type: "string", description: "Known freight cost as a decimal string (money is never a float)" },
      currency: { type: "string", description: "ISO 4217 code for freight_cost" },
      notes: { type: "string", description: "What the vendor said about delivery" },
      source: { type: "string", enum: ["learned", "manual", "quoted"], description: "Where the terms came from (default learned)" },
    },
  },
  {
    name: "create_party",
    description: "Add a new vendor or customer to the pending queue for HIL review (SQLite pending_parties)",
    mode: "write", scope: ["procurement", "accounting", "operations", "ceo"], category: "party",
    required: ["name", "party_type"],
    properties: {
      name: { type: "string", description: "Company name" },
      party_type: { type: "string", enum: ["vendor","customer"], description: "vendor or customer" },
      tax_id: { type: "string", description: "Tax/VAT ID (optional)" },
      payment_terms_days: { type: "number", description: "Payment terms in days (default 30)" },
    },
  },
  {
    name: "create_order",
    // Superseded by the Xdoc catalog: an order is `XDOC.PO`, proposed through
    // propose_document_action so it is schema-validated and workflow-bound.
    // It was unreachable from every intent anyway (no INTENT_TOOLS entry), which
    // made it a latent trap: adding it to an intent later would have created a
    // second way to raise an order that skips validation. Disabled explicitly.
    enabled: false,
    description: "Create a purchase order or sales order document in the system",
    mode: "write", scope: ["ceo", "procurement"], category: "document",
    required: ["direction", "item_name", "quantity", "vendor_name"],
    properties: {
      direction: { type: "string", enum: ["purchase","sales"], description: "purchase (buying) or sales (selling)" },
      item_name: { type: "string", description: "Item/product being ordered" },
      quantity: { type: "number", description: "Quantity" },
      vendor_name: { type: "string", description: "Supplier or customer company name" },
      unit_price: { type: "number", description: "Price per unit (optional)" },
      created_by: { type: "string", description: "Who created this" },
    },
  },
  {
    name: "record_invoice",
    description: "Record a vendor or customer invoice and post it to the ledger. Use when a vendor sends an invoice (payable) or you issue a sales invoice (receivable).",
    mode: "write", scope: ["accounting"], category: "ledger",
    required: ["direction", "party_name", "total_amount"],
    properties: {
      direction: { type: "string", enum: ["payable","receivable"], description: "payable = vendor invoice we owe; receivable = sales invoice a customer owes us" },
      party_name: { type: "string", description: "Vendor (payable) or customer (receivable) name" },
      total_amount: { type: "string", description: "Invoice total as a decimal string, e.g. \"1250.00\" (money is never a float)" },
      source_ref: { type: "string", description: "Invoice number or email reference" },
      linked_order_id: { type: "string", description: "Related order document ID (optional)" },
      linked_movement_ids: { type: "array", items: { type: "string" }, description: "Receipt movement IDs this invoice matches against, for 3-way match variance (optional)" },
      due_date: { type: "string", description: "Payment due date" },
    },
  },
  {
    name: "record_payment",
    description: "Record an outgoing (to vendor) or incoming (from customer) payment and post it to the ledger.",
    mode: "write", scope: ["accounting"], category: "ledger",
    required: ["direction", "party_name", "amount"],
    properties: {
      direction: { type: "string", enum: ["outgoing","incoming"], description: "outgoing = we pay a vendor; incoming = a customer pays us" },
      party_name: { type: "string", description: "Vendor or customer name" },
      amount: { type: "string", description: "Payment amount as a decimal string, e.g. \"1250.00\" (money is never a float)" },
      method: { type: "string", enum: ["wire","ach","check","card","cash"], description: "Payment method" },
      cash_account_code: { type: "string", description: "Cash/bank account code, e.g. 1000, 1002 (default 1000 Operating Cash)" },
      linked_invoice_ids: { type: "array", items: { type: "string" }, description: "Invoice document IDs this payment settles (optional)" },
    },
  },
  {
    name: "record_pi",
    description: "Record a vendor's Proforma Invoice as a NON-posting document — traceable in the Documents tab but it does NOT touch the ledger (the real invoice posts later).",
    mode: "write", scope: ["accounting", "finance"], category: "document",
    required: ["party_name", "item_name", "quantity", "unit_price"],
    properties: {
      party_name: { type: "string", description: "Vendor name (e.g. Bosch Inc)" },
      item_name: { type: "string", description: "Item/product" },
      quantity: { type: "number", description: "Quantity" },
      unit_price: { type: "number", description: "Price per unit" },
      payment_terms: { type: "string", description: "e.g. payment in advance" },
      delivery_terms: { type: "string", description: "e.g. 2 weeks ex-works" },
      valid_until: { type: "string", description: "PI expiry date" },
      source_ref: { type: "string", description: "PI reference number" },
    },
  },

  // --- Queries ------------------------------------------------------------
  {
    name: "get_followups",
    description: "Query existing followups/tasks for a person or all open items",
    mode: "read", scope: "*", category: "query",
    required: [],
    properties: {
      assigned_role: { type: "string", description: "Filter by who it's assigned to (full name like 'Tom Reyes')" },
      status: { type: "string", enum: ["open","in_progress","done","cancelled"], description: "Filter by status (default: open)" },
    },
  },
  {
    name: "get_messages",
    description: "Query messages in someone's inbox",
    mode: "read", scope: "*", category: "query",
    required: [],
    properties: {
      to_role: { type: "string", description: "Filter by who the message is to" },
      from_role: { type: "string", description: "Filter by who sent it" },
      status: { type: "string", enum: ["unread","read","archived"], description: "Filter by status (default: unread)" },
    },
  },
  {
    name: "get_ledger",
    description: "Query the general ledger — account balances, cash position, trial balance. Use this to check money in bank accounts, treasury, or any account.",
    mode: "read", scope: "*", category: "query",
    required: [],
    properties: {
      account_codes: { type: "string", description: "Optional: comma-separated account codes to filter (e.g. '1000,1200' for cash and inventory)" },
    },
  },
  {
    name: "list_pending",
    description: "List all pending objects and parties waiting for HIL or Accounting confirmation",
    mode: "read", scope: "*", category: "query",
    required: [],
    properties: {},
  },
  {
    name: "search_objects",
    description: "Fuzzy-search internal objects and warehouse items by name. Use BEFORE creating a new object or asking a vendor.",
    mode: "read", scope: "*", category: "query",
    required: ["query"],
    properties: {
      query: { type: "string", description: "Name fragment, e.g. front bulb socket" },
    },
  },
  {
    name: "search_parties",
    description: "Search vendors and customers by name from core.parties. Use to find existing vendors before creating a new one.",
    mode: "read", scope: "*", category: "party",
    required: ["query"],
    properties: {
      query: { type: "string", description: "Vendor or customer name fragment" },
    },
  },
  {
    name: "lookup_bom",
    description: "Look up the production BOM for an item (by SKU or item_id) and flatten it to raw-material components with total quantities per unit of the requested item.",
    mode: "read", scope: "*", category: "query",
    required: ["item"],
    properties: {
      item: { type: "string", description: "SKU or item_id" },
    },
  },
  {
    name: "lookup_skill",
    description: "Fetch a skill's full steps + decision points by name. Use when you need the exact procedure for a task (the prompt only carries a one-line skill index by default).",
    mode: "read", scope: "*", category: "query",
    required: ["name"],
    properties: {
      name: { type: "string", description: "Skill name, e.g. 'Purchase Procedure' or 'New Object Approval'" },
    },
  },

  // --- Decisions / gates ---------------------------------------------------
  {
    name: "confirm_object",
    description: "Confirm a pending object or party. HIL (Ink) sets it to 'hil_approved'. Accounting (Priya) sets to 'accounting_approved' which also promotes to PostgreSQL.",
    mode: "write", scope: ["hil", "accounting"], category: "decision",
    required: ["item_id", "status"],
    properties: {
      item_id: { type: "string", description: "The object_id or pending_id to confirm" },
      status: { type: "string", enum: ["hil_approved", "rejected", "accounting_approved"], description: "New status" },
      notes: { type: "string", description: "Confirmation notes" },
    },
  },
  {
    name: "decide",
    description: "Record a decision at an approval gate. Evaluates thresholds/delegation/limits, then appends to the immutable approvals register.",
    mode: "write", scope: ["ceo", "accounting", "finance", "hil"], category: "decision",
    required: ["decision_point_id", "context"],
    properties: {
      decision_point_id: { type: "string", description: "The decision point ID (e.g. dp-purchase-commit)" },
      context: { type: "object", description: "Decision context, e.g. { amount: 850, vendor: 'Bosch Inc' }" },
      decision: { type: "string", enum: ["approved","rejected"], description: "Required only when the gate resolves to 'must'" },
      workflow_id: { type: "string", description: "Workflow instance to link (optional)" },
    },
  },
  {
    name: "delegate",
    description: "Create a temporary approval delegation (e.g. day-off transfer) with a validity window and scope",
    mode: "write", scope: ["ceo"], category: "decision",
    required: ["from_person", "to_person"],
    properties: {
      from_person: { type: "string", description: "Who delegates (role or person id)" },
      to_person: { type: "string", description: "Who receives the authority" },
      decision_points: { type: "array", items: { type: "string" }, description: "Decision points covered, or ['*'] for all" },
      valid_from: { type: "string", description: "ISO start time" },
      valid_to: { type: "string", description: "ISO end time" },
      reason: { type: "string", description: "e.g. day_off" },
      scope: { type: "object", description: "e.g. { amount_max: 500 }" },
    },
  },
  {
    name: "record_outcome",
    description: "Record what happened AFTER a decision (proceeded, postponed, rejected, or modified) so the retriever can surface precedents for repeat decisions",
    mode: "write", scope: ["ceo", "accounting", "finance", "hil"], category: "decision",
    required: ["result"],
    properties: {
      approval_id: { type: "string", description: "The approval_id this outcome is linked to (optional)" },
      workflow_id: { type: "string", description: "The workflow instance ID (optional)" },
      decision_point_id: { type: "string", description: "The decision point ID (optional)" },
      result: { type: "string", enum: ["proceeded", "postponed", "rejected", "modified"], description: "What happened after the decision" },
      reason: { type: "string", description: "Why, e.g. 'CEO postponed: cash plan'" },
      amount: { type: "number", description: "Dollar amount, when relevant" },
    },
  },

  // --- Production items / BOM (Postgres core.items, core.boms, core.bom_lines) ---
  {
    name: "create_item",
    description: "Create a production item in core.items (raw/wip/finished/service). Dedupes by SKU.",
    mode: "write", scope: ["procurement", "warehouse", "production", "operations", "ceo"], category: "object",
    required: ["sku", "description", "item_type"],
    properties: {
      sku: { type: "string", description: "Stock keeping unit" },
      description: { type: "string", description: "Human-readable description" },
      item_type: { type: "string", enum: ["raw", "wip", "finished", "service"], description: "raw = purchased material, wip = subassembly, finished = end product, service" },
      uom: { type: "string", description: "Unit of measure (default EA)" },
      costing_method: { type: "string", enum: ["fifo_lot", "weighted_average", "specific_identification"], description: "Costing method (default weighted_average)" },
      inventory_account_code: { type: "string", description: "Override inventory account code (optional)" },
      cogs_account_code: { type: "string", description: "Override COGS account code (optional)" },
      default_supplier: { type: "string", description: "Default supplier/vendor name (optional, matched to core.parties)" },
    },
  },
  {
    name: "create_bom",
    description: "Create a production BOM (core.boms) for an output item. Dedupes by active BOM.",
    mode: "write", scope: ["production", "operations", "ceo"], category: "object",
    required: ["output_sku"],
    properties: {
      output_sku: { type: "string", description: "SKU of the output (finished/wip) item" },
    },
  },
  {
    name: "add_bom_line",
    description: "Add a component line to a production BOM (core.bom_lines). Upserts by (bom_id, component).",
    mode: "write", scope: ["production", "operations", "ceo"], category: "object",
    required: ["bom_id", "component_sku", "quantity_per"],
    properties: {
      bom_id: { type: "string", description: "The bom_id returned by create_bom" },
      component_sku: { type: "string", description: "SKU of the component item" },
      quantity_per: { type: "number", description: "Quantity of component per unit of output" },
      uom: { type: "string", description: "Unit of measure (default EA)" },
    },
  },
  {
    name: "set_item_supplier",
    description: "Set or update the default supplier for a production item. Learns supplier associations for future procurement.",
    mode: "write", scope: ["procurement", "operations", "ceo"], category: "object",
    required: ["sku", "supplier_name"],
    properties: {
      sku: { type: "string", description: "SKU of the item" },
      supplier_name: { type: "string", description: "Supplier/vendor name (matched to core.parties)" },
    },
  },
  {
    name: "check_stock",
    description: "Check current on-hand stock quantity for one or more items. Returns quantity_remaining from core.batches.",
    mode: "read", scope: "*", category: "object",
    required: [],
    properties: {
      sku: { type: "string", description: "Optional: one SKU or comma-separated SKUs. If omitted, returns ALL items with stock." },
    },
  },
];

function getTool(name) {
  return TOOLS.find((t) => t.name === name) || null;
}

/** OpenAI function-calling schemas (and, later, MCP tool definitions). */
function getToolSchemas() {
  return TOOLS.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: {
        type: "object",
        required: t.required || [],
        properties: t.properties || {},
      },
    },
  }));
}

// Intent → tool name mapping for MCP-based tool filtering.
// Pat detects intent → MCP returns only these tools → prompt shrinks ~55%.

// --- stock movement (P0) -------------------------------------------------------------------------------
// The book side of inventory. It delegates to the Rust stock implementation (receipt/issue/adjustment/
// transfer, FIFO + weighted average); there is no second implementation here. quantity is a decimal STRING
// because a JSON number would arrive through a float.
TOOLS.push({
  name: "record_stock_movement",
  mode: "write",
  scope: ["warehouse", "production", "accounting", "operations", "ceo"],
  category: "inventory",
  description: "Record a stock movement (receipt, issue, adjustment or transfer) against an item and warehouse. Delegates to the Rust ledger core; refuses when the configured core cannot post stock. Quantity is a decimal string.",
  required: ["movement_type", "item_sku", "warehouse_code", "quantity", "currency"],
  properties: {
    movement_type: { type: "string", enum: ["receipt", "issue", "adjustment", "transfer"], description: "Kind of movement" },
    item_sku: { type: "string", description: "SKU of the item (objects.sku)" },
    warehouse_code: { type: "string", description: "Warehouse where the movement happened (destination for receipt/transfer)" },
    from_warehouse_code: { type: "string", description: "Source warehouse — required for a transfer only" },
    quantity: { type: "string", description: "Decimal string, e.g. \"120.0000\"" },
    unit_cost: { type: "string", description: "Decimal string unit cost for a receipt" },
    currency: { type: "string", description: "ISO currency of the movement's value. Required: posting.js otherwise defaults to USD, which put a EUR cost into a USD ledger event (measured)." },
    source_ref: { type: "string", description: "Document or order this movement comes from" },
    context: { type: "string", description: "Accounting context used for the movement account mapping" },
  },
});

const INTENT_TOOLS = {
  purchase_request: [
    "record_stock_movement", "send_message", "start_workflow", "advance_workflow", "decide", "set_vendor_terms",
    "create_party", "record_invoice", "record_payment", "record_pi",
    "search_objects", "get_ledger", "lookup_bom", "create_item",
    "set_item_supplier", "check_stock", "get_followups", "create_party",
    "search_parties", "execute_sourcing_plan",
  ],
  bom_ingestion: [
    "create_item", "create_bom", "add_bom_line", "set_item_supplier",
    "search_objects", "lookup_bom", "start_workflow", "advance_workflow",
    "check_stock",
  ],
  object_discovery: [
    "create_object", "create_relation", "create_party", "search_objects",
    // specs are required before HIL review — without add_spec the object can
    // never clear the completeness gate
    "add_spec",
  ],
  approval: [
    "confirm_object", "hil_approve_all", "advance_workflow", "list_pending",
    "decide",
    // the learning gate and the delegation machinery live here
    "approve_amendment", "list_amendments", "delegate", "record_outcome",
  ],
  workflow: [
    "start_workflow", "advance_workflow", "amend_workflow", "get_followups",
    "send_message", "execute_sourcing_plan",
    "create_followup", "get_messages",
  ],
  ledger: [
    "get_ledger", "record_invoice", "record_payment",
  ],
  // The document intent is the ONE place all document machinery is offered: the
  // harness tools, the Xdoc vocabulary, the registry, statements and registers,
  // the secretary register, retention and the audit export. Nine of these existed
  // in the kernel and were invisible to the model — so it could not discover the
  // Xdoc vocabulary it is required to propose from.
  document: [
    "ingest_document", "get_document_status", "get_document_summary",
    "get_document_artifact", "search_document_content", "get_financial_extraction",
    "validate_financial_document", "propose_document_action",
    "list_xdoc_types", "get_accounting_registry",
    "render_financial_statement", "render_register",
    "get_cost_breakdown", "get_workstation_benchmark", "record_production_report",
    "hs_lookup", "hs_status", "mail_summary", "mail_inbox",
    "get_retention_status", "export_audit_file", "close_period",
    "record_invoice", "record_payment", "search_parties",
  ],
  // The jurisdiction basis is a settings question, not a document question: it decides which
  // obligations the platform reports. Offered here so the model can answer "on which basis are
  // we working?" and, for a governance-scoped user, propose a change — a write the intent
  // filter must not hide, or the tool is unreachable by design.
  // Declaring people and permissions is a governance act; the intent keeps them reachable so the
  // model can report who exists and file the change, and the kernel's "admin" scope decides.
  settings: [
    "describe_jurisdiction", "set_jurisdiction_basis", "get_accounting_registry",
    "list_people", "declare_person", "set_person_role", "grant_person_permission",
  ],
  general: [
    "send_message", "get_followups", "search_objects", "get_ledger",
    "lookup_skill", "check_stock", "create_item",
    "create_party", "list_pending", "lookup_bom", "search_parties",
    "get_document_status", "get_document_summary", "search_document_content",
    "get_financial_extraction",
  ],
  learning: ["amend_workflow", "lookup_skill"],
};

/** Return tool schemas (OpenAI format) filtered by intent. */
function getToolsByIntent(intent) {
  const names = INTENT_TOOLS[intent] || INTENT_TOOLS.general;
  return TOOLS.filter((t) => names.includes(t.name)).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: {
        type: "object",
        required: t.required || [],
        properties: t.properties || {},
      },
    },
  }));
}

/** Return tool schemas in MCP format (inputSchema / JSON Schema). */
function getMcpToolSchemas(intent) {
  const names = INTENT_TOOLS[intent] || INTENT_TOOLS.general;
  return TOOLS.filter((t) => names.includes(t.name)).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: {
      type: "object",
      properties: t.properties || {},
      required: t.required || [],
    },
  }));
}

module.exports = { TOOLS, getTool, getToolSchemas, getToolsByIntent, INTENT_TOOLS, getMcpToolSchemas };
