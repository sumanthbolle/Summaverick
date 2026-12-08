#!/usr/bin/env python3
"""
Demo pack for the Summaverick document process engine (/transform).

One share-transfer instruction populates a full corporate-secretarial document
set — the way a law firm / corporate services provider actually works:

  Templates (build these in the Templates tab):
    directors-resolution.docx       directors' resolution in writing (DRIW)
    share-transfer-form.docx        instrument of transfer
    statement-of-particulars.docx   transferee KYC particulars
    client-cover-email.docx         covering letter enclosing the set

  Source (upload this to one application):
    share-transfer-instruction.json   the whole matter's data, once

Everything is synthetic and fictional. The document TYPES mirror a real Singapore
share-transfer workflow; no client content is reproduced. Placeholder labels and
source keys normalise to the same key, so mapping is exact and automatic.

Run with the venv that has python-docx:
    .venv-docx/bin/python services/document-intelligence/scripts/make-demo.py
"""
import json
import os
from docx import Document
from docx.shared import Pt, RGBColor, Inches

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, "..", "fixtures", "demo"))
os.makedirs(OUT, exist_ok=True)
INK = RGBColor(0x1A, 0x1A, 0x1F)
GREY = RGBColor(0x8A, 0x8A, 0x92)


def base():
    doc = Document()
    st = doc.styles["Normal"]
    st.font.name = "Calibri"
    st.font.size = Pt(11)
    st.font.color.rgb = INK
    for s in doc.sections:
        s.top_margin = s.bottom_margin = Inches(0.9)
        s.left_margin = s.right_margin = Inches(1.0)
    return doc


def kicker(doc, text):
    p = doc.add_paragraph()
    r = p.add_run(text.upper())
    r.font.size, r.font.color.rgb, r.font.bold = Pt(8), GREY, True
    p.paragraph_format.space_after = Pt(2)


def title(doc, text):
    p = doc.add_paragraph()
    r = p.add_run(text)
    r.font.size, r.font.bold = Pt(19), True
    p.paragraph_format.space_after = Pt(12)


def heading(doc, text):
    p = doc.add_paragraph()
    r = p.add_run(text)
    r.font.size, r.font.bold = Pt(12), True
    p.paragraph_format.space_before, p.paragraph_format.space_after = Pt(10), Pt(4)


def footer(doc):
    r = doc.sections[0].footer.paragraphs[0].add_run("Draft prepared with Summaverick. Fictional sample — review before use.")
    r.font.size, r.font.color.rgb = Pt(8), GREY


def grid(doc, rows):
    t = doc.add_table(rows=0, cols=2)
    t.style = "Light List Accent 1"
    for k, v in rows:
        c = t.add_row().cells
        c[0].paragraphs[0].add_run(k).bold = True
        c[1].paragraphs[0].add_run(v)
    doc.add_paragraph()


# ---- 1. Directors' resolution in writing (DRIW) ------------------------------
d = base()
kicker(d, "Written resolution of the directors")
title(d, "Directors' resolution — transfer of shares")
d.add_paragraph("Company: [Company name]")
d.add_paragraph("Company registration number (UEN): [Company UEN]")
heading(d, "Resolution")
d.add_paragraph(
    "IT IS RESOLVED THAT the transfer of [Number of shares] ([Shares in words]) "
    "[Share class] from [Transferor] to [Transferee] for a total consideration of "
    "[Consideration] ([Consideration in words]) be and is hereby approved, subject to "
    "the stamping of the instrument of transfer and the lodgment with ACRA."
)
d.add_paragraph(
    "IT IS FURTHER RESOLVED THAT the share certificate(s) in the name of the Transferor "
    "be cancelled and a new share certificate for the said shares be issued in the name "
    "of the Transferee."
)
d.add_paragraph("Resolution date: [Resolution date]")
heading(d, "Directors")
t = d.add_table(rows=1, cols=2)
t.style = "Light List Accent 1"
h = t.rows[0].cells
h[0].paragraphs[0].add_run("Name").bold = True
h[1].paragraphs[0].add_run("Signature").bold = True
for name in ("[Director 1]", "[Director 2]"):
    c = t.add_row().cells
    c[0].paragraphs[0].add_run(name)
    c[1].paragraphs[0].add_run("")
footer(d)
d.save(os.path.join(OUT, "directors-resolution.docx"))

# ---- 2. Instrument of transfer (DRIW / transfer form) ------------------------
d = base()
kicker(d, "Instrument of transfer")
title(d, "Share transfer form")
grid(d, [
    ("Company", "[Company name]"),
    ("Company registration number (UEN)", "[Company UEN]"),
    ("Transferor", "[Transferor]"),
    ("Transferor (individual / corporate)", "[Transferor type]"),
    ("Transferor identification", "[Transferor ID]"),
    ("Transferee", "[Transferee]"),
    ("Transferee (individual / corporate)", "[Transferee type]"),
    ("Transferee identification", "[Transferee ID]"),
    ("Number of shares", "[Number of shares]"),
    ("Shares in words", "[Shares in words]"),
    ("Class of shares", "[Share class]"),
    ("Consideration", "[Consideration]"),
    ("Consideration in words", "[Consideration in words]"),
    ("Dated", "[Resolution date]"),
])
d.add_paragraph("Witness: [Witness name]")
footer(d)
d.save(os.path.join(OUT, "share-transfer-form.docx"))

# ---- 3. Statement of particulars (transferee KYC) ----------------------------
d = base()
kicker(d, "Statement of particulars")
title(d, "Transferee particulars")
d.add_paragraph("Prepared in connection with the transfer of shares in [Company name].")
heading(d, "Transferee")
grid(d, [
    ("Full name / entity name", "[Transferee]"),
    ("Type", "[Transferee type]"),
    ("Identification / UEN", "[Transferee ID]"),
    ("Registered / residential address", "[Transferee address]"),
    ("Contact email", "[Transferee email]"),
    ("Place of incorporation (if corporate)", "[Transferee place of incorporation]"),
])
heading(d, "Transferor")
grid(d, [
    ("Full name / entity name", "[Transferor]"),
    ("Type", "[Transferor type]"),
    ("Identification / UEN", "[Transferor ID]"),
])
d.add_paragraph("This statement is pending the firm's review.")
footer(d)
d.save(os.path.join(OUT, "statement-of-particulars.docx"))

# ---- 4. Client cover email ---------------------------------------------------
d = base()
kicker(d, "Corporate secretarial")
title(d, "Share transfer — covering letter")
d.add_paragraph("To: [Client contact]")
d.add_paragraph("Company: [Company name]")
d.add_paragraph("Date: [Resolution date]")
d.add_paragraph()
d.add_paragraph("Dear [Client contact],")
d.add_paragraph(
    "We enclose the following draft corporate secretarial documents for the transfer of "
    "[Number of shares] [Share class] in [Company name] from [Transferor] to [Transferee]:"
)
for line in (
    "1. Directors' resolution in writing to approve the transfer of shares;",
    "2. Instrument of share transfer;",
    "3. Statement of particulars of the transferee;",
    "4. ACRA confirmation and stamp duty assessment (to follow).",
):
    d.add_paragraph(line)
d.add_paragraph(
    "Our professional fee for the board resolution and one share transfer is [Fee resolution]. "
    "Each additional share transfer form is [Fee additional]. Fees are exclusive of disbursements."
)
d.add_paragraph("Please arrange for the documents to be signed and returned to us.")
d.add_paragraph("Kind regards,")
d.add_paragraph("[Adviser name]")
footer(d)
d.save(os.path.join(OUT, "client-cover-email.docx"))

# ---- source: one instruction populates the whole set -------------------------
instruction = {
    "company name": "Harbourline Ventures Pte. Ltd.",
    "company UEN": "202418897K",
    "transferor": "Priya Raman",
    "transferor type": "Individual",
    "transferor ID": "S8123456D",
    "transferee": "Northwind Capital Pte. Ltd.",
    "transferee type": "Corporate",
    "transferee ID": "201533221M",
    "transferee address": "20 Collyer Quay, #14-01, Singapore 049319",
    "transferee email": "corpsec@northwind.example",
    "transferee place of incorporation": "Singapore",
    "number of shares": "12,000",
    "shares in words": "Twelve Thousand",
    "share class": "ordinary shares",
    "consideration": "SGD 48,000.00",
    "consideration in words": "Singapore Dollars Forty-Eight Thousand Only",
    "resolution date": "2026-12-10",
    "director 1": "Priya Raman",
    "director 2": "Marcus Teo",
    "witness name": "Clara Ng",
    "client contact": "Mr Daniel Ong",
    "adviser name": "Harbourline Corporate Services",
    "fee resolution": "SGD 450.00",
    "fee additional": "SGD 90.00",
}
with open(os.path.join(OUT, "share-transfer-instruction.json"), "w") as f:
    json.dump(instruction, f, indent=2)

with open(os.path.join(OUT, "directors.csv"), "w") as f:
    f.write("director name,role\nPriya Raman,Director\nMarcus Teo,Director\n")

print("wrote demo pack to", OUT)
for n in sorted(os.listdir(OUT)):
    print("  ", n)
