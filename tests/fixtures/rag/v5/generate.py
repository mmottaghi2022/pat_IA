#!/usr/bin/env python3
"""Matched English/Spanish synthetic business corpus (v5).

Each business fact exists in TWO records: one English, one Spanish, sharing the identifier, supplier,
amount, currency, date and product. A "sibling" record with the same supplier but a different identifier and
amount acts as a distractor. Retrieval that ignores identifiers or amounts is therefore visibly worse, which is
the point: the corpus must be discriminative rather than easy.

Synthetic only. Deterministic (seed + version). No Persian anywhere in this dataset.
"""
import json, hashlib

VERSION, SEED = "v5-matched-1", 20260501
TENANT = "11111111-1111-1111-1111-111111111111"
ORG_A = "aaaaaaaa-0000-0000-0000-00000000000a"

SUPPLIERS = [("Acme Metals", "Acme Metals"), ("Northwind Supplies", "Northwind Suministros"),
             ("Zarrin Alloys", "Zarrin Aleaciones"), ("Iberia Logística", "Iberia Logística"),
             ("Helios Components", "Helios Componentes"), ("Delta Industrial", "Delta Industrial")]
PRODUCTS = [("steel sheet 2mm", "chapa de acero de 2 mm"), ("aluminium coil", "bobina de aluminio"),
            ("copper fittings", "racores de cobre"), ("hydraulic valves", "válvulas hidráulicas"),
            ("industrial bearings", "rodamientos industriales")]
KINDS = ["supplier invoice", "purchase order", "goods receipt", "customer payment", "stock movement"]

def det(*p):
    return int(hashlib.sha256(("|".join(map(str, p)) + str(SEED)).encode()).hexdigest()[:12], 16)

def records(n_facts):
    nodes, facts = [], []
    for i in range(n_facts):
        sup = SUPPLIERS[det("s", i) % len(SUPPLIERS)]
        prod = PRODUCTS[det("p", i) % len(PRODUCTS)]
        kind = KINDS[i % len(KINDS)]
        ident = f"INV-{2000 + i}"
        pid = f"PO-{7000 + i}"
        amount = 1000 + det("a", i) % 9000
        ccy = ["EUR", "USD"][det("c", i) % 2]
        date = f"2026-0{1 + i % 9}-{10 + i % 18}"
        period = f"2026-0{1 + i % 9}"
        # same facts in both languages, realistic phrasing (not word-for-word translation)
        en = (f"Supplier invoice {ident} from {sup[0]} dated {date}, accounting period {period}. "
              f"{prod[0].capitalize()} supplied against purchase order {pid}, net amount {amount}.00 {ccy}, "
              f"payment terms 30 days, received at the main warehouse.")
        es = (f"Factura de proveedor {ident} emitida por {sup[1]} con fecha {date}, periodo contable {period}. "
              f"Suministro de {prod[1]} contra el pedido {pid}, importe neto {amount}.00 {ccy}, "
              f"condiciones de pago a 30 días, entregado en el almacén principal.")
        facts.append({"ident": ident, "po": pid, "amount": amount, "ccy": ccy, "date": date,
                      "period": period, "supplier_en": sup[0], "supplier_es": sup[1],
                      "product_en": prod[0], "product_es": prod[1], "kind": kind,
                      "en_id": f"{TENANT}:{ORG_A}:doc-{ident.lower()}-en",
                      "es_id": f"{TENANT}:{ORG_A}:doc-{ident.lower()}-es"})
        preamble_en = {"document_type": kind, "supplier": sup[0], "identifier": ident, "date": date,
                       "accounting_period": period, "currency": ccy, "amount": f"{amount}.00",
                       "subject": prod[0], "purchase_order": pid}
        preamble_es = {"tipo_documento": kind, "proveedor": sup[1], "identificador": ident, "fecha": date,
                       "periodo_contable": period, "moneda": ccy, "importe": f"{amount}.00",
                       "concepto": prod[1], "pedido": pid}
        nodes.append({"node_id": facts[-1]["en_id"], "text": en, "lang": "en", "entity": ident,
                      "preamble": preamble_en, "org": ORG_A, "kind": "document", "superseded": False})
        nodes.append({"node_id": facts[-1]["es_id"], "text": es, "lang": "es", "entity": ident,
                      "preamble": preamble_es, "org": ORG_A, "kind": "document", "superseded": False})
        # sibling distractor: same supplier and product, different identifier and amount
        alt = 3000 + i
        nodes.append({"node_id": f"{TENANT}:{ORG_A}:doc-alt-{alt}-en", "text": en.replace(ident, f"INV-{alt}").replace(str(amount), str(amount + 731)),
                      "lang": "en", "entity": f"INV-{alt}", "preamble": dict(preamble_en, identifier=f"INV-{alt}", amount=f"{amount+731}.00"),
                      "org": ORG_A, "kind": "document", "superseded": False})
        nodes.append({"node_id": f"{TENANT}:{ORG_A}:doc-alt-{alt}-es", "text": es.replace(ident, f"INV-{alt}").replace(str(amount), str(amount + 731)),
                      "lang": "es", "entity": f"INV-{alt}", "preamble": dict(preamble_es, identificador=f"INV-{alt}", importe=f"{amount+731}.00"),
                      "org": ORG_A, "kind": "document", "superseded": False})
    return nodes, facts

def knowledge():
    pairs = [
        ("proc-approval", "procedure",
         "Approval procedure: a supplier invoice above 10000 EUR requires the finance manager's approval and a three-way match before payment.",
         "Procedimiento de aprobación: una factura de proveedor superior a 10000 EUR requiere la aprobación del director financiero y una conciliación triple antes del pago."),
        ("tax-crossborder", "regulatory",
         "Cross-border supplies are zero-rated for VAT when a valid VAT number is recorded; domestic supplies carry the standard rate.",
         "Las entregas transfronterizas tributan al 0 por ciento de IVA cuando consta un número de IVA válido; las entregas nacionales soportan el tipo general."),
        ("terms-northwind", "knowledge",
         "Northwind Supplies payment terms are 45 days end of month, with a 2 percent early settlement discount within 10 days.",
         "Las condiciones de pago de Northwind Suministros son 45 días fin de mes, con un descuento por pronto pago del 2 por ciento en 10 días."),
    ]
    out = []
    for kid, kind, en, es in pairs:
        out.append({"node_id": f"{TENANT}:{ORG_A}:{kid}-en", "text": en, "lang": "en", "entity": kid,
                    "preamble": {"document_type": kind, "subject": kid}, "org": ORG_A, "kind": kind,
                    "superseded": False})
        out.append({"node_id": f"{TENANT}:{ORG_A}:{kid}-es", "text": es, "lang": "es", "entity": kid,
                    "preamble": {"tipo_documento": kind, "concepto": kid}, "org": ORG_A, "kind": kind,
                    "superseded": False})
    return out

def cases(facts, kn):
    cs = []
    for i, f in enumerate(facts[:10]):
        cs += [
            {"case_id": f"en-en-{i}", "query": f"invoice {f['ident']} from {f['supplier_en']} for {f['product_en']}",
             "q_lang": "en", "e_lang": "en", "kind": "semantic", "expect": [f["en_id"]]},
            {"case_id": f"es-es-{i}", "query": f"factura {f['ident']} de {f['supplier_es']} por {f['product_es']}",
             "q_lang": "es", "e_lang": "es", "kind": "semantic", "expect": [f["es_id"]]},
            {"case_id": f"en-es-{i}", "query": f"invoice {f['ident']} from {f['supplier_en']} for {f['product_en']}",
             "q_lang": "en", "e_lang": "es", "kind": "cross", "expect": [f["es_id"]]},
            {"case_id": f"es-en-{i}", "query": f"factura {f['ident']} de {f['supplier_es']} por {f['product_es']}",
             "q_lang": "es", "e_lang": "en", "kind": "cross", "expect": [f["en_id"]]},
            {"case_id": f"id-{i}", "query": f"{f['ident']}", "q_lang": "en", "e_lang": "both",
             "kind": "identifier", "expect": [f["en_id"], f["es_id"]]},
        ]
    for j, ks in enumerate(["proc-approval", "tax-crossborder", "terms-northwind"]):
        cs += [
            {"case_id": f"kn-en-{j}", "query": "approval procedure for large supplier invoices" if j == 0 else
                ("VAT treatment for cross-border supplies" if j == 1 else "Northwind payment terms and early settlement discount"),
             "q_lang": "en", "e_lang": "en", "kind": "semantic", "expect": [f"{TENANT}:{ORG_A}:{ks}-en"]},
            {"case_id": f"kn-es-{j}", "query": "procedimiento de aprobación de facturas grandes" if j == 0 else
                ("tratamiento de IVA en entregas transfronterizas" if j == 1 else "condiciones de pago de Northwind y descuento por pronto pago"),
             "q_lang": "es", "e_lang": "es", "kind": "semantic", "expect": [f"{TENANT}:{ORG_A}:{ks}-es"]},
            {"case_id": f"kn-x-{j}", "query": ("approval procedure for large supplier invoices" if j == 0 else
                ("VAT treatment for cross-border supplies" if j == 1 else "Northwind payment terms and early settlement discount")),
             "q_lang": "en", "e_lang": "es", "kind": "cross", "expect": [f"{TENANT}:{ORG_A}:{ks}-es"]},
        ]
    return cs

if __name__ == "__main__":
    allnodes, allfacts, allcases = [], [], []
    for n in (24, 120):
        nodes, facts = records(n)
        nodes += knowledge()
        # prefix by construction: the larger corpus contains the smaller one
        allnodes.append(nodes)
        allcases.append(cases(facts, None))
        print(f"n_facts={n}: nodes={len(nodes)} cases={len(cases(facts,None))}")
    json.dump({"version": VERSION, "seed": SEED, "synthetic": True, "sizes": [24, 120],
               "corpora": allnodes, "cases": allcases}, open("corpus.json", "w"), ensure_ascii=False)
