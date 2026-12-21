"""Ouh Llama's document helpers for Agent mode.

The model writes a short Python script and runs it with the run_python tool. These helpers turn Markdown-style
text into finished files in one call, so a small model does not have to get fpdf2 or python-docx layout right:

    from ouh_docs import pdf, docx, pptx, xlsx
    pdf("~/Documents/guia.pdf", "# Título\\n\\nTexto con **negrita**.\\n\\n- punto uno\\n- punto dos")
    docx("~/Documents/guia.docx", texto)
    pptx("~/Documents/slides.pptx", [("Título", ["punto 1", "punto 2"]), ...])
    xlsx("~/Documents/datos.xlsx", [["Nombre", "Edad"], ["Ana", 30]])

Supported Markdown: # / ## / ### headings, paragraphs, - or * or 1. lists, **bold**, *italic*, `code`,
``` code blocks, > quotes, --- rules and simple | tables |. Every helper prints and returns the full path.
"""
import os
import re

__all__ = ["pdf", "docx", "pptx", "xlsx", "out_path"]

_FONT_DIR = "/usr/share/fonts/truetype/dejavu"


def out_path(path):
    """~ and relative paths → absolute; creates the parent folder."""
    p = os.path.abspath(os.path.expanduser(str(path)))
    os.makedirs(os.path.dirname(p), exist_ok=True)
    return p


def _done(p):
    print(f"Saved {p} ({os.path.getsize(p)} bytes)")
    return p


# ---- A tiny Markdown reader shared by pdf() and docx() ----------------------------------------------------------

def _blocks(text):
    """Yields (kind, value): h1/h2/h3, p, ul, ol, quote, code, hr, table."""
    lines = str(text).replace("\r\n", "\n").split("\n")
    i, para = 0, []

    def flush():
        if para:
            yield ("p", " ".join(s.strip() for s in para))
            para.clear()

    while i < len(lines):
        line = lines[i]
        s = line.strip()
        if s.startswith("```"):
            yield from flush()
            i += 1
            code = []
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code.append(lines[i])
                i += 1
            yield ("code", "\n".join(code))
        elif not s:
            yield from flush()
        elif re.match(r"^#{1,6}\s", s):
            yield from flush()
            level = min(3, len(s) - len(s.lstrip("#")))
            yield (f"h{level}", s.lstrip("#").strip())
        elif re.match(r"^(-{3,}|\*{3,}|_{3,})$", s):
            yield from flush()
            yield ("hr", "")
        elif re.match(r"^[-*+]\s+", s):
            yield from flush()
            yield ("ul", re.sub(r"^[-*+]\s+", "", s))
        elif re.match(r"^\d+[.)]\s+", s):
            yield from flush()
            yield ("ol", s)
        elif s.startswith(">"):
            yield from flush()
            yield ("quote", s.lstrip("> ").strip())
        elif s.startswith("|") and s.endswith("|"):
            yield from flush()
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                if not all(re.match(r"^:?-{2,}:?$", c) for c in cells if c):
                    rows.append(cells)
                i += 1
            yield ("table", rows)
            continue
        else:
            para.append(line)
        i += 1
    yield from flush()


def _inline(s):
    """[(text, bold, italic, code)] from **bold**, *italic* / _italic_ and `code`."""
    parts = []
    for tok in re.split(r"(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*|_[^_\s][^_]*_)", s):
        if not tok:
            continue
        if tok.startswith("**") and tok.endswith("**") and len(tok) > 4:
            parts.append((tok[2:-2], True, False, False))
        elif tok.startswith("`") and tok.endswith("`") and len(tok) > 2:
            parts.append((tok[1:-1], False, False, True))
        elif len(tok) > 2 and tok[0] == tok[-1] and tok[0] in "*_":
            parts.append((tok[1:-1], False, True, False))
        else:
            parts.append((tok, False, False, False))
    return parts


# ---- PDF (fpdf2, DejaVu fonts so Spanish and other accents work) ------------------------------------------------

def pdf(path, text, title=None, author=None):
    """Markdown-style text → a PDF (A4, readable margins, page numbers). A title becomes the first heading."""
    from fpdf import FPDF

    class Doc(FPDF):
        def footer(self):
            self.set_y(-12)
            self.set_font(self._base, "", 8)
            self.set_text_color(130, 130, 130)
            self.cell(0, 8, str(self.page_no()), align="C")

    doc = Doc(format="A4")
    doc.set_margins(20, 18, 20)
    doc.set_auto_page_break(True, margin=18)
    base = "Helvetica"
    if os.path.exists(f"{_FONT_DIR}/DejaVuSans.ttf"):
        base = "DejaVu"
        doc.add_font(base, "", f"{_FONT_DIR}/DejaVuSans.ttf")
        for style, name in (("B", "Bold"), ("I", "Oblique"), ("BI", "BoldOblique")):
            f = f"{_FONT_DIR}/DejaVuSans-{name}.ttf"
            doc.add_font(base, style, f if os.path.exists(f) else f"{_FONT_DIR}/DejaVuSans.ttf")
        mono = f"{_FONT_DIR}/DejaVuSansMono.ttf"
        doc.add_font("Mono", "", mono if os.path.exists(mono) else f"{_FONT_DIR}/DejaVuSans.ttf")
    doc._base = base
    code_font = "Mono" if base == "DejaVu" else "Courier"
    if title:
        doc.set_title(str(title))
    if author:
        doc.set_author(str(author))
    doc.add_page()
    width = doc.w - doc.l_margin - doc.r_margin

    def rich(s, size=11, indent=0, line=6):
        doc.set_x(doc.l_margin + indent)
        md = ""
        for t, b, it, code in _inline(s):
            t = t.replace("\\", "\\\\")
            md += f"**{t}**" if b else f"__{t}__" if it else t
        doc.set_font(base, "", size)
        doc.multi_cell(width - indent, line, md, markdown=True, align="L", new_x="LMARGIN", new_y="NEXT")

    def heading(s, size, before, after):
        doc.ln(before)
        doc.set_font(base, "B", size)
        doc.set_text_color(25, 25, 25)
        doc.multi_cell(width, size * 0.5, s.replace("**", ""), new_x="LMARGIN", new_y="NEXT")
        doc.ln(after)

    if title:
        heading(str(title), 20, 0, 4)
    n = 0
    for kind, v in _blocks(text):
        doc.set_text_color(30, 30, 30)
        if kind == "h1":
            heading(v, 17, 4, 2)
        elif kind == "h2":
            heading(v, 14, 3, 1.5)
        elif kind == "h3":
            heading(v, 12, 2, 1)
        elif kind == "p":
            rich(v)
            doc.ln(2.5)
        elif kind in ("ul", "ol"):
            if kind == "ul":
                doc.set_font(base, "", 11)
                doc.set_x(doc.l_margin + 3)
                doc.cell(5, 6, "•")
                rich(v, indent=8)
            else:
                rich(v, indent=3)
            doc.ln(1)
        elif kind == "quote":
            doc.set_text_color(90, 90, 90)
            rich(f"*{v}*" if v else v, indent=6)
            doc.ln(2)
        elif kind == "code":
            doc.set_font(code_font, "", 9)
            doc.set_fill_color(242, 242, 242)
            doc.multi_cell(width, 4.8, v, fill=True, new_x="LMARGIN", new_y="NEXT")
            doc.ln(2.5)
        elif kind == "hr":
            doc.ln(1)
            doc.set_draw_color(200, 200, 200)
            doc.line(doc.l_margin, doc.get_y(), doc.w - doc.r_margin, doc.get_y())
            doc.ln(3)
        elif kind == "table" and v:
            cols = max(len(r) for r in v)
            doc.set_font(base, "", 9.5)
            with doc.table(col_widths=[width / cols] * cols, text_align="LEFT", line_height=5.5) as t:
                for r in v:
                    row = t.row()
                    for c in r + [""] * (cols - len(r)):
                        row.cell(c.replace("**", ""))
            doc.ln(3)
        n += 1
    p = out_path(path)
    doc.output(p)
    return _done(p)


# ---- Word -------------------------------------------------------------------------------------------------------

def docx(path, text, title=None):
    """Markdown-style text → a Word document (.docx)."""
    import docx as _docx

    d = _docx.Document()
    if title:
        d.add_heading(str(title), 0)

    def runs(par, s):
        for t, b, it, code in _inline(s):
            r = par.add_run(t)
            r.bold, r.italic = b, it
            if code:
                r.font.name = "DejaVu Sans Mono"

    for kind, v in _blocks(text):
        if kind in ("h1", "h2", "h3"):
            d.add_heading(v.replace("**", ""), int(kind[1]))
        elif kind == "p":
            runs(d.add_paragraph(), v)
        elif kind == "ul":
            runs(d.add_paragraph(style="List Bullet"), v)
        elif kind == "ol":
            runs(d.add_paragraph(style="List Number"), re.sub(r"^\d+[.)]\s+", "", v))
        elif kind == "quote":
            runs(d.add_paragraph(style="Quote"), v)
        elif kind == "code":
            r = d.add_paragraph().add_run(v)
            r.font.name = "DejaVu Sans Mono"
        elif kind == "table" and v:
            cols = max(len(r) for r in v)
            t = d.add_table(rows=0, cols=cols)
            t.style = "Table Grid"
            for row in v:
                cells = t.add_row().cells
                for j, c in enumerate(row):
                    cells[j].text = c.replace("**", "")
    p = out_path(path)
    d.save(p)
    return _done(p)


# ---- PowerPoint -------------------------------------------------------------------------------------------------

def pptx(path, slides, title=None):
    """slides: [(title, ["bullet", ...]) or (title, "text") ...] → a .pptx. An optional title slide comes first."""
    from pptx import Presentation

    prs = Presentation()
    if title:
        s = prs.slides.add_slide(prs.slide_layouts[0])
        s.shapes.title.text = str(title)
    for item in slides:
        head, body = (item[0], item[1]) if isinstance(item, (list, tuple)) else (str(item), [])
        s = prs.slides.add_slide(prs.slide_layouts[1])
        s.shapes.title.text = str(head)
        tf = s.placeholders[1].text_frame
        points = body if isinstance(body, (list, tuple)) else [ln for ln in str(body).split("\n") if ln.strip()]
        for j, b in enumerate(points):
            par = tf.paragraphs[0] if j == 0 else tf.add_paragraph()
            par.text = re.sub(r"^[-*•]\s*", "", str(b)).replace("**", "")
    p = out_path(path)
    prs.save(p)
    return _done(p)


# ---- Excel ------------------------------------------------------------------------------------------------------

def xlsx(path, rows, sheet="Sheet1"):
    """rows: a list of lists (first row = headers) → an .xlsx with a bold header row."""
    from openpyxl import Workbook
    from openpyxl.styles import Font

    wb = Workbook()
    ws = wb.active
    ws.title = str(sheet)[:31]
    for r in rows:
        ws.append(list(r))
    if rows:
        for c in ws[1]:
            c.font = Font(bold=True)
    for col in ws.columns:
        ws.column_dimensions[col[0].column_letter].width = min(60, max(10, *(len(str(c.value or "")) + 2 for c in col)))
    p = out_path(path)
    wb.save(p)
    return _done(p)
