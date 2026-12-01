"""Command-line entry point, run by the sync engine in a separate process with a time limit:

    python -m findr_parser <file>

Prints one JSON object to stdout:
    {"ok": true, "kind": "pdf", "markdown": "...", "pages": 3, "needsOcr": false, "truncated": false}
    {"ok": false, "error": "not a PDF, Word, PowerPoint or Excel file", "unsupported": true}

Running in its own process means a malformed or malicious file can crash or hang only this
process, which the caller kills after the timeout (design §8.4 sandboxing).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from .convert import UnsupportedFile, convert


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print(json.dumps({"ok": False, "error": "usage: python -m findr_parser <file>"}))
        return 2
    try:
        result = convert(Path(argv[0]))
    except UnsupportedFile as e:
        print(json.dumps({"ok": False, "error": str(e), "unsupported": True}))
        return 0
    except Exception as e:  # noqa: BLE001 - any parser failure is reported, never raised
        print(json.dumps({"ok": False, "error": f"could not read the file: {type(e).__name__}"}))
        return 0
    sys.stdout.reconfigure(encoding="utf-8")
    print(
        json.dumps(
            {
                "ok": True,
                "kind": result.kind,
                "markdown": result.markdown,
                "pages": result.pages,
                "needsOcr": result.needs_ocr,
                "truncated": result.truncated,
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
