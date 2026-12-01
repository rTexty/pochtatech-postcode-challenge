"""Build the optional on-device organizer dataset from both authorized XLSX files.

Original sheet cells stay verbatim. Dated example facts are fictional and restricted to the selected 18 rows.
Usage: python3 scripts/import-organizer.py /path/to/authorized/workbooks [output.json]
"""
from pathlib import Path
from zipfile import ZipFile
import argparse
import hashlib
import json
import os
import xml.etree.ElementTree as ET

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def read_book(path, width):
    with ZipFile(path) as book:
        strings = ["".join(t.text or "" for t in s.iter(NS + "t")) for s in
                   ET.fromstring(book.read("xl/sharedStrings.xml"))]
        data = ET.fromstring(book.read("xl/worksheets/sheet1.xml")).find(NS + "sheetData")
        for row in data[1:]:
            values = [""] * width
            for cell in row:
                col = cell.attrib["r"].rstrip("0123456789")
                if len(col) != 1 or ord(col) - 65 >= width:
                    continue
                raw = cell.findtext(NS + "v", "")
                values[ord(col)-65] = strings[int(raw)] if cell.get("t") == "s" and raw else raw
            if any(values):
                yield tuple(values)



def build(source, manifest):
    names = list(manifest["sourceSha256"])
    for name in names:
        data = (source / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != manifest["sourceSha256"][name]:
            raise ValueError(f"Source changed: {name}; the dated fixture needs fresh adjudication.")
    shipments = list(read_book(source / next(n for n in names if n.startswith("Testovaya")), 7))
    routes = list(read_book(source / next(n for n in names if n.startswith("Testovyy")), 10))
    expressions = sorted({r[7] for r in routes})
    refs = {x:i for i,x in enumerate(expressions)}
    demo = []
    states = {"ready":"current","missing_index":"missing","stale_authority":"stale","no_plan_match":"missing"}
    for r in manifest["demo"]:
        raw = shipments[r["shipmentRow"]-2]
        demo.append({
            **r, "barcode":raw[0], "kind":raw[1].strip(), "grams":int(raw[2]), "shortName":raw[3],
            "category":raw[4].strip(), "method":raw[5].strip(), "origin":raw[6].strip(),
            "eligibility":{"indexStatus": states[r["scenario"]], "active": True, "expiryAt":"2026-11-27T09:00:00Z"},
            "dimensionsMm":{"l":200,"w":150,"h":80},
            "fixturePredicates":{"country":"643","class":"Внутренняя","grade":"Без разряда"},
            "provenance":{"barcodeAndObservedFields":"organizer workbook","indexAndEligibility":"fictional scenario selected before product development",
                          "dimensionsAndRestrictions":"fictional signed registration / measurement adapter",
                          "physicalEvents":"simulated local operator observation","expiry":"fictional recorded deadline"}
        })
    return {"version":manifest["version"],"books":manifest["sourceSha256"],"columns":manifest["columns"],
            "indexExpressions":expressions,"shipments":shipments,
            "plan":[[*r[:7],refs[r[7]],*r[8:]] for r in routes],"demo":demo}

if __name__ == "__main__":
    app = Path(__file__).resolve().parents[1]
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("source",type=Path)
    args.add_argument("output",type=Path,nargs="?",default=app / "data/organizer.json")
    options = args.parse_args()
    m = json.loads((app/"data/authorized-fixture-manifest.json").read_text())
    dataset = build(options.source,m)
    assert len(dataset["shipments"]) == 11422 and len(dataset["plan"]) == 8711 and len(dataset["demo"]) == 18
    data = json.dumps(dataset,ensure_ascii=False,separators=(",",":")).encode()+bytes([10])
    options.output.parent.mkdir(parents=True,exist_ok=True)
    import tempfile
    with tempfile.NamedTemporaryFile(dir=options.output.parent,delete=False) as f:
        temp=Path(f.name)
        f.write(data)
    try:
        os.chmod(temp,0o600)
        temp.replace(options.output)
    finally:
        temp.unlink(missing_ok=True)
    print(f"{len(dataset['shipments'])} shipments, {len(dataset['plan'])} plan rows, 18 fictional overlays. SHA-256 {hashlib.sha256(data).hexdigest()}")
