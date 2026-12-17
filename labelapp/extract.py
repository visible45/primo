"""Pull a cable list out of a vector PDF signal-flow drawing (e.g. a Lucidchart export).

How it works
------------
1. Text: every text line on the page is read with its bounding box. Cable names look like
   ``SRC.PORT-DST.PORT`` and length/type notes look like ``(10ft UTP)``.
2. Wires: Lucid draws each wire as thin filled outlines in the cable's colour, with gaps where
   text sits on the wire. Coloured segments that share endpoints are joined into pieces.
3. Text bridges gaps: a cable name or note sitting in a gap touches the wire pieces on both
   sides, so those pieces are joined into one wire, and the text is attached to that wire.
4. Legend: if the drawing has a "Cable Colors" key, swatch colours are mapped to their names
   (HDMI, CAT6a, USB, ...). Otherwise a built-in palette matching the ENGR336 template is used.

Everything is best-effort; the result is meant to be reviewed in the UI before printing.
"""

from __future__ import annotations

import math
import re
import threading
from collections import defaultdict
from dataclasses import dataclass, field, asdict

import pymupdf

CABLE_RE = re.compile(r"^[A-Z][A-Z0-9 /]*\.?[A-Z0-9/]*-[A-Z][A-Z0-9/ .]*$", re.I)
NOTE_RE = re.compile(r"^\((?:(\d+(?:\.\d+)?)\s?(ft|m|in)\s)?([A-Z0-9]+)\)$", re.I)

# Fallback palette (rounded RGB -> cable kind), taken from the ENGR336 key.
DEFAULT_PALETTE = {
    (0.05, 0.49, 0.73): "CAT6a",
    (0.48, 0.71, 0.28): "HDMI",
    (0.51, 0.25, 0.53): "Control",
    (0.99, 0.77, 0.22): "Speaker Wire",
    (0.79, 0.18, 0.22): "3 Conductor Audio",
    (0.2, 0.2, 0.2): "USB",
}
WIRE_MAX_STROKE = 0.05  # wires are filled outlines with a hairline stroke


def _rgb(c) -> tuple[float, float, float] | None:
    return tuple(round(v, 2) for v in c) if c else None


@dataclass
class Cable:
    label: str
    src: str
    dst: str
    kind: str = ""            # from wire colour, e.g. "HDMI"
    length: str = ""          # e.g. "10ft"
    media: str = ""           # e.g. "UTP"
    notes: list[str] = field(default_factory=list)
    occurrences: int = 1      # times the name appears on the drawing
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


def _text_lines(page) -> list[tuple[str, pymupdf.Rect]]:
    out = []
    for block in page.get_text("dict")["blocks"]:
        for line in block.get("lines", []):
            t = "".join(s["text"] for s in line["spans"]).strip()
            if t:
                out.append((t, pymupdf.Rect(line["bbox"])))
    return out


def _read_legend(page, lines) -> dict:
    """Map swatch colours in a 'Cable Colors' key to their names."""
    heads = [r for t, r in lines if t.lower().startswith("cable colo")]
    if not heads:
        return {}
    head = heads[0]
    area = pymupdf.Rect(head.x0 - 10, head.y1, head.x0 + 200, head.y1 + 120)
    legend = {}
    for d in page.get_drawings():
        r, fill = d["rect"], _rgb(d.get("fill"))
        if not fill or not area.contains(r) or not (3 < r.width < 14 and 3 < r.height < 14):
            continue
        if not 0.6 < r.width / r.height < 1.6 or _is_neutral(fill):
            continue
        cy = (r.y0 + r.y1) / 2
        right = [(t, tr) for t, tr in lines
                 if 0 <= tr.x0 - r.x1 < 12 and tr.y0 - 3 < cy < tr.y1 + 3
                 and not NOTE_RE.match(t) and not CABLE_RE.match(t)]
        if right and fill not in legend:
            legend[fill] = min(right, key=lambda x: x[1].x0)[0]
    return legend


def _is_neutral(c) -> bool:
    """Pure black/white/mid-grey are outlines and text, never wires. Dark grey (USB) is allowed."""
    if max(c) - min(c) > 0.15:
        return False
    return max(c) < 0.08 or min(c) > 0.3


def _match_colour(c, palette, max_dist=0.12):
    if c is None or _is_neutral(c):
        return None
    best = min(palette, key=lambda p: math.dist(p, c))
    return palette[best] if math.dist(best, c) <= max_dist else None


def _wire_segments(page, palette):
    segs = []  # (kind, a, b)
    for d in page.get_drawings():
        width = d.get("width")
        if width is None or width > WIRE_MAX_STROKE:  # glyphs have no stroke; outlines are thicker
            continue
        kind = _match_colour(_rgb(d.get("fill") or d.get("color")), palette)
        if kind is None:
            continue
        for it in d["items"]:
            op = it[0]
            if op == "l":
                segs.append((kind, it[1], it[2]))
            elif op == "c":
                segs.append((kind, it[1], it[4]))
            elif op == "re":
                r = it[1]
                segs += [(kind, a, b) for a, b in ((r.tl, r.tr), (r.tr, r.br), (r.br, r.bl), (r.bl, r.tl))]
            elif op == "qu":
                q = it[1]
                segs += [(kind, a, b) for a, b in ((q.ul, q.ur), (q.ur, q.lr), (q.lr, q.ll), (q.ll, q.ul))]
    return segs


class _UnionFind:
    def __init__(self, n):
        self.p = list(range(n))

    def find(self, i):
        while self.p[i] != i:
            self.p[i] = self.p[self.p[i]]
            i = self.p[i]
        return i

    def union(self, i, j):
        self.p[self.find(i)] = self.find(j)


def _seg_rect_dist(a, b, r) -> float:
    n = max(2, int(math.hypot(b.x - a.x, b.y - a.y) / 2))
    best = 1e9
    for k in range(n + 1):
        t = k / n
        x, y = a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t
        best = min(best, math.hypot(max(r.x0 - x, 0, x - r.x1), max(r.y0 - y, 0, y - r.y1)))
        if best == 0:
            break
    return best


_LOCK = threading.Lock()  # PyMuPDF isn't thread-safe; the web server may run two uploads at once


def extract_cables(pdf_bytes: bytes, tol: float = 2.5) -> dict:
    with _LOCK:
        return _extract(pdf_bytes, tol)


def _extract(pdf_bytes: bytes, tol: float) -> dict:
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    cables: dict[str, Cable] = {}
    pages_info = []
    for pno, page in enumerate(doc):
        lines = _text_lines(page)
        legend = _read_legend(page, lines)
        palette = legend or DEFAULT_PALETTE
        segs = _wire_segments(page, palette)

        # join segments of the same kind that share an endpoint
        uf = _UnionFind(len(segs))
        grid = defaultdict(list)
        for i, (kind, a, b) in enumerate(segs):
            for p in (a, b):
                kx, ky = round(p.x * 2), round(p.y * 2)
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        for j in grid[(kind, kx + dx, ky + dy)]:
                            uf.union(i, j)
                grid[(kind, kx, ky)].append(i)

        def touching(r):
            rr = pymupdf.Rect(r.x0 - tol, r.y0 - tol, r.x1 + tol, r.y1 + tol)
            hits = {}
            for i, (kind, a, b) in enumerate(segs):
                if (max(a.x, b.x) < rr.x0 or min(a.x, b.x) > rr.x1 or
                        max(a.y, b.y) < rr.y0 or min(a.y, b.y) > rr.y1):
                    continue
                if _seg_rect_dist(a, b, r) <= tol:
                    # Lucid centres line text on its own line, so rank by distance to the centre
                    cx, cy = (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2
                    d = _seg_rect_dist(a, b, pymupdf.Rect(cx, cy, cx, cy))
                    root = uf.find(i)
                    if root not in hits or d < hits[root][1]:
                        hits[root] = (kind, d)
            return hits

        items = []
        for t, r in lines:
            if "-" in t and "." in t and CABLE_RE.match(t):
                items.append(("cable", t, touching(r)))
            elif NOTE_RE.match(t):
                items.append(("note", t, touching(r)))

        # text sitting in a gap joins the pieces on either side
        for _, _, pieces in items:
            ps = list(pieces)
            for p in ps[1:]:
                uf.union(ps[0], p)

        wires = defaultdict(lambda: {"notes": [], "kinds": set()})
        for kind, t, pieces in items:
            for piece, (k, _) in pieces.items():
                w = wires[uf.find(piece)]
                w["kinds"].add(k)
                if kind == "note":
                    w["notes"].append(t)

        for kind, t, pieces in items:
            if kind != "cable":
                continue
            ws = {uf.find(p) for p in pieces}
            # the wire running through the middle of the text is the one it labels
            primary = min(pieces.values(), key=lambda kd: kd[1])[0] if pieces else ""
            others = sorted({k for w in ws for k in wires[w]["kinds"]} - {primary})
            notes = sorted({n for w in ws for n in wires[w]["notes"]})
            src, _, dst = t.partition("-")
            c = cables.get(t)
            if c is None:
                c = cables[t] = Cable(label=t, src=src.strip(), dst=dst.strip())
            else:
                c.occurrences += 1
            c.kind = c.kind or primary
            if others:
                c.warnings.append(f"also touches {', '.join(others)} wire (crossing?)")
            c.notes = sorted(set(c.notes) | set(notes))
            if not pieces:
                c.warnings.append("name isn't sitting on a wire")
        pages_info.append({"page": pno + 1, "legend": {str(k): v for k, v in legend.items()},
                           "used_default_palette": not legend})

    finalize_cables(cables)
    return {"pages": pages_info, "cables": [c.to_dict() for c in cables.values()]}


def finalize_cables(cables: dict[str, Cable]) -> None:
    """Derive length / media from each cable's notes and add the sanity warnings.

    Shared by every source of cables (PDF here, Lucid CSV in lucid_csv.py)."""
    norm = lambda s: re.sub(r"[^A-Z0-9]", "", s.upper())
    endpoints = defaultdict(set)
    for c in cables.values():
        for e in (c.src, c.dst):
            endpoints[norm(e)].add(e)
    for c in cables.values():
        lengths, media = [], []
        for n in c.notes:
            m = NOTE_RE.match(n)
            if m.group(1):
                lengths.append(f"{m.group(1)}{m.group(2).lower()}")
            media.append(m.group(3).upper())
        c.length = " + ".join(dict.fromkeys(lengths))
        c.media = " / ".join(dict.fromkeys(media))
        if len(c.notes) > 1:
            c.warnings.append("more than one length/type note on this wire")
        for e in (c.src, c.dst):
            if "." not in e:
                c.warnings.append(f"'{e}' has no port")
            if len(endpoints[norm(e)]) > 1:
                variants = ", ".join(sorted(endpoints[norm(e)]))
                c.warnings.append(f"spelled differently elsewhere: {variants}")


if __name__ == "__main__":
    import json
    import sys

    with open(sys.argv[1], "rb") as f:
        print(json.dumps(extract_cables(f.read()), indent=1))
