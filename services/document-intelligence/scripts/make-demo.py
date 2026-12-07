#!/usr/bin/env python3
"""
Clean demo pack for the Summaverick Transform live demo.

Writes professional-looking (synthetic, fictional) templates and matching
source data to services/document-intelligence/fixtures/demo/:

  Templates (build these in the Templates tab):
    directors-resolution.docx   directors' resolution with [bracketed] fields
    share-transfer-form.docx    table-based transfer instruction
    engagement-letter.docx      generic letter (proves no corporate hardcoding)

  Sources (upload these to an application):
    share-transfer.json         one transaction's data
    directors.csv               the two directors as rows

Placeholder labels and source keys normalise to the same key, so mapping is
exact and automatic in the demo. Run with the venv that has python-docx:
    .venv-docx/bin/python services/document-intelligence/scripts/make-demo.py
"""
import json
import os
from docx import Document
from docx.shared import Pt, RGBColor, Inches
from docx.enum.text import WD_ALIGN_PARAGRAPH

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
    r.font.size = Pt(8)
    r.font.color.rgb = GREY
    r.font.bold = True
    p.paragraph_format.space_after = Pt(2)


def title(doc, text):
    p = doc.add_paragraph()
    r = p.add_run(text)
    r.font.size = Pt(20)
    r.font.bold = True
    p.paragraph_format.space_after = Pt(14)


def heading(doc, text):
    p = doc.add_paragraph()
    r = p.add_run(text)
    r.font.size = Pt(12)
    r.font.bold = True
    p.paragraph_format.space_before = Pt(10)
    p.paragraph_format.space_after = Pt(4)


def footer(doc, text="Draft prepared with Summaverick. Fictional sample — review before use."):
    p = doc.sections[0].footer.paragraphs[0]
    r = p.add_run(text)
    r.font.size = Pt(8)
    r.font.color.rgb = GREY


def grid(doc, rows):
    t = doc.add_table(rows=0, cols=2)
    t.style = "Light List Accent 1"
    t.autofit = True
    for k, v in rows:
        c = t.add_row().cells
        c[0].paragraphs[0].add_run(k).bold = True
        c[1].paragraphs[0].add_run(v)
    doc.add_paragraph()
    return t


# ---- 1. Directors' resolution ------------------------------------------------
d = base()
kicker(d, "Written resolution of the directors")
title(d, "Share transfer resolution")
d.add_paragraph("Company: [Company name]")
d.add_paragraph("Registration number: [Registration number]")
heading(d, "Resolution")
d.add_paragraph(
    "The directors resolve to approve the transfer of [Number of shares] "
    "ordinary shares from [Transferor] to [Transferee] for a total "
    "consideration of [Consideration]."
)
d.add_paragraph(
    "Save as expressly varied by this resolution, the standard terms of the "
    "company's constitution continue to apply without amendment."
)
d.add_paragraph("Resolution date: [Resolution date]")
heading(d, "Directors")
t = d.add_table(rows=1, cols=2)
t.style = "Light List Accent 1"
hdr = t.rows[0].cells
hdr[0].paragraphs[0].add_run("Name").bold = True
hdr[1].paragraphs[0].add_run("Signature").bold = True
for name in ("[Director 1]", "[Director 2]"):
    c = t.add_row().cells
    c[0].paragraphs[0].add_run(name)
    c[1].paragraphs[0].add_run("")
footer(d)
d.save(os.path.join(OUT, "directors-resolution.docx"))

# ---- 2. Share transfer instruction (table) -----------------------------------
d = base()
kicker(d, "Internal worksheet")
title(d, "Share transfer instruction")
grid(
    d,
    [
        ("Company", "[Company name]"),
        ("Registration number", "[Registration number]"),
        ("Transferor", "[Transferor]"),
        ("Transferee", "[Transferee]"),
        ("Number of shares", "[Number of shares]"),
        ("Consideration", "[Consideration]"),
        ("Instruction date", "[Resolution date]"),
    ],
)
d.add_paragraph("Transferor type: [Transferor type]")
d.add_paragraph("Transferee type: [Transferee type]")
footer(d)
d.save(os.path.join(OUT, "share-transfer-form.docx"))

# ---- 3. Engagement letter (generic domain) -----------------------------------
d = base()
kicker(d, "Proposal")
title(d, "Engagement letter")
d.add_paragraph("To: [Recipient name]")
d.add_paragraph("Organisation: [Recipient company]")
d.add_paragraph("Date: [Letter date]")
d.add_paragraph()
d.add_paragraph("Dear [Recipient name],")
d.add_paragraph(
    "We are pleased to propose [Service description] for a fixed fee of "
    "[Service fee]. This proposal is valid for 30 days from the date above."
)
d.add_paragraph("Kind regards,")
d.add_paragraph("[Sender name]")
footer(d)
d.save(os.path.join(OUT, "engagement-letter.docx"))

# ---- sources -----------------------------------------------------------------
deal = {
    "company name": "Harbourline Ventures Pte. Ltd.",
    "registration number": "202418897K",
    "number of shares": "12,000",
    "transferor": "Priya Raman",
    "transferee": "Northwind Capital Pte. Ltd.",
    "consideration": "SGD 48,000.00",
    "resolution date": "2026-12-10",
    "director 1": "Priya Raman",
    "director 2": "Marcus Teo",
    "transferor type": "Individual",
    "transferee type": "Corporate",
}
with open(os.path.join(OUT, "share-transfer.json"), "w") as f:
    json.dump(deal, f, indent=2)

with open(os.path.join(OUT, "directors.csv"), "w") as f:
    f.write("director name,role\nPriya Raman,Director\nMarcus Teo,Director\n")

print("wrote demo pack to", OUT)
for name in sorted(os.listdir(OUT)):
    print("  ", name)
