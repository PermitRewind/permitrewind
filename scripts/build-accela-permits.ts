/**
 * Build Polk County Accela export shards for PolkAccelaExportProvider.
 *
 *   npx tsx scripts/build-accela-permits.ts <folder-or-csv> [...] [--normalized out.csv] [--summary out.json]
 *
 * Reads Accela Citizen Access "Download results" CSVs (aca-prod.accela.com/POLKCO),
 * dedupes by Record Number (keeping the most informative copy), and writes
 * data/accela/addr-XX.json.gz (by street-name key) plus data/accela/meta.json.
 * Re-run with every export folder whenever new exports are added; output is replaced.
 */
import { promises as fs } from "fs";
import path from "path";
import { gzipSync } from "zlib";
import { fileURLToPath } from "url";
import {
  ACCELA_EXPORT_FIELDS, AccelaExportRec, AccelaExportRow, accelaShardKey, dedupeAccelaRows, parseAccelaExport, toExportRec,
} from "../src/lib/providers/polk-accela-export";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function csvCell(v: string | null): string {
  const s = v ?? "";
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function listCsv(p: string): Promise<string[]> {
  const st = await fs.stat(p);
  if (!st.isDirectory()) return [p];
  return (await fs.readdir(p)).filter((f) => f.toLowerCase().endsWith(".csv")).sort().map((f) => path.join(p, f));
}

async function main() {
  const args = process.argv.slice(2);
  let out = path.join(root, "data", "accela");
  let normalized: string | null = null;
  let summaryPath: string | null = null;
  const inputs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out") out = path.resolve(args[++i]);
    else if (args[i] === "--normalized") normalized = path.resolve(args[++i]);
    else if (args[i] === "--summary") summaryPath = path.resolve(args[++i]);
    else inputs.push(path.resolve(args[i]));
  }
  if (!inputs.length) {
    console.error("Usage: npx tsx scripts/build-accela-permits.ts <folder-or-csv> [...] [--normalized out.csv] [--summary out.json]");
    process.exitCode = 1;
    return;
  }
  const files = (await Promise.all(inputs.map(listCsv))).flat();
  const all: AccelaExportRow[] = [];
  for (const f of files) all.push(...parseAccelaExport(await fs.readFile(f, "utf8")));
  const rows = dedupeAccelaRows(all);
  const recs = rows.map(toExportRec);

  const shards = new Map<string, AccelaExportRec[]>();
  let indexed = 0;
  for (const r of recs) {
    const key = r[12];
    if (!key) continue;
    indexed++;
    const k = accelaShardKey(key);
    if (!shards.has(k)) shards.set(k, []);
    shards.get(k)!.push(r);
  }
  await fs.mkdir(out, { recursive: true });
  for (const f of await fs.readdir(out)) await fs.rm(path.join(out, f));
  let bytes = 0;
  for (const [k, list] of shards) {
    list.sort((a, b) => (b[3] ?? "").localeCompare(a[3] ?? ""));
    const gz = gzipSync(JSON.stringify(list), { level: 9 });
    bytes += gz.length;
    await fs.writeFile(path.join(out, `addr-${k}.json.gz`), gz);
  }

  const dates = recs.map((r) => r[3]).filter((d): d is string => !!d).sort();
  const built = new Date().toLocaleDateString("en-CA");
  const newestRecord = dates[dates.length - 1] ?? null;
  const asOf = newestRecord && newestRecord <= built ? newestRecord : built;
  const count = (vals: (string | null)[]) => {
    const m = new Map<string, number>();
    for (const v of vals) m.set(v ?? "(none)", (m.get(v ?? "(none)") ?? 0) + 1);
    return Object.fromEntries([...m].sort((a, b) => b[1] - a[1]));
  };
  const summary = {
    source: "Polk County Accela Citizen Access exports (aca-prod.accela.com/POLKCO)",
    built,
    files: files.length,
    rows: all.length,
    uniqueRecords: rows.length,
    duplicateRowsDropped: all.length - rows.length,
    indexedByAddress: indexed,
    noAddress: recs.filter((r) => !r[9]).length,
    noCity: recs.filter((r) => r[9] && !r[10]).length,
    asOf,
    asOfBasis: "Newest record Date that is not after the shard build date. A later date is not used as data as of.",
    dateRange: { first: dates[0] ?? null, last: dates[dates.length - 1] ?? null },
    recordPrefixes: count(recs.map((r) => r[0].match(/^([A-Z]+-(?:H-)?)/)?.[1] ?? "(numeric)")),
    recordTypes: count(recs.map((r) => r[1])),
    cities: count(recs.map((r) => r[10])),
    shards: shards.size,
    shardBytes: bytes,
    fields: ACCELA_EXPORT_FIELDS,
  };
  const meta = Object.fromEntries(Object.entries(summary).filter(([k]) => !["recordTypes", "cities", "recordPrefixes"].includes(k)));
  await fs.writeFile(path.join(out, "meta.json"), JSON.stringify(meta, null, 1) + "\n");
  if (summaryPath) await fs.writeFile(summaryPath, JSON.stringify(summary, null, 1) + "\n");
  if (normalized) {
    const head = ["Record Number", "Record Type", "Status", "Date", "Project Name", "Description", "Expiration Date", "Short Notes", "House Number", "Street", "City", "ZIP", "Street Key", "Original Address"];
    const lines = [head.join(",")];
    rows.forEach((row, i) => lines.push([...recs[i], row.address].map(csvCell).join(",")));
    await fs.writeFile(normalized, lines.join("\n") + "\n");
  }
  console.log(JSON.stringify(meta));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
