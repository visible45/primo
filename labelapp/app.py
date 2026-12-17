"""FastAPI backend: upload a schematic, edit the cable list, preview and print labels."""

from __future__ import annotations

import base64
import itertools
from collections import Counter, OrderedDict
from pathlib import Path

import freetype
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import presets as P
from .extract import DEFAULT_PALETTE, extract_cables
from .lucid_csv import extract_cables_csv, is_lucid_csv
from .security import Guard
from .printer import check_reachable, preflight_reason, print_labels, read_status
from .render import (DPI, JOB_LEVEL, LABEL_TYPES, OVERFLOW, PRINT_TEXT, ROTATIONS, SIZE_MODES, TAPES, Settings, font_menu, list_fonts,
                     label_mm, max_fit_pt, preview_png, print_pins, quick_spec, render_label, specs_for)

STATIC = Path(__file__).resolve().parent.parent / "static"
MAX_UPLOAD = 50 * 1024 * 1024

# No automatic API pages: nothing here is meant to be used by other programs, and /docs would
# load scripts from a public CDN.
app = FastAPI(title="Primo: P-touch cable labels", docs_url=None, redoc_url=None, openapi_url=None)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.middleware("http")
async def always_revalidate_page_files(request, call_next):
    """Make the browser check for a newer page/script on every load (cheap: unchanged files get a
    304). Without this Chrome kept running an old app.js after an update."""
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


MAX_CABLES = 2000  # far more than any one drawing; stops a single request from tying up the app


class CableIn(BaseModel):
    label: str = Field(min_length=1, max_length=200)
    src: str = Field("", max_length=200)
    dst: str = Field("", max_length=200)
    kind: str = Field("", max_length=100)
    length: str = Field("", max_length=100)
    media: str = Field("", max_length=100)
    copies: int | None = Field(None, ge=0, le=50)   # per-cable override
    preset: str | None = Field(None, max_length=100)  # None/"" = pick from the presets' match rules


class LabelsRequest(BaseModel):
    cables: list[CableIn] = Field(max_length=MAX_CABLES)
    presets: dict | None = None  # unsaved edits from the page; falls back to presets.json
    # Every selected cable, for "same size for all" (a preview of one cable still needs the
    # size that fits all of them). Defaults to `cables`.
    fit_cables: list[CableIn] | None = Field(None, max_length=MAX_CABLES)


class PrintRequest(LabelsRequest):
    target: str = Field("", max_length=255)
    dry_run: bool = False
    check_printer: bool = True  # ask the printer for its status first (see printer.preflight)


def _config(req: LabelsRequest) -> dict:
    try:
        return P.validate(req.presets) if req.presets else P.load()
    except (ValueError, TypeError) as e:
        raise HTTPException(400, f"Bad preset: {e}") from e


def _resolve(c: CableIn, cfg: dict):
    cd = c.model_dump()
    pid = c.preset if c.preset else P.auto_preset(cd, cfg)
    pid, s = P.settings_for(pid, cfg)
    return cd, pid, s


def _shared_sizes(cables: list[CableIn], cfg: dict) -> dict[str, float]:
    """For presets set to "same size for all": the largest size at which every one of their
    labels fits with no shrinking or wrapping (the smallest of the labels' own maximums)."""
    sizes: dict[str, float] = {}
    seen = set()
    for c in cables:
        cd, pid, s = _resolve(c, cfg)
        if s.size_mode != "fit_all":
            continue
        for spec in specs_for(cd, s, P.matched_end(cd, pid, cfg))[:1]:
            key = (pid, tuple(spec.lines), spec.info)
            if key in seen:
                continue
            seen.add(key)
            sizes[pid] = max_fit_pt(spec, s, below=sizes.get(pid))
    return sizes


def _render_all(req: LabelsRequest):
    """Render every label. Returns (cfg, [(cable, preset_id, settings, spec, image)])."""
    cfg = _config(req)
    shared = _shared_sizes(req.fit_cables or req.cables, cfg)
    out = []
    for c in req.cables:
        cd, pid, s = _resolve(c, cfg)
        if c.copies is not None:
            s = Settings.from_dict({**s.__dict__, "copies": c.copies})
        size = shared.get(pid) if s.size_mode == "fit_all" else None
        for spec in specs_for(cd, s, P.matched_end(cd, pid, cfg)):
            img = render_label(spec, s, pt_override=size)
            if size is not None:
                img.info["notes"] = [f"Same size for all {P.preset_name(pid, cfg)} labels: {size:g} pt, "
                                     "the largest at which every one fits."] + img.info["notes"]
            out.append((c, pid, s, spec, img))
    return cfg, out


def _label_mm(img, margin_mm: float) -> float:
    return label_mm(img, margin_mm)


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/api/options")
def options():
    return {
        "tapes": [{"key": k, "name": v[0], "pins": print_pins(k)} for k, v in TAPES.items()],
        "fonts": list_fonts(),
        "font_menu": font_menu(),
        "label_types": [{"key": k, "name": n, "available": ok} for k, (n, ok) in LABEL_TYPES.items()],
        "print_text": [{"key": k, "name": n} for k, n in PRINT_TEXT.items()],
        "rotations": [{"key": k, "name": n} for k, n in ROTATIONS.items()],
        "size_modes": [{"key": k, "name": n} for k, n in SIZE_MODES.items()],
        "overflow": [{"key": k, "name": n} for k, n in OVERFLOW.items()],
        "job_level": sorted(JOB_LEVEL),
        "defaults": Settings().__dict__,
        "default_palette": {",".join(map(str, k)): v for k, v in DEFAULT_PALETTE.items()},
        "freetype": ".".join(map(str, freetype.version())),  # for troubleshooting font rendering
    }


@app.get("/api/presets")
def get_presets():
    return P.load()


@app.put("/api/presets")
def put_presets(cfg: dict):
    try:
        return P.save(cfg)
    except (ValueError, TypeError) as e:
        raise HTTPException(400, f"Bad preset: {e}") from e


@app.post("/api/extract")
async def extract(file: UploadFile = File(...), page: str | None = None):
    data = await file.read(MAX_UPLOAD + 1)
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, "File is larger than 50 MB")
    if data.startswith(b"%PDF"):
        try:
            result = extract_cables(data)
        except Exception as e:  # malformed PDFs raise a variety of errors
            raise HTTPException(400, f"Couldn't read the PDF: {e}") from e
    elif is_lucid_csv(data):
        try:
            result = extract_cables_csv(data, page or None)
        except Exception as e:
            raise HTTPException(400, f"Couldn't read the Lucid CSV: {e}") from e
    else:
        raise HTTPException(400, "That doesn't look like a PDF or a Lucid 'CSV of Shape Data' export")
    result["filename"] = file.filename
    return result


@app.post("/api/preview")
def preview(req: LabelsRequest):
    cfg, rendered = _render_all(req)
    key = lambda pid, spec: (spec.cable, spec.end, tuple(spec.lines), spec.info, pid)  # noqa: E731
    # one preview per distinct label, not per copy; "count" says how many of it will print
    counts = Counter(key(pid, spec) for _, pid, _, spec, _ in rendered)
    seen, out = set(), []
    for c, pid, s, spec, img in rendered:
        k = key(pid, spec)
        if k in seen:
            continue
        seen.add(k)
        out.append({
            "cable": spec.cable, "end": spec.end, "count": counts[k],
            "preset": pid, "preset_name": P.preset_name(pid, cfg),
            "tape": TAPES[s.tape][0],
            "length_mm": round(_label_mm(img, cfg["base"]["margin_mm"]), 1),
            "warnings": img.info.get("warnings", []),
            "notes": img.info.get("notes", []),
            # presets can't override job-level settings, so s already has the Default's margin/colours
            "png": base64.b64encode(preview_png(img, s, scale=2)).decode(),
        })
    return {"labels": out}


def _groups(cfg, rendered):
    groups = OrderedDict()
    margin = cfg["base"]["margin_mm"]
    for c, pid, s, spec, img in rendered:
        g = groups.setdefault(pid, {"preset": pid, "name": P.preset_name(pid, cfg), "tape": s.tape,
                                    "tape_name": TAPES[s.tape][0], "labels": 0, "tape_mm": 0.0,
                                    "cables": set(), "warnings": 0})
        g["labels"] += 1
        g["tape_mm"] += _label_mm(img, margin)
        g["cables"].add(c.label)
        g["warnings"] += bool(img.info.get("warnings"))
    out = []
    for g in groups.values():
        g["cables"] = len(g["cables"])
        g["tape_mm"] = round(g["tape_mm"], 1)
        out.append(g)
    return out


@app.post("/api/plan")
def plan(req: LabelsRequest):
    cfg, rendered = _render_all(req)
    groups = _groups(cfg, rendered)
    return {
        "labels": len(rendered),
        "tape_mm": round(sum(g["tape_mm"] for g in groups), 1),
        "groups": groups,
        "mixed_tapes": len({g["tape"] for g in groups}) > 1,
    }


@app.post("/api/print")
def do_print(req: PrintRequest):
    cfg, rendered = _render_all(req)
    if not rendered:
        raise HTTPException(400, "No cables selected")
    tapes = {s.tape for _, _, s, _, _ in rendered}
    if len(tapes) > 1:
        names = ", ".join(f"{g['name']} on {g['tape_name']}" for g in _groups(cfg, rendered))
        raise HTTPException(409, {"message": f"These labels need different tapes ({names}). "
                                             "Print one preset at a time and swap the cassette in between.",
                                  "reason": "mixed_tapes"})
    if not req.dry_run and not req.target.strip():
        raise HTTPException(400, "Enter the printer's IP address (or 'usb')")
    job_settings = Settings.from_dict({**cfg["base"], "tape": tapes.pop()})
    imgs = [img for *_, img in rendered]
    # each cable's labels (its copies, and both ends if both print) come out together
    groups = [len(list(g)) for _, g in itertools.groupby(rendered, key=lambda r: id(r[0]))]
    note = _preflight(req, job_settings.tape)
    try:
        job = print_labels(imgs, job_settings, req.target, dry_run=req.dry_run, groups=groups)
    except Exception as e:
        raise HTTPException(502, f"Printing failed: {e}") from e
    if req.dry_run:
        return Response(job, media_type="application/octet-stream",
                        headers={"Content-Disposition": 'attachment; filename="labels.bin"'})
    return {"labels": len(imgs), "bytes": len(job), "printer_note": note,
            "tape_mm": round(sum(_label_mm(i, job_settings.margin_mm) for i in imgs), 1)}


def _preflight(req, tape_key: str) -> str:
    """Ask the printer whether it can take the job; refuse with its reason if not.

    A refusal's detail is {"message", "reason"}, so the page can offer "Print anyway" when only
    the tape width differs (reason "tape_width")."""
    if req.dry_run or not req.check_printer:
        return ""
    ok, msg, reason = preflight_reason(req.target, tape_key)
    if not ok:
        raise HTTPException(409, {"message": msg, "reason": reason})
    return msg


class QuickRequest(BaseModel):
    text: str = Field(max_length=2000)
    settings: dict = {}          # the label's own settings (preset + tweaks)
    copies: int = Field(1, ge=1, le=50)
    presets: dict | None = None  # for the job-level settings (margin, cut, resolution)
    target: str = Field("", max_length=255)
    dry_run: bool = False
    check_printer: bool = True


def _quick(req: QuickRequest):
    cfg = _config(req)
    try:
        # job-level settings always come from Default, like every other print job
        s = Settings.from_dict({**req.settings, **{k: cfg["base"][k] for k in JOB_LEVEL}})
        spec = quick_spec(req.text, s)
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e)) from e
    return s, render_label(spec, s)


@app.post("/api/quick/preview")
def quick_preview(req: QuickRequest):
    s, img = _quick(req)
    return {"png": base64.b64encode(preview_png(img, s, scale=2)).decode(),
            "length_mm": round(_label_mm(img, s.margin_mm), 1), "tape": TAPES[s.tape][0],
            "warnings": img.info.get("warnings", []), "notes": img.info.get("notes", [])}


@app.post("/api/quick/print")
def quick_print(req: QuickRequest):
    s, img = _quick(req)
    if not req.dry_run and not req.target.strip():
        raise HTTPException(400, "Enter the printer's IP address (or 'usb')")
    imgs = [img] * req.copies
    note = _preflight(req, s.tape)
    try:
        job = print_labels(imgs, s, req.target, dry_run=req.dry_run)
    except Exception as e:
        raise HTTPException(502, f"Printing failed: {e}") from e
    if req.dry_run:
        return Response(job, media_type="application/octet-stream",
                        headers={"Content-Disposition": 'attachment; filename="quick-label.bin"'})
    return {"labels": len(imgs), "bytes": len(job), "printer_note": note,
            "tape_mm": round(_label_mm(img, s.margin_mm) * len(imgs), 1)}


class CheckRequest(BaseModel):
    target: str = Field(max_length=255)


@app.post("/api/check")
def check(req: CheckRequest):
    """Can Primo reach the printer, and is it ready? `status` is None when the printer accepted
    the connection but didn't report its status."""
    ok, msg = check_reachable(req.target)
    if not ok:
        return {"ok": False, "message": msg, "status": None}
    try:
        st = read_status(req.target)
    except ValueError:
        return {"ok": False, "status": None,
                "message": "Something answered at this address, but it isn't a Brother P-touch printer."}
    except OSError as e:
        return {"ok": False, "message": f"Couldn't reach the printer: {e}", "status": None}
    if st is None:
        return {"ok": True, "status": None,
                "message": f"{msg} It didn't report its status, so tape and errors can't be checked."}
    return {"ok": not st.errors, "message": st.describe(),
            "status": {"width_mm": st.width_mm, "media": st.media, "errors": st.errors,
                       "warnings": st.warnings, "model_code": st.model_code}}


# Outermost layer: host, origin and access-code checks plus security headers on every response.
app.add_middleware(Guard)
