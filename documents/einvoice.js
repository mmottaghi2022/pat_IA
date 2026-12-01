// ============================================================================
// Structured e-invoices — EN 16931 / Peppol BIS / UBL and CII.
//
// A UBL or CII invoice is not a scan. It already states its amounts, its tax
// categories and its identifiers as data, so running it through OCR would be
// inventing uncertainty that the file does not have — and it would lose the
// information a PDF never carries, like the VAT category per line.
//
// So the file is RENDERED, not converted: this module turns the structured facts
// into the same DoclingDocument shape the rest of the harness consumes (text
// blocks + a table), which means the extractor, the index, the validation and the
// Xdoc assembly all work unchanged. One extraction path, two input formats.
//
// What it deliberately does NOT do:
//   · validate the XML against the EN 16931 schematron. That is a separate gate
//     (and a large rule set); this module reports what it could read and refuses
//     to invent what it could not.
//   · accept a document whose root it does not recognise. An unknown XML is not
//     guessed at — it goes back to the operator.
// ============================================================================

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const unescapeXml = (s) =>
  String(s || "").replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, code) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return XML_ENTITIES[code.toLowerCase()] ?? m;
  });

/** First element with this local name, namespace prefix ignored. */
function first(xml, localName) {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${localName}>`, "i");
  const m = re.exec(xml);
  return m ? unescapeXml(m[1]).trim() : null;
}

/** Every element with this local name. */
function all(xml, localName) {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${localName}>`, "gi");
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push(unescapeXml(m[1]).trim());
  return out;
}

/** The inner XML of every element with this local name (for nested blocks). */
function blocks(xml, localName) {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${localName}>`, "gi");
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

function attribute(xml, localName, attr) {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${localName}\\b[^>]*\\b${attr}="([^"]*)"`, "i");
  const m = re.exec(xml);
  return m ? m[1] : null;
}

// --- detection --------------------------------------------------------------
/**
 * @returns {{format:string, profile:string|null, root:string}|null}
 */
function detect(buffer) {
  const head = Buffer.isBuffer(buffer) ? buffer.slice(0, 4096).toString("utf8") : String(buffer || "").slice(0, 4096);
  if (!/<(?:[A-Za-z0-9_.-]+:)?(Invoice|CreditNote|CrossIndustryInvoice)\b/i.test(head)) return null;

  const root = /<(?:[A-Za-z0-9_.-]+:)?(Invoice|CreditNote|CrossIndustryInvoice)\b/i.exec(head)[1].toLowerCase();
  const format = root === "crossindustryinvoice" ? "cii" : root === "creditnote" ? "ubl_creditnote" : "ubl_invoice";
  const customization = /urn:[a-z0-9:._-]*peppol[a-z0-9:._-]*/i.exec(head)?.[0] || null;
  return { format, profile: customization, root };
}

// --- UBL --------------------------------------------------------------------
function party(xml, elementName) {
  const block = blocks(xml, elementName)[0] || "";
  const name = first(block, "Name") || first(blocks(block, "PartyName")[0] || "", "Name");
  // Peppol puts the VAT number in PartyTaxScheme/CompanyID, CII in an ID element.
  const taxScheme = blocks(block, "PartyTaxScheme")[0] || "";
  const vatId = first(taxScheme, "CompanyID") || first(block, "CompanyID");
  const endpoint = first(block, "EndpointID");
  return { name: name || endpoint || null, vat_id: vatId || null, endpoint: endpoint || null };
}

function ublLines(xml) {
  const lines = [];
  for (const block of blocks(xml, "InvoiceLine").concat(blocks(xml, "CreditNoteLine"))) {
    const item = blocks(block, "Item")[0] || "";
    const price = blocks(block, "Price")[0] || "";
    const quantity = first(block, "InvoicedQuantity") || first(block, "CreditedQuantity");
    const sku = first(blocks(item, "SellersItemIdentification")[0] || "", "ID") || first(blocks(item, "StandardItemIdentification")[0] || "", "ID");
    const category = first(blocks(block, "ClassifiedTaxCategory")[0] || "", "ID");
    const rate = first(blocks(block, "ClassifiedTaxCategory")[0] || "", "Percent");
    lines.push({
      description: first(item, "Name") || first(item, "Description") || sku || "(unnamed item)",
      sku: sku || null,
      quantity: quantity || null,
      unit_price: first(price, "PriceAmount") || null,
      amount: first(block, "LineExtensionAmount") || null,
      vat_category: category || null,
      vat_rate: rate || null,
      uom: attribute(block, /InvoicedQuantity|CreditedQuantity/.source, "unitCode") || null,
    });
  }
  return lines;
}

function parseUbl(xml, meta) {
  const supplier = party(xml, "AccountingSupplierParty");
  const customer = party(xml, "AccountingCustomerParty");
  const totals = blocks(xml, "LegalMonetaryTotal")[0] || "";
  const taxTotal = blocks(xml, "TaxTotal")[0] || "";
  const orderReference = first(blocks(xml, "OrderReference")[0] || "", "ID");
  const lines = ublLines(xml);

  return {
    meta,
    document_type: meta.format === "ubl_creditnote" ? "credit_note" : "supplier_invoice",
    facts: {
      invoice_number: first(xml, "ID") || first(xml, "InvoiceNumber") || null,
      invoice_date: first(xml, "IssueDate") || null,
      due_date: first(xml, "DueDate") || null,
      tax_point_date: first(xml, "TaxPointDate") || null,
      order_reference: orderReference || null,
      supplier_name: supplier.name,
      supplier_tax_id: supplier.vat_id,
      customer_name: customer.name,
      customer_tax_id: customer.vat_id,
      currency: first(xml, "DocumentCurrencyCode") || first(xml, "CurrencyCode") || null,
      net_amount: first(totals, "LineExtensionAmount") || first(totals, "TaxExclusiveAmount"),
      tax_amount: first(taxTotal, "TaxAmount"),
      gross_amount: first(totals, "TaxInclusiveAmount") || first(totals, "PayableAmount"),
      payable_amount: first(totals, "PayableAmount"),
      lines,
    },
  };
}

// --- CII --------------------------------------------------------------------
function parseCii(xml, meta) {
  const seller = blocks(xml, "SellerTradeParty")[0] || "";
  const buyer = blocks(xml, "BuyerTradeParty")[0] || "";
  const settlement = blocks(xml, "ApplicableTradeSettlementAgreement")[0] || "";
  const monetary = blocks(xml, "SpecifiedTradeSettlementHeaderMonetarySummation")[0] || "";
  const tradeTax = blocks(monetary, "TaxTotalAmount")[0] || "";
  const lines = [];

  for (const block of blocks(xml, "IncludedSupplyChainTradeLineItem")) {
    const product = blocks(block, "SpecifiedTradeProduct")[0] || "";
    const agreement = blocks(block, "SpecifiedLineTradeAgreement")[0] || "";
    const delivery = blocks(block, "SpecifiedLineTradeDelivery")[0] || "";
    const settlementLine = blocks(block, "SpecifiedLineTradeSettlement")[0] || "";
    const price = blocks(agreement, "NetPriceProductTradePrice")[0] || "";
    lines.push({
      description: first(product, "Name") || first(product, "Description") || "(unnamed item)",
      sku: first(product, "GlobalID") || first(product, "SellerAssignedID"),
      quantity: first(delivery, "BilledQuantity"),
      unit_price: first(price, "ChargeAmount"),
      amount: first(settlementLine, "LineTotalAmount"),
      vat_category: first(blocks(settlementLine, "ApplicableTradeTax")[0] || "", "CategoryCode"),
      vat_rate: first(blocks(settlementLine, "ApplicableTradeTax")[0] || "", "RateApplicablePercent"),
      uom: null,
    });
  }

  return {
    meta,
    document_type: "supplier_invoice",
    facts: {
      invoice_number: first(xml, "ExchangedDocument") ? first(blocks(xml, "ExchangedDocument")[0], "ID") : null,
      invoice_date: first(blocks(xml, "ExchangedDocument")[0] || "", "IssueDateTime")?.slice(0, 8) || null,
      due_date: first(settlement, "DueDateDateTime")?.slice(0, 8) || null,
      order_reference: first(blocks(xml, "BuyerOrderReferencedDocument")[0] || "", "IssuerAssignedID"),
      supplier_name: first(seller, "Name"),
      supplier_tax_id: first(blocks(seller, "SpecifiedTaxRegistration")[0] || "", "ID"),
      customer_name: first(buyer, "Name"),
      customer_tax_id: first(blocks(buyer, "SpecifiedTaxRegistration")[0] || "", "ID"),
      currency: first(settlement, "InvoiceCurrencyCode"),
      net_amount: first(monetary, "LineTotalAmount") || first(monetary, "TaxBasisTotalAmount"),
      tax_amount: first(monetary, "TaxTotalAmount"),
      gross_amount: first(monetary, "GrandTotalAmount") || first(monetary, "TotalPrepaidAmount"),
      payable_amount: first(monetary, "DuePayableAmount"),
      lines,
    },
  };
}

// --- rendering --------------------------------------------------------------
/**
 * Render the structured facts into the labels the heuristic extractor knows.
 *
 * This is not a screenshot: it is the same information written in the form the
 * existing pipeline reads, so a UBL invoice and a PDF invoice are extracted by the
 * same code — and a disagreement between them would show up as a disagreement,
 * not as two silent dialects.
 */
function renderMarkdown(parsed) {
  const f = parsed.facts;
  const lines = [];
  lines.push(`Document type: ${parsed.document_type}`);
  lines.push(`Document number: ${f.invoice_number || ""}`);
  lines.push(`Invoice No ${f.invoice_number || ""}`);
  if (f.invoice_date) lines.push(`Invoice Date ${f.invoice_date}`);
  if (f.due_date) lines.push(`Due Date ${f.due_date}`);
  if (f.tax_point_date) lines.push(`Chargeable event date: ${f.tax_point_date}`);
  if (f.order_reference) lines.push(`Purchase Order ${f.order_reference}`);
  lines.push(`Supplier: ${f.supplier_name || ""}`);
  if (f.customer_name) lines.push(`Bill To: ${f.customer_name}`);
  if (f.supplier_tax_id) lines.push(`Supplier VAT ID ${f.supplier_tax_id}`);
  if (f.customer_tax_id) lines.push(`Recipient VAT ID ${f.customer_tax_id}`);
  lines.push(`Currency: ${f.currency || ""}`);

  // A reverse-charge / intra-community supply is stated by its category code; the
  // extractor looks for the words, so the codes are spelled out.
  const categories = [...new Set((f.lines || []).map((l) => l.vat_category).filter(Boolean))];
  if (categories.includes("AE")) lines.push("VAT: REVERSE CHARGE (Art 196, Dir. 2006/112/EC)");
  if (categories.includes("K")) lines.push("VAT: INTRA-COMMUNITY SUPPLY (Art 138) · REVERSE CHARGE");
  if (categories.includes("G")) lines.push("VAT: EXPORT OUTSIDE THE EU");

  if (f.net_amount) lines.push(`Net Amount ${f.currency || ""} ${f.net_amount}`);
  if (f.tax_amount) lines.push(`VAT ${f.currency || ""} ${f.tax_amount}`);
  if (f.gross_amount) lines.push(`Total Due ${f.currency || ""} ${f.gross_amount}`);
  return lines.join("\n");
}

/**
 * The rows as Docling tables. The table scanner needs a header and a row per line,
 * with quantity and price columns, or it will read the description as an amount.
 */
function renderTable(parsed) {
  const f = parsed.facts;
  return {
    self_ref: "#/tables/0",
    label: "table",
    prov: [{ page_no: 1 }],
    data: {
      num_rows: (f.lines || []).length + 1,
      num_cols: 6,
      table_cells: [
        ...["Item", "Description", "Quantity", "UOM", "Unit Price", "Amount"].map((text, i) => ({ text, start_row_offset_idx: 0, start_col_offset_idx: i, row_span: 1, col_span: 1, column_header: true })),
        ...(f.lines || []).flatMap((l, row) =>
          [
            l.sku || "",
            l.description || "",
            l.quantity || "",
            l.uom || "EA",
            l.unit_price || "",
            l.amount || "",
          ].map((text, i) => ({ text: String(text), start_row_offset_idx: row + 1, start_col_offset_idx: i, row_span: 1, col_span: 1, column_header: false }))
        ),
      ],
    },
  };
}

/** The DoclingDocument shape the rest of the harness expects. */
function toDoclingJson(parsed, markdown) {
  const texts = markdown.split("\n").filter(Boolean).map((text, i) => ({
    self_ref: `#/texts/${i}`,
    label: "text",
    text,
    prov: [{ page_no: 1 }],
  }));
  return {
    schema_name: "DoclingDocument",
    version: "einvoice-render-1",
    origin: { mimetype: "application/xml", filename: parsed.meta.filename || null },
    pages: { "1": { page_no: 1, size: { width: 595, height: 842 } } },
    body: { self_ref: "#/body", children: texts.map((t) => ({ $ref: t.self_ref })) },
    texts,
    tables: [renderTable(parsed)],
    pictures: [],
  };
}

/**
 * Parse and render a structured invoice.
 * @returns {{conversion:object}|{error:{code:string, message:string}}}
 */
function toConversion(buffer, filename = null) {
  const meta = detect(buffer);
  if (!meta) return { error: { code: "NOT_A_STRUCTURED_INVOICE", message: "the XML root is not UBL Invoice/CreditNote or CII CrossIndustryInvoice" } };

  const xml = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer);
  const parsed = meta.format === "cii" ? parseCii(xml, { ...meta, filename }) : parseUbl(xml, { ...meta, filename });
  const markdown = renderMarkdown(parsed);

  return {
    parsed,
    conversion: {
      markdown,
      json: toDoclingJson(parsed, markdown),
      pageCount: 1,
      provenance: {
        converter: "einvoice-ubl",
        converter_version: "1.0.0",
        parser_version: `${meta.format}${meta.profile ? `:${meta.profile}` : ""}`,
        model_artifact: null,
        endpoint: "local://einvoice",
        config: { format: meta.format, profile: meta.profile, rendering: "en16931-to-docling" },
        duration_ms: 0,
        warnings: parsed.facts.lines?.length ? [] : [{ code: "NO_LINES_PARSED", message: "no invoice line could be read from the XML" }],
      },
    },
  };
}

const isStructured = (buffer, filename = "") => {
  const ext = String(filename).toLowerCase().split(".").pop();
  if (!["xml", "ubl", "cii", "cii.xml"].includes(ext) && ext !== "xml") return false;
  return detect(buffer) !== null;
};

module.exports = { detect, toConversion, isStructured, renderMarkdown, renderTable, first, all, blocks, unescapeXml };
