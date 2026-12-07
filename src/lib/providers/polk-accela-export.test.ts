import assert from "node:assert/strict";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import test from "node:test";
import { gzipSync } from "zlib";
import {
  AccelaExportRec, accelaDate, accelaShardKey, dedupeAccelaRows, parseAccelaExport, splitAccelaAddress, toExportRec,
} from "./polk-accela-export";
import { PolkAccelaExportProvider } from "./polk-accela-export-provider";
import { CompositeProvider } from "./composite";
import type { PermitProvider } from "./types";
import type { Permit, SearchQuery, SearchResult } from "../types";

const FIXTURES = path.join(process.cwd(), "fixtures", "polk-accela-export");
const read = (name: string) => fs.readFile(path.join(FIXTURES, name), "utf8");

async function rows() {
  return [...parseAccelaExport(await read("quoted.csv")), ...parseAccelaExport(await read("plain.csv"))];
}

/** Write fixture shards the way scripts/build-accela-permits.ts does. */
async function shardDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "accela-"));
  const shards = new Map<string, AccelaExportRec[]>();
  for (const rec of dedupeAccelaRows(await rows()).map(toExportRec)) {
    if (!rec[12]) continue;
    const k = accelaShardKey(rec[12]);
    shards.set(k, [...(shards.get(k) ?? []), rec]);
  }
  for (const [k, list] of shards) await fs.writeFile(path.join(dir, `addr-${k}.json.gz`), gzipSync(JSON.stringify(list)));
  return dir;
}

const nums = (r: SearchResult) => r.permits.map((p) => p.permitNumber).sort();

test("reads quoted exports with a trailing comma and plain exports", async () => {
  const quoted = parseAccelaExport(await read("quoted.csv"));
  assert.equal(quoted.length, 7);
  assert.equal(quoted[0].recordNumber, "BT-2024-4680");
  assert.equal(quoted[0].projectName, "FLA HIGHLANDS CO SUB - lot #266");
  assert.equal(quoted[3].description, 'Reroof, "shingle"');
  assert.equal(quoted[2].address, "");
  const plain = parseAccelaExport(await read("plain.csv"));
  assert.equal(plain.length, 3);
  assert.equal(plain[1].address, "3929 S HWY 98, 493, LAKELAND FL 33801");
  assert.equal(plain[2].shortNotes, "");
});

test("dates, address lines, and the CITY placeholder normalize", () => {
  assert.equal(accelaDate("2/4/2022"), "2022-02-04");
  assert.equal(accelaDate("12/31/2020"), "2020-12-31");
  assert.equal(accelaDate(""), null);
  assert.deepEqual(splitAccelaAddress("141 BROWNING CIR, WINTER HAVEN FL 33884"), { street: "141 BROWNING CIR", city: "WINTER HAVEN", zip: "33884" });
  assert.deepEqual(splitAccelaAddress("3929 S HWY 98, 493, LAKELAND FL 33801"), { street: "3929 S HWY 98", city: "LAKELAND", zip: "33801" });
  assert.deepEqual(splitAccelaAddress("0 FS 119, CITY"), { street: "0 FS 119", city: null, zip: null });
  assert.deepEqual(splitAccelaAddress("Davenport Rd, Davenport FL 33837-"), { street: "Davenport Rd", city: "DAVENPORT", zip: "33837" });
  assert.deepEqual(splitAccelaAddress("FL"), { street: null, city: null, zip: null });
});

test("dedupes by record number and keeps the most informative copy", async () => {
  const deduped = dedupeAccelaRows(await rows());
  assert.equal(deduped.length, 9);
  const roof = deduped.find((r) => r.recordNumber === "BT-2022-1905");
  assert.equal(roof?.description, "Reroof: Shingle");
});

test("shard rows use the search box's street parser", () => {
  const rec = toExportRec({
    recordNumber: "bt-1", recordType: "Re-Roof Permit", address: "324 SE LAKE MARIE BLVD, WINTER HAVEN FL 33884", status: "Closed-Complete",
    date: "12/30/2010", projectName: "", description: "", expirationDate: "", shortNotes: "",
  });
  assert.equal(rec[0], "BT-1");
  assert.equal(rec[8], "324");
  assert.equal(rec[12], "LAKE MARIE");
  assert.equal(rec[10], "WINTER HAVEN");
});

test("address search matches across compass words, street types, and case", async () => {
  const provider = new PolkAccelaExportProvider(await shardDir());
  // A Southeast query keeps the unmarked rows and drops the Northwest house.
  for (const q of ["141 Browning Circle Southeast, Winter Haven, FL 33884", "141 BROWNING CIR SE", "141 browning circle southeast", "141 SE Browning Cir"]) {
    const r = await provider.search({ mode: "address", q, city: "Winter Haven" });
    assert.deepEqual(nums(r), ["BT-2022-1905", "BT-2024-4680"], q);
  }
  // No quadrant typed: every 141 Browning row in the city.
  const bare = await provider.search({ mode: "address", q: "141 browning cir", city: "Winter Haven" });
  assert.deepEqual(nums(bare), ["BT-2022-1905", "BT-2023-901", "BT-2024-4680"]);
  const nw = await provider.search({ mode: "address", q: "141 Browning Cir NW", city: "Winter Haven" });
  // Unmarked rows in the same city stay (the shared rule); the Southeast-only houses never carry NW.
  assert.deepEqual(nums(nw), ["BT-2022-1905", "BT-2023-901", "BT-2024-4680"]);
  const dove = await provider.search({ mode: "address", q: "3838 White Dove Drive, Lakeland" });
  assert.deepEqual(nums(dove), ["BPS-2024-12", "BT-2019-77"]);
  assert.equal(dove.permits.find((p) => p.permitNumber === "BPS-2024-12")?.recordKind, "other");
  const p = (await provider.search({ mode: "address", q: "141 Browning Cir", city: "Winter Haven" })).permits.find((x) => x.permitNumber === "BT-2024-4680")!;
  assert.equal(p.source, "Polk County Accela");
  assert.equal(p.dateIssued, null);
  assert.equal(p.dateRecorded, "2024-03-21");
  assert.equal(p.city, "WINTER HAVEN");
  assert.match(p.description ?? "", /HVAC CHANGEOUT.*FLA HIGHLANDS/);
  assert.equal(p.sourceUrl, "https://aca-prod.accela.com/POLKCO/Cap/GlobalSearchResults.aspx?QueryText=BT-2024-4680");
});

test("a Bartow street does not return the Winter Haven house with the same number", async () => {
  const provider = new PolkAccelaExportProvider(await shardDir());
  const r = await provider.search({ mode: "address", q: "605 South Central Avenue, Bartow, FL 33830", city: "Bartow" });
  assert.deepEqual(r.permits, []);
  const wh = await provider.search({ mode: "address", q: "605 E Central Ave, Winter Haven", city: "Winter Haven" });
  assert.deepEqual(nums(wh), ["BT-2023-900"]);
});

test("non-address searches and missing shards return nothing", async () => {
  const provider = new PolkAccelaExportProvider(await shardDir());
  assert.deepEqual((await provider.search({ mode: "permit", q: "BT-2024-4680" })).permits, []);
  assert.deepEqual((await provider.search({ mode: "address", q: "1 Zzyzx Rd" })).permits, []);
  assert.equal(provider.appliesTo({ mode: "address", q: "1 Main St", city: "Tampa" }), false);
});

function stub(name: string, permits: Permit[]): PermitProvider {
  return {
    name,
    search: async () => ({ permits, total: permits.length, page: 1, perPage: permits.length, notices: [] }),
    getPermit: async () => null,
  };
}

test("a record from the live portal and the saved export shows once", async () => {
  const dir = await shardDir();
  const saved = new PolkAccelaExportProvider(dir);
  const q: SearchQuery = { mode: "address", q: "141 Browning Circle Southeast, Winter Haven, FL 33884", city: "Winter Haven" };
  const liveRow = (await saved.search(q)).permits.find((p) => p.permitNumber === "BT-2024-4680")!;
  const live = { ...liveRow, address: "141 BROWNING CIR SE", sourceUrl: "https://aca-prod.accela.com/POLKCO/Cap/CapDetail.aspx?capID1=REC24", contractorName: "ACME AIR" };
  const composite = new CompositeProvider(stub("PermitStack", []), [stub("Polk County Accela", [live]), saved]);
  const r = await composite.search(q);
  assert.deepEqual(nums(r), ["BT-2022-1905", "BT-2024-4680"]);
  const merged = r.permits.find((p) => p.permitNumber === "BT-2024-4680")!;
  assert.equal(merged.sourceUrl, live.sourceUrl);
  assert.equal(merged.contractorName, "ACME AIR");
  assert.equal(merged.alsoIn, undefined);
});

test("live Accela and the saved export do not list Polk County Accela twice", async () => {
  const dir = await shardDir();
  const saved = new PolkAccelaExportProvider(dir);
  const q: SearchQuery = { mode: "address", q: "141 Browning Circle Southeast, Winter Haven, FL 33884", city: "Winter Haven" };
  const savedRow = (await saved.search(q)).permits.find((p) => p.permitNumber === "BT-2024-4680")!;
  const stack = {
    ...savedRow,
    id: "11111111-1111-4111-8111-111111111111",
    source: "PermitStack",
    sourceUrl: null,
    address: "141 BROWNING CIR",
  };
  const live = { ...savedRow, sourceUrl: "https://aca-prod.accela.com/POLKCO/Cap/CapDetail.aspx?capID1=REC24" };
  const composite = new CompositeProvider(stub("PermitStack", [stack]), [stub("Polk County Accela", [live]), saved]);
  const merged = (await composite.search(q)).permits.find((p) => p.permitNumber === "BT-2024-4680");
  assert.deepEqual(merged?.alsoIn, ["Polk County Accela"]);
});

test("saved records still show when the live portal fails", async () => {
  const saved = new PolkAccelaExportProvider(await shardDir());
  const down: PermitProvider = { name: "Polk County Accela", search: async () => { throw new Error("timeout"); }, getPermit: async () => null };
  const composite = new CompositeProvider(stub("PermitStack", []), [down, saved]);
  const r = await composite.search({ mode: "address", q: "141 Browning Cir SE", city: "Winter Haven" });
  assert.deepEqual(nums(r), ["BT-2022-1905", "BT-2024-4680"]);
});
