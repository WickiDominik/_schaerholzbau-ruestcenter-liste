// Liest cadwork Produktionslisten (.cwlm) direkt im Browser – ohne Server, ohne Firebird.
//
// Eine .cwlm ist ein ZIP mit einer Firebird-2.5-Datenbank (CONTENT_3D.FDB, On-Disk-Structure 11).
// Dieses Modul entpackt das ZIP, liest die Datenbankseiten selbst aus und erzeugt dasselbe
// JSON wie converter/cwlm2json.py. Gelesen wird nur, was die Liste braucht.
//
// Verwendung: const doc = await readCwlm(arrayBuffer, "datei.cwlm");
//
// Eine .3dlm ist ein ZIP mit genau einer .cwlm (die Liste) und einer .btlx (Bearbeitungen und Form der
// Einzelteile, ein Vertreter pro PL-Nr.). readListFile erkennt beide Formate:
//   const doc = await readListFile(arrayBuffer, "datei.3dlm");  // doc.parts = { "<PL-Nr>": Teil }

export const FORMAT = "cwlm-viewer/1";

/* ======================= ZIP ======================= */

async function unzipFirst(buf, predicate, missing = "Keine Datenbank (.FDB) in der .cwlm gefunden") {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Keine gültige .cwlm-Datei (kein ZIP-Archiv)");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const td = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), crc = dv.getUint32(p + 16, true);
    const csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true), name = td.decode(u8.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (!predicate(name)) continue;
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const data = u8.subarray(start, start + csize);
    if (method === 0) return data;
    if (method !== 8) throw new Error("ZIP-Komprimierung " + method + " wird nicht unterstützt");
    // Als gzip verpacken (Kopf + Rohdaten + CRC32 und Grösse aus dem ZIP-Verzeichnis):
    // "gzip" können alle DecompressionStream-Versionen, "deflate-raw" erst neuere (z. B. Android-WebView ab 103)
    const head = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
    const tail = new Uint8Array(8), tv = new DataView(tail.buffer);
    tv.setUint32(0, crc, true);
    tv.setUint32(4, usize, true);
    const stream = new Blob([head, data, tail]).stream().pipeThrough(new DecompressionStream("gzip"));
    const out = new Uint8Array(await new Response(stream).arrayBuffer());
    if (usize && out.length !== usize) throw new Error("ZIP-Inhalt unvollständig");
    return out;
  }
  throw new Error(missing);
}

// Namen aller Einträge eines ZIP (ohne zu entpacken)
function zipNames(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf), td = new TextDecoder(), names = [];
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return names;
  let p = dv.getUint32(eocd + 16, true);
  for (let n = 0, count = dv.getUint16(eocd + 10, true); n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    names.push(td.decode(u8.subarray(p + 46, p + 46 + nlen)));
    p += 46 + nlen + xlen + clen;
  }
  return names;
}

/* ======================= Firebird ODS 11 ======================= */

const PAG_POINTER = 4, PAG_DATA = 5;
// Flags im Datensatz-Kopf
const RHD_DELETED = 1, RHD_CHAIN = 2, RHD_FRAGMENT = 4, RHD_INCOMPLETE = 8, RHD_BLOB = 16;
const RHD_SIZE = 13, RHDF_SIZE = 22, BLH_SIZE = 28;

// Feste Layouts der benötigten Systemtabellen (ODS 11.x, Firebird 2.x)
const REL_RELATION_FIELDS = 5, REL_RELATIONS = 6, REL_FORMATS = 8;
const SYS = {
  relations: { id: 32, name: 42 },                                   // RDB$RELATIONS
  relationFields: { field: 4, relation: 35, position: 290, id: 306 }, // RDB$RELATION_FIELDS
  formats: { relation: 4, format: 6, descriptor: 8 },                 // RDB$FORMATS
};

class FbDatabase {
  constructor(u8) {
    this.u8 = u8;
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const ods = this.dv.getUint16(18, true) & 0x7fff;
    this.ps = this.dv.getUint16(16, true);
    if (u8[0] !== 1 || ods !== 11 || ![1024, 2048, 4096, 8192, 16384].includes(this.ps)) {
      throw new Error(`Datenbankformat nicht unterstützt (ODS ${ods}) – evtl. neuere cadwork-Version`);
    }
    // Datensätze pro Datenseite (für Blob-Adressen): (Seite - Kopf) / (Slot + Datensatzkopf)
    this.maxRecords = Math.floor((this.ps - 28) / (4 + RHD_SIZE));
    this.td = new TextDecoder();
    this.pointerPages = new Map();
    const pages = Math.floor(u8.length / this.ps);
    for (let p = 0; p < pages; p++) {
      const o = p * this.ps;
      if (u8[o] !== PAG_POINTER) continue;
      const rel = this.dv.getUint16(o + 26, true);
      if (!this.pointerPages.has(rel)) this.pointerPages.set(rel, []);
      this.pointerPages.get(rel).push({ page: p, seq: this.dv.getInt32(o + 16, true) });
    }
    for (const list of this.pointerPages.values()) list.sort((a, b) => a.seq - b.seq);
    this.dpCache = new Map();
  }

  // Datenseiten einer Tabelle: Sequenznummer -> Seitennummer
  dataPages(rel) {
    let m = this.dpCache.get(rel);
    if (m) return m;
    m = new Map();
    const { dv, u8, ps } = this;
    for (const { page } of this.pointerPages.get(rel) || []) {
      const po = page * ps, count = dv.getUint16(po + 24, true);
      for (let s = 0; s < count; s++) {
        const dp = dv.getInt32(po + 32 + s * 4, true);
        if (dp > 0 && u8[dp * ps] === PAG_DATA && dv.getUint16(dp * ps + 20, true) === rel) m.set(dv.getInt32(dp * ps + 16, true), dp);
      }
    }
    this.dpCache.set(rel, m);
    return m;
  }

  slot(page, line) {
    const o = page * this.ps;
    if (line >= this.dv.getUint16(o + 22, true)) return null;
    const off = this.dv.getUint16(o + 24 + line * 4, true), len = this.dv.getUint16(o + 26 + line * 4, true);
    return off && len ? { o: o + off, len } : null;
  }

  // Datensatz inkl. Fragmenten lesen und entpacken
  record(page, line) {
    const { dv, u8 } = this;
    const parts = [];
    let r = this.slot(page, line), guard = 0;
    while (r && guard++ < 10000) {
      if (dv.getUint16(r.o + 10, true) & RHD_INCOMPLETE) {
        parts.push(u8.subarray(r.o + RHDF_SIZE, r.o + r.len));
        r = this.slot(dv.getInt32(r.o + 16, true), dv.getUint16(r.o + 20, true));
      } else {
        parts.push(u8.subarray(r.o + RHD_SIZE, r.o + r.len));
        r = null;
      }
    }
    return decompress(parts);
  }

  // Alle aktuellen Datensätze einer Tabelle: { format, data }
  *records(rel) {
    const { dv, u8 } = this;
    const pages = [...this.dataPages(rel).entries()].sort((a, b) => a[0] - b[0]);
    for (const [, dp] of pages) {
      const cnt = dv.getUint16(dp * this.ps + 22, true);
      for (let line = 0; line < cnt; line++) {
        const r = this.slot(dp, line);
        if (!r) continue;
        const flags = dv.getUint16(r.o + 10, true);
        if (flags & (RHD_DELETED | RHD_CHAIN | RHD_FRAGMENT | RHD_BLOB)) continue;
        yield { format: u8[r.o + 12], data: this.record(dp, line) };
      }
    }
  }

  // Blob anhand der 8-Byte-Blob-ID aus einem Datensatz lesen
  blob(rel, bid) {
    const v = new DataView(bid.buffer, bid.byteOffset, 8);
    const num = v.getUint8(3) * 2 ** 32 + v.getUint32(4, true);
    const dp = this.dataPages(rel).get(Math.floor(num / this.maxRecords));
    const r = dp !== undefined && this.slot(dp, num % this.maxRecords);
    if (!r) throw new Error("Blob nicht gefunden");
    const { dv, u8, ps } = this;
    if (!(dv.getUint16(r.o + 10, true) & RHD_BLOB)) throw new Error("Blob-Verweis ungültig");
    const level = u8[r.o + 12], flags = dv.getUint16(r.o + 10, true);
    let raw;
    if (level === 0) raw = u8.subarray(r.o + BLH_SIZE, r.o + r.len);
    else {
      let pages = [];
      for (let i = r.o + BLH_SIZE; i + 4 <= r.o + r.len; i += 4) pages.push(dv.getInt32(i, true));
      if (level === 2) pages = pages.flatMap(p => {
        const o = p * ps, len = dv.getUint16(o + 24, true), out = [];
        for (let i = 0; i < len; i += 4) out.push(dv.getInt32(o + 28 + i, true));
        return out;
      });
      raw = concat(pages.map(p => { const o = p * ps; return u8.subarray(o + 28, o + 28 + dv.getUint16(o + 24, true)); }));
    }
    // Segment-Blob: [Länge 2 Byte][Daten]...; Stream-Blob (Flag 32): Rohdaten
    if (flags & 32) return raw;
    const parts = [];
    for (let i = 0; i + 2 <= raw.length;) {
      const l = raw[i] | raw[i + 1] << 8;
      parts.push(raw.subarray(i + 2, i + 2 + l));
      i += 2 + l;
    }
    return concat(parts);
  }
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let k = 0;
  for (const p of parts) { out.set(p, k); k += p.length; }
  return out;
}

// Firebird-Datensatzkompression (Run-Length): n>0 = n Bytes kopieren, n<0 = nächstes Byte -n mal
function decompress(parts) {
  const src = parts.length === 1 ? parts[0] : concat(parts);
  let n = 0;
  for (let i = 0; i < src.length;) {
    const c = (src[i] << 24) >> 24;
    if (c > 0) { n += c; i += 1 + c; } else if (c < 0) { n -= c; i += 2; } else i++;
  }
  const out = new Uint8Array(n);
  let k = 0;
  for (let i = 0; i < src.length;) {
    const c = (src[i] << 24) >> 24;
    if (c > 0) { out.set(src.subarray(i + 1, i + 1 + c), k); k += c; i += 1 + c; }
    else if (c < 0) { out.fill(src[i + 1], k, k - c); k -= c; i += 2; }
    else i++;
  }
  return out;
}

/* ---------- Tabellen mit Spaltennamen lesen ---------- */

class FbReader {
  constructor(db) {
    this.db = db;
    const td = db.td, fixed = (d, o, l) => td.decode(d.subarray(o, o + l)).replace(/[\s\0]+$/, "");
    this.relIds = new Map();
    for (const { data } of db.records(REL_RELATIONS)) {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      this.relIds.set(fixed(data, SYS.relations.name, 31), dv.getInt16(SYS.relations.id, true));
    }
    if (this.relIds.get("RDB$RELATIONS") !== REL_RELATIONS || this.relIds.get("RDB$FORMATS") !== REL_FORMATS) {
      throw new Error("Systemtabellen nicht erkannt – Datenbankversion wird nicht unterstützt");
    }
    this.fields = new Map(); // Tabelle -> [{name, id, position}]
    for (const { data } of db.records(REL_RELATION_FIELDS)) {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const rel = fixed(data, SYS.relationFields.relation, 31);
      if (!this.fields.has(rel)) this.fields.set(rel, []);
      this.fields.get(rel).push({
        name: fixed(data, SYS.relationFields.field, 31),
        position: dv.getInt16(SYS.relationFields.position, true),
        id: dv.getInt16(SYS.relationFields.id, true),
      });
    }
    this.formats = new Map(); // "rel:format" -> [descriptor]
    for (const { data } of db.records(REL_FORMATS)) {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const rel = dv.getInt16(SYS.formats.relation, true), fmt = dv.getInt16(SYS.formats.format, true);
      this.formats.set(rel + ":" + fmt, { relation: rel, bid: data.slice(SYS.formats.descriptor, SYS.formats.descriptor + 8) });
    }
  }

  format(rel, fmt) {
    const f = this.formats.get(rel + ":" + fmt);
    if (!f) throw new Error(`Format ${fmt} für Tabelle ${rel} fehlt`);
    if (!f.descs) {
      const raw = this.db.blob(REL_FORMATS, f.bid), dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      f.descs = [];
      for (let i = 0; i + 12 <= raw.length; i += 12) {
        f.descs.push({ dtype: raw[i], scale: dv.getInt8(i + 1), length: dv.getUint16(i + 2, true), sub: dv.getInt16(i + 4, true), offset: dv.getUint32(i + 8, true) });
      }
    }
    return f.descs;
  }

  // Liefert { columns: [Name...], rows: [[Wert...]] } in Spaltenreihenfolge wie "select *"
  table(name, { blobs = [] } = {}) {
    const rel = this.relIds.get(name);
    if (rel === undefined) throw new Error(`Tabelle ${name} fehlt in der Liste`);
    const fields = (this.fields.get(name) || []).slice().sort((a, b) => a.position - b.position);
    const rows = [];
    for (const { format, data } of this.db.records(rel)) {
      const descs = this.format(rel, format);
      rows.push(fields.map(f => this.value(rel, data, descs, f.id, blobs.includes(f.name))));
    }
    return { columns: fields.map(f => f.name), rows };
  }

  value(rel, data, descs, id, readBlob) {
    const d = descs[id];
    if (!d || d.dtype === 0 || d.offset + d.length > data.length) return null;
    if (data[id >> 3] & (1 << (id & 7))) return null; // NULL-Bitmap
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength), o = d.offset;
    const scaled = v => d.scale < 0 ? v * 10 ** d.scale : v;
    switch (d.dtype) {
      case 1: return text(data.subarray(o, o + d.length), d.sub, true);           // CHAR
      case 3: return text(data.subarray(o + 2, o + 2 + dv.getUint16(o, true)), d.sub, false); // VARCHAR
      case 7: return scaled(dv.getInt8(o));
      case 8: return scaled(dv.getInt16(o, true));
      case 9: return scaled(dv.getInt32(o, true));
      case 19: return scaled(Number(dv.getBigInt64(o, true)));
      case 11: return dv.getFloat32(o, true);
      case 12: return dv.getFloat64(o, true);
      case 17: { // Blob
        const bid = data.subarray(o, o + 8);
        if (!readBlob || bid.every(b => b === 0)) return { blob: true };
        return text(this.db.blob(rel, bid), d.sub === 1 ? 4 : 1, false);
      }
      case 14: return dateStr(dv.getInt32(o, true));
      case 16: return dateStr(dv.getInt32(o, true)) + " " + timeStr(dv.getUint32(o + 4, true));
      case 15: return timeStr(dv.getUint32(o, true));
      default: return null;
    }
  }
}

// Text dekodieren. Zeichensatz OCTETS (1) bleibt binär wie im Python-Konverter (fdb liefert bytes).
const UTF8 = new TextDecoder("utf-8", { fatal: true }), LATIN = new TextDecoder("windows-1252");
function text(bytes, sub, padded) {
  const cs = sub & 0xff;
  if (cs === 1) return { bytes: bytes.slice() };
  let s;
  if (cs === 3 || cs === 4) { try { s = UTF8.decode(bytes); } catch (e) { s = LATIN.decode(bytes); } }
  else s = LATIN.decode(bytes);
  return padded ? s.replace(/ +$/, "") : s;
}
function dateStr(days) { // Firebird: Tage seit 17.11.1858
  const d = new Date(Date.UTC(1858, 10, 17) + days * 864e5);
  return d.toISOString().slice(0, 10);
}
function timeStr(t) { // 1/10000 Sekunden
  const s = Math.floor(t / 10000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, "0")).join(":");
}

/* ======================= Minimaler XML-Parser für die Listen-Einstellung ======================= */

function parseXml(src) {
  const root = { tag: "#root", attrs: {}, children: [], text: "" }, stack = [root];
  const ent = s => s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) =>
    e === "lt" ? "<" : e === "gt" ? ">" : e === "amp" ? "&" : e === "quot" ? '"' : e === "apos" ? "'" :
    String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const el = { tag: m[3], attrs: {}, children: [], text: "" };
      for (const a of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) el.attrs[a[1]] = ent(a[2] ?? a[3]);
      top.children.push(el);
      if (!m[5]) stack.push(el);
    } else if (m[6]) top.text += ent(m[6]);
  }
  return root.children[0] || null;
}
const child = (el, tag) => el && el.children.find(c => c.tag === tag);
const childText = (el, tag) => { const c = child(el, tag); return c ? c.text : null; };

/* ======================= Liste aufbereiten (wie cwlm2json.py) ======================= */

const ATTRIBUTE_COLUMNS = new Set(["NAME_ID", "GROUP_ID", "SUBGROUP_ID", "COMMENT_ID", "SKU_ID",
  ...Array.from({ length: 10 }, (_, i) => `USER_${String(i + 1).padStart(2, "0")}_ID`)]);
const MATERIAL_COLUMNS = new Set(["MATERIAL_ID"]);
const SKIP_COLUMNS = new Set(["GENERAL_DATA_ID", "VBA_ID", "ENDTYPE_START_ID", "ENDTYPE_END_ID", "BTL_MODEL_ID", "IFC_GUID"]);
const DEFAULT_LABELS = {
  NUMBER_PRODUCTION_LISTE: "PL Nr.", NUMBER_TIMBER_LISTE: "TL Nr.", NAME_ID: "Name",
  GROUP_ID: "Baugruppe", SUBGROUP_ID: "Bauuntergruppe", COMMENT_ID: "Bemerkung",
  SKU_ID: "EDV-Code", QUANTITY: "Anzahl", MATERIAL_ID: "Material",
  WIDTH_REAL: "Breite", HEIGHT_REAL: "Höhe", LENGTH_REAL: "Länge",
  WIDTH_LIST: "Breite", HEIGHT_LIST: "Höhe", LENGTH_LIST: "Länge",
};
const FACTORS = {
  "mm>mm": 1, "mm>cm": 0.1, "mm>dm": 0.01, "mm>m": 0.001,
  "mm2>mm2": 1, "mm2>cm2": 1e-2, "mm2>dm2": 1e-4, "mm2>m2": 1e-6,
  "mm3>mm3": 1, "mm3>cm3": 1e-3, "mm3>dm3": 1e-6, "mm3>m3": 1e-9,
};
function baseUnit(col) {
  if (col.startsWith("VOLUME")) return "mm3";
  if (col.includes("SURFACE") && !col.includes("MOMENT")) return "mm2";
  if (/(WIDTH|HEIGHT|LENGTH|PERIMETER|DIAMETER|AXIS_POINT|CLAMPING|OVER_|ROUNDING|RESTLENGTH|OFFCUT)/.test(col)) return "mm";
  return null;
}
const titleCase = s => s.replace(/_/g, " ").toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase());
const round6 = v => { const r = Math.round(v * 1e6) / 1e6; return Object.is(r, -0) ? 0 : r; };
const isBinary = v => v && typeof v === "object" && v.bytes;
const isEmpty = v => v === null || v === "" || v === 0;

export async function readCwlm(arrayBuffer, fileName) {
  const fdb = await unzipFirst(arrayBuffer, n => /\.fdb$/i.test(n));
  const r = new FbReader(new FbDatabase(fdb));

  const lookup = (table) => {
    const t = r.table(table), iId = t.columns.indexOf("ID"), iName = t.columns.indexOf("NAME_AL"), m = new Map();
    for (const row of t.rows) m.set(row[iId], typeof row[iName] === "string" ? row[iName].trim() : "");
    return m;
  };
  const attributes = lookup("CW_ATTRIBUTES"), materials = lookup("CW_MATERIALS");

  const gdT = r.table("CWLM_GENERAL_DATA", { blobs: ["SETTINGS"] });
  const gd = Object.fromEntries(gdT.columns.map((c, i) => [c, gdT.rows[0] ? gdT.rows[0][i] : null]));
  let settings = null;
  if (typeof gd.SETTINGS === "string") settings = parseXml(gd.SETTINGS.trim());

  const models = r.table("CWLM_MODELS");

  const meta = {}, visible = [], sorting = [];
  if (settings) {
    for (const c of (child(settings, "UnitsAndAlignments") || { children: [] }).children) {
      const dec = parseInt(childText(c, "NumberOfDecimals") || "-1", 10);
      meta[c.attrs.id] = {
        label: c.attrs.editedName || "",
        unit: (childText(c, "Unit") || "").trim(),
        decimals: Number.isNaN(dec) ? -1 : dec,
        align: (childText(c, "Alignment") || "").toLowerCase(),
      };
    }
    for (const c of (child(settings, "VisibleColumns") || { children: [] }).children) visible.push(c.attrs.id);
    for (const c of (child(settings, "SortingColumns") || { children: [] }).children) {
      sorting.push({ id: c.attrs.id, order: c.attrs.sorting_order === "descending" ? "desc" : "asc", summary: c.attrs.isSummaryRow === "true" });
    }
  }

  let columns = [], colIndex = [];
  models.columns.forEach((col, i) => {
    if (SKIP_COLUMNS.has(col)) return;
    const values = models.rows.map(row => row[i]);
    if (values.some(isBinary) || values.some(v => v && v.blob)) return;
    const m = meta[col] || {};
    const isText = ATTRIBUTE_COLUMNS.has(col) || MATERIAL_COLUMNS.has(col) || values.some(v => typeof v === "string");
    let unit = m.unit || "";
    const bu = baseUnit(col);
    const factor = bu ? (FACTORS[bu + ">" + unit.toLowerCase()] ?? 1) : 1;
    if (bu && !unit) unit = bu;
    columns.push({
      id: col,
      label: m.label || DEFAULT_LABELS[col] || titleCase(col),
      unit,
      decimals: isText ? -1 : (m.decimals ?? -1),
      align: m.align || (isText ? "left" : "right"),
      type: isText ? "text" : "number",
    });
    colIndex.push({ i, col, factor, isText, isFloat: false });
  });

  // Fliesskomma-Spalten erkennen wir am Datentyp (wie fdb: float/double -> float, Ganzzahl -> int)
  const relModels = r.relIds.get("CWLM_MODELS");
  const fieldIds = new Map((r.fields.get("CWLM_MODELS") || []).map(f => [f.name, f.id]));
  const anyFormat = [...r.formats.keys()].filter(k => k.startsWith(relModels + ":")).map(k => +k.split(":")[1]).sort((a, b) => b - a)[0];
  const descs = anyFormat !== undefined ? r.format(relModels, anyFormat) : [];
  for (const c of colIndex) { const d = descs[fieldIds.get(c.col)]; c.isFloat = !!d && (d.dtype === 11 || d.dtype === 12); }

  let elements = models.rows.map(row => colIndex.map(({ i, col, factor, isText, isFloat }) => {
    let v = row[i];
    if (ATTRIBUTE_COLUMNS.has(col)) return v ? (attributes.get(v) ?? "") : "";
    if (MATERIAL_COLUMNS.has(col)) return v ? (materials.get(v) ?? "") : "";
    if (typeof v === "string") return v.trim();
    if (v === null || v === undefined) return isText ? "" : null;
    if (typeof v === "number" && isFloat) return round6(v * factor);
    return v;
  }));

  const keepAlways = new Set([...visible, ...sorting.map(s => s.id), "ID", "QUANTITY"]);
  const keep = columns.map((c, k) => k).filter(k => keepAlways.has(columns[k].id) || elements.some(e => !isEmpty(e[k])));
  columns = keep.map(k => columns[k]);
  elements = elements.map(e => keep.map(k => e[k]));
  const ids = new Set(columns.map(c => c.id));

  const str = v => (typeof v === "string" ? v.trim() : "");
  const guid = isBinary(gd.GUID) ? Array.from(gd.GUID.bytes, b => b.toString(16).padStart(2, "0")).join("") : "";
  const listType = settings && child(settings, "ListType") ? child(settings, "ListType").attrs.value || "" : "";
  return {
    format: FORMAT,
    source: fileName,
    listId: guid + ":" + fileName,
    project: {
      number: str(gd.PROJECT_NUMBER), name: str(gd.PROJECT_NAME), part: str(gd.PROJECT_PART),
      designer: str(gd.DESIGNER_NAME), customer: str(gd.CUSTOMER_NAME), file3d: str(gd.FILENAME_3D),
      exportTime: str(gd.EXPORT_TIME),
    },
    listType,
    visible: visible.filter(c => ids.has(c)),
    sorting: sorting.filter(s => ids.has(s.id)),
    columns,
    elements,
  };
}

/* ======================= .3dlm = .cwlm + .btlx ======================= */

// Liest .cwlm oder .3dlm (am Inhalt erkannt: eine .3dlm enthält eine .btlx)
export async function readListFile(arrayBuffer, fileName) {
  const names = zipNames(arrayBuffer);
  if (!names.some(n => /\.btlx$/i.test(n))) return readCwlm(arrayBuffer, fileName);
  const cwlm = await unzipFirst(arrayBuffer, n => /\.cwlm$/i.test(n), "Keine Liste (.cwlm) in der .3dlm gefunden");
  const doc = await readCwlm(cwlm.slice().buffer, fileName);
  const btlx = await unzipFirst(arrayBuffer, n => /\.btlx$/i.test(n), "Keine BTLx in der .3dlm gefunden");
  doc.parts = parseBtlx(new TextDecoder().decode(btlx));
  return doc;
}

// BTLx (design2machine, ab 2.0) -> { "<PL-Nr>": { nr, name, length, width, height, material, shape, proc } }
// shape: Punkte (x,y,z hintereinander, mm, Teilkoordinaten: x = Länge) und Flächen (Punktindizes, -1 = Flächenende)
// proc: Bearbeitungen mit Typ (t), Name aus cadwork (n), Bezugsseite (ref) und allen Parametern (v)
export function parseBtlx(text) {
  const root = parseXml(text);
  if (!root || local(root.tag) !== "BTLx") throw new Error("keine BTLx-Datei");
  const parts = {};
  const num = s => { const n = Number(s); return s !== "" && s != null && Number.isFinite(n) ? n : s; };
  const walk = el => {
    for (const c of el.children) {
      if (local(c.tag) === "Part") addPart(c); else walk(c);
    }
  };
  const find = (el, ...path) => {
    let cur = el;
    for (const t of path) { cur = cur && cur.children.find(c => local(c.tag) === t); }
    return cur || null;
  };
  const addPart = el => {
    const a = el.attrs, nr = String(a.SingleMemberNumber ?? "").trim();
    if (!nr || parts[nr]) return;
    const ifs = find(el, "Shape", "IndexedFaceSet"), co = ifs && find(ifs, "Coordinate");
    const shape = ifs && co ? {
      p: (co.attrs.point || "").trim().split(/\s+/).filter(Boolean).map(Number),
      f: (ifs.attrs.coordIndex || "").trim().split(/\s+/).filter(Boolean).map(Number),
    } : null;
    const proc = [];
    for (const pr of (find(el, "Processings") || { children: [] }).children) {
      const v = {};
      for (const c of pr.children) if (!c.children.length) v[local(c.tag)] = num(c.text.trim());
      proc.push({ t: local(pr.tag), n: pr.attrs.Name || local(pr.tag), ref: num(pr.attrs.ReferencePlaneID ?? ""), id: num(pr.attrs.ProcessID ?? ""), v });
    }
    parts[nr] = {
      nr, name: a.Designation || "", material: a.Material || "", annotation: a.Annotation || "", group: a.Group || "",
      length: Number(a.Length) || 0, width: Number(a.Width) || 0, height: Number(a.Height) || 0,
      shape: shape && shape.p.length >= 9 && shape.f.length ? shape : null, proc,
    };
  };
  walk(root);
  return parts;
}
function local(tag) { return String(tag).replace(/^.*:/, ""); }
