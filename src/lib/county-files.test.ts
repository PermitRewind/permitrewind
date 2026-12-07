import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { countyFreshnessDate, readCountyDataset, resetCountyDatasetCache } from "./county-files";

test("freshness never uses a permit date later than the file was built", () => {
  assert.equal(countyFreshnessDate("pa", { built: "2026-11-03", asOf: "2026-12-05" }), "2026-11-03");
  assert.equal(countyFreshnessDate("pa", { built: "2026-11-03", asOf: "2091-09-06" }), "2026-11-03");
  assert.equal(countyFreshnessDate("accela", { built: "2026-11-30", asOf: "2026-11-09" }), "2026-11-09");
  assert.equal(countyFreshnessDate("accela", { built: "2026-11-30", asOf: "2026-12-01" }), "2026-11-30");
  assert.equal(countyFreshnessDate("accela", { built: "2026-11-30" }), "2026-11-30");
});

test("committed county manifests show a date on or before the build", async () => {
  resetCountyDatasetCache();
  const pa = JSON.parse(readFileSync("data/pa/meta.json", "utf8")) as { built: string; asOf: string };
  const accela = JSON.parse(readFileSync("data/accela/meta.json", "utf8")) as { built: string; asOf: string };
  assert.equal(pa.built, "2026-11-03");
  assert.equal(countyFreshnessDate("pa", pa), "2026-11-03");
  assert.ok(accela.asOf <= accela.built);
  assert.equal(countyFreshnessDate("accela", accela), "2026-11-09");
  const paFile = await readCountyDataset("data/pa", "pa");
  const accelaFile = await readCountyDataset("data/accela", "accela");
  assert.equal(paFile.freshness, "County file as of 2026-11-03.");
  assert.equal(accelaFile.freshness, "Data as of 2026-11-09.");
  assert.ok(!paFile.freshness?.includes("2026-12-05"));
});
