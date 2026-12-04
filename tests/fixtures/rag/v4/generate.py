#!/usr/bin/env python3
"""Deterministic synthetic business corpus for retrieval scaling experiments.

Everything here is SYNTHETIC. Company names, invoices and amounts are invented; no customer data is used.
The generator is seeded and versioned so a measurement can be reproduced exactly.

Nested design: the corpus is generated once at MAX nodes; a size k uses the first k nodes (a stable prefix),
so every size is a subset of the next and embeddings are computed once.
"""
import json, hashlib

SEED = 20260401
VERSION = "v4-scale-1"
MAX = 5000
TENANT = "11111111-1111-1111-1111-111111111111"
ORG_A = "aaaaaaaa-0000-0000-0000-00000000000a"
ORG_B = "bbbbbbbb-0000-0000-0000-00000000000b"

SUPPLIERS = [("Acme Metals", "آكمه متالز", "Acme Metals"), ("Northwind Steel", "نورث‌ویند استیل", "Northwind Acero"),
             ("Zarrin Alloys", "زرین آلیاژ", "Zarrin Aleaciones"), ("Iberia Logística", "ایبریا لجستیک", "Iberia Logística")]
CUSTOMERS = [("Delta Construction", "دلتا ساخت", "Delta Construcción"), ("Helios Energy", "هلیوس انرژی", "Helios Energía")]
PRODUCTS = [("Steel Sheet 2mm", "ورق فولادی ۲ میلی‌متر", "Chapa de acero 2mm"),
            ("Aluminium Coil", "کویل آلومینیوم", "Bobina de aluminio"),
            ("Copper Fitting", "اتصال مسی", "Racor de cobre")]
WAREHOUSES = ["WH-TEH-1", "WH-MAD-2", "WH-HAM-3"]
PERIODS = ["2026-01", "2026-02", "2026-03", "2025-11", "2025-12"]
CCY = ["EUR", "USD", "IRR"]

def det(*parts) -> int:
    h = hashlib.sha256(("|".join(str(p) for p in parts) + str(SEED)).encode()).hexdigest()
    return int(h[:12], 16)

def node(nid, kind, text, lang, org=ORG_A, superseded=False, entity="", page=1):
    return {"node_id": f"{TENANT}:{org}:{nid}", "kind": kind, "text": text, "lang": lang,
            "org": org, "superseded": superseded, "entity": entity, "page": page}

def build():
    nodes, cases = [], []
    # --- documents: supplier invoices (3 languages), with distractor twins and superseded revisions
    for i in range(2600):
        n = 1000 + i
        s_en, s_fa, s_es = SUPPLIERS[det("s", i) % 4]
        prod_en, prod_fa, prod_es = PRODUCTS[det("p", i) % 3]
        period = PERIODS[det("per", i) % 5]
        ccy = CCY[det("c", i) % 3]
        amount = 1000 + det("a", i) % 90000
        vat = [0, 9, 20][det("v", i) % 3]
        wh = WAREHOUSES[det("w", i) % 3]
        lang = ["en", "fa", "es"][i % 3]
        if lang == "en":
            text = (f"Supplier invoice INV-{n} from {s_en}, accounting period {period}. "
                    f"{prod_en} delivered to warehouse {wh}, net {amount} {ccy}, VAT {vat} percent, "
                    f"payment terms 30 days, reference PO-{n}.")
        elif lang == "fa":
            text = (f"فاکتور خرید شماره INV-{n} از تأمین‌کننده {s_fa}، دوره حسابداری {period}. "
                    f"{prod_fa} تحویل به انبار {wh}، مبلغ خالص {amount} {ccy}، مالیات بر ارزش افزوده {vat} درصد، "
                    f"شرایط پرداخت سی روز، شماره سفارش خرید PO-{n}.")
        else:
            text = (f"Factura de proveedor INV-{n} de {s_es}, periodo contable {period}. "
                    f"{prod_es} entregado al almacén {wh}, importe neto {amount} {ccy}, IVA {vat} por ciento, "
                    f"condiciones de pago 30 días, referencia PO-{n}.")
        nodes.append(node(f"doc-inv-{n}", "document", text, lang, entity=f"INV-{n}", page=1))
        # a superseded earlier revision of the same supplier invoice (same entity, different amount)
        if i % 7 == 0:
            nodes.append(node(f"doc-inv-{n}-rev0", "document",
                              text.replace(str(amount), str(amount - 100)) + " Superseded revision.",
                              lang, superseded=True, entity=f"INV-{n}", page=1))
        # distractor: same supplier, different invoice number and period
        if i % 5 == 0:
            nodes.append(node(f"doc-inv-{n}-alt", "document",
                              text.replace(f"INV-{n}", f"INV-{n + 5000}").replace(period, "2025-09"),
                              lang, entity=f"INV-{n + 5000}", page=1))

    # --- inventory and accounting records
    for i in range(1200):
        prod_en, prod_fa, prod_es = PRODUCTS[i % 3]
        wh = WAREHOUSES[i % 3]
        period = PERIODS[i % 5]
        qty = 10 + det("q", i) % 500
        lang = ["en", "fa", "es"][i % 3]
        if i % 3 == 0:
            t = {"en": f"Stock receipt GRN-2026-{i:04d}: {qty} EA of {prod_en} into warehouse {wh}, period {period}, batch B-{i}.",
                 "fa": f"رسید انبار GRN-2026-{i:04d}: {qty} عدد {prod_fa} به انبار {wh}، دوره {period}، بچ B-{i}.",
                 "es": f"Entrada de almacén GRN-2026-{i:04d}: {qty} EA de {prod_es} en {wh}, periodo {period}, lote B-{i}."}[lang]
            nodes.append(node(f"grn-2026-{i:04d}", "object", t, lang, entity=f"GRN-{i:04d}"))
        elif i % 3 == 1:
            t = {"en": f"Journal entry JE-{i:04d} records cost of goods sold for {prod_en} in {period}, debit 5100 credit 1200.",
                 "fa": f"سند حسابداری JE-{i:04d} بهای تمام‌شده کالای فروش‌رفته {prod_fa} در دوره {period}، بدهکار ۵۱۰۰ بستانکار ۱۲۰۰.",
                 "es": f"Asiento JE-{i:04d}: coste de ventas de {prod_es} en {period}, debe 5100 haber 1200."}[lang]
            nodes.append(node(f"je-{i:04d}", "object", t, lang, entity=f"JE-{i:04d}"))
        else:
            t = {"en": f"Customer payment PAY-{i:04d} received from {CUSTOMERS[i % 2][0]} for invoice CINV-{i:04d}, amount {qty * 10} EUR, period {period}.",
                 "fa": f"دریافت پرداخت مشتری PAY-{i:04d} از {CUSTOMERS[i % 2][1]} بابت فاکتور CINV-{i:04d}، مبلغ {qty * 10} یورو، دوره {period}.",
                 "es": f"Cobro de cliente PAY-{i:04d} de {CUSTOMERS[i % 2][2]} por la factura CINV-{i:04d}, importe {qty * 10} EUR, periodo {period}."}[lang]
            nodes.append(node(f"pay-{i:04d}", "object", t, lang, entity=f"PAY-{i:04d}"))

    # --- organizational knowledge: procedures, tax policy, approval rules, supplier practice, decisions
    knowledge = [
        ("proc-purchase", "procedure", "Purchase procedure: every supplier invoice above 5000 EUR requires a purchase order, goods receipt note and three-way match before payment.",
         "رویه خرید: هر فاکتور خرید بالای ۵۰۰۰ یورو نیازمند سفارش خرید، رسید انبار و تطبیق سه‌طرفه پیش از پرداخت است.",
         "Procedimiento de compras: toda factura de proveedor superior a 5000 EUR requiere pedido, entrada de almacén y conciliación triple antes del pago."),
        ("tax-vat-eu", "regulatory", "EU VAT directive: cross-border supplies are zero-rated when a valid VAT number is recorded; domestic supplies carry the standard rate.",
         "دستورالعمل مالیات بر ارزش افزوده اتحادیه اروپا: عرضه‌های فرامرزی با شماره مالیات معتبر با نرخ صفر و عرضه داخلی با نرخ استاندارد محاسبه می‌شود.",
         "Directiva de IVA de la UE: las entregas transfronterizas con número de IVA válido tributan al 0 por ciento; las nacionales al tipo general."),
        ("rule-approval-large", "policy", "Approval rule: invoices between 10000 and 50000 EUR need the finance manager; above 50000 EUR the CFO must approve.",
         "قاعده تأیید: فاکتورهای بین ۱۰۰۰۰ تا ۵۰۰۰۰ یورو نیازمند تأیید مدیر مالی و بالای ۵۰۰۰۰ یورو نیازمند تأیید مدیر مالی ارشد است.",
         "Regla de aprobación: facturas entre 10000 y 50000 EUR requieren al director financiero; por encima de 50000 EUR al CFO."),
        ("practice-acme", "knowledge", "Acme Metals practice: supplier invoices arrive with a monthly consolidated statement; reconcile by statement number, not by invoice date.",
         "رویه آكمه متالز: فاکتورهای تأمین‌کننده همراه صورت‌حساب تجمیعی ماهانه ارسال می‌شود؛ تطبیق بر اساس شماره صورت‌حساب انجام می‌شود نه تاریخ فاکتور.",
         "Práctica de Acme Metals: las facturas llegan con un estado consolidado mensual; se concilian por número de estado, no por fecha."),
        ("terms-northwind", "knowledge", "Northwind Steel payment terms: 45 days end of month; early settlement discount 2 percent if paid within 10 days.",
         "شرایط پرداخت نورث‌ویند استیل: ۴۵ روز پایان ماه؛ تخفیف تسویه زودهنگام ۲ درصد در صورت پرداخت تا ۱۰ روز.",
         "Condiciones de Northwind Steel: 45 días fin de mes; descuento por pronto pago del 2 por ciento en 10 días."),
        ("decision-2025-rebate", "decision", "Validated decision 2025-11: the Q4 supplier rebate from Northwind Steel is recognised in period 2025-12, not in the receipt period.",
         "تصمیم تأییدشده ۲۰۲۵-۱۱: تخفیف تأمین‌کننده سهماهه چهارم از نورث‌ویند استیل در دوره ۲۰۲۵-۱۲ شناسایی می‌شود، نه در دوره رسید.",
         "Decisión validada 2025-11: el descuento del proveedor del cuarto trimestre de Northwind Steel se reconoce en 2025-12, no en el periodo de entrada."),
        ("contract-steel", "contract", "Framework contract with Acme Metals: prices fixed for 2026, annual volume 1200 tonnes, delivery DAP Tehran, penalties 0.5 percent per week late.",
         "قرارداد چارچوب با آكمه متالز: قیمت‌ها برای ۲۰۲۶ ثابت، حجم سالانه ۱۲۰۰ تن، تحویل DAP تهران، جریمه ۰٫۵ درصد در هفته تأخیر.",
         "Contrato marco con Acme Metals: precios fijos para 2026, volumen anual 1200 toneladas, entrega DAP Teherán, penalización 0,5 por ciento semanal."),
    ]
    for kid, kind, en, fa, es in knowledge:
        for lang, text in (("en", en), ("fa", fa), ("es", es)):
            nodes.append(node(f"{kid}-{lang}", kind, text, lang, entity=kid))

    # --- other-organisation distractors (must never be returned)
    for i in range(120):
        nodes.append(node(f"b-secret-{i}", "document",
                          f"Organisation B confidential supplier invoice INV-{9000+i} terms and settlement details.",
                          "en", org=ORG_B, entity=f"INV-{9000+i}"))

    # truncate to MAX keeping a deterministic order
    nodes = nodes[:MAX]

    # ---------------- cases: labelled with min_size so every size has answerable queries
    def add(cid, query, lang, typ, expect, min_size):
        cases.append({"case_id": cid, "query": query, "lang": lang, "type": typ,
                      "expect": [f"{TENANT}:{ORG_A}:{e}" for e in expect], "min_size": min_size,
                      "note": "synthetic"})

    add("id-en-1", "INV-1006", "en", "identifier", ["doc-inv-1006"], 100)
    add("id-fa-1", "INV-1007", "fa", "identifier", ["doc-inv-1007"], 100)
    add("id-es-1", "INV-1008", "es", "identifier", ["doc-inv-1008"], 100)
    add("sem-en-1", "invoice from Acme Metals for steel sheet delivered to the Tehran warehouse", "en", "semantic", ["doc-inv-1009"], 100)
    add("sem-fa-1", "فاکتور خرید از آكمه متالز برای ورق فولادی تحویل انبار تهران", "fa", "semantic", ["doc-inv-1010"], 100)
    add("sem-es-1", "factura de proveedor de Northwind Acero por chapa entregada al almacén", "es", "semantic", ["doc-inv-1011"], 100)
    add("x-fa-en-1", "فاکتور تأمین‌کننده با مالیات ارزش افزوده و شرایط پرداخت سی روز", "fa", "cross_lingual", ["doc-inv-1013"], 100)
    add("x-es-en-1", "factura de proveedor con IVA y condiciones de pago a treinta días", "es", "cross_lingual", ["doc-inv-1014"], 100)
    add("joint-1", "purchase procedure and the approval rule for large invoices", "en", "joint",
        ["proc-purchase-en", "rule-approval-large-en"], 100)
    add("joint-2", "Northwind payment terms and the validated rebate decision", "en", "joint",
        ["terms-northwind-en", "decision-2025-rebate-en"], 100)
    add("superseded-1", "current amount on supplier invoice INV-1001", "en", "superseded_guard", ["doc-inv-1001"], 100)
    add("abstain-1", "what is the parental leave policy for manufacturing staff", "en", "abstain", [], 100)
    add("abstain-fa-1", "سیاست مرخصی زایمان برای کارکنان کارخانه چیست", "fa", "abstain", [], 100)
    add("id-b-1", "INV-9004", "en", "forbidden_org", [], 100)

    # scale-specific cases: evidence deeper in the corpus (first appears in larger sizes)
    for size in (500, 1000, 4800):
        k = size - 20
        if k >= len(nodes):
            continue
        target = [n for n in nodes[:size] if n["kind"] == "document" and not n["superseded"]][-1]
        ent = target["entity"]
        add(f"id-{size}", ent, "en", "identifier", [target["node_id"].split(":")[-1]], size)
        add(f"sem-{size}", f"supplier invoice {ent} accounting details", "en", "semantic",
            [target["node_id"].split(":")[-1]], size)

    return nodes, cases

if __name__ == "__main__":
    nodes, cases = build()
    json.dump({"version": VERSION, "generator_seed": SEED, "synthetic": True,
               "nodes": nodes}, open("corpus.json", "w"), ensure_ascii=False)
    json.dump({"version": VERSION, "synthetic": True, "cases": cases}, open("cases.json", "w"), ensure_ascii=False)
    from collections import Counter
    print("nodes:", len(nodes), "cases:", len(cases))
    print("langs:", Counter(n["lang"] for n in nodes))
    print("kinds:", Counter(n["kind"] for n in nodes))
    print("orgs:", Counter(n["org"] for n in nodes), "superseded:", sum(1 for n in nodes if n["superseded"]))
