import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CompositeProvider } from "./composite";
import {
  DAVENPORT_NOT_COVERED,
  DavenportIworqProvider,
  davenportAddressQuery,
  davenportPermitQuery,
  parseDavenportDetail,
  parseDavenportList,
  shouldSearchDavenport,
} from "./davenport-iworq";
import type { SearchResult } from "../types";

const listHtml = readFileSync("fixtures/davenport-iworq/search-1832-buckeye.html", "utf8");
const detailHtml = readFileSync("fixtures/davenport-iworq/permit-210405-detail.html", "utf8");

function emptyResult(): SearchResult {
  return { permits: [], total: 0, page: 1, perPage: 0, notices: [] };
}

test("1832 Buckeye list fixture is the city portal row for permit 210405", () => {
  assert.match(listHtml, /210405/);
  assert.match(listHtml, /BUCKEYE/);
  const rows = parseDavenportList(listHtml);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.internalId, "15350875");
  assert.equal(row.permitNumber, "210405");
  assert.equal(row.permitDate, "2021-04-29");
  assert.equal(row.contractorName, "D R HORTON, INC.");
  assert.equal(row.applicantName, "D.R. HORTON");
  assert.equal(row.address, "1832 BUCKEYE RD");
  assert.equal(row.lot, "245");
  assert.equal(row.description, "NEW SFR - 5 BED, 3 BATH - 2 STORY");
  assert.equal(row.estimatedValue, 402839);
  assert.equal(row.status, "Finaled");
});

test("210405 detail fixture maps issued and completion dates, not the permit date", () => {
  assert.match(detailHtml, /210405/);
  assert.match(detailHtml, /BUCKEYE/);
  const detail = parseDavenportDetail(detailHtml);
  assert.equal(detail.permitNumber, "210405");
  assert.equal(detail.permitDate, "2021-04-29");
  assert.equal(detail.issuedDate, "2021-06-25");
  assert.equal(detail.completionDate, "2022-04-18");
  assert.equal(detail.coIssueDate, "2022-04-26");
  assert.equal(detail.status, "Finaled");
  assert.equal(detail.estimatedValue, 402839);
  assert.equal(detail.feeAmount, 15658.49);
  assert.equal(detail.contractorName, "D R HORTON, INC.");
  assert.equal(detail.applicantName, "D.R. HORTON");
  assert.equal(detail.address, "1832 BUCKEYE RD");
  assert.equal(detail.description, "NEW SFR - 5 BED, 3 BATH - 2 STORY");
  const others = detail.otherContractors.join(" | ");
  assert.match(others, /BAYONET PLUMBING, HEATING & AIR-CONDITIONING/i);
  assert.match(others, /KEYSTONE ENERGY & POWER/i);
  assert.match(others, /LINSCOTT PLUMBING/i);
  assert.match(others, /PROFORMANCE ROOFING/i);
  assert.match(others, /WINDHAM'S GRASSHOPPER LAWN SERVICES/i);
  assert.equal(others.includes("D R HORTON"), false);
});

test("Davenport search runs only when the city or address says Davenport", () => {
  assert.equal(davenportAddressQuery("1832 Buckeye Road"), "1832 Buckeye");
  assert.equal(davenportAddressQuery("1832 BUCKEYE RD"), "1832 Buckeye");
  assert.equal(davenportPermitQuery("SFR 210405"), "210405");
  assert.equal(davenportPermitQuery("210405"), "210405");
  assert.equal(shouldSearchDavenport({ q: "1832 Buckeye Road", city: "Davenport" }), true);
  assert.equal(shouldSearchDavenport({ q: "1832 Buckeye Rd, Davenport, FL" }), true);
  assert.equal(shouldSearchDavenport({ q: "1832 Buckeye Road" }), false);
  assert.equal(shouldSearchDavenport({ q: "3749 Feather Dr", city: "Lakeland" }), false);
  assert.equal(shouldSearchDavenport({ q: "19156 Dove Creek Dr", city: "Tampa" }), false);
  assert.equal(new DavenportIworqProvider().appliesTo({ mode: "address", q: "1832 Buckeye Road", city: "Davenport" }), true);
});

test("a visitor search uses the harvest and never calls the portal or a captcha solver", async () => {
  let calls = 0;
  const provider = new DavenportIworqProvider({
    fetchImpl: (async () => {
      calls += 1;
      throw new Error("portal should not be called");
    }) as typeof fetch,
  });
  const cached = await provider.search({ mode: "address", q: "1832 Buckeye Road", city: "Davenport" });
  assert.equal(calls, 0);
  assert.equal(cached.permits[0]?.permitNumber, "210405");
  assert.equal(cached.permits[0]?.dateIssued, "2021-06-25");
  assert.deepEqual(cached.notices, []);
  const missed = await provider.search({ mode: "address", q: "4100 Main Street", city: "Davenport" });
  assert.equal(calls, 0);
  assert.deepEqual(missed.permits, []);
  assert.equal(missed.notices[0], DAVENPORT_NOT_COVERED);
  assert.match(missed.notices.join(" "), /aren't covered yet/);
});

test("detail lookup by internal id does not need a captcha token", async () => {
  const cached = await new DavenportIworqProvider({
    fetchImpl: (async () => {
      throw new Error("harvested id should not fetch");
    }) as typeof fetch,
  }).getPermit("davenport-iworq:15350875");
  assert.equal(cached?.permitNumber, "210405");
  assert.equal(cached?.dateIssued, "2021-06-25");
  assert.equal(cached?.dateCompleted, "2022-04-18");

  const provider = new DavenportIworqProvider({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      assert.match(url, /\/DAVENPORT\/permit\/600\/999001$/);
      assert.equal(url.includes("g-recaptcha-response"), false);
      return new Response(detailHtml, { status: 200 });
    }) as typeof fetch,
  });
  const permit = await provider.getPermit("davenport-iworq:999001");
  assert.equal(permit?.permitNumber, "210405");
  assert.equal(permit?.dateIssued, "2021-06-25");
  assert.equal(permit?.dateCompleted, "2022-04-18");
});

test("an address that is not in the harvest is not filled in from the portal", async () => {
  let calls = 0;
  const provider = new DavenportIworqProvider({
    fetchImpl: (async () => {
      calls += 1;
      return new Response(listHtml, { status: 200 });
    }) as typeof fetch,
  });
  const result = await provider.search({ mode: "address", q: "4100 Main Street", city: "Davenport" });
  assert.equal(calls, 0);
  assert.deepEqual(result.permits, []);
  assert.equal(result.notices[0], DAVENPORT_NOT_COVERED);
});

test("Tampa does not call Davenport, and a Davenport city search does", async () => {
  let calls = 0;
  const city = {
    name: "City of Davenport",
    appliesTo: shouldSearchDavenport,
    async search() {
      calls += 1;
      return emptyResult();
    },
    async getPermit() {
      return null;
    },
  };
  const primary = {
    name: "PermitStack",
    async search() {
      return emptyResult();
    },
    async getPermit() {
      return null;
    },
  };
  const composite = new CompositeProvider(primary, [city]);
  await composite.search({ mode: "address", q: "19156 Dove Creek Dr", city: "Tampa" });
  assert.equal(calls, 0);
  await composite.search({ mode: "address", q: "1832 Buckeye Road", city: "Davenport" });
  assert.equal(calls, 1);
  await composite.search({ mode: "address", q: "3749 Feather Dr", city: "Lakeland" });
  assert.equal(calls, 1);
});

test("captcha key is an environment variable, not a hardcoded secret", () => {
  const source = readFileSync("src/lib/providers/davenport-captcha.ts", "utf8") + readFileSync("src/lib/providers/davenport-iworq.ts", "utf8");
  assert.match(source, /DAVENPORT_CAPTCHA_API_KEY/);
  assert.match(readFileSync(".env.example", "utf8"), /DAVENPORT_CAPTCHA_API_KEY=/);
  assert.doesNotMatch(source, /DAVENPORT_CAPTCHA_API_KEY\s*=\s*["'][A-Za-z0-9]{8,}/);
  assert.match(readFileSync("README.md", "utf8"), /1832 Buckeye/);
});

test("live Davenport search for 1832 Buckeye Road returns permit 210405", { skip: !process.env.DAVENPORT_CAPTCHA_API_KEY }, async () => {
  const result = await new DavenportIworqProvider().search({ mode: "address", q: "1832 Buckeye Road", city: "Davenport" });
  const permit = result.permits.find((p) => p.permitNumber === "210405");
  assert.ok(permit, result.notices.join(" ") || "missing 210405");
  assert.equal(permit?.dateIssued, "2021-06-25");
  assert.equal(permit?.dateCompleted, "2022-04-18");
  assert.equal(permit?.address, "1832 BUCKEYE RD");
});
