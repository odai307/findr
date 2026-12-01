"""Turns binary office files into Markdown-ish text for indexing (design §8.4).

The real file type is detected from its first bytes; the declared MIME type is never trusted.
Each handler keeps document structure: headings, lists and tables become Markdown, so the
chunker can split on headings and keep tables whole.
"""

from __future__ import annotations

import zipfile
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

MAX_BYTES = 50 * 1024 * 1024
MAX_PDF_PAGES = 500
MAX_SHEET_ROWS = 1000


class UnsupportedFile(Exception):
    """The file isn't a type Findr can read (images, archives, encrypted files…)."""


@dataclass
class Converted:
    kind: str
    markdown: str
    pages: int = 0
    needs_ocr: bool = False
    truncated: bool = False


def detect(path: Path) -> str:
    """Returns 'pdf', 'docx', 'pptx' or 'xlsx' based on the file's contents."""
    with path.open("rb") as f:
        head = f.read(8)
    if head.startswith(b"%PDF"):
        return "pdf"
    if head.startswith(b"PK\x03\x04"):
        try:
            with zipfile.ZipFile(path) as z:
                names = set(z.namelist())
        except zipfile.BadZipFile as e:
            raise UnsupportedFile("damaged zip container") from e
        if "word/document.xml" in names:
            return "docx"
        if "ppt/presentation.xml" in names:
            return "pptx"
        if "xl/workbook.xml" in names:
            return "xlsx"
    raise UnsupportedFile("not a PDF, Word, PowerPoint or Excel file")


def cell_text(value: object) -> str:
    text = "" if value is None else str(value)
    return " ".join(text.replace("|", "\\|").split())


def md_table(rows: list[list[str]]) -> str:
    """A Markdown table; the first row is the header. Ragged rows are padded."""
    rows = [r for r in rows if any(c.strip() for c in r)]
    if not rows:
        return ""
    width = max(len(r) for r in rows)
    rows = [r + [""] * (width - len(r)) for r in rows]
    lines = ["| " + " | ".join(rows[0]) + " |", "| " + " | ".join(["---"] * width) + " |"]
    lines += ["| " + " | ".join(r) + " |" for r in rows[1:]]
    return "\n".join(lines)


# --- PDF ---------------------------------------------------------------------------------------


def convert_pdf(path: Path) -> Converted:
    import pymupdf

    doc = pymupdf.open(path)
    if doc.needs_pass:
        raise UnsupportedFile("the PDF is password-protected")
    page_count = doc.page_count
    pages = min(page_count, MAX_PDF_PAGES)

    # Body text size = the most common span size; noticeably larger short lines are headings.
    lines: list[tuple[float, str]] = []
    for i in range(pages):
        for block in doc[i].get_text("dict")["blocks"]:
            for line in block.get("lines", []):
                text = "".join(span["text"] for span in line["spans"]).strip()
                if text:
                    size = max(span["size"] for span in line["spans"])
                    lines.append((size, text))
        lines.append((0.0, ""))  # page break

    # Weighted by characters: the size most of the text is written in is the body size.
    weight: Counter[int] = Counter()
    for size, text in lines:
        if text:
            weight[round(size)] += len(text)
    body = weight.most_common(1)[0][0] if weight else 0
    out: list[str] = []
    paragraph: list[str] = []

    def flush() -> None:
        if paragraph:
            out.append(" ".join(paragraph))
            paragraph.clear()

    for size, text in lines:
        if not text:
            flush()
            continue
        if body and size >= body * 1.25 and len(text) < 120:
            flush()
            out.append(("# " if size >= body * 1.6 else "## ") + text)
        else:
            paragraph.append(text)
            if text.endswith((".", ":", "?", "!")):
                flush()
    flush()

    markdown = "\n\n".join(out)
    chars = sum(len(t) for _, t in lines)
    return Converted(
        kind="pdf",
        markdown=markdown,
        pages=page_count,
        # Almost no text per page usually means a scanned document (OCR comes later).
        needs_ocr=pages > 0 and chars < 20 * pages,
        truncated=page_count > MAX_PDF_PAGES,
    )


# --- Word --------------------------------------------------------------------------------------


def convert_docx(path: Path) -> Converted:
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    document = docx.Document(str(path))
    out: list[str] = []
    for child in document.element.body.iterchildren():
        tag = child.tag.rsplit("}", 1)[-1]
        if tag == "p":
            p = Paragraph(child, document)
            text = p.text.strip()
            if not text:
                continue
            style = (p.style.name if p.style is not None else "") or ""
            if style == "Title":
                out.append(f"# {text}")
            elif style.startswith("Heading"):
                level = "".join(ch for ch in style if ch.isdigit()) or "1"
                out.append("#" * min(6, int(level) + 1) + " " + text)
            elif "List" in style:
                out.append(f"- {text}")
            else:
                out.append(text)
        elif tag == "tbl":
            table = Table(child, document)
            rows = [[cell_text(c.text) for c in row.cells] for row in table.rows]
            md = md_table(rows)
            if md:
                out.append(md)

    # Consecutive list items belong together (single newline), everything else is a block.
    merged: list[str] = []
    for block in out:
        if block.startswith("- ") and merged and merged[-1].startswith("- "):
            merged[-1] += "\n" + block
        else:
            merged.append(block)
    return Converted(kind="docx", markdown="\n\n".join(merged))


# --- PowerPoint --------------------------------------------------------------------------------


def convert_pptx(path: Path) -> Converted:
    from pptx import Presentation

    prs = Presentation(str(path))
    out: list[str] = []
    for number, slide in enumerate(prs.slides, start=1):
        title = slide.shapes.title.text.strip() if slide.shapes.title is not None and slide.shapes.title.has_text_frame else ""
        out.append(f"## Slide {number}" + (f": {title}" if title else ""))
        for shape in slide.shapes:
            if shape == slide.shapes.title:
                continue
            if shape.has_text_frame:
                for para in shape.text_frame.paragraphs:
                    text = "".join(run.text for run in para.runs).strip()
                    if text:
                        out.append(("  " * para.level) + "- " + text)
            if getattr(shape, "has_table", False) and shape.has_table:
                rows = [[cell_text(c.text) for c in row.cells] for row in shape.table.rows]
                md = md_table(rows)
                if md:
                    out.append(md)
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame.text.strip() if slide.notes_slide.notes_text_frame else ""
            if notes:
                out.append(f"Speaker notes: {notes}")
    return Converted(kind="pptx", markdown="\n\n".join(out), pages=len(prs.slides))


# --- Excel -------------------------------------------------------------------------------------


def convert_xlsx(path: Path) -> Converted:
    from openpyxl import load_workbook

    wb = load_workbook(str(path), read_only=True, data_only=True)
    out: list[str] = []
    truncated = False
    for ws in wb.worksheets:
        rows: list[list[str]] = []
        for i, row in enumerate(ws.iter_rows(values_only=True)):
            if i >= MAX_SHEET_ROWS:
                truncated = True
                break
            rows.append([cell_text(v) for v in row])
        table = md_table(rows)
        if table:
            out.append(f"## Sheet: {ws.title}\n\n{table}")
    wb.close()
    return Converted(kind="xlsx", markdown="\n\n".join(out), pages=len(wb.worksheets), truncated=truncated)


HANDLERS = {"pdf": convert_pdf, "docx": convert_docx, "pptx": convert_pptx, "xlsx": convert_xlsx}


def convert(path: Path) -> Converted:
    if path.stat().st_size > MAX_BYTES:
        raise UnsupportedFile("file is larger than 50 MB")
    return HANDLERS[detect(path)](path)
