"""Authors the synthetic test documents from scratch. Every name, company and number is fictional.

Run: python3 make-fixtures.py <out-dir>   (needs python-docx)
"""
import sys, os
from docx import Document
from docx.shared import Pt, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH

out = sys.argv[1] if len(sys.argv) > 1 else "."
os.makedirs(out, exist_ok=True)

def board_resolution(path):
    d = Document()
    d.core_properties.author = "Fixture Author"
    h = d.add_heading("LARKSPUR ANALYTICS PTE. LTD.", level=1)
    h.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p = d.add_paragraph("(Company Registration No. 201904417K)")
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    d.add_paragraph("WRITTEN RESOLUTION OF THE BOARD OF DIRECTORS PASSED ON 14 February 2026").runs[0].bold = True
    d.add_paragraph("TRANSFER OF SHARES").runs[0].bold = True
    d.add_paragraph("RESOLVED THAT the transfer of 1,250 ordinary shares in the capital of the Company from Mira Okonkwo-Hale to Tessellate Holdings Pte. Ltd. for a total consideration of SGD 48,750.00 be and is hereby approved.")
    d.add_paragraph("FURTHER RESOLVED THAT any one director be authorised to update the register of members within 14 days of this resolution and to sign all documents necessary to give effect to the transfer.")
    d.add_paragraph("The directors confirm that the Company has at least 2 directors in office and that this resolution is passed in accordance with the Constitution.")
    t = d.add_table(rows=3, cols=3)
    t.style = "Table Grid"
    for i, txt in enumerate(["Name of director", "Signature", "Date"]):
        t.cell(0, i).text = txt
    t.cell(1, 0).text = "Daniel Ferreira-Lim"
    t.cell(2, 0).text = "Priyanka Vaswani"
    d.add_paragraph("Shares transferred: 1,250. Transferee address: 9 Fernvale Close, #04-12, Singapore 798765.")
    d.save(path)

def client_letter(path):
    d = Document()
    d.add_paragraph("[Date]")
    d.add_paragraph("[Client Name]")
    d.add_paragraph("[Client Address]")
    p = d.add_paragraph()
    p.add_run("Dear ")
    # The recipient's name split across runs with different formatting.
    r1 = p.add_run("Ms Ade")
    r2 = p.add_run("laide Brook")
    r2.italic = True
    p.add_run(",")
    d.add_paragraph("RE: ENGAGEMENT FOR ANNUAL COMPLIANCE SERVICES").runs[0].bold = True
    d.add_paragraph("Thank you for choosing our firm. This letter confirms the scope of the services we will provide for the financial year ending {{Financial Year End}}.")
    d.add_paragraph("Our fee for these services is ________ per year, payable in advance. Fees & expenses are exclusive of GST at the prevailing rate.")
    t = d.add_table(rows=3, cols=2)
    t.style = "Table Grid"
    t.cell(0, 0).text = "Engagement partner"
    t.cell(1, 0).text = "Start date"
    t.cell(2, 0).text = "Reference"
    t.cell(2, 1).text = "ENG-2026-0412"
    d.add_paragraph("Please sign and return a copy of this letter to confirm your agreement.")
    d.add_paragraph("Yours sincerely,")
    d.add_paragraph("Harbourline Advisory LLP")
    d.save(path)

def appointment_letter(path):
    d = Document()
    d.add_heading("Letter of Appointment", level=1)
    d.add_paragraph("3 November 2025")
    d.add_paragraph("Mr Tobias Lindqvist\n22 Kestrel Rise, Brightwater 4021")
    d.add_paragraph("Dear Tobias,")
    d.add_paragraph("We are pleased to offer you the position of Senior Data Engineer with Copperleaf Logistics Ltd, starting on 5 January 2026.")
    d.add_paragraph("Your annual base salary will be NZD 132,000, paid monthly. You will report to Hana Moretti, Head of Platform.")
    d.add_paragraph("This offer is subject to the standard terms in the attached employment agreement and remains open for 10 business days.")
    d.add_paragraph("Kind regards,")
    d.add_paragraph("Grace Achterberg\nPeople & Culture Manager")
    d.save(path)

board_resolution(os.path.join(out, "A-board-resolution.docx"))
client_letter(os.path.join(out, "B-client-letter.docx"))
appointment_letter(os.path.join(out, "C-appointment-letter.docx"))
print("ok")
