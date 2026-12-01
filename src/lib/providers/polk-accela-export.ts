import { parseAddressQuery } from "../address";

/**
 * Polk County Accela Citizen Access (aca-prod.accela.com/POLKCO) record exports.
 *
 * The portal's "Download results" CSV has the columns
 *   Record Number, Record Type, Address, Status, Date, Project Name, Description, Expiration Date, Short Notes
 * Some exports quote every field and end each line with a comma. Some rows have a blank
 * Address (the address is typed into Description); those are kept in the normalized
 * file but cannot be found by address.
 *
 * scripts/build-accela-permits.ts turns a folder of exports into gzipped street-key shards
 * under data/accela/, read by PolkAccelaExportProvider.
 */
export const ACCELA_EXPORT_FIELDS = [
  "permit", "type", "status", "date", "project", "desc", "expires", "notes",
  "siteNum", "street", "city", "zip", "streetKey",
] as const;

/** One shard row. Order matches ACCELA_EXPORT_FIELDS. */
export type AccelaExportRec = [
  string, string | null, string | null, string | null, string | null, string | null, string | null, string | null,
  string | null, string | null, string | null, string | null, string | null,
];

export interface AccelaExportRow {
  recordNumber: string;
  recordType: string;
  address: string;
  status: string;
  date: string;
  projectName: string;
  description: string;
  expirationDate: string;
  shortNotes: string;
}

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v.trim()));
}

const HEADER: Record<string, keyof AccelaExportRow> = {
  "record number": "recordNumber",
  "record type": "recordType",
  address: "address",
  status: "status",
  date: "date",
  "project name": "projectName",
  description: "description",
  "expiration date": "expirationDate",
  "short notes": "shortNotes",
};

/** Rows of one export file, by header name (trailing empty column ignored). */
export function parseAccelaExport(text: string): AccelaExportRow[] {
  const [head, ...body] = parseCsv(text);
  if (!head) return [];
  const cols = head.map((h) => HEADER[h.trim().toLowerCase()]);
  if (!cols.includes("recordNumber")) throw new Error("Not an Accela export: no Record Number column");
  return body.map((cells) => {
    const row = { recordNumber: "", recordType: "", address: "", status: "", date: "", projectName: "", description: "", expirationDate: "", shortNotes: "" };
    cols.forEach((key, i) => {
      if (key) row[key] = (cells[i] ?? "").replace(/\s+/g, " ").trim();
    });
    return row;
  });
}

/** 12/30/2020 or 5/23/2013 → 2020-12-30. */
export function accelaDate(v: string): string | null {
  const m = v.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

/**
 * "141 BROWNING CIR SE, WINTER HAVEN FL 33884" → street line, city, ZIP.
 * The portal writes CITY when no city was entered; that becomes null.
 */
export function splitAccelaAddress(raw: string): { street: string | null; city: string | null; zip: string | null } {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text || /^(?:FL|FLORIDA)?\s*(?:\d{5}(?:-\d{0,4})?)?$/i.test(text)) return { street: null, city: null, zip: null };
  const comma = text.lastIndexOf(",");
  if (comma < 0) return { street: text, city: null, zip: null };
  // "3929 S HWY 98, 493, LAKELAND FL 33801": the middle part is a lot or unit number.
  const street = text.slice(0, text.indexOf(",")).trim() || null;
  const tail = text.slice(comma + 1).trim();
  const m = tail.match(/^(.*?)\s*\b(?:FL|FLORIDA)\b\.?\s*(\d{5})?/i);
  let city = (m ? m[1] : tail.replace(/\b\d{5}(?:-\d{0,4})?\b/g, "")).replace(/\s+/g, " ").trim().toUpperCase() || null;
  if (city === "CITY") city = null;
  const zip = m?.[2] ?? tail.match(/\b(\d{5})\b/)?.[1] ?? null;
  return { street, city, zip };
}

/** First two letters/digits of a street name; the shard a query and a record share. */
export function accelaShardKey(streetName: string): string {
  return streetName.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 2).padEnd(2, "_");
}

/** Shard row for one export row, using the same parser the search box uses. */
export function toExportRec(row: AccelaExportRow): AccelaExportRec {
  const { street, city, zip } = splitAccelaAddress(row.address);
  let siteNum: string | null = null;
  let streetKey: string | null = null;
  if (street) {
    const parsed = parseAddressQuery([street, city].filter(Boolean).join(", "));
    siteNum = parsed.number;
    streetKey = parsed.streetName ? parsed.streetName.toUpperCase() : null;
  }
  const blank = (v: string) => v || null;
  return [
    row.recordNumber.toUpperCase(), blank(row.recordType), blank(row.status), accelaDate(row.date),
    blank(row.projectName), blank(row.description), accelaDate(row.expirationDate), blank(row.shortNotes),
    siteNum, street ? street.toUpperCase() : null, city, zip, streetKey,
  ];
}

function richness(r: AccelaExportRow): number {
  const filled = Object.values(r).filter((v) => v && v.trim()).length;
  const hasAddress = r.address && !/,\s*CITY$/i.test(r.address) ? 1 : 0;
  return filled * 100000 + hasAddress * 10000 + Object.values(r).join("").length;
}

/** One row per record number: the most informative copy (most fields, a real address, then longest). */
export function dedupeAccelaRows(rows: AccelaExportRow[]): AccelaExportRow[] {
  const best = new Map<string, AccelaExportRow>();
  for (const r of rows) {
    const key = r.recordNumber.toUpperCase().replace(/\s+/g, "");
    if (!key) continue;
    const prev = best.get(key);
    if (!prev || richness(r) > richness(prev)) best.set(key, r);
  }
  return [...best.values()];
}
