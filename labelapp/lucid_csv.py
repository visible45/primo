"""Pull a cable list out of a Lucidchart "CSV of Shape Data" export.

In Lucid: File > Export > CSV of Shape Data. Every shape and line is one row, and the text on a
line comes out in that same row ("Text Area 1", "Text Area 2", ...). So a cable name and the
length/type note on its line, e.g. ``SW1.HDMIOUT2-MONITOR.HDMI`` and ``(10ft UTP)``, arrive
together, with no wire tracing needed.

The CSV has no colours, so the cable type is guessed from the port names and notes (``HDMIIN``
-> HDMI, ``LAN`` or ``(UTP)`` -> CAT6a, ``RFIN`` or ``(RG6)`` -> Coaxial, ...). A cable with no
hint takes the type of the devices it connects when those devices only carry one type.

A document with several pages (tabs) is read as a whole by default, with cables that appear on
more than one page merged. Pass ``page`` to read just one page.
"""

from __future__ import annotations

import csv
import io
import re
from collections import defaultdict

from .extract import CABLE_RE, DEFAULT_PALETTE, NOTE_RE, Cable, finalize_cables

# Cable types and swatch colours: the ENGR336 key plus coax (RAC style drawings).
PALETTE = {**DEFAULT_PALETTE, (0.16, 0.17, 0.2): "Coaxial"}

# First match wins. Matched against the port names (after the first ".") and the media notes.
KIND_RULES = [
    ("Coaxial", r"RG6|RG59|COAX|\bRF"),
    ("HDMI", r"HDMI"),
    ("Control", r"RS-?232|\bIR\b|RELAY|DB-?9|CONTROL"),
    ("Speaker Wire", r"70V|SPK|SPEAKER"),
    ("3 Conductor Audio", r"AUD|MIC"),
    ("USB", r"USB"),
    ("CAT6a", r"LAN|DTP|HDBT|POE|UTP|STP|CAT|ETH|DANTE"),
]

TEXT_AREA_RE = re.compile(r"^Text Area (\d+)$")


def is_lucid_csv(data: bytes) -> bool:
    head = data[:4096].decode("utf-8-sig", errors="replace").splitlines()
    return bool(head) and "Text Area 1" in head[0] and "Name" in head[0]


def guess_kind(src: str, dst: str, media: str) -> str:
    ports = " ".join(e.split(".", 1)[1] for e in (src, dst) if "." in e)
    hay = f"{ports} {media}".upper()
    for kind, pattern in KIND_RULES:
        if re.search(pattern, hay):
            return kind
    return ""


def _device(end: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", end.split(".", 1)[0].upper())


def _fill_kinds_from_devices(cables: dict[str, Cable]) -> None:
    """A cable with no type takes the type its devices carry, when they only carry one."""
    changed = True
    while changed:
        changed = False
        kinds = defaultdict(set)
        for c in cables.values():
            if c.kind:
                kinds[_device(c.src)].add(c.kind)
                kinds[_device(c.dst)].add(c.kind)
        for c in cables.values():
            if c.kind:
                continue
            seen = kinds[_device(c.src)] | kinds[_device(c.dst)]
            if len(seen) == 1:
                c.kind = next(iter(seen))
                changed = True


def extract_cables_csv(data: bytes, page: str | None = None) -> dict:
    text = data.decode("utf-8-sig", errors="replace")
    reader = csv.DictReader(io.StringIO(text))
    fields = reader.fieldnames or []
    text_cols = sorted((f for f in fields if TEXT_AREA_RE.match(f)), key=lambda f: int(TEXT_AREA_RE.match(f).group(1)))
    if not text_cols or "Name" not in fields:
        raise ValueError("this isn't a Lucid 'CSV of Shape Data' export (no Name / Text Area columns)")
    rows = list(reader)

    def texts(row) -> list[str]:
        out = []
        for col in text_cols:
            t = (row.get(col) or "").replace("\u00a0", " ").strip()
            if t and t not in out:
                out.append(t)
        return out

    titles = {}  # page id -> title, in document order
    for row in rows:
        if (row.get("Name") or "").strip() == "Page":
            t = texts(row)
            titles[(row.get("Id") or "").strip()] = t[0] if t else f"Page {len(titles) + 1}"

    def page_title(row) -> str:
        pid = (row.get("Page ID") or "").strip()
        return titles.get(pid) or (f"Page {pid}" if pid else "Page 1")

    if page and page not in set(titles.values()) | {page_title(r) for r in rows}:
        raise ValueError(f"no page named {page!r} in this file")

    cables: dict[str, Cable] = {}
    per_page = defaultdict(set)
    for row in rows:
        name = (row.get("Name") or "").strip()
        if name in ("Page", "Document"):
            continue
        ts = texts(row)
        labels = [t for t in ts if "-" in t and "." in t and CABLE_RE.match(t)]
        if not labels:
            continue
        title = page_title(row)
        per_page[title].update(labels)
        if page and title != page:
            continue
        on_line = name == "Line" or bool((row.get("Line Source") or "").strip() or (row.get("Line Destination") or "").strip())
        notes = [t for t in ts if NOTE_RE.match(t)] if on_line else []
        for label in labels:
            c = cables.get(label)
            if c is None:
                src, _, dst = label.partition("-")
                c = cables[label] = Cable(label=label, src=src.strip(), dst=dst.strip())
            else:
                c.occurrences += 1
            c.notes = sorted(set(c.notes) | set(notes))
            if not on_line:
                c.warnings.append("is a text box in Lucid, not text on a line")
            if len(labels) > 1:
                c.warnings.append("its line in Lucid carries more than one cable name")

    finalize_cables(cables)
    for c in cables.values():
        c.kind = guess_kind(c.src, c.dst, c.media)
    _fill_kinds_from_devices(cables)
    for c in cables.values():
        c.warnings = list(dict.fromkeys(c.warnings))

    legend = {str(k): v for k, v in PALETTE.items()}
    order = list(dict.fromkeys([*titles.values(), *per_page]))
    pages = [{"page": i + 1, "title": t, "cables": len(per_page[t]), "legend": legend, "used_default_palette": False}
             for i, t in enumerate(order) if per_page[t]]
    return {"source": "lucid_csv", "page": page, "pages": pages, "cables": [c.to_dict() for c in cables.values()]}


if __name__ == "__main__":
    import json
    import sys

    with open(sys.argv[1], "rb") as f:
        print(json.dumps(extract_cables_csv(f.read(), *sys.argv[2:3]), indent=1))
