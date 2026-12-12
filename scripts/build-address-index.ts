/**
 * Build data/address-index.json.gz from the Polk Property Appraiser and Accela shards.
 * Run after either county file refresh: npm run build:address-index
 */
import { readdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { gunzipSync, gzipSync } from "zlib";
import { bucketKey, compareHouseNumbers, rowFromLine, type AddressIndexData, type IndexRow } from "../src/lib/address-index-match";

const ROOT = process.cwd();
const PA_DIR = path.join(ROOT, "data", "pa");
const ACCELA_DIR = path.join(ROOT, "data", "accela");
const OUT = path.join(ROOT, "data", "address-index.json.gz");

function readGzipJson(file: string): unknown[] {
  return JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"));
}

function shards(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith("addr-") && name.endsWith(".json.gz")).sort();
}

function joinLine(num: string, street: string): string | null {
  const n = num.trim();
  const s = street.trim();
  if (!n || !s || n === "0") return null;
  const upper = s.toUpperCase();
  const nUpper = n.toUpperCase();
  if (upper === nUpper || upper.startsWith(`${nUpper} `)) return s;
  return `${n} ${s}`;
}

function put(map: Map<string, IndexRow>, row: IndexRow | null) {
  if (!row) return;
  const key = [row.number, row.name, row.suffix, row.dir, (row.city ?? "").toLowerCase(), row.zip ?? ""].join("|");
  const prev = map.get(key);
  if (!prev) {
    map.set(key, row);
    return;
  }
  const score = (item: IndexRow) => (item.zip ? 4 : 0) + (item.city ? 2 : 0) + (item.dir && item.display.startsWith(`${item.dir} `) ? 1 : 0);
  if (score(row) > score(prev)) map.set(key, row);
}

function dropWeaker(rows: IndexRow[]): IndexRow[] {
  const byPlace = new Map<string, IndexRow[]>();
  for (const row of rows) {
    const key = [row.number, row.name, row.suffix, row.dir, row.zip ?? ""].join("|");
    const list = byPlace.get(key);
    if (list) list.push(row);
    else byPlace.set(key, [row]);
  }
  const cityPreferred: IndexRow[] = [];
  for (const list of byPlace.values()) {
    const withCity = list.filter((row) => row.city);
    cityPreferred.push(...(withCity.length ? withCity : list));
  }
  const groups = new Map<string, IndexRow[]>();
  for (const row of cityPreferred) {
    const key = [row.number, row.name, row.suffix].join("|");
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  const kept: IndexRow[] = [];
  for (const list of groups.values()) {
    const zipped = list.filter((row) => row.zip);
    if (!zipped.length) {
      kept.push(...list);
      continue;
    }
    for (const row of list) {
      if (row.zip) {
        kept.push(row);
        continue;
      }
      const covered = zipped.some((zipRow) => zipRow.dir === row.dir || zipRow.dir === "" || row.dir === "");
      if (!covered) kept.push(row);
    }
  }
  return kept;
}

function main() {
  const map = new Map<string, IndexRow>();
  let accelaRows = 0;
  let paRows = 0;
  for (const name of shards(ACCELA_DIR)) {
    const recs = readGzipJson(path.join(ACCELA_DIR, name));
    for (const rec of recs) {
      if (!Array.isArray(rec)) continue;
      const line = joinLine(String(rec[8] ?? ""), String(rec[9] ?? ""));
      if (!line) continue;
      accelaRows += 1;
      put(map, rowFromLine(line, typeof rec[10] === "string" ? rec[10] : null, typeof rec[11] === "string" ? rec[11] : null));
    }
  }
  for (const name of shards(PA_DIR)) {
    const recs = readGzipJson(path.join(PA_DIR, name));
    for (const rec of recs) {
      if (!Array.isArray(rec)) continue;
      const line = joinLine(String(rec[10] ?? ""), String(rec[11] ?? ""));
      if (!line) continue;
      paRows += 1;
      put(map, rowFromLine(line, null, null));
    }
  }
  const rows = dropWeaker([...map.values()]);
  const streetKey = (row: IndexRow) => [row.name, row.suffix, row.dir, row.display].join("|");
  const streetIds = new Map<string, number>();
  const streets: IndexRow[] = [];
  for (const row of rows) {
    const key = streetKey(row);
    if (streetIds.has(key)) continue;
    streetIds.set(key, streets.length);
    streets.push(row);
  }
  streets.sort((a, b) => streetKey(a).localeCompare(streetKey(b)));
  streetIds.clear();
  streets.forEach((row, index) => streetIds.set(streetKey(row), index));

  const cities = [...new Set(rows.map((row) => row.city).filter((city): city is string => !!city))].sort((a, b) => a.localeCompare(b));
  const zips = [...new Set(rows.map((row) => row.zip).filter((zip): zip is string => !!zip))].sort();
  const cityId = new Map(cities.map((city, index) => [city, index + 1]));
  const zipId = new Map(zips.map((zip, index) => [zip, index + 1]));

  const buckets = new Map<string, [string, number, number, number][]>();
  for (const row of rows) {
    const key = bucketKey(row.name);
    const rec: [string, number, number, number] = [
      row.number,
      streetIds.get(streetKey(row)) ?? 0,
      row.city ? cityId.get(row.city) ?? 0 : 0,
      row.zip ? zipId.get(row.zip) ?? 0 : 0,
    ];
    const list = buckets.get(key);
    if (list) list.push(rec);
    else buckets.set(key, [rec]);
  }
  const b: AddressIndexData["b"] = {};
  for (const key of [...buckets.keys()].sort()) {
    const list = buckets.get(key)!;
    list.sort((a, c) => compareHouseNumbers(a[0], c[0]) || a[1] - c[1] || a[2] - c[2] || a[3] - c[3]);
    b[key] = list;
  }
  const data: AddressIndexData = {
    v: 1,
    n: streets.map((row) => row.name),
    s: streets.map((row) => row.suffix),
    d: streets.map((row) => row.dir),
    t: streets.map((row) => row.display),
    cities,
    zips,
    b,
  };
  const json = JSON.stringify(data);
  const gz = gzipSync(Buffer.from(json));
  writeFileSync(OUT, gz);
  const withZip = rows.filter((row) => row.zip).length;
  console.log(JSON.stringify({
    accelaRows,
    paRows,
    unique: rows.length,
    withZip,
    streets: streets.length,
    cities: cities.length,
    zips: zips.length,
    buckets: Object.keys(b).length,
    jsonBytes: json.length,
    gzipBytes: gz.length,
  }, null, 2));
}

main();
