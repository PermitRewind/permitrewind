import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { NextRequest } from "next/server";
import { GET as suggestGET } from "../app/api/address-suggest/route";
import { GET as searchGET } from "../app/api/search/route";
import { parseAddressQuery, queryWithoutIncompleteStreetType } from "./address";
import { matchAddressIndex, preserveTypedDirectional, type AddressIndexData } from "./address-index-match";
import { isIncompleteStreetTypeToken, sameAddressCase } from "./address-normalize";
import { resetAddressSuggestState, suggestFloridaAddresses, suggestionFromNominatim, suggestionQueryPlan } from "./address-suggest";
import { censusMatchFromBody } from "./census-geocode";

const DIRECTIONALS = [
  ["N", "North"],
  ["S", "South"],
  ["E", "East"],
  ["W", "West"],
  ["NE", "Northeast"],
  ["NW", "Northwest"],
  ["SE", "Southeast"],
  ["SW", "Southwest"],
] as const;

const STREET_TYPES = [
  ["St", "Street"],
  ["Dr", "Drive"],
  ["Cir", "Circle"],
  ["Rd", "Road"],
  ["Ave", "Avenue"],
  ["Blvd", "Boulevard"],
  ["Ln", "Lane"],
  ["Ct", "Court"],
  ["Hwy", "Highway"],
  ["Pl", "Place"],
  ["Ter", "Terrace"],
  ["Way", "Way"],
  ["Pkwy", "Parkway"],
] as const;

function censusBody(components: Record<string, string>) {
  return {
    result: {
      addressMatches: [{
        matchedAddress: "1021 REYNOLDS ST, PLANT CITY, FL, 33563",
        coordinates: { x: -82.13, y: 28.01 },
        addressComponents: {
          fromAddress: "1001",
          toAddress: "1099",
          preDirection: "",
          streetName: "REYNOLDS",
          suffixType: "ST",
          suffixDirection: "",
          city: "PLANT CITY",
          state: "FL",
          zip: "33563",
          ...components,
        },
      }],
    },
  };
}

function fixtureIndex(): AddressIndexData {
  return {
    v: 1,
    n: ["pine", "main", "reynolds", "oak"],
    s: ["st", "st", "st", "dr"],
    d: ["W", "N", "W", ""],
    t: ["W Pine St", "Main St N", "W Reynolds St", "Oak Dr"],
    cities: ["Auburndale", "Davenport", "Plant City", "Lakeland"],
    zips: ["33823", "33837", "33563", "33801"],
    b: {
      pi: [["1", 0, 1, 1], ["115", 0, 0, 0]],
      ma: [["100", 1, 2, 2]],
      re: [["1021", 2, 3, 3]],
      oa: [["10", 3, 4, 4]],
    },
  };
}

test("a compass point is not an unfinished street type", () => {
  for (const [abbr, full] of DIRECTIONALS) {
    assert.equal(isIncompleteStreetTypeToken(abbr), false, abbr);
    assert.equal(isIncompleteStreetTypeToken(full), false, full);
    assert.equal(isIncompleteStreetTypeToken(`${abbr}.`), false, `${abbr}.`);
  }
  assert.equal(isIncompleteStreetTypeToken("D"), true);
  assert.equal(isIncompleteStreetTypeToken("Stre"), true);
  assert.equal(isIncompleteStreetTypeToken("Ci"), true);
  assert.equal(isIncompleteStreetTypeToken("Wa"), true);
  assert.equal(isIncompleteStreetTypeToken("Dr"), false);
  assert.equal(queryWithoutIncompleteStreetType("1 Pine St W Auburndale"), "1 Pine St W Auburndale");
  assert.equal(queryWithoutIncompleteStreetType("10 Oak D Lakeland"), "10 Oak Lakeland");
  const plan = suggestionQueryPlan("1 Pine St W Auburndale");
  assert.match(plan[0], /^1 west pine street auburndale, florida$/i);
});

test("directionals and street types match across spelling, placement, and city", () => {
  for (const [abbr, full] of DIRECTIONALS) {
    assert.equal(sameAddressCase(`10 ${abbr} Oak St`, `10 ${full} Oak Street`), true, full);
    assert.equal(sameAddressCase(`10 ${abbr}. Oak St.`, `10 ${full} Oak Street`), true, `${abbr}.`);
    assert.equal(sameAddressCase(`10 Oak St ${abbr}`, `10 ${full} Oak Street`), true, `${abbr} after`);
    assert.equal(sameAddressCase(`10 Oak Street ${full}`, `10 ${abbr} Oak St Lakeland`), false, `${abbr} city`);
    const parsed = parseAddressQuery(`10 ${full}. Oak Street`);
    assert.equal(parsed.preDirectional, abbr, full);
    const post = parseAddressQuery(`10 Oak Street ${full}`);
    assert.equal(post.postDirectional, abbr, `${full} after`);
  }
  for (const [abbr, full] of STREET_TYPES) {
    assert.equal(sameAddressCase(`10 Oak ${abbr}`, `10 Oak ${full}`), true, full);
    assert.equal(sameAddressCase(`10 W Oak ${abbr}`, `10 Oak ${full} West`), true, `${full} with west`);
  }
  assert.equal(sameAddressCase("1 W Pine St", "1 East Pine Street"), false);
  assert.equal(sameAddressCase("100 N Main St", "100 S Main St"), false);
  assert.equal(sameAddressCase("10 Oak St", "10 Oak Dr"), false);
});

test("index matching treats pre and post directionals as the same compass point", () => {
  const index = fixtureIndex();
  const pineQueries = [
    "1 W Pine St",
    "1 West Pine Street",
    "1 W. Pine St.",
    "1 Pine St W",
    "1 Pine Street West",
    "1 WEST PINE STREET",
    "1 w pine st Auburndale",
  ];
  for (const query of pineQueries) {
    const hits = matchAddressIndex(index, query, 5);
    assert.equal(hits.length, 1, query);
    assert.equal(hits[0].street, "1 W Pine St", query);
    assert.equal(hits[0].city, "Auburndale", query);
    assert.equal(hits[0].zip, "33823", query);
    assert.equal(hits[0].dir, "W", query);
  }
  const mainQueries = ["100 N Main St Davenport", "100 North Main Street", "100 Main St N", "100 Main Street North Davenport"];
  for (const query of mainQueries) {
    const hits = matchAddressIndex(index, query, 5);
    assert.equal(hits[0]?.street, "100 Main St N", query);
    assert.equal(hits[0]?.dir, "N", query);
    assert.equal(hits[0]?.city, "Davenport", query);
  }
  assert.equal(matchAddressIndex(index, "100 S Main St Davenport", 5).length, 0);
  assert.equal(matchAddressIndex(index, "100 E Main Street Davenport", 5).length, 0);
  const reynolds = matchAddressIndex(index, "1021 Reynolds St W Plant City", 5);
  assert.equal(reynolds[0]?.street, "1021 W Reynolds St");
  assert.equal(reynolds[0]?.zip, "33563");
  assert.equal(matchAddressIndex(index, "1 Pine St", 5)[0]?.street, "1 W Pine St");
  assert.equal(matchAddressIndex(index, "1 E Pine St", 5).length, 0);
  const bare = {
    ...index,
    d: ["", "N", "W", ""],
    t: ["Pine St", "Main St N", "W Reynolds St", "Oak Dr"],
  };
  assert.equal(matchAddressIndex(bare, "1 W Pine St Auburndale", 5).length, 0);

  for (const query of ["10 Oak Dr", "10 Oak Drive", "10 OAK DRIVE Lakeland", "10 Oak Dr."]) {
    const hits = matchAddressIndex(index, query, 5);
    assert.equal(hits[0]?.street, "10 Oak Dr", query);
    assert.equal(hits[0]?.suffix, "dr", query);
  }
  assert.equal(matchAddressIndex(index, "10 Oak Street", 5).some((hit) => hit.suffix === "dr"), false);
  assert.equal(matchAddressIndex(index, "10 Oak Way", 5).some((hit) => hit.suffix === "dr"), false);
});

test("committed Polk index keeps West Pine across spelling and placement", () => {
  const index = JSON.parse(gunzipSync(readFileSync("data/address-index.json.gz")).toString("utf8")) as AddressIndexData;
  for (const query of ["115 W Pine St", "115 West Pine Street", "115 W. Pine St.", "115 Pine St W", "115 Pine Street West"]) {
    const hits = matchAddressIndex(index, query, 5);
    assert.ok(hits.some((hit) => hit.street === "115 W Pine St" && hit.dir === "W"), query);
    assert.equal(hits.some((hit) => hit.dir && hit.dir !== "W"), false, query);
  }
  const drive = matchAddressIndex(index, "115 W Pine Drive", 5);
  assert.equal(drive.some((hit) => hit.suffix === "st"), false);
});

test("Census keeps a typed compass point the standardized row left off", () => {
  const kept = censusMatchFromBody(censusBody({}), "1021 W Reynolds St, Plant City, FL");
  assert.equal(kept?.street, "1021 W Reynolds St");
  assert.equal(kept?.dir, "W");
  assert.equal(kept?.city, "Plant City");
  assert.equal(kept?.zip, "33563");
  const spelled = censusMatchFromBody(censusBody({}), "1021 West Reynolds Street, Plant City, FL");
  assert.equal(spelled?.street, "1021 W Reynolds St");
  const post = censusMatchFromBody(censusBody({}), "1021 Reynolds St W, Plant City, FL");
  assert.equal(post?.street, "1021 W Reynolds St");
  const dotted = censusMatchFromBody(censusBody({}), "1021 W. Reynolds St., Plant City, FL");
  assert.equal(dotted?.street, "1021 W Reynolds St");
  const north = censusMatchFromBody(
    censusBody({ streetName: "MAIN", city: "DAVENPORT", zip: "33837", fromAddress: "100", toAddress: "198" }),
    "100 North Main Street, Davenport, FL",
  );
  assert.equal(north?.street, "100 N Main St");
  assert.equal(north?.dir, "N");
  const already = censusMatchFromBody(censusBody({ preDirection: "WEST" }), "1021 W Reynolds St, Plant City, FL");
  assert.equal(already?.street, "1021 W Reynolds St");
  const conflict = censusMatchFromBody(censusBody({ preDirection: "E" }), "1021 W Reynolds St, Plant City, FL");
  assert.equal(conflict?.dir, "E");
  assert.match(conflict?.street ?? "", /\bE\b/);
  assert.equal(preserveTypedDirectional("1021 Reynolds St", "1021 West Reynolds Street"), "1021 W Reynolds St");
  assert.equal(preserveTypedDirectional("1021 E Reynolds St", "1021 W Reynolds St"), "1021 E Reynolds St");
});

test("Nominatim keeps the typed house number and compass point", () => {
  const pine = suggestionFromNominatim(
    { address: { road: "Pine Street", city: "Auburndale", county: "Polk County", state: "Florida", postcode: "33823" } },
    "1 W Pine St Auburndale",
  );
  assert.equal(pine?.street, "1 W Pine St");
  assert.equal(pine?.city, "Auburndale");
  assert.equal(pine?.zip, "33823");
  const post = suggestionFromNominatim(
    { address: { road: "Pine Street", city: "Auburndale", state: "Florida", postcode: "33823" } },
    "1 Pine Street West Auburndale",
  );
  assert.equal(post?.street, "1 W Pine St");
  const spelled = suggestionFromNominatim(
    { address: { road: "West Reynolds Street", city: "Plant City", state: "Florida", postcode: "33563" } },
    "1021 W Reynolds St Plant City",
  );
  assert.equal(spelled?.street, "1021 West Reynolds Street");
  const numbered = suggestionFromNominatim(
    { address: { house_number: "123", road: "Northeast Main Street", city: "Lakeland", state: "Florida", postcode: "33801" } },
    "123 NE Main St Lakeland",
  );
  assert.equal(numbered?.street, "123 Northeast Main Street");
});

test("Enter signs the compass point and rejects an unsigned search", { concurrency: false }, async () => {
  resetAddressSuggestState();
  process.env.ADDRESS_SELECTION_SECRET = "test-selection-secret";
  process.env.PERMITSTACK_API_KEY = "test-key";
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.hostname === "geocoding.geo.census.gov") {
      const address = url.searchParams.get("address") ?? "";
      if (/reynolds/i.test(address)) return Response.json(censusBody({}));
      if (/main/i.test(address)) {
        return Response.json(censusBody({ streetName: "MAIN", city: "DAVENPORT", zip: "33837", fromAddress: "100", toAddress: "198" }));
      }
      return Response.json({ result: { addressMatches: [] } });
    }
    if (url.hostname === "nominatim.openstreetmap.org") {
      const q = url.searchParams.get("q") ?? "";
      const hit = /pine/i.test(q)
        ? [{ address: { road: "Pine Street", city: "Auburndale", county: "Polk County", state: "Florida", postcode: "33823" } }]
        : [];
      return Response.json(hit);
    }
    return Response.json({ results: [], total: 0, page: 1, per_page: 100 });
  }) as typeof fetch;
  try {
    const reynolds = await suggestGET(new NextRequest("http://localhost/api/address-suggest?q=1021%20W%20Reynolds%20St%20Plant%20City&commit=1"));
    const reynoldsBody = await reynolds.json();
    assert.equal(reynoldsBody.suggestions[0].street, "1021 W Reynolds St");
    assert.equal(reynoldsBody.suggestions[0].city, "Plant City");
    assert.equal(reynoldsBody.suggestions[0].zip, "33563");
    const token = reynoldsBody.suggestions[0].token as string;
    const street = reynoldsBody.suggestions[0].street as string;
    const unsigned = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(street)}&city=Plant%20City&zip=33563`));
    assert.equal(unsigned.status, 422);
    const forged = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(street)}&city=Plant%20City&zip=33563&sel=${encodeURIComponent(`${token}x`)}`));
    assert.equal(forged.status, 422);
    const signed = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(street)}&city=Plant%20City&state=FL&zip=33563&sel=${encodeURIComponent(token)}`));
    assert.notEqual(signed.status, 422);

    const pine = await suggestFloridaAddresses("1 West Pine Street Auburndale", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(pine.suggestions[0]?.street, "1 W Pine St");
    assert.equal(pine.suggestions[0]?.city, "Auburndale");
    assert.equal(pine.suggestions[0]?.zip, "33823");

    const main = await suggestFloridaAddresses("100 N Main St Davenport", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(main.suggestions[0]?.street, "100 N Main St");
    assert.equal(main.suggestions[0]?.city, "Davenport");
    assert.equal(main.suggestions[0]?.zip, "33837");
  } finally {
    globalThis.fetch = original;
    resetAddressSuggestState();
  }
});
