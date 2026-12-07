"""Konvertiert cadwork Produktionslisten (.cwlm) in JSON fuer den Listen-Viewer.

Eine .cwlm ist ein ZIP mit einer Firebird-2.5-Datenbank (CONTENT_3D.FDB).
Gelesen wird mit dem eingebetteten Firebird (fbembed.dll) aus der cadwork-Installation.

Aufruf:
    python cwlm2json.py <datei.cwlm | ordner> [...] [--out ORDNER] [--force] [--fb PFAD_ZU_FB25]

Bei einem Ordner werden alle .cwlm konvertiert, deren .json fehlt oder aelter ist.
"""
import argparse
import glob
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from logging.handlers import RotatingFileHandler

import fdb

FORMAT = "cwlm-viewer/1"

# Spalten, deren Wert eine ID in CW_ATTRIBUTES ist
ATTRIBUTE_COLUMNS = {"NAME_ID", "GROUP_ID", "SUBGROUP_ID", "COMMENT_ID", "SKU_ID"} | {
    f"USER_{i:02d}_ID" for i in range(1, 11)
}
MATERIAL_COLUMNS = {"MATERIAL_ID"}
# Interne Spalten ohne Nutzen fuer die Werkstatt
SKIP_COLUMNS = {"GENERAL_DATA_ID", "VBA_ID", "ENDTYPE_START_ID", "ENDTYPE_END_ID", "BTL_MODEL_ID", "IFC_GUID"}

# Fallback-Bezeichnungen, falls die Liste keine editedName enthaelt
DEFAULT_LABELS = {
    "NUMBER_PRODUCTION_LISTE": "PL Nr.", "NUMBER_TIMBER_LISTE": "TL Nr.", "NAME_ID": "Name",
    "GROUP_ID": "Baugruppe", "SUBGROUP_ID": "Bauuntergruppe", "COMMENT_ID": "Bemerkung",
    "SKU_ID": "EDV-Code", "QUANTITY": "Anzahl", "MATERIAL_ID": "Material",
    "WIDTH_REAL": "Breite", "HEIGHT_REAL": "Höhe", "LENGTH_REAL": "Länge",
    "WIDTH_LIST": "Breite", "HEIGHT_LIST": "Höhe", "LENGTH_LIST": "Länge",
}


def find_fb_dir(explicit=None):
    if explicit:
        return explicit
    candidates = sorted(glob.glob(r"C:\Program Files\cadwork.dir\EXE_*\3d.x64\FB25\fbembed.dll"), reverse=True)
    if not candidates:
        sys.exit("fbembed.dll nicht gefunden – Pfad mit --fb angeben (Ordner FB25 der cadwork-Installation).")
    return os.path.dirname(candidates[0])


def base_unit(col):
    """Einheit, in der cadwork den Wert in der DB speichert."""
    if col.startswith("VOLUME"):
        return "mm3"
    if "SURFACE" in col and "MOMENT" not in col:
        return "mm2"
    if re.search(r"(WIDTH|HEIGHT|LENGTH|PERIMETER|DIAMETER|AXIS_POINT|CLAMPING|OVER_|ROUNDING|RESTLENGTH|OFFCUT)", col):
        return "mm"
    return None


FACTORS = {
    ("mm", "mm"): 1, ("mm", "cm"): 0.1, ("mm", "dm"): 0.01, ("mm", "m"): 0.001,
    ("mm2", "mm2"): 1, ("mm2", "cm2"): 1e-2, ("mm2", "dm2"): 1e-4, ("mm2", "m2"): 1e-6,
    ("mm3", "mm3"): 1, ("mm3", "cm3"): 1e-3, ("mm3", "dm3"): 1e-6, ("mm3", "m3"): 1e-9,
}


def read_settings(cur):
    cur.execute("select SETTINGS from CWLM_GENERAL_DATA")
    raw = cur.fetchone()[0]
    if raw is None:
        return None
    if hasattr(raw, "read"):
        raw = raw.read()
    if isinstance(raw, bytes):
        for enc in ("utf-8", "cp1252"):
            try:
                raw = raw.decode(enc)
                break
            except UnicodeDecodeError:
                pass
    raw = re.sub(r"^<\?xml[^>]*\?>", "", raw.strip())
    return ET.fromstring(raw)


def convert(cwlm_path, out_path, fb_dir):
    tmp = tempfile.mkdtemp(prefix="cwlm_")
    try:
        with zipfile.ZipFile(cwlm_path) as z:
            fdb_name = next(n for n in z.namelist() if n.upper().endswith(".FDB"))
            z.extract(fdb_name, tmp)
        db_file = os.path.join(tmp, fdb_name)

        con = fdb.connect(dsn=db_file, user="SYSDBA", password="masterkey", charset="UTF8")
        cur = con.cursor()

        cur.execute("select ID, NAME_AL from CW_ATTRIBUTES")
        attributes = {r[0]: (r[1] or "").strip() for r in cur.fetchall()}
        cur.execute("select ID, NAME_AL from CW_MATERIALS")
        materials = {r[0]: (r[1] or "").strip() for r in cur.fetchall()}

        cur.execute("select * from CWLM_GENERAL_DATA")
        gd_cols = [d[0] for d in cur.description]
        gd = dict(zip(gd_cols, cur.fetchone()))
        settings = read_settings(cur)

        cur.execute("select * from CWLM_MODELS order by ID")
        db_cols = [d[0] for d in cur.description]
        rows = cur.fetchall()
        con.close()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    # Spalten-Metadaten aus der Listen-Einstellung
    meta = {}
    visible, sorting = [], []
    if settings is not None:
        ua = settings.find("UnitsAndAlignments")
        for c in (ua if ua is not None else []):
            meta[c.get("id")] = {
                "label": c.get("editedName") or "",
                "unit": (c.findtext("Unit") or "").strip(),
                "decimals": int(c.findtext("NumberOfDecimals") or -1),
                "align": (c.findtext("Alignment") or "").lower(),
            }
        vc = settings.find("VisibleColumns")
        visible = [c.get("id") for c in (vc if vc is not None else [])]
        sc = settings.find("SortingColumns")
        for c in (sc if sc is not None else []):
            sorting.append({
                "id": c.get("id"),
                "order": "desc" if c.get("sorting_order") == "descending" else "asc",
                "summary": c.get("isSummaryRow") == "true",
            })

    # Werte aufbereiten
    columns, col_index = [], []
    for i, col in enumerate(db_cols):
        if col in SKIP_COLUMNS:
            continue
        values = [r[i] for r in rows]
        if any(isinstance(v, (bytes, bytearray)) for v in values):
            continue
        m = meta.get(col, {})
        is_text = col in ATTRIBUTE_COLUMNS or col in MATERIAL_COLUMNS or any(isinstance(v, str) for v in values)
        unit = m.get("unit", "")
        bu = base_unit(col)
        factor = FACTORS.get((bu, unit.lower()), 1) if bu else 1
        if bu and not unit:
            unit = bu
        columns.append({
            "id": col,
            "label": m.get("label") or DEFAULT_LABELS.get(col, col.replace("_", " ").title()),
            "unit": unit,
            "decimals": m.get("decimals", -1) if not is_text else -1,
            "align": m.get("align") or ("left" if is_text else "right"),
            "type": "text" if is_text else "number",
        })
        col_index.append((i, col, factor, is_text))

    elements = []
    for r in rows:
        out = []
        for i, col, factor, is_text in col_index:
            v = r[i]
            if col in ATTRIBUTE_COLUMNS:
                v = attributes.get(v, "") if v else ""
            elif col in MATERIAL_COLUMNS:
                v = materials.get(v, "") if v else ""
            elif isinstance(v, str):
                v = v.strip()
            elif isinstance(v, float):
                v = round(v * factor, 6)
            elif v is None:
                v = "" if is_text else None
            out.append(v)
        elements.append(out)

    # Leere Spalten entfernen (ausser sichtbare/sortierte)
    keep_always = set(visible) | {s["id"] for s in sorting} | {"ID", "QUANTITY"}
    keep = [
        k for k, c in enumerate(columns)
        if c["id"] in keep_always or any(e[k] not in (None, "", 0, 0.0) for e in elements)
    ]
    columns = [columns[k] for k in keep]
    elements = [[e[k] for k in keep] for e in elements]
    ids = {c["id"] for c in columns}

    project = {
        "number": gd.get("PROJECT_NUMBER") or "",
        "name": gd.get("PROJECT_NAME") or "",
        "part": gd.get("PROJECT_PART") or "",
        "designer": gd.get("DESIGNER_NAME") or "",
        "customer": gd.get("CUSTOMER_NAME") or "",
        "file3d": gd.get("FILENAME_3D") or "",
        "exportTime": gd.get("EXPORT_TIME") or "",
    }
    guid = gd.get("GUID")
    doc = {
        "format": FORMAT,
        "source": os.path.basename(cwlm_path),
        "listId": (guid.hex() if isinstance(guid, (bytes, bytearray)) else "") + ":" + os.path.basename(cwlm_path),
        "project": {k: (v.strip() if isinstance(v, str) else v) for k, v in project.items()},
        "listType": (settings.find("ListType").get("value") if settings is not None and settings.find("ListType") is not None else ""),
        "visible": [c for c in visible if c in ids],
        "sorting": [s for s in sorting if s["id"] in ids],
        "columns": columns,
        "elements": elements,
    }
    # erst in Temp-Datei schreiben, damit Nextcloud nie eine halbe Datei hochlaedt
    tmp_path = out_path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp_path, out_path)
    return len(elements)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("paths", nargs="+")
    ap.add_argument("--out", help="Zielordner (Standard: neben der .cwlm)")
    ap.add_argument("--force", action="store_true", help="auch bereits aktuelle Dateien neu konvertieren")
    ap.add_argument("--fb", help="Ordner mit fbembed.dll")
    ap.add_argument("-r", "--recursive", action="store_true", help="Unterordner mit durchsuchen")
    ap.add_argument("--log", help="Meldungen zusaetzlich in diese Datei schreiben (fuer die geplante Aufgabe)")
    args = ap.parse_args()

    handlers = [logging.StreamHandler()] if sys.stderr else []
    if args.log:
        handlers.append(RotatingFileHandler(args.log, maxBytes=1_000_000, backupCount=2, encoding="utf-8"))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%Y-%m-%d %H:%M:%S", handlers=handlers)
    log = logging.getLogger()

    files = []
    for p in args.paths:
        if os.path.isdir(p):
            pattern = os.path.join(p, "**", "*.cwlm") if args.recursive else os.path.join(p, "*.cwlm")
            files += sorted(glob.glob(pattern, recursive=args.recursive))
        else:
            files.append(p)

    todo = []
    for src in files:
        dst_dir = args.out or os.path.dirname(os.path.abspath(src))
        dst = os.path.join(dst_dir, os.path.splitext(os.path.basename(src))[0] + ".json")
        if args.force or not os.path.exists(dst) or os.path.getmtime(dst) < os.path.getmtime(src):
            todo.append((src, dst))
    if not todo:
        return

    try:
        fb_dir = find_fb_dir(args.fb)
        os.environ["FIREBIRD"] = fb_dir
        os.add_dll_directory(fb_dir)
        fdb.load_api(os.path.join(fb_dir, "fbembed.dll"))
    except BaseException as e:
        log.error(f"FEHLER Firebird laden: {e}")
        sys.exit(2)

    errors = 0
    for src, dst in todo:
        try:
            n = convert(src, dst, fb_dir)
            log.info(f"OK   {src} -> {n} Teile")
        except Exception as e:  # weiter mit den anderen Dateien
            errors += 1
            log.error(f"FEHLER {src}: {e}")
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
