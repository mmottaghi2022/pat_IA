#!/usr/bin/env python3
"""Generate four synthetic invoice PDFs with controlled table geometry.

SYNTHETIC TEST ASSETS. These are not customer documents and must never be presented as real ones.
Ground truth is defined in ground-truth.json by hand, independently of Docling.

A  ruled table        - visible horizontal and vertical rules
B  borderless table   - same content, aligned columns, no rules
C  wrapped + headers  - a two-line description, uneven row heights, repeated header (multi-page)
D  multipage table    - rows on both pages, repeated header, different row positions on page 2
"""
import json, os

W, H = 595, 842
FONT = "/F1"

class Pdf:
    def __init__(self):
        self.pages = []          # list of content streams (bytes)

    def new_page(self, ops):
        self.pages.append(ops)

    def build(self):
        objs = []
        def add(b):
            objs.append(b if isinstance(b, bytes) else b.encode("latin-1"))
            return len(objs)  # 1-based object number

        catalog_id = 1
        pages_id = 2
        font_id = 3
        # reserve ids
        objs = [b"", b"", b""]
        # object 3 is the font; reserve it in place rather than appending a fourth object
        objs[2] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
        page_ids, content_ids = [], []
        for content in self.pages:
            cid = add(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
            content_ids.append(cid)
        for cid in content_ids:
            pid = add("<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %d %d] /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>"
                      % (pages_id, W, H, font_id, cid))
            page_ids.append(pid)
        objs[0] = b"<< /Type /Catalog /Pages %d 0 R >>" % pages_id
        objs[1] = ("<< /Type /Pages /Kids [%s] /Count %d >>" % (" ".join("%d 0 R" % i for i in page_ids), len(page_ids))).encode()

        out = bytearray(b"%PDF-1.4\n")
        offsets = [0]
        for i, o in enumerate(objs, 1):
            offsets.append(len(out))
            out += b"%d 0 obj\n" % i + (o if isinstance(o, bytes) else o.encode()) + b"\nendobj\n"
        xref_pos = len(out)
        out += b"xref\n0 %d\n" % (len(objs) + 1)
        out += b"0000000000 65535 f \n"
        for off in offsets[1:]:
            out += b"%010d 00000 n \n" % off
        out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref_pos)
        return bytes(out)


def text(x, y, s, size=9):
    s = s.replace("\\", r"\\").replace("(", r"\(").replace(")", r"\)")
    return f"BT {FONT} {size} Tf 1 0 0 1 {x} {y} Tm ({s}) Tj ET\n".encode("latin-1")


def rule(x1, y1, x2, y2):
    return f"{x1} {y1} m {x2} {y2} l S\n".encode()


COLS = [42, 300, 360, 430]      # description, qty, unit, amount
HEADER = ["Description", "Qty", "Unit", "Amount"]

INVOICE_HEAD = [
    ("Acme Metals", 42, 790), ("INVOICE", 42, 776), ("Invoice No. INV-9001", 300, 776),
    ("Invoice Date: 2026-05-04", 42, 762), ("Due Date: 2026-06-03", 300, 762),
    ("Vendor: Acme Metals", 42, 748), ("Bill To: Pat Industries", 300, 748),
]
FOOTER = [("Subtotal: 925.00 USD", 380, 120), ("Tax: 74.00 USD", 380, 108), ("Total: 999.00 USD", 380, 96)]

ROWS_A = [("Steel bracket 40mm", "100", "4.00", "400.00"),
          ("Mounting plate", "50", "8.00", "400.00"),
          ("Fastener kit", "50", "2.50", "125.00")]


def header_block(y):
    out = b""
    for label, x in zip(HEADER, COLS):
        out += text(x, y, label)
    return out


def row_block(y, row):
    out = b""
    for val, x in zip(row, COLS):
        out += text(x, y, val)
    return out


def invoice_page(rows, with_rules, y0=700, row_h=16, ruled_rows=None, header=True):
    ops = b""
    for s, x, y in INVOICE_HEAD:
        ops += text(x, y, s)
    if header:
        ops += header_block(y0 + 12)
    y = y0
    for row in rows:
        ops += row_block(y, row)
        y -= row_h
    if with_rules:
        top, bottom = y0 + 20, y - row_h + 12
        for yy in [top, bottom]:
            ops += rule(36, yy, 560, yy)
        for i in range(len(rows) + 1):
            yy = y0 + 4 - i * row_h
            ops += rule(36, yy, 560, yy)
        for x in [36, 292, 352, 422, 560]:
            ops += rule(x, top, x, bottom)
    for s, x, y in FOOTER:
        ops += text(x, y, s)
    return ops


def main():
    # A — ruled table
    a = Pdf(); a.new_page(invoice_page(ROWS_A, with_rules=True))
    # B — borderless, same content and alignment
    b = Pdf(); b.new_page(invoice_page(ROWS_A, with_rules=False))
    # C — wrapped description (second line is part of row 1), uneven heights, repeated header on page 2
    ops1 = text(42, 790, "Acme Metals") + text(42, 776, "INVOICE") + text(300, 776, "Invoice No. INV-9003")
    ops1 += text(42, 762, "Invoice Date: 2026-05-04") + text(300, 762, "Due Date: 2026-06-03")
    ops1 += header_block(712)
    ops1 += text(COLS[0], 700, "Steel bracket 40mm with")          # wrapped line 1
    ops1 += text(COLS[0], 688, "reinforcing flange")               # wrapped line 2 (same row)
    ops1 += text(COLS[1], 700, "100") + text(COLS[2], 700, "4.00") + text(COLS[3], 700, "400.00")
    ops1 += row_block(660, ("Mounting plate", "50", "8.00", "400.00"))   # uneven gap
    ops1 += text(380, 120, "Subtotal: 800.00 USD") + text(380, 108, "Tax: 64.00 USD") + text(380, 96, "Total: 864.00 USD")
    c = Pdf(); c.new_page(ops1)
    ops2 = text(42, 790, "Acme Metals") + text(42, 776, "INVOICE (continued)") + text(300, 776, "Invoice No. INV-9003")
    ops2 += header_block(748)                                      # repeated header
    ops2 += row_block(730, ("Fastener kit", "50", "2.50", "125.00"))
    c.new_page(ops2)
    # D — multipage table with repeated header, different row positions on page 2
    d = Pdf()
    p1 = text(42, 790, "Acme Metals") + text(42, 776, "INVOICE") + text(300, 776, "Invoice No. INV-9004")
    p1 += header_block(752)
    p1 += row_block(736, ("Steel bracket 60mm", "120", "5.25", "630.00"))
    p1 += row_block(716, ("Reinforced hinge", "40", "12.50", "500.00"))
    d.new_page(p1)
    p2 = text(42, 790, "Acme Metals") + text(42, 776, "INVOICE (continued)") + text(300, 776, "Invoice No. INV-9004")
    p2 += header_block(700)
    p2 += row_block(680, ("Powder coat finish", "160", "1.75", "280.00"))
    p2 += row_block(640, ("Assembly labour", "8", "45.00", "360.00"))   # different spacing
    p2 += text(380, 100, "Subtotal: 1770.00 USD") + text(380, 88, "Tax: 141.60 USD") + text(380, 76, "Total: 1911.60 USD")
    d.new_page(p2)

    for name, pdf in (("A-ruled", a), ("B-borderless", b), ("C-wrapped", c), ("D-multipage", d)):
        open(f"{name}.pdf", "wb").write(pdf.build())

    truth = {
        "A-ruled": {"pages": 1, "columns": 4, "header": HEADER,
            "rows": [["Steel bracket 40mm","100","4.00","400.00"],["Mounting plate","50","8.00","400.00"],["Fastener kit","50","2.50","125.00"]],
            "row_pages": [1,1,1], "wrapped": False, "repeated_header": False, "geometry": "ruled", "expected_tables": 1},
        "B-borderless": {"pages": 1, "columns": 4, "header": HEADER,
            "rows": [["Steel bracket 40mm","100","4.00","400.00"],["Mounting plate","50","8.00","400.00"],["Fastener kit","50","2.50","125.00"]],
            "row_pages": [1,1,1], "wrapped": False, "repeated_header": False, "geometry": "aligned", "expected_tables": 1},
        "C-wrapped": {"pages": 2, "columns": 4, "header": HEADER,
            "rows": [["Steel bracket 40mm with reinforcing flange","100","4.00","400.00"],["Mounting plate","50","8.00","400.00"],["Fastener kit","50","2.50","125.00"]],
            "row_pages": [1,1,2], "wrapped": True, "repeated_header": True, "geometry": "aligned", "expected_tables": 2},
        "D-multipage": {"pages": 2, "columns": 4, "header": HEADER,
            "rows": [["Steel bracket 60mm","120","5.25","630.00"],["Reinforced hinge","40","12.50","500.00"],["Powder coat finish","160","1.75","280.00"],["Assembly labour","8","45.00","360.00"]],
            "row_pages": [1,1,2,2], "wrapped": False, "repeated_header": True, "geometry": "aligned", "expected_tables": 2},
    }
    json.dump({"synthetic": True, "generator": "tests/fixtures/docling-tables/generate.py",
               "note": "Ground truth transcribed by hand from the generator's own layout, not from Docling.",
               "fixtures": truth}, open("ground-truth.json", "w"), indent=1)
    print("wrote 4 fixtures + ground truth")

if __name__ == "__main__":
    main()
