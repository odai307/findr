"""Builds small real files with the same libraries, then checks what the parser makes of them."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from findr_parser.convert import UnsupportedFile, convert, detect, md_table

PARSER_ROOT = Path(__file__).resolve().parents[1]


def make_docx(path: Path) -> Path:
    import docx

    d = docx.Document()
    d.add_heading("Project Alpha plan", level=1)
    d.add_paragraph("Delivery is on March 15.")
    d.add_paragraph("Route optimizer", style="List Bullet")
    d.add_paragraph("Dispatcher dashboard", style="List Bullet")
    table = d.add_table(rows=2, cols=2)
    table.cell(0, 0).text = "Milestone"
    table.cell(0, 1).text = "Date"
    table.cell(1, 0).text = "API freeze"
    table.cell(1, 1).text = "2026-02-27"
    d.save(path)
    return path


def make_pptx(path: Path) -> Path:
    from pptx import Presentation

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[1])
    slide.shapes.title.text = "Q1 goals"
    slide.placeholders[1].text = "Ship Alpha on time"
    slide.notes_slide.notes_text_frame.text = "Mention the staged rollout."
    prs.save(path)
    return path


def make_xlsx(path: Path) -> Path:
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    ws.title = "Budget"
    ws.append(["Item", "Cost"])
    ws.append(["Map tiles", 1200])
    ws.append(["Pipe | char", 5])
    wb.save(path)
    return path


def make_pdf(path: Path, text: bool = True) -> Path:
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    if text:
        page.insert_text((72, 72), "Incident report", fontsize=24)
        page.insert_text((72, 120), "The database stopped accepting writes for 47 minutes.", fontsize=11)
    doc.save(path)
    return path


def test_docx_keeps_headings_lists_and_tables(tmp_path: Path) -> None:
    md = convert(make_docx(tmp_path / "plan.docx")).markdown
    assert "## Project Alpha plan" in md
    assert "- Route optimizer\n- Dispatcher dashboard" in md
    assert "| Milestone | Date |" in md and "| API freeze | 2026-02-27 |" in md


def test_pptx_has_one_section_per_slide_with_notes(tmp_path: Path) -> None:
    result = convert(make_pptx(tmp_path / "deck.pptx"))
    assert result.pages == 1
    assert "## Slide 1: Q1 goals" in result.markdown
    assert "- Ship Alpha on time" in result.markdown
    assert "Speaker notes: Mention the staged rollout." in result.markdown


def test_xlsx_becomes_tables_and_escapes_pipes(tmp_path: Path) -> None:
    md = convert(make_xlsx(tmp_path / "budget.xlsx")).markdown
    assert "## Sheet: Budget" in md
    assert "| Map tiles | 1200 |" in md
    assert "Pipe \\| char" in md


def test_pdf_text_and_headings(tmp_path: Path) -> None:
    result = convert(make_pdf(tmp_path / "report.pdf"))
    assert result.pages == 1
    assert "# Incident report" in result.markdown
    assert "47 minutes" in result.markdown
    assert result.needs_ocr is False


def test_scanned_pdf_is_flagged_for_ocr(tmp_path: Path) -> None:
    assert convert(make_pdf(tmp_path / "scan.pdf", text=False)).needs_ocr is True


def test_type_comes_from_contents_not_the_name(tmp_path: Path) -> None:
    disguised = tmp_path / "notes.txt"
    disguised.write_bytes(make_docx(tmp_path / "real.docx").read_bytes())
    assert detect(disguised) == "docx"
    image = tmp_path / "photo.pdf"
    image.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 100)
    with pytest.raises(UnsupportedFile):
        detect(image)


def test_md_table_pads_ragged_rows() -> None:
    assert md_table([["a", "b"], ["1"]]) == "| a | b |\n| --- | --- |\n| 1 |  |"


def test_cli_prints_json_and_never_crashes(tmp_path: Path) -> None:
    def run(path: Path) -> dict:
        out = subprocess.run(
            [sys.executable, "-m", "findr_parser", str(path)],
            cwd=PARSER_ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )
        return json.loads(out.stdout)

    ok = run(make_xlsx(tmp_path / "b.xlsx"))
    assert ok["ok"] is True and ok["kind"] == "xlsx"
    bad = tmp_path / "junk.bin"
    bad.write_bytes(b"not a document")
    assert run(bad) == {"ok": False, "error": "not a PDF, Word, PowerPoint or Excel file", "unsupported": True}
