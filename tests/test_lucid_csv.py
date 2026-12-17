"""Lucid "CSV of Shape Data" import: cable names, notes, guessed types, pages."""

import csv
import io
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from labelapp.lucid_csv import extract_cables_csv, guess_kind, is_lucid_csv  # noqa: E402

HEADER = ["Id", "Name", "Shape Library", "Page ID", "Contained By", "Group", "Line Source", "Line Destination",
          "Source Arrow", "Destination Arrow", "Status", "Text Area 1", "Text Area 2", "Text Area 3"]


def lucid_csv(pages: dict[str, list[tuple[str, list[str]]]]) -> bytes:
    """Build a CSV laid out the way Lucid exports it: a Document row, Page rows, then shapes and lines."""
    rows, page_ids, i = [[1, "Document", "", "", "", "", "", "", "", "", "Draft", "", "", ""]], {}, 2
    for title in pages:
        page_ids[title] = i
        rows.append([i, "Page", "", "", "", "", "", "", "", "", "", title, "", ""])
        i += 1
    for title, items in pages.items():
        for name, texts in items:
            t = (texts + ["", "", ""])[:3]
            line = name == "Line"
            rows.append([i, name, "" if line else "Standard", page_ids[title], "", "", "90" if line else "", "91" if line else "",
                         "None" if line else "", "Arrow" if line else "", "", *t])
            i += 1
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(HEADER)
    w.writerows(rows)
    return out.getvalue().encode("utf-8-sig")  # Lucid's export starts with a byte order mark


SAMPLE = lucid_csv({
    "Design": [
        ("ProcessBlock", ["SW-1"]),
        ("ProcessBlock", ["RF IN\n[COAX]"]),
        ("Line", ["SW1.HDMIOUT1-DISP1.HDMIIN"]),
        ("Line", ["(10ft UTP)", "SW1.LAN-NET1.LAN"]),
        ("Line", ["(1ft UTP)", "DA1.DTPOUT1-RX1.DTPIN", "(UTP)"]),
        ("Line", ["MOD1.RFOUT-SPL1.IN"]),
        ("Line", ["SPL1.OUT1-SPL2.IN"]),           # no hint: takes coax from SPL1's other cable
        ("Line", ["CTRL1.RS232-DISP1.RS232IN"]),
        ("Line", ["AMP1.70VOUT-SPKRS"]),
        ("Line", []),                             # a line with no text
        ("TextBlock", ["SW1.HDMIOUT2-DISP2.HDMIIN"]),  # a name typed in a loose text box
    ],
    "Tree": [
        ("Line", ["SW1.HDMIOUT1-DISP1.HDMIIN"]),
        ("Line", ["MOD1.RFOUT-SPL1.IN", "(RG6)"]),
    ],
})


def by_label(result):
    return {c["label"]: c for c in result["cables"]}


def test_detects_lucid_csv():
    assert is_lucid_csv(SAMPLE)
    assert not is_lucid_csv(b"%PDF-1.7")
    assert not is_lucid_csv(b"label,copies\nA.B-C.D,2\n")


def test_reads_names_and_notes_from_lines():
    c = by_label(extract_cables_csv(SAMPLE))
    assert c["SW1.LAN-NET1.LAN"]["length"] == "10ft" and c["SW1.LAN-NET1.LAN"]["media"] == "UTP"
    assert c["SW1.HDMIOUT1-DISP1.HDMIIN"]["src"] == "SW1.HDMIOUT1"
    assert c["SW1.HDMIOUT1-DISP1.HDMIIN"]["dst"] == "DISP1.HDMIIN"
    # two notes on one line are kept and flagged, as with PDFs
    assert "more than one length/type note on this wire" in c["DA1.DTPOUT1-RX1.DTPIN"]["warnings"]
    assert "'SPKRS' has no port" in c["AMP1.70VOUT-SPKRS"]["warnings"]
    assert "is a text box in Lucid, not text on a line" in c["SW1.HDMIOUT2-DISP2.HDMIIN"]["warnings"]
    assert not any(k.startswith(("RF IN", "SW-1")) for k in c)


def test_guesses_cable_types():
    c = by_label(extract_cables_csv(SAMPLE))
    assert c["SW1.HDMIOUT1-DISP1.HDMIIN"]["kind"] == "HDMI"
    assert c["SW1.LAN-NET1.LAN"]["kind"] == "CAT6a"
    assert c["DA1.DTPOUT1-RX1.DTPIN"]["kind"] == "CAT6a"
    assert c["MOD1.RFOUT-SPL1.IN"]["kind"] == "Coaxial"
    assert c["SPL1.OUT1-SPL2.IN"]["kind"] == "Coaxial"
    assert c["CTRL1.RS232-DISP1.RS232IN"]["kind"] == "Control"
    assert c["AMP1.70VOUT-SPKRS"]["kind"] == "Speaker Wire"
    assert guess_kind("SW1.AUDOUT", "AMP1.AUDIN2", "") == "3 Conductor Audio"
    assert guess_kind("A.OUT1", "B.IN", "RG6") == "Coaxial"
    assert guess_kind("A.OUT1", "B.IN", "") == ""


def test_pages_merge_or_pick_one():
    whole = extract_cables_csv(SAMPLE)
    assert [(p["title"], p["cables"]) for p in whole["pages"]] == [("Design", 8), ("Tree", 2)]
    merged = by_label(whole)["MOD1.RFOUT-SPL1.IN"]
    assert merged["occurrences"] == 2 and merged["media"] == "RG6"  # the note from the Tree page joins in

    tree = extract_cables_csv(SAMPLE, "Tree")
    assert sorted(by_label(tree)) == ["MOD1.RFOUT-SPL1.IN", "SW1.HDMIOUT1-DISP1.HDMIIN"]
    with pytest.raises(ValueError):
        extract_cables_csv(SAMPLE, "No such page")


def test_extract_endpoint_takes_csv():
    from fastapi.testclient import TestClient
    from labelapp.app import app

    client = TestClient(app, base_url="http://localhost")  # Primo only answers its own page on this computer
    r = client.post("/api/extract", files={"file": ("rac.csv", SAMPLE, "text/csv")})
    assert r.status_code == 200 and r.json()["source"] == "lucid_csv" and len(r.json()["cables"]) == 8
    r = client.post("/api/extract", params={"page": "Tree"}, files={"file": ("rac.csv", SAMPLE, "text/csv")})
    assert r.status_code == 200 and len(r.json()["cables"]) == 2
    r = client.post("/api/extract", files={"file": ("notes.txt", b"hello", "text/plain")})
    assert r.status_code == 400
