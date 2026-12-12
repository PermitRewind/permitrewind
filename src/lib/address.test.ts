import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NextRequest } from "next/server";
import { GET } from "../app/api/address-suggest/route";
import { GET as searchGET } from "../app/api/search/route";
import { GET as streetViewGET } from "../app/api/streetview/route";
import { addressStreetForms, cityPreference, filterPermitsByUnit, hardCity, parseAddressQuery, permitAddressMatches, permitAddressQueries, selectPermitStackQueries, selectPermitsByCity, shownPermitCity, suffixEquivalents, toPermitStackAddress } from "./address";
import { addedStreetTypeKind, isAddressSearchEnabled, mergeAddressSuggestResponse, reduceComboboxKey } from "./address-combobox";
import { abbreviateAddress, ADDRESS_SUGGEST_DEBOUNCE_MS, ADDRESS_SUGGEST_LIMIT, ADDRESS_SUGGEST_MIN_CHARS, STREET_TYPE_FALLBACK_CAP, addressQueryVariants, canonicalAddressCase, correctFuzzyCity, expandAddress, highlightAddressLabel, intendedCity, sameAddressCase, stemStreetTokens, stemTrailingS, streetNameForms, streetNamesMatch } from "./address-normalize";
import { CITY_SUGGESTIONS } from "./jurisdictions";
import { ADDRESS_SELECTION_TTL_MS, ADDRESS_SELECTION_UNAVAILABLE, AddressSelectionConfigError, evaluateAddressSubmission, readAddressSelection, signAddressSelection } from "./address-selection";
import { FLORIDA_VIEWBOX, nominatimQueryPlan, rankAddressSuggestions, resetAddressSuggestState, suggestFloridaAddresses, suggestionFromNominatim, suggestionQueryPlan } from "./address-suggest";
import { permitLocationLines, resultsDisplayCity, resultsPlaceLabel } from "./format";
import { parseAddress } from "./providers/polk-accela";
import { paStoredStreetMatches } from "./providers/polk-pa";
import { mailingCityFromZippopotam } from "./zip-locality";

test("parses 3533 Sam Allen Oaks Cir Plant City and suffix variants", () => {
  for (const q of ["3533 Sam Allen Oaks Cir Plant City", "3533 Sam Allen Oaks Circle, Plant City, FL 33563"]) {
    const parsed = parseAddressQuery(q);
    assert.equal(parsed.number, "3533");
    assert.equal(parsed.streetName, "Sam Allen Oaks");
    assert.ok(parsed.suffix && suffixEquivalents(parsed.suffix).includes("CIR"));
    assert.ok(suffixEquivalents(parsed.suffix).includes("CIRCLE"));
    assert.ok(suffixEquivalents(parsed.suffix).includes("CIRCL"));
    assert.equal(suffixEquivalents(parsed.suffix).includes("CR"), false);
    assert.equal(parsed.city, "Plant City");
    const built = toPermitStackAddress(parsed);
    assert.equal(built.address, "3533 Sam Allen Oaks");
    assert.equal(built.city, "Plant City");
    if (q.includes("33563")) assert.equal(built.zip, "33563");
    else assert.equal(built.zip, undefined);
  }
  const countyRoad = parseAddressQuery("3533 Sam Allen Oaks CR Plant City");
  assert.equal(countyRoad.streetName, "Sam Allen Oaks");
  assert.equal(countyRoad.suffix, "CR");
  assert.equal(suffixEquivalents(countyRoad.suffix).includes("CIR"), false);
  assert.equal(toPermitStackAddress(countyRoad).address, "3533 Sam Allen Oaks Cr");
  assert.equal(parseAddressQuery("3533 Sam Allen Oaks County Road").suffix, "CR");
  const dove = parseAddressQuery("19156 Dove Creek Dr");
  assert.equal(toPermitStackAddress(dove).address, "19156 Dove Creek Dr");
  assert.equal(dove.city, null);
  assert.equal(dove.zip, null);
  const zipOnly = parseAddressQuery("3533 Sam Allen Oaks Circle, FL 33565");
  assert.equal(zipOnly.city, null);
  assert.equal(zipOnly.zip, "33565");
  assert.deepEqual(toPermitStackAddress(zipOnly), { address: "3533 Sam Allen Oaks", zip: "33565" });
});

test("Dove Creek keeps directional and Drive rows and drops a different suffix", () => {
  const parsed = parseAddressQuery("19156 Dove Creek Dr");
  const keep = [
    { address: "19156 DOVE CREEK DR", city: "TAMPA" },
    { address: "19156 DOVE CREEK DRIVE", city: "TAMPA" },
    { address: "19156 N DOVE CREEK DR", city: "TAMPA" },
    { address: "19156 DOVE CREEK DR N", city: "TAMPA" },
  ];
  assert.equal(keep.every((row) => permitAddressMatches(parsed, row)), true);
  assert.equal(permitAddressMatches(parsed, { address: "19156 DOVE CREEK BLVD", city: "TAMPA" }), false);
  assert.equal(permitAddressMatches(parsed, { address: "19156 DOVE CREEK CT", city: "TAMPA" }), false);
});

test("605 South Central Avenue Bartow ranks Bartow ahead of Winter Haven and can exclude it", () => {
  const parsed = parseAddressQuery("605 South Central Avenue Bartow");
  assert.equal(parsed.city, "Bartow");
  assert.equal(toPermitStackAddress(parseAddressQuery("605 South Central Avenue")).address, "605 S Central Ave");
  const bartow = { address: "605 S CENTRAL AVE", city: "BARTOW", jurisdiction: "City of Bartow" };
  const winter = { address: "605 SOUTH CENTRAL AVENUE", city: "WINTER HAVEN", jurisdiction: "City of Winter Haven" };
  assert.equal(permitAddressMatches(parsed, bartow), true);
  assert.equal(permitAddressMatches(parsed, winter), false);
  assert.equal(cityPreference("Bartow", bartow), 0);
  assert.equal(cityPreference("Bartow", winter), 2);
  assert.equal(cityPreference("Bartow", { city: null, jurisdiction: "Polk County" }), 1);
});

test("suffix fallback keeps the four Sam Allen Oaks rows and drops Boulevard", () => {
  const parsed = parseAddressQuery("3533 Sam Allen Oaks Cir Plant City");
  const keep = [
    { address: "3533 SAM ALLEN OAKS CIR", city: "PLANT CITY" },
    { address: "3533 SAM ALLEN OAKS CIRCLE", city: "PLANT CITY" },
    { address: "3533 SAM ALLEN OAKS CIR", city: "PLANT CITY" },
    { address: "3533 SAM ALLEN OAKS CIRCL", city: "PLANT CITY" },
  ];
  assert.equal(keep.every((row) => permitAddressMatches(parsed, row)), true);
  assert.equal(permitAddressMatches(parsed, { address: "3533 SAM ALLEN OAKS CR", city: "PLANT CITY" }), false);
  assert.equal(permitAddressMatches(parseAddressQuery("3533 Sam Allen Oaks County Road"), { address: "3533 SAM ALLEN OAKS CR", city: "PLANT CITY" }), true);
  assert.equal(permitAddressMatches(parsed, { address: "3533 SAM ALLEN OAKS BLVD", city: "PLANT CITY" }), false);
  assert.equal(permitAddressMatches(parsed, { address: "3534 SAM ALLEN OAKS CIR", city: "PLANT CITY" }), false);
});

test("a compass quadrant before or after the street searches and matches with or without it", () => {
  const selected = parseAddressQuery("141 Browning Circle Southeast, Winter Haven, FL 33884");
  assert.equal(selected.number, "141");
  assert.equal(selected.streetName, "Browning");
  assert.equal(selected.suffix, "CIRCLE");
  assert.equal(selected.preDirectional, null);
  assert.equal(selected.postDirectional, "SE");
  assert.equal(selected.city, "Winter Haven");
  assert.equal(selected.zip, "33884");
  const plain = parseAddressQuery("141 Browning Cir, Winter Haven, FL 33884");
  assert.equal(toPermitStackAddress(selected).address, toPermitStackAddress(plain).address);
  assert.equal(toPermitStackAddress(selected).address, "141 Browning");
  assert.equal(toPermitStackAddress(selected).city, "Winter Haven");

  const quadrants = [
    "141 Browning Circle Southeast",
    "141 Browning Circle SE",
    "141 Browning Cir Southeast",
    "141 Browning Cir SE",
    "141 SE Browning Cir",
    "141 Southeast Browning Circle",
    "141 South East Browning Cir",
    "141 Browning SE Circle",
  ];
  const keep = [
    { address: "141 BROWNING CIR", city: "Winter Haven" },
    { address: "141 SE BROWNING CIR", city: "WINTER HAVEN" },
    { address: "141 BROWNING CIR SE", city: "Winter Haven" },
    { address: "141 SOUTHEAST BROWNING CIRCLE", city: "Winter Haven" },
  ];
  for (const q of quadrants) {
    const parsed = parseAddressQuery(q);
    assert.equal(parsed.number, "141");
    assert.equal(parsed.streetName, "Browning");
    assert.ok(parsed.suffix && suffixEquivalents(parsed.suffix).includes("CIR"));
    assert.equal(parsed.preDirectional === "SE" || parsed.postDirectional === "SE", true);
    const plan = permitAddressQueries(parsed);
    assert.equal(plan[0], toPermitStackAddress(parsed).address);
    assert.ok(plan.includes("141 Browning"));
    assert.ok(plan.includes("141 Browning Cir"));
    assert.ok(plan.includes("141 SE Browning Cir"));
    assert.ok(plan.includes("141 Southeast Browning Cir"));
    assert.equal(plan.some((line) => /circle southeast/i.test(line)), false);
    const paid = selectPermitStackQueries(parsed, plan);
    assert.ok(paid.length <= 2, q);
    if (!parsed.preDirectional && parsed.postDirectional === "SE") {
      assert.deepEqual(paid, ["141 Browning", "141 SE Browning Cir"], q);
    }
    assert.equal(keep.every((row) => permitAddressMatches(parsed, row)), true);
    assert.equal(permitAddressMatches(parsed, { address: "141 NE BROWNING CIR", city: "Winter Haven" }), false);
    assert.equal(permitAddressMatches(parsed, { address: "141 BROWNING DR", city: "Winter Haven" }), false);
    assert.equal(permitAddressMatches(parsed, { address: "142 BROWNING CIR", city: "Winter Haven" }), false);
  }

  const northwest = parseAddressQuery("500 Oak Avenue Northwest");
  assert.equal(northwest.streetName, "Oak");
  assert.equal(northwest.suffix, "AVENUE");
  assert.equal(northwest.postDirectional, "NW");
  assert.equal(northwest.preDirectional, null);
  const oak = permitAddressQueries(northwest);
  assert.equal(oak[0], "500 Oak Ave");
  assert.ok(oak.includes("500 NW Oak Ave"));
  assert.ok(oak.includes("500 Northwest Oak Ave"));
  assert.equal(permitAddressMatches(northwest, { address: "500 OAK AVE" }), true);
  assert.equal(permitAddressMatches(northwest, { address: "500 NW OAK AVENUE" }), true);
  assert.equal(permitAddressMatches(northwest, { address: "500 N OAK AVE" }), false);

  const east = parseAddressQuery("10 East Main Street W");
  assert.equal(east.streetName, "Main");
  assert.equal(east.preDirectional, "E");
  assert.equal(east.postDirectional, "W");
  assert.equal(toPermitStackAddress(east).address, "10 E Main St");
  const main = permitAddressQueries(east);
  assert.ok(main.includes("10 Main St"));
  assert.ok(main.includes("10 E Main St"));
  assert.ok(main.includes("10 East Main St"));
  assert.ok(main.includes("10 W Main St"));
  assert.ok(main.includes("10 West Main St"));
  assert.equal(permitAddressMatches(east, { address: "10 MAIN ST" }), true);
  assert.equal(permitAddressMatches(east, { address: "10 E MAIN STREET" }), true);
  assert.equal(permitAddressMatches(east, { address: "10 MAIN ST W" }), true);
  assert.equal(permitAddressMatches(east, { address: "10 N MAIN ST" }), false);

  const northStreet = parseAddressQuery("100 North St");
  assert.equal(northStreet.streetName, "North");
  assert.equal(northStreet.suffix, "ST");
  assert.equal(northStreet.preDirectional, null);
  assert.equal(northStreet.postDirectional, null);
  assert.equal(toPermitStackAddress(northStreet).address, "100 N St");
  assert.equal(permitAddressQueries(northStreet).some((line) => /\bse\b/i.test(line)), false);

  const central = parseAddressQuery("605 South Central Avenue");
  assert.equal(central.streetName, "Central");
  assert.equal(central.preDirectional, "S");
  assert.equal(central.postDirectional, null);
  assert.equal(toPermitStackAddress(central).address, "605 S Central Ave");
  assert.deepEqual(permitAddressQueries(central), ["605 S Central Ave", "605 Central Ave", "605 South Central Ave"]);
  assert.equal(permitAddressMatches(parseAddressQuery("605 South Central Avenue Bartow"), { address: "605 N CENTRAL AVE", city: "BARTOW" }), false);

  const south = parseAddressQuery("605 South Central Avenue");
  assert.equal(south.city, null);
  assert.equal(south.preDirectional, "S");
  const bareOtherCity = { address: "605 CENTRAL", city: "Winter Haven", jurisdiction: "City of Winter Haven" };
  const eastOtherCity = { address: "605 E CENTRAL AVE", city: "WINTER HAVEN", jurisdiction: "City of Winter Haven" };
  const postEast = { address: "605 CENTRAL AVE E", city: "Winter Haven" };
  assert.equal(permitAddressMatches(south, bareOtherCity, "Bartow"), false);
  assert.equal(permitAddressMatches(south, eastOtherCity, "Bartow"), false);
  assert.equal(permitAddressMatches(south, postEast, "Bartow"), false);
  assert.equal(permitAddressMatches(south, { address: "605 EAST CENTRAL", city: "Winter Haven" }, "Bartow"), false);
  assert.equal(permitAddressMatches(south, { address: "605 E CENTRAL", city: "Bartow" }, "Bartow"), false);
  assert.equal(permitAddressMatches(south, { address: "605 N CENTRAL AVE", city: "Bartow" }, "Bartow"), false);
  assert.equal(permitAddressMatches(south, { address: "605 CENTRAL", city: "Bartow" }, "Bartow"), true);
  assert.equal(permitAddressMatches(south, { address: "605 S CENTRAL AVE", city: "BARTOW" }, "Bartow"), true);
  assert.equal(permitAddressMatches(south, { address: "605 CENTRAL", city: null, jurisdiction: "Polk County" }, "Bartow"), true);
  assert.equal(permitAddressMatches(south, { address: "605 SOUTH CENTRAL AVENUE", city: "WINTER HAVEN" }, "Bartow"), true);
  const onlyOtherCity = selectPermitsByCity(
    [{ city: "Winter Haven", jurisdiction: "City of Winter Haven", county: "Polk", zip: "33880" }],
    { city: "Bartow", county: "Polk", zip: "33830" },
  );
  assert.deepEqual(onlyOtherCity, []);
  const countyRow = { city: null, jurisdiction: "Polk County", county: "Polk", zip: null };
  const keptCounty = selectPermitsByCity(
    [countyRow, { city: "Winter Haven", jurisdiction: "City of Winter Haven", county: "Polk", zip: "33880" }],
    { city: "Bartow", county: "Polk", zip: "33830" },
  );
  assert.deepEqual(keptCounty, [countyRow]);
  assert.equal(shownPermitCity("Bartow", { city: null, jurisdiction: "Polk County" }), "Bartow");
  assert.equal(shownPermitCity("Bartow", { city: "CENT", jurisdiction: "Polk County" }), "Bartow");
  const shown = permitLocationLines({
    address: "605 CENTRAL",
    city: shownPermitCity("Bartow", { city: null, jurisdiction: "Polk County" }),
    state: "FL",
  });
  assert.match(shown.join("\n"), /Bartow/);
  assert.equal(shown.some((line) => /winter haven/i.test(line)), false);

  const browningStreet = parseAddressQuery("141 Browning Circle Southeast");
  assert.equal(browningStreet.city, null);
  assert.equal(permitAddressMatches(browningStreet, { address: "141 BROWNING CIR", city: "Winter Haven" }, "Winter Haven"), true);
  assert.equal(permitAddressMatches(browningStreet, { address: "141 SE BROWNING CIR", city: "WINTER HAVEN" }, "Winter Haven"), true);
  assert.equal(permitAddressMatches(browningStreet, { address: "141 BROWNING CIR SE", city: "Winter Haven" }, "Winter Haven"), true);
  assert.equal(permitAddressMatches(browningStreet, { address: "141 NE BROWNING CIR", city: "Winter Haven" }, "Winter Haven"), false);
  assert.equal(permitAddressMatches(browningStreet, { address: "141 BROWNING CIR", city: "Bartow" }, "Winter Haven"), false);

  assert.deepEqual(parseAddress("141 Browning Circle Southeast"), { number: "141", street: "BROWNING" });
  assert.deepEqual(parseAddress("141 Browning Circle SE"), { number: "141", street: "BROWNING" });
  assert.deepEqual(parseAddress("141 SE Browning Cir"), { number: "141", street: "BROWNING" });
  assert.deepEqual(parseAddress("141 Southeast Browning Circle"), { number: "141", street: "BROWNING" });
  assert.deepEqual(parseAddress("141 Browning Cir"), { number: "141", street: "BROWNING" });
  assert.deepEqual(parseAddress("3749 Feather Dr, Lakeland FL 33812"), { number: "3749", street: "FEATHER" });
  assert.deepEqual(parseAddress("1832 Buckeye Road"), { number: "1832", street: "BUCKEYE" });
  assert.deepEqual(parseAddress("605 S Central Ave"), { number: "605", street: "CENTRAL" });
  assert.deepEqual(parseAddress("19156 N Dove Creek Dr"), { number: "19156", street: "DOVE CREEK" });
});

test("keyboard selection moves, selects, and leaves typed search alone", () => {
  let state = { open: true, active: -1, count: 3 };
  const down = reduceComboboxKey(state, "ArrowDown");
  assert.equal(down.type, "move");
  if (down.type !== "move") return;
  state = down.state;
  assert.equal(state.active, 0);
  const down2 = reduceComboboxKey(state, "ArrowDown");
  if (down2.type !== "move") throw new Error("expected move");
  state = down2.state;
  assert.equal(state.active, 1);
  const selected = reduceComboboxKey(state, "Enter");
  assert.deepEqual(selected, { type: "select", index: 1, preventDefault: true });
  const typed = reduceComboboxKey({ open: true, active: -1, count: 3 }, "Enter");
  assert.equal(typed.type, "submit");
  const closed = reduceComboboxKey(state, "Escape");
  assert.equal(closed.type, "close");
  const up = reduceComboboxKey({ open: false, active: -1, count: 3 }, "ArrowUp");
  assert.equal(up.type, "move");
  if (up.type === "move") assert.equal(up.state.active, 2);
});

test("GET /api/address-suggest returns a local Polk address and does not cache a failed lookup", { concurrency: false }, async () => {
  resetAddressSuggestState();
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    assert.equal(new Headers(init?.headers).get("X-API-Key"), null);
    assert.match(new Headers(init?.headers).get("User-Agent") ?? "", /PermitRewind/);
    if (url.hostname === "nominatim.openstreetmap.org") {
      assert.equal(url.searchParams.get("countrycodes"), "us");
      assert.equal(url.searchParams.get("bounded"), "1");
      assert.equal(url.searchParams.get("viewbox"), FLORIDA_VIEWBOX);
      assert.equal(url.searchParams.get("limit"), String(ADDRESS_SUGGEST_LIMIT));
    }
    throw new Error(`upstream ${url.hostname} should not be required`);
  }) as typeof fetch;
  try {
    const res = await GET(new NextRequest("http://localhost/api/address-suggest?q=6568%20Sweetbriar%20Ln"));
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.match(res.headers.get("cache-control") ?? "", /private, max-age=30/);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.match(body.attribution, /Polk County/);
    assert.equal(body.suggestions.length, 1);
    const { token, ...suggestion } = body.suggestions[0];
    assert.equal(suggestion.street, "6568 Sweetbriar Ln");
    assert.equal(suggestion.city, "Lakeland");
    assert.equal(suggestion.state, "FL");
    assert.equal(suggestion.zip, "33813");
    assert.equal(typeof token, "string");
    assert.equal(token.includes("."), true);
    assert.equal(JSON.stringify(body).includes("PERMITSTACK"), false);
    const again = await GET(new NextRequest("http://localhost/api/address-suggest?q=6568%20Sweetbriar%20Lane"));
    assert.equal((await again.json()).suggestions[0].zip, "33813");
    assert.equal(calls, 0);
    const failed = await GET(new NextRequest("http://localhost/api/address-suggest?q=99999%20Zzzzzzz%20Rd"));
    assert.equal((await failed.json()).status, "unavailable");
    assert.match(failed.headers.get("cache-control") ?? "", /no-store/);
    const failedAgain = await GET(new NextRequest("http://localhost/api/address-suggest?q=99999%20Zzzzzzz%20Rd"));
    assert.equal((await failedAgain.json()).status, "unavailable");
    assert.ok(calls >= 2);
  } finally {
    globalThis.fetch = original;
    resetAddressSuggestState();
  }
});

test("short suggest queries are JSON with no upstream call", { concurrency: false }, async () => {
  resetAddressSuggestState();
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error("should not fetch");
  }) as typeof fetch;
  try {
    const res = await GET(new NextRequest("http://localhost/api/address-suggest?q=35"));
    const body = await res.json();
    assert.deepEqual(body.suggestions, []);
    assert.equal(body.status, "empty");
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
    resetAddressSuggestState();
  }
});

test("non-Florida Nominatim rows are dropped and a typed city fills a missing city", () => {
  assert.equal(suggestionFromNominatim({ address: { road: "Peachtree St", city: "Atlanta", state: "Georgia" } }), null);
  const filled = suggestionFromNominatim(
    { address: { house_number: "3533", road: "Sam Allen Oaks Circle", state: "Florida", postcode: "33565" } },
    "3533 Sam Allen Oaks Plant City",
  );
  assert.equal(filled?.city, "Plant City");
  assert.equal(filled?.zip, "33565");
  assert.equal(filled?.state, "FL");
  assert.match(filled?.label ?? "", /Plant City, FL 33565/);
  const mismatch = suggestionFromNominatim(
    { address: { house_number: "3749", road: "Feather Drive", city: "Highland City", county: "Polk County", state: "Florida", postcode: "33812" } },
    "3749 Feather Dr Lakeland",
  );
  assert.equal(mismatch?.city, "Lakeland");
  assert.equal(mismatch?.county, "Polk");

  // Live Nominatim shape for 3533 Sam Allen Oaks: road and ZIP, no city tag.
  const plantCity = suggestionFromNominatim(
    { address: { house_number: "3533", road: "Sam Allen Oaks Circle", county: "Hillsborough County", state: "Florida", postcode: "33565" } },
    "3533 Sam Allen Oaks Cir Plant City",
  );
  assert.equal(plantCity?.street, "3533 Sam Allen Oaks Circle");
  assert.equal(plantCity?.city, "Plant City");
  assert.equal(plantCity?.zip, "33565");
  assert.equal(plantCity?.county, "Hillsborough");
  assert.match(plantCity?.label ?? "", /Plant City, FL 33565/);
});

test("full street and city still suggests when the local index misses and Census has the house", { concurrency: false }, async () => {
  assert.deepEqual(nominatimQueryPlan("3533 Sam Allen Oaks Cir Plant City"), [
    "3533 Sam Allen Oaks Cir Plant City, Florida",
    "3533 Sam Allen Oaks Cir, Florida",
  ]);
  assert.deepEqual(nominatimQueryPlan("3533 Sam Allen Oaks Circle Plant City"), [
    "3533 Sam Allen Oaks Circle Plant City, Florida",
    "3533 Sam Allen Oaks Circle, Florida",
  ]);

  const original = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    hosts.push(url.hostname);
    if (url.hostname === "geocoding.geo.census.gov") {
      const address = url.searchParams.get("address") ?? "";
      if (/sam allen/i.test(address)) {
        return new Response(JSON.stringify({
          result: {
            addressMatches: [{
              matchedAddress: "3533 SAM ALLEN OAKS CIR, PLANT CITY, FL, 33565",
              coordinates: { x: -82.12, y: 28.01 },
              addressComponents: {
                fromAddress: "3501", toAddress: "3599", preDirection: "", streetName: "SAM ALLEN OAKS",
                suffixType: "CIR", suffixDirection: "", city: "PLANT CITY", state: "FL", zip: "33565",
              },
            }],
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ result: { addressMatches: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    for (const typed of ["3533 Sam Allen Oaks Cir Plant City", "3533 Sam Allen Oaks Circle Plant City"]) {
      hosts.length = 0;
      const result = await suggestFloridaAddresses(typed, { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
      assert.equal(result.status, "ok");
      assert.equal(result.suggestions.length, 1);
      assert.match(result.suggestions[0].street, /Sam Allen Oaks/i);
      assert.equal(result.suggestions[0].city, "Plant City");
      assert.equal(result.suggestions[0].zip, "33565");
      assert.equal(hosts.filter((host) => host === "nominatim.openstreetmap.org").length, 0);
      assert.equal(hosts.filter((host) => host === "geocoding.geo.census.gov").length, 1);
    }
    hosts.length = 0;
    const missed = await suggestFloridaAddresses("9999 Nowhere Rd Bartow", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(missed.suggestions.length, 0);
    assert.equal(missed.suggestions.some((row) => row.street === "9999 Nowhere Rd"), false);
    assert.ok(hosts.length <= 2);
  } finally {
    globalThis.fetch = original;
  }
});

const sample = {
  label: "3533 Sam Allen Oaks Circle, Plant City, FL 33563",
  street: "3533 Sam Allen Oaks Circle",
  city: "Plant City" as const,
  state: "FL" as const,
  zip: "33563",
};

test("Search stays disabled until a suggestion is selected or a full address is typed", () => {
  const token = signAddressSelection(sample);
  const streetOnly = "3533 Sam Allen Oaks Circle";
  assert.equal(isAddressSearchEnabled({ mode: "address", text: streetOnly, selected: null }), false);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: streetOnly, selected: { label: streetOnly, token: "" } }), false);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: sample.label, selected: null }), true);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: streetOnly, city: "Plant City", selected: null }), true);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: streetOnly, zip: "33563", selected: null }), true);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: sample.label, selected: { label: sample.label, token } }), true);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: `${sample.label} `, selected: { label: sample.label, token } }), true);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: `${streetOnly} x`, selected: { label: streetOnly, token } }), false);
  assert.equal(isAddressSearchEnabled({ mode: "parcel", text: "24-28-15", selected: null }), true);
  assert.equal(isAddressSearchEnabled({ mode: "permit", text: "BTR-23-0567345", selected: null }), true);
});

test("pasted address is rejected before PermitStack and a signed selection is accepted", { concurrency: false }, async () => {
  process.env.ADDRESS_SELECTION_SECRET = "test-selection-secret";
  const token = signAddressSelection(sample);
  assert.equal(evaluateAddressSubmission(sample.label, null).ok, false);
  assert.equal(evaluateAddressSubmission(sample.label, `${token}tampered`).ok, false);
  assert.equal(evaluateAddressSubmission("19156 Dove Creek Dr", token).ok, false);
  assert.equal(evaluateAddressSubmission("Main Street", token).ok, false);
  assert.equal(ADDRESS_SELECTION_TTL_MS, 30 * 24 * 60 * 60 * 1000);
  const issuedAt = Date.parse("2026-01-01T00:00:00Z");
  const monthToken = signAddressSelection(sample, issuedAt);
  assert.equal(readAddressSelection(monthToken, issuedAt + 29 * 24 * 60 * 60 * 1000)?.street, sample.street);
  assert.equal(readAddressSelection(monthToken, issuedAt + 31 * 24 * 60 * 60 * 1000), null);
  const expired = signAddressSelection({ ...sample, exp: Date.now() - 1000 });
  assert.equal(evaluateAddressSubmission(sample.street, expired).ok, false);
  assert.equal(evaluateAddressSubmission(sample.street, token).ok, true);
  assert.equal(evaluateAddressSubmission(sample.label, token).ok, false);

  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("PermitStack should not be called");
  }) as typeof fetch;
  try {
    const rejected = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(sample.street)}`));
    assert.equal(rejected.status, 422);
    const body = await rejected.json();
    assert.match(body.error, /spelling|cross street/i);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }

  process.env.PERMITSTACK_API_KEY = "test-key";
  process.env.ADDRESS_SELECTION_SECRET = "test-selection-secret";
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls += 1;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    hosts.push(url.hostname);
    return new Response(JSON.stringify({ results: [], total: 0, page: 1, per_page: 100 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const accepted = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(sample.street)}&sel=${encodeURIComponent(token)}&city=Lakeland`));
    assert.equal(accepted.status, 200);
    assert.equal(hosts[0], "api.permit-stack.com");
    const permit = await searchGET(new NextRequest("http://localhost/api/search?mode=permit&q=BTR-23-0567345"));
    assert.equal(permit.status, 200);
    assert.ok(hosts.includes("api.permit-stack.com"));
  } finally {
    globalThis.fetch = original;
  }
});

test("address selection signs only with ADDRESS_SELECTION_SECRET", { concurrency: false }, async () => {
  assert.doesNotMatch(readFileSync("src/lib/address-selection.ts", "utf8"), /process\.env\.PERMITSTACK_API_KEY/);
  assert.match(readFileSync(".env.example", "utf8"), /^ADDRESS_SELECTION_SECRET=$/m);

  const env = process.env as Record<string, string | undefined>;
  const prevNode = env.NODE_ENV;
  const prevVercel = env.VERCEL_ENV;
  const prevSecret = env.ADDRESS_SELECTION_SECRET;
  const prevKey = env.PERMITSTACK_API_KEY;
  const restore = () => {
    if (prevNode === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = prevNode;
    if (prevVercel === undefined) delete env.VERCEL_ENV;
    else env.VERCEL_ENV = prevVercel;
    if (prevSecret === undefined) delete env.ADDRESS_SELECTION_SECRET;
    else env.ADDRESS_SELECTION_SECRET = prevSecret;
    if (prevKey === undefined) delete env.PERMITSTACK_API_KEY;
    else env.PERMITSTACK_API_KEY = prevKey;
  };

  const originalFetch = globalThis.fetch;
  try {
    delete env.VERCEL_ENV;
    env.NODE_ENV = "test";
    delete env.ADDRESS_SELECTION_SECRET;
    env.PERMITSTACK_API_KEY = "api-key-not-for-signing";
    const devToken = signAddressSelection(sample);
    assert.equal(readAddressSelection(devToken)?.street, sample.street);
    const devBody = devToken.split(".")[0] ?? "";
    assert.notEqual(devToken.split(".")[1], createHmac("sha256", "api-key-not-for-signing").update(devBody).digest("base64url"));

    env.NODE_ENV = "production";
    env.ADDRESS_SELECTION_SECRET = "dedicated-secret";
    const token = signAddressSelection(sample);
    const [body, sig] = token.split(".");
    assert.equal(sig, createHmac("sha256", "dedicated-secret").update(body).digest("base64url"));
    const apiSig = createHmac("sha256", "api-key-not-for-signing").update(body).digest("base64url");
    assert.notEqual(sig, apiSig);
    assert.equal(readAddressSelection(`${body}.${apiSig}`), null);
    assert.equal(readAddressSelection(token)?.street, sample.street);

    delete env.ADDRESS_SELECTION_SECRET;
    assert.throws(() => signAddressSelection(sample), AddressSelectionConfigError);
    assert.throws(() => evaluateAddressSubmission(sample.street, null), AddressSelectionConfigError);

    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("upstream should not be called");
    }) as typeof fetch;
    const missing = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(sample.street)}`));
    assert.equal(missing.status, 503);
    assert.equal((await missing.json()).error, ADDRESS_SELECTION_UNAVAILABLE);
    const presented = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(sample.street)}&sel=${encodeURIComponent(token)}`));
    assert.equal(presented.status, 503);
    const photo = await streetViewGET(new NextRequest("http://localhost/api/streetview?address=10%20Main%20Street&sel=abc.def"));
    assert.equal(photo.status, 503);
    assert.equal((await photo.json()).message, ADDRESS_SELECTION_UNAVAILABLE);
    const suggest = await GET(new NextRequest("http://localhost/api/address-suggest?q=3533%20Sam%20Allen"));
    assert.equal(suggest.status, 503);
    assert.equal(calls, 0);

    env.NODE_ENV = "development";
    env.VERCEL_ENV = "preview";
    assert.throws(() => signAddressSelection(sample), AddressSelectionConfigError);
    env.VERCEL_ENV = "production";
    assert.throws(() => readAddressSelection(null), AddressSelectionConfigError);

    const parcel = await searchGET(new NextRequest("http://localhost/api/search?mode=parcel&q=24-28-15"));
    assert.notEqual(parcel.status, 503);
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});

test("expandAddress and abbreviateAddress cover directionals and street types both ways", () => {
  assert.equal(expandAddress("123 NE Main St"), "123 northeast main street");
  assert.equal(expandAddress("123 N.E. Main St."), "123 northeast main street");
  assert.equal(expandAddress("123 NW 1st Ave"), "123 northwest 1st avenue");
  assert.equal(expandAddress("123 SE 2nd Blvd"), "123 southeast 2nd boulevard");
  assert.equal(expandAddress("123 SW 3rd Dr"), "123 southwest 3rd drive");
  assert.equal(expandAddress("10 N Main St"), "10 north main street");
  assert.equal(expandAddress("10 S Main Rd"), "10 south main road");
  assert.equal(expandAddress("10 E Main Ln"), "10 east main lane");
  assert.equal(expandAddress("10 W Main Ct"), "10 west main court");
  assert.equal(expandAddress("8 Oak Pl"), "8 oak place");
  assert.equal(expandAddress("8 Oak Cir"), "8 oak circle");
  assert.equal(expandAddress("8 Oak Hwy"), "8 oak highway");
  assert.equal(expandAddress("8 Oak Pkwy"), "8 oak parkway");
  assert.equal(expandAddress("8 Oak Ter"), "8 oak terrace");
  assert.equal(expandAddress("10 Av"), "10 avenue");
  assert.equal(expandAddress("10 Ave"), "10 avenue");
  assert.equal(expandAddress("10 Avenue"), "10 avenue");
  assert.equal(abbreviateAddress("123 Northeast Main Street"), "123 ne main st");
  assert.equal(abbreviateAddress("10 Avenue"), "10 ave");
  assert.equal(abbreviateAddress("605 South Central Avenue"), "605 s central ave");
  assert.equal(expandAddress("123 St Joseph St"), "123 st joseph street");
  assert.equal(expandAddress("100 Central Ave, St. Petersburg"), "100 central avenue, st. petersburg");
  assert.equal(expandAddress("100 Central Ave, St Petersburg"), "100 central avenue, st petersburg");
  assert.equal(expandAddress("100 Central Ave, Port St. Lucie"), "100 central avenue, port st. lucie");
  const variants = addressQueryVariants("123 NE Main St, Lakeland");
  assert.match(variants[0], /northeast/);
  assert.match(variants[0], /street/);
  assert.ok(variants.some((variant) => /\bne\b/i.test(variant) && /\bst\b/i.test(variant)));
  assert.equal(ADDRESS_SUGGEST_MIN_CHARS, 3);
  assert.ok(ADDRESS_SUGGEST_DEBOUNCE_MS >= 500 && ADDRESS_SUGGEST_DEBOUNCE_MS <= 600);
  assert.ok(ADDRESS_SUGGEST_LIMIT >= 8 && ADDRESS_SUGGEST_LIMIT <= 10);
});

test("suggestion labels highlight expanded and abbreviated tokens", () => {
  const parts = highlightAddressLabel("123 Northeast Main Street, Lakeland, FL 33801", "123 NE Main St");
  const matched = parts.filter((part) => part.match).map((part) => part.text);
  assert.ok(matched.includes("123"));
  assert.ok(matched.includes("Northeast"));
  assert.ok(matched.includes("Main"));
  assert.ok(matched.includes("Street"));
  assert.equal(matched.includes("FL"), false);
  const avenue = highlightAddressLabel("10 Central Avenue, Bartow, FL 33830", "10 Central Av");
  assert.ok(avenue.some((part) => part.match && part.text === "Avenue"));
});

test("Polk suggestions sort ahead of other Florida cities and a typed city stays first", () => {
  const rows = [
    { city: "Miami", county: "Miami-Dade" },
    { city: "Lakeland", county: "Polk" },
    { city: "Tampa", county: "Hillsborough" },
    { city: "Bartow", county: "Polk" },
  ];
  const ranked = rankAddressSuggestions(rows, "100 Main St");
  assert.deepEqual(ranked.map((row) => row.city), ["Lakeland", "Bartow", "Miami", "Tampa"]);
  const cityFirst = rankAddressSuggestions(rows, "100 Main St, Tampa");
  assert.equal(cityFirst[0].city, "Tampa");
  assert.ok(cityFirst.some((row) => row.city === "Miami"));
  assert.ok(cityFirst.findIndex((row) => row.city === "Lakeland") < cityFirst.findIndex((row) => row.city === "Miami"));
  assert.equal(rankAddressSuggestions([{ city: "Highland City", county: "Polk" }, { city: "Orlando", county: "Orange" }], "9 Feather Dr")[0].city, "Highland City");
});

test("abbreviated input searches the expanded street and the reverse", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  const queries: string[] = [];
  const lakeland = {
    address: {
      house_number: "123",
      road: "Northeast Main Street",
      city: "Lakeland",
      county: "Polk County",
      state: "Florida",
      postcode: "33801",
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const q = url.searchParams.get("q") ?? "";
    queries.push(q);
    if (url.hostname === "nominatim.openstreetmap.org") {
      assert.equal(url.searchParams.get("viewbox"), FLORIDA_VIEWBOX);
      assert.equal(url.searchParams.get("bounded"), "1");
    }
    const expanded = /\bnortheast\b/i.test(q) && /\bstreet\b/i.test(q);
    const body = expanded ? [lakeland] : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const plan = suggestionQueryPlan("123 NE Main St, Lakeland");
    assert.match(plan[0], /northeast/i);
    assert.match(plan[0], /street/i);
    assert.ok(plan.some((q) => /\bne\b/i.test(q) && /\bst\b/i.test(q)));
    const result = await suggestFloridaAddresses("123 NE Main St, Lakeland", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(result.status, "ok");
    assert.equal(result.suggestions[0].city, "Lakeland");
    assert.equal(result.suggestions[0].county, "Polk");
    assert.match(result.suggestions[0].street, /Northeast Main Street/);
    assert.equal(evaluateAddressSubmission(result.suggestions[0].street, result.suggestions[0].token).ok, true);
    assert.ok(queries.some((q) => /\bnortheast\b/i.test(q) && /\bstreet\b/i.test(q)));
  } finally {
    globalThis.fetch = original;
  }

  queries.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const q = url.searchParams.get("q") ?? "";
    queries.push(url.hostname + " " + q);
    if (url.hostname !== "nominatim.openstreetmap.org") {
      return new Response(JSON.stringify({ result: { addressMatches: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const expanded = /\bnortheast\b/i.test(q) && /\bstreet\b/i.test(q);
    return new Response(JSON.stringify(expanded ? [lakeland] : []), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const result = await suggestFloridaAddresses("123 Northeast Main Street, Lakeland", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(result.suggestions[0].street, "123 Northeast Main Street");
    assert.equal(result.suggestions[0].city, "Lakeland");
    assert.equal(queries.filter((q) => q.startsWith("nominatim.openstreetmap.org")).length, 1);
    assert.ok(queries.some((q) => /\bnortheast\b/i.test(q) && /\bstreet\b/i.test(q)));
  } finally {
    globalThis.fetch = original;
  }
});

test("Nominatim fallback keeps the typed house number and ranks Polk first", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.hostname !== "nominatim.openstreetmap.org") {
      return new Response(JSON.stringify({ result: { addressMatches: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const hits = [
      { address: { house_number: "100", road: "Zzzbridge Boulevard", city: "Miami", county: "Miami-Dade County", state: "Florida", postcode: "33101" } },
      { address: { house_number: "100", road: "Zzzbridge Boulevard", city: "Tampa", county: "Hillsborough County", state: "Florida", postcode: "33602" } },
      { address: { house_number: "100", road: "Zzzbridge Boulevard", city: "Lakeland", county: "Polk County", state: "Florida", postcode: "33801" } },
      { address: { house_number: "200", road: "Peachtree Street", city: "Atlanta", county: "Fulton County", state: "Georgia", postcode: "30303" } },
      { address: { house_number: "400", road: "Zzzbridge Boulevard", city: "Bartow", county: "Polk County", state: "Florida", postcode: "33830" } },
    ];
    return new Response(JSON.stringify(hits), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const result = await suggestFloridaAddresses("100 Zzzbridge Blvd", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(result.status, "ok");
    assert.equal(result.suggestions[0].city, "Lakeland");
    assert.equal(result.suggestions[0].county, "Polk");
    assert.ok(result.suggestions.every((row) => row.street.startsWith("100 ")));
    assert.ok(result.suggestions.some((row) => row.city === "Miami"));
    assert.ok(result.suggestions.some((row) => row.city === "Tampa"));
    assert.equal(result.suggestions.some((row) => row.city === "Atlanta"), false);
    assert.equal(result.suggestions.some((row) => row.city === "Bartow"), false);
  } finally {
    globalThis.fetch = original;
  }
});

test("a house number and a few street letters are required before any lookup", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const fragment = await suggestFloridaAddresses("1st", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(calls, 0);
    assert.equal(fragment.status, "empty");
    const shortName = await suggestFloridaAddresses("3838 Wh", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(calls, 0);
    assert.deepEqual(shortName.suggestions, []);
  } finally {
    globalThis.fetch = original;
  }
});

test("compound street names match with or without a space", () => {
  assert.equal(streetNamesMatch("White Dove", "WhiteDove"), true);
  assert.equal(streetNamesMatch("WhiteDove", "WHITE DOVE DR"), true);
  assert.equal(streetNamesMatch("Oak Ridge", "Oakridge"), true);
  assert.equal(streetNamesMatch("Creek Side", "Creekside"), true);
  assert.equal(streetNamesMatch("whitedove", "White Dove"), true);
  assert.equal(streetNamesMatch("White Dove", "White Dover"), false);
  assert.equal(streetNamesMatch("Oak", "Oak Ridge"), false);
  assert.equal(streetNamesMatch("White", "White Dove"), false);
  assert.equal(streetNamesMatch("WhiteDove", "White Dove"), true);
  assert.equal(permitAddressMatches(parseAddressQuery("10 Oak Dr"), { address: "10 OAK RIDGE DR" }), false);
  assert.equal(permitAddressMatches(parseAddressQuery("10 White Dr"), { address: "10 WHITE DOVE DR" }), false);
  assert.equal(permitAddressMatches(parseAddressQuery("10 WhiteDove Dr"), { address: "10 WHITE DOVE DR" }), true);
  assert.equal(paStoredStreetMatches("OAK RIDGE", "OAK"), false);
  assert.equal(paStoredStreetMatches("WHITE DOVE", "WHITE"), false);
  assert.equal(paStoredStreetMatches("WHITEDOVE", "WHITE DOVE"), true);
  assert.equal(paStoredStreetMatches("OAK RIDGE", "OAK RIDGE"), true);
  assert.equal(streetNamesMatch("Sam Allen", "Samantha"), false);
  assert.deepEqual(streetNameForms("WhiteDove").map((form) => form.toLowerCase().replace(/\s+/g, "")), ["whitedove", "whitedove"]);
  assert.ok(streetNameForms("White Dove").some((form) => form.replace(/\s+/g, "").toLowerCase() === "whitedove"));
  assert.ok(streetNameForms("OakRidge").some((form) => /oak ridge/i.test(form)));
  assert.equal(streetNameForms("Sam Allen Oaks").length, 1);
  const compact = addressStreetForms("3938 WhiteDove Dr");
  const spaced = addressStreetForms("3938 White Dove Dr");
  assert.deepEqual(compact.map((line) => line.toLowerCase().replace(/[^a-z0-9]/g, "")).sort(), spaced.map((line) => line.toLowerCase().replace(/[^a-z0-9]/g, "")).sort());
  assert.ok(compact.some((line) => /white dove/i.test(line)));
  assert.ok(spaced.some((line) => /whitedove/i.test(line)));
  const oneWord = parseAddressQuery("3938 WhiteDove Dr");
  const twoWords = parseAddressQuery("3938 White Dove Drive");
  for (const row of [
    { address: "3938 WHITEDOVE DR", city: "LAKELAND" },
    { address: "3938 WHITE DOVE DRIVE", city: "LAKELAND" },
  ]) {
    assert.equal(permitAddressMatches(oneWord, row), true);
    assert.equal(permitAddressMatches(twoWords, row), true);
  }
  assert.equal(permitAddressMatches(oneWord, { address: "3938 WHITE DOVER DR", city: "LAKELAND" }), false);
  assert.equal(permitAddressMatches(twoWords, { address: "3938 WHITE DOVER DR", city: "LAKELAND" }), false);
  const variants = addressQueryVariants("3938 WhiteDove Dr");
  assert.ok(variants.some((variant) => /white dove/i.test(variant)));
  const spacedQuery = addressQueryVariants("10 Oak Ridge Rd");
  assert.ok(spacedQuery.some((variant) => /oakridge/i.test(variant)));
  assert.equal(addressQueryVariants("123 NE Main St, Lakeland").some((variant) => /lake land/i.test(variant)), false);
  const highlighted = highlightAddressLabel("3938 White Dove Drive, Highland City, FL 33812", "3938 WhiteDove");
  assert.ok(highlighted.some((part) => part.match && part.text === "White"));
  assert.ok(highlighted.some((part) => part.match && part.text === "Dove"));
});

test("an unofficial place name does not hard-filter a different permitting city", () => {
  assert.equal(hardCity("Lakeland"), "Lakeland");
  assert.equal(hardCity("Lakland"), "Lakeland");
  assert.equal(hardCity("Highland City"), null);
  assert.equal(hardCity("Cypress Gardens"), null);
  assert.equal(cityPreference("Bartow", { city: "WINTER HAVEN", jurisdiction: "City of Winter Haven" }), 2);
  assert.equal(cityPreference("Highland City", { city: "Lakeland", jurisdiction: "City of Lakeland" }) < 2, true);
  assert.equal(cityPreference("Cypress Gardens", { city: "Winter Haven", jurisdiction: "City of Winter Haven" }) < 2, true);
  assert.equal(cityPreference("Highland City", { city: null, jurisdiction: "Polk County" }) < 2, true);
  const parsed = parseAddressQuery("3938 WhiteDove Dr, Highland City, FL 33812");
  assert.equal(parsed.number, "3938");
  assert.equal(parsed.streetName, "WhiteDove");
  assert.equal(parsed.city, "Highland City");
  assert.equal(parsed.zip, "33812");
  assert.equal(toPermitStackAddress(parsed).city, undefined);
  assert.equal(toPermitStackAddress(parseAddressQuery("3938 White Dove Dr, Lakeland, FL 33812")).city, "Lakeland");
  const rows = [
    { city: "Lakeland", jurisdiction: "City of Lakeland", zip: "33812", county: "Polk" },
    { city: "Lakeland", jurisdiction: "Polk County", zip: "33812", county: "Polk" },
    { city: "Lakeland", jurisdiction: "Lakeland", zip: null, county: "Polk" },
    { city: "Tampa", jurisdiction: "Hillsborough County", zip: "33647", county: "Hillsborough" },
  ];
  const place = { county: "Polk", zip: "33812" };
  const asHighland = selectPermitsByCity(rows, { city: "Highland City", ...place });
  const asLakeland = selectPermitsByCity(rows, { city: "Lakeland", ...place });
  const asCdp = selectPermitsByCity(
    [
      { city: "Winter Haven", jurisdiction: "City of Winter Haven", zip: "33880", county: "Polk" },
      { city: "Tampa", jurisdiction: "City of Tampa", zip: "33602", county: "Hillsborough" },
    ],
    { city: "Cypress Gardens", county: "Polk", zip: "33884" },
  );
  assert.equal(asHighland.length, 3);
  assert.equal(asLakeland.length, 3);
  assert.deepEqual(asHighland.map((row) => row.city), asLakeland.map((row) => row.city));
  assert.equal(asCdp.length, 1);
  assert.equal(asCdp[0].city, "Winter Haven");
  const bartowOnly = selectPermitsByCity(
    [
      { city: "Bartow", jurisdiction: "City of Bartow", county: "Polk" },
      { city: "Winter Haven", jurisdiction: "City of Winter Haven", county: "Polk" },
    ],
    { city: "Bartow", county: "Polk" },
  );
  assert.deepEqual(bartowOnly.map((row) => row.city), ["Bartow"]);
});

test("a ZIP with no geocoder locality is labeled with that ZIP's mailing city", { concurrency: false }, async () => {
  assert.equal(mailingCityFromZippopotam({ places: [{ "place name": "Lakeland", "state abbreviation": "FL" }] }), "Lakeland");
  assert.equal(mailingCityFromZippopotam({ places: [{ "place name": "Plant City", "state abbreviation": "FL" }] }), "Plant City");
  assert.equal(
    mailingCityFromZippopotam({
      places: [
        { "place name": "Lakeland", "state abbreviation": "FL" },
        { "place name": "Highland City", "state abbreviation": "FL" },
      ],
    }),
    "Lakeland",
  );
  assert.equal(
    mailingCityFromZippopotam({
      places: [
        { "place name": "Atlanta", "state abbreviation": "GA" },
        { "place name": "Lakeland", "state abbreviation": "FL" },
      ],
    }),
    "Lakeland",
  );
  assert.equal(mailingCityFromZippopotam({ places: [{ "place name": "Atlanta", "state abbreviation": "GA" }] }), null);
  assert.equal(mailingCityFromZippopotam(null), null);

  const whitedove = {
    lat: "28.0395",
    lon: "-81.9498",
    address: {
      house_number: "3806",
      road: "Whitedove Drive",
      county: "Polk County",
      state: "Florida",
      postcode: "33812",
    },
  };
  const highland = {
    address: {
      house_number: "3938",
      road: "Whitedove Drive",
      village: "Highland City",
      county: "Polk County",
      state: "Florida",
      postcode: "33812",
    },
  };
  const oak = {
    address: {
      house_number: "10",
      road: "Oak Street",
      county: "Hillsborough County",
      state: "Florida",
      postcode: "33563",
    },
  };
  const original = globalThis.fetch;
  let zipCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.hostname === "api.zippopotam.us") {
      zipCalls += 1;
      const zip = url.pathname.split("/").pop();
      const city = zip === "33812" ? "Lakeland" : zip === "33563" ? "Plant City" : null;
      if (!city) return new Response("no", { status: 404 });
      return new Response(JSON.stringify({ places: [{ "place name": city, "state abbreviation": "FL" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const q = url.searchParams.get("q") ?? "";
    const body = /3806/.test(q) ? [whitedove] : /3938/.test(q) ? [highland] : /oak street/i.test(q) ? [oak] : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const state = { lastAt: 0, cache: new Map() };
    for (const typed of ["3806 Whitedove Drive", "3806 White Dove Drive", "3806 WhiteDove Dr"]) {
      const result = await suggestFloridaAddresses(typed, { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
      assert.equal(result.status, "ok");
      assert.equal(result.suggestions.length, 1);
      const suggestion = result.suggestions[0];
      assert.equal(suggestion.city, "Lakeland");
      assert.equal(suggestion.zip, "33812");
      assert.equal(suggestion.county, "Polk");
      assert.equal(suggestion.label, "3806 Whitedove Dr, Lakeland, FL 33812");
      assert.equal(suggestion.label.includes(", FL 33812") && suggestion.label.includes("Lakeland"), true);
      const accepted = evaluateAddressSubmission(suggestion.street, suggestion.token);
      assert.equal(accepted.ok, true);
    }
    const again = await suggestFloridaAddresses("3806 Whitedove Drive", { minIntervalMs: 0, state });
    const zipAfterFirst = zipCalls;
    await suggestFloridaAddresses("3806 Whitedove Drive", { minIntervalMs: 0, state });
    assert.equal(again.suggestions[0].city, "Lakeland");
    assert.equal(zipCalls, zipAfterFirst);

    const rows = [
      { address: "3806 WHITEDOVE DR", city: "LAKELAND" },
      { address: "3806 WHITE DOVE DRIVE", city: "LAKELAND" },
    ];
    for (const typed of ["3806 Whitedove Drive", "3806 White Dove Drive", "3806 WhiteDove Dr"]) {
      const parsed = parseAddressQuery(typed);
      assert.equal(rows.every((row) => permitAddressMatches(parsed, row)), true);
      assert.equal(permitAddressMatches(parsed, { address: "3806 WHITE DOVER DR", city: "LAKELAND" }), false);
    }

    const beforeHighland = zipCalls;
    const keptPlace = await suggestFloridaAddresses("3938 Whitedove Drive", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(keptPlace.suggestions[0].city, "Lakeland");
    assert.equal(keptPlace.suggestions[0].zip, "33813");
    assert.match(keptPlace.suggestions[0].label ?? "", /Lakeland/);
    assert.equal(zipCalls, beforeHighland);
    const kept = selectPermitsByCity(
      [
        { city: "Lakeland", jurisdiction: "Polk County", zip: "33812", county: "Polk" },
        { city: "Lakeland", jurisdiction: "City of Lakeland", zip: "33812", county: "Polk" },
        { city: "Tampa", jurisdiction: "Hillsborough County", zip: "33647", county: "Hillsborough" },
      ],
      { city: "Highland City", zip: "33812", county: "Polk" },
    );
    assert.equal(kept.length, 2);
    assert.ok(kept.every((row) => row.city === "Lakeland"));

    const otherZip = await suggestFloridaAddresses("10 Oak Street", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(otherZip.suggestions[0].city, "Babson Park");
    assert.equal(otherZip.suggestions[0].zip, "33827");
    assert.equal(otherZip.suggestions[0].label, "10 Oak St, Babson Park, FL 33827");
  } finally {
    globalThis.fetch = original;
    resetAddressSuggestState();
  }

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.hostname === "api.zippopotam.us") throw new Error("zip lookup down");
    return new Response(JSON.stringify([whitedove]), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const result = await suggestFloridaAddresses("3806 Whitedove Drive", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(result.status, "ok");
    assert.equal(result.suggestions[0].street, "3806 Whitedove Dr");
    assert.equal(result.suggestions[0].city, "Lakeland");
    assert.equal(result.suggestions[0].zip, "33812");
  } finally {
    globalThis.fetch = original;
    resetAddressSuggestState();
  }

  assert.equal(resultsDisplayCity("", [{ city: "LAKELAND" }, { city: "Lakeland" }]), "Lakeland");
  assert.equal(resultsDisplayCity("Bartow", [{ city: "Lakeland" }]), "Bartow");
  assert.equal(resultsDisplayCity("", [{ city: "Lakeland" }, { city: "Tampa" }]), null);
  assert.match(resultsPlaceLabel({ q: "3806 Whitedove Drive", city: "" }, [{ city: "LAKELAND" }, { city: "Lakeland" }]), /3806 Whitedove Drive, Lakeland/);
  assert.equal(resultsPlaceLabel({ q: "100 Main St", city: "" }, [{ city: "Lakeland" }, { city: "Tampa" }]), "100 Main St");
  const lines = permitLocationLines({
    address: "3806 WHITEDOVE DR",
    city: "Lakeland",
    state: "FL",
    zip: "33812",
    county: "Polk",
  });
  assert.ok(lines.some((line) => /Lakeland/.test(line)));
  const page = readFileSync("src/app/search/page.tsx", "utf8");
  assert.match(page, /resultsPlaceLabel/);
  assert.match(page, /resultsDisplayCity/);
  assert.match(page, /permitLocationLines/);
  assert.match(page, /shownPermitCity/);
});

test("address box copy explains abbreviations, near matches, and the Polk boost", () => {
  const form = readFileSync("src/components/SearchForm.tsx", "utf8");
  const input = readFileSync("src/components/AddressSuggestInput.tsx", "utf8");
  assert.match(form, /e\.g\. 123 NE Main St, Lakeland or Try “King Ave” or “Kings Avenue”/);
  assert.match(input, /Abbreviations and small differences \(NE \/ Northeast, King \/ Kings\) are handled\. Polk County results are prioritized\./);
  assert.match(input, /addressSuggestReady/);
  assert.match(input, /ADDRESS_SUGGEST_DEBOUNCE_MS/);
  assert.equal(input.includes("Suggestions are busy"), false);
});

test("trailing s on a street name stems and a different name does not", () => {
  assert.equal(stemTrailingS("kings"), "king");
  assert.equal(stemTrailingS("Kings"), "king");
  assert.equal(stemTrailingS("aves"), "ave");
  assert.equal(stemTrailingS("oaks"), "oak");
  assert.equal(stemTrailingS("king"), "king");
  assert.equal(stemTrailingS("ave"), "ave");
  assert.equal(stemTrailingS("sts"), "sts");
  assert.equal(stemTrailingS("cross"), "cross");
  assert.equal(stemTrailingS("main"), "main");
  assert.equal(stemStreetTokens("1221 Kings avenue Lakeland"), "1221 king avenue lakeland");
  assert.equal(stemStreetTokens("1221 Kings aves Lakeland"), "1221 king ave lakeland");
  assert.equal(stemStreetTokens("123 NE Main St, Lakeland"), null);
  const variants = addressQueryVariants("1221 Kings avenue Lakeland");
  const king = variants.findIndex((variant) => /\bking\b/i.test(variant) && !/\bkings\b/i.test(variant));
  assert.ok(king > 0);
  assert.match(variants[0], /kings/i);
  assert.match(variants[king], /king/i);
  assert.match(variants[king], /avenue|ave/i);
  const plural = addressQueryVariants("1221 King Avenue Lakeland");
  assert.ok(plural.some((variant) => /\bkings\b/i.test(variant)));
  const plan = suggestionQueryPlan("1221 Kings avenue Lakeland");
  assert.match(plan[0], /kings/i);
  assert.match(plan[0], /lakeland/i);
  const stemmed = plan.findIndex((q) => /\bking\b/i.test(q) && !/\bkings\b/i.test(q) && /lakeland/i.test(q));
  assert.ok(stemmed > 0);
  assert.ok(plan.findIndex((q) => /\bkings\b/i.test(q)) < stemmed);
});

test("city typos resolve to the intended city and a different name does not", () => {
  assert.equal(intendedCity("1221 King Ave Lakland"), "Lakeland");
  assert.equal(intendedCity("1221 King Ave, Lakland, FL"), "Lakeland");
  assert.equal(correctFuzzyCity("1221 King Ave Lakland"), "1221 King Ave Lakeland");
  assert.equal(intendedCity("605 Central Ave Bartw"), "Bartow");
  assert.equal(correctFuzzyCity("605 South Central Avenue Bartw"), "605 South Central Avenue Bartow");
  assert.equal(intendedCity("605 Central Ave Barton"), null);
  assert.equal(correctFuzzyCity("100 Main St"), null);
  assert.equal(correctFuzzyCity("123 NE Main St, Lakeland"), null);
  assert.equal(intendedCity("100 Main St Miami"), "Miami");
  assert.equal(intendedCity("100 Main St"), null);
  const typed = rankAddressSuggestions(
    [
      { city: "Lakeland", county: "Polk", street: "100 Main Street" },
      { city: "Tampa", county: "Hillsborough", street: "100 Main Street" },
      { city: "Miami", county: "Miami-Dade", street: "100 Main Street" },
    ],
    "100 Main St Tampaa",
  );
  assert.equal(typed[0].city, "Tampa");
  assert.ok(typed.some((row) => row.city === "Miami"));
  const streets = rankAddressSuggestions(
    [
      { city: "Lakeland", county: "Polk", street: "1221 King Avenue" },
      { city: "Lakeland", county: "Polk", street: "1221 Kings Avenue" },
    ],
    "1221 Kings Avenue Lakeland",
  );
  assert.equal(streets[0].street, "1221 Kings Avenue");
  const parts = highlightAddressLabel("1221 King Avenue, Lakeland, FL 33803", "1221 Kings avenue Lakeland");
  const matched = parts.filter((part) => part.match).map((part) => part.text);
  assert.ok(matched.includes("1221"));
  assert.ok(matched.includes("King"));
  assert.ok(matched.includes("Avenue"));
  assert.ok(matched.includes("Lakeland"));
  assert.equal(matched.includes("FL"), false);
  const typoCity = highlightAddressLabel("1221 King Avenue, Lakeland, FL 33803", "1221 King Ave Lakland");
  assert.ok(typoCity.some((part) => part.match && part.text === "Lakeland"));
  const overridden = suggestionFromNominatim(
    { address: { house_number: "3749", road: "Feather Drive", city: "Highland City", county: "Polk County", state: "Florida", postcode: "33812" } },
    "3749 Feather Dr Lakland",
  );
  assert.equal(overridden?.city, "Lakeland");
  const bartow = suggestionFromNominatim(
    { address: { house_number: "605", road: "South Central Avenue", city: "Winter Haven", county: "Polk County", state: "Florida", postcode: "33880" } },
    "605 South Central Avenue Bartw",
  );
  assert.equal(bartow?.city, "Bartow");
});

test("Kings avenue Lakeland suggests King Avenue and ignores a different Kings road", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  const queries: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const q = url.searchParams.get("q") ?? "";
    queries.push(q);
    const kings = /\bkings\b/i.test(q);
    const king = /\bking\b/i.test(q) && !kings;
    const lakeland = /lakeland/i.test(q);
    if (king && lakeland) {
      return new Response(JSON.stringify([
        { address: { house_number: "1221", road: "King Avenue", city: "Lakeland", county: "Polk County", state: "Florida", postcode: "33803" } },
      ]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (kings && !lakeland) {
      return new Response(JSON.stringify([
        { address: { house_number: "1221", road: "Kings Avenue", city: "Jacksonville", county: "Duval County", state: "Florida", postcode: "32209" } },
      ]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const result = await suggestFloridaAddresses("1221 Kings avenue Lakeland", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(result.status, "ok");
    assert.match(result.suggestions[0].street, /King Ave/i);
    assert.doesNotMatch(result.suggestions[0].street, /Kings/i);
    assert.equal(result.suggestions[0].county, "Polk");
    assert.equal(evaluateAddressSubmission(result.suggestions[0].street, result.suggestions[0].token).ok, true);
    assert.equal(result.suggestions.some((row) => /Kings/i.test(row.street)), false);
    assert.equal(queries.filter((q) => /jacksonville|kings avenue/i.test(q)).length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("mistyped Lakeland and Bartow still surface that city", { concurrency: false }, async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const q = url.searchParams.get("q") ?? "";
    const lakeland = /lakeland/i.test(q) && /\bking\b/i.test(q);
    const bartow = /bartow/i.test(q) && /central/i.test(q);
    const hits = lakeland
      ? [{ address: { house_number: "1221", road: "King Avenue", city: "Lakeland", county: "Polk County", state: "Florida", postcode: "33803" } }]
      : bartow
        ? [
            { address: { house_number: "605", road: "South Central Avenue", city: "Winter Haven", county: "Polk County", state: "Florida", postcode: "33880" } },
            { address: { house_number: "605", road: "South Central Avenue", city: "Bartow", county: "Polk County", state: "Florida", postcode: "33830" } },
            { address: { house_number: "605", road: "South Central Avenue", city: "Tampa", county: "Hillsborough County", state: "Florida", postcode: "33602" } },
          ]
        : [];
    return new Response(JSON.stringify(hits), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const lakeland = await suggestFloridaAddresses("1221 King Avenue Lakland", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(lakeland.status, "ok");
    assert.match(lakeland.suggestions[0].street, /King Ave/i);
    assert.equal(lakeland.suggestions[0].county, "Polk");
    const bartow = await suggestFloridaAddresses("605 Central Ave Bartw", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(bartow.status, "ok");
    assert.match(bartow.suggestions[0].street, /Central/i);
    assert.equal(bartow.suggestions[0].county, "Polk");
  } finally {
    globalThis.fetch = original;
  }
});

test("a house number and street name suggest suffixed roads before a street type is typed", { concurrency: false }, async () => {
  const suffixWord = /\b(drive|street|circle|road|lane|court|avenue|place|dr|st|cir|rd|ln|ct|ave|pl)\b/i;
  const whitedove = suggestionQueryPlan("3838 Whitedove");
  const unsuffixedAt = whitedove.findIndex((q) => /^3838 whitedove, florida$/i.test(q));
  const driveAt = whitedove.findIndex((q) => /^3838 whitedove drive, florida$/i.test(q));
  assert.ok(unsuffixedAt >= 0);
  assert.ok(driveAt > unsuffixedAt);
  assert.ok(whitedove.some((q) => /^3838 white dove, florida$/i.test(q)));
  assert.ok(whitedove.findIndex((q) => /^3838 white dove, florida$/i.test(q)) < driveAt);
  for (const suffix of ["drive", "street", "circle", "road", "lane", "court", "avenue", "place"]) {
    assert.ok(whitedove.some((q) => new RegExp(`^3838 whitedove ${suffix}, florida$`, "i").test(q)), suffix);
  }
  for (const suffix of ["dr", "st", "cir", "rd"]) {
    assert.ok(whitedove.some((q) => new RegExp(`^3838 whitedove ${suffix}, florida$`, "i").test(q)), suffix);
  }
  assert.ok(whitedove.some((q) => /^3838 white dove drive, florida$/i.test(q)));
  const suffixed = whitedove.filter((q) => suffixWord.test(q));
  assert.ok(suffixed.length <= STREET_TYPE_FALLBACK_CAP);
  assert.equal(suffixed.length, STREET_TYPE_FALLBACK_CAP);

  const maple = suggestionQueryPlan("410 Maple");
  for (const suffix of ["drive", "dr", "street", "st", "circle", "cir", "place", "pl"]) {
    assert.ok(maple.some((q) => new RegExp(`^410 maple ${suffix}, florida$`, "i").test(q)), suffix);
  }
  assert.ok(maple.filter((q) => suffixWord.test(q)).length <= STREET_TYPE_FALLBACK_CAP);

  for (const fragment of ["3838 W", "3838 Wh", "3838 SE"]) {
    const plan = suggestionQueryPlan(fragment);
    assert.equal(plan.some((q) => suffixWord.test(q)), false, fragment);
  }

  const withDr = suggestionQueryPlan("3838 Whitedove Dr");
  assert.ok(withDr.some((q) => /\bdrive\b/i.test(q)));
  assert.equal(withDr.some((q) => /\b(circle|lane|court|place)\b/i.test(q)), false);

  for (const partial of ["3838 Whitedove D", "3838 Whitedove Stre", "3838 Whitedove Ci"]) {
    const plan = suggestionQueryPlan(partial);
    assert.ok(plan.some((q) => /^3838 whitedove, florida$/i.test(q)), partial);
    assert.ok(plan.some((q) => /^3838 whitedove drive, florida$/i.test(q)), partial);
    assert.equal(plan.every((q) => /\b(d|stre|ci)\b/i.test(q)), false, partial);
    assert.equal(plan.some((q) => /\b(d|stre|ci)\b/i.test(q)), false, partial);
  }

  const quadrant = suggestionQueryPlan("141 SE Browning");
  assert.ok(quadrant.some((q) => /^141 southeast browning, florida$/i.test(q)));
  assert.ok(quadrant.some((q) => /^141 southeast browning circle, florida$/i.test(q)));
  const circled = suggestionQueryPlan("141 Browning Circle Southeast");
  assert.equal(circled.some((q) => /\b(drive|lane|court|place)\b/i.test(q)), false);

  const kept = {
    query: "3838 Whitedove",
    suggestions: [{ label: "3838 Whitedove Drive, Lakeland, FL 33812" }],
    status: "ok",
  };
  for (const typed of ["3838 Whitedove D", "3838 Whitedove Stre"]) {
    const merged = mergeAddressSuggestResponse(kept, { query: typed, suggestions: [], status: "empty" });
    assert.equal(merged.suggestions.length, 1, typed);
    assert.equal(merged.status, "ok");
    assert.equal(addedStreetTypeKind(kept.query, typed), "incomplete");
  }
  const throttled = mergeAddressSuggestResponse(kept, { query: "3838 Whitedove Dr", suggestions: [], status: "throttled" });
  assert.equal(throttled.suggestions.length, 1);
  assert.equal(addedStreetTypeKind(kept.query, "3838 Whitedove Dr"), "complete");
  const emptyFinished = mergeAddressSuggestResponse(kept, { query: "3838 Whitedove Street", suggestions: [], status: "empty" });
  assert.equal(emptyFinished.suggestions.length, 0);
  const other = mergeAddressSuggestResponse(kept, { query: "100 Other", suggestions: [], status: "empty" });
  assert.equal(other.suggestions.length, 0);
  const replaced = mergeAddressSuggestResponse(kept, {
    query: "3838 Whitedove Dr",
    suggestions: [{ label: "3838 Whitedove Drive, Lakeland, FL 33812" }],
    status: "ok",
  });
  assert.equal(replaced.query, "3838 Whitedove Dr");
  assert.match(readFileSync("src/components/AddressSuggestInput.tsx", "utf8"), /mergeAddressSuggestResponse/);

  const original = globalThis.fetch;
  const queries: string[] = [];
  const drive = {
    address: {
      house_number: "3838",
      road: "Whitedove Drive",
      city: "Lakeland",
      county: "Polk County",
      state: "Florida",
      postcode: "33812",
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const q = url.searchParams.get("q") ?? "";
    queries.push(q);
    const hit = /\b3838\b/.test(q) && /\bwhitedove\b/i.test(q) && /\b(drive|dr)\b/i.test(q);
    return new Response(JSON.stringify(hit ? [drive] : []), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    for (const typed of ["3838 Whitedove", "3838 WhiteDove", "3838 Whitedove D", "3838 Whitedove Stre"]) {
      queries.length = 0;
      const result = await suggestFloridaAddresses(typed, { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
      assert.equal(result.status, "ok", typed);
      assert.equal(result.suggestions.length, 1, typed);
      assert.equal(result.suggestions[0].street, "3838 Whitedove Dr");
      assert.equal(result.suggestions[0].city, "Lakeland");
      assert.equal(result.suggestions[0].zip, "33813");
      assert.equal(result.suggestions[0].county, "Polk");
      assert.equal(evaluateAddressSubmission(result.suggestions[0].street, result.suggestions[0].token).ok, true);
      assert.equal(queries.length, 0, typed);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("the same letters in any case produce the same suggestions and the signed search still matches", { concurrency: false }, async () => {
  for (const city of CITY_SUGGESTIONS) {
    assert.equal(canonicalAddressCase(city), city, city);
    assert.equal(canonicalAddressCase(city.toUpperCase()), city, city);
    assert.equal(canonicalAddressCase(city.toLowerCase()), city, city);
  }
  assert.equal(canonicalAddressCase("SOUTHEAST"), canonicalAddressCase("southeast"));
  assert.equal(canonicalAddressCase("Southeast"), "Southeast");
  assert.equal(canonicalAddressCase("SE"), canonicalAddressCase("se"));
  assert.equal(canonicalAddressCase("Se"), "SE");
  assert.equal(canonicalAddressCase("CIR"), canonicalAddressCase("cir"));
  assert.equal(canonicalAddressCase("Cir"), "Cir");
  assert.equal(canonicalAddressCase("DR"), canonicalAddressCase("dr"));
  assert.equal(canonicalAddressCase("Dr"), "Dr");
  assert.equal(canonicalAddressCase("WhiteDove"), canonicalAddressCase("WHITEDOVE"));
  assert.equal(canonicalAddressCase("whitedove"), "Whitedove");
  assert.equal(canonicalAddressCase("123 NE 1st Ave"), canonicalAddressCase("123 ne 1ST ave"));
  assert.equal(canonicalAddressCase("123 NE 1st Ave"), "123 NE 1st Ave");
  assert.equal(sameAddressCase("141 Browning Circle Southeast", "141 BROWNING CIRCLE SOUTHEAST"), true);
  assert.equal(sameAddressCase("141 Browning Circle Southeast", "141 Browning Circle Southwest"), false);

  const foldPlan = (query: string) => suggestionQueryPlan(query).map((line) => line.toLowerCase().replace(/\s+/g, " ").trim());
  const samePlan = (queries: string[]) => {
    const [first, ...rest] = queries.map(foldPlan);
    for (const plan of rest) assert.deepEqual(plan, first);
  };
  samePlan(["141 Browning Circle Southeast", "141 BROWNING CIRCLE SOUTHEAST", "141 browning circle southeast"]);
  samePlan(["141 Browning Cir", "141 BROWNING CIR", "141 browning cir", "141 browning CIR"]);
  samePlan(["3838 Whitedove", "3838 WhiteDove", "3838 WHITEDOVE", "3838 whitedove"]);
  samePlan(["3838 Whitedove Dr", "3838 WHITEDOVE DR", "3838 whitedove drive", "3838 WhiteDove Dr"]);
  samePlan(["605 S Central Ave Bartow", "605 s CENTRAL ave bartow", "605 SOUTH CENTRAL AVENUE BARTOW"]);

  const browning = {
    address: {
      house_number: "141",
      road: "Browning Circle Southeast",
      city: "Winter Haven",
      county: "Polk County",
      state: "Florida",
      postcode: "33884",
    },
  };
  const dove = {
    address: {
      house_number: "3838",
      road: "Whitedove Drive",
      city: "Lakeland",
      county: "Polk County",
      state: "Florida",
      postcode: "33812",
    },
  };
  const central = {
    address: {
      house_number: "605",
      road: "South Central Avenue",
      city: "Bartow",
      county: "Polk County",
      state: "Florida",
      postcode: "33830",
    },
  };
  const title = {
    address: {
      house_number: "3533",
      road: "Sam Allen Oaks Circle",
      city: "Plant City",
      county: "Hillsborough County",
      state: "Florida",
      postcode: "33563",
    },
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const hit = /sam allen/.test(q)
      ? title
      : /browning/.test(q)
        ? browning
        : /white ?dove/.test(q) && /\b(drive|dr)\b/.test(q)
          ? dove
          : /central/.test(q)
            ? central
            : null;
    return new Response(JSON.stringify(hit ? [hit] : []), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    async function labelsFor(queries: string[]) {
      const labels: string[][] = [];
      for (const typed of queries) {
        const result = await suggestFloridaAddresses(typed, { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
        assert.equal(result.status, "ok", typed);
        labels.push(result.suggestions.map((row) => row.label));
      }
      for (const row of labels) assert.deepEqual(row, labels[0]);
      return labels[0];
    }
    assert.deepEqual(await labelsFor([
      "3533 Sam Allen Oaks Circle, Plant City",
      "3533 SAM ALLEN OAKS CIRCLE, PLANT CITY",
      "3533 sam allen oaks circle, plant city",
    ]), ["3533 Sam Allen Oaks Circle, Plant City, FL 33563"]);
    const browningLabels = await labelsFor([
      "141 Browning Circle Southeast",
      "141 BROWNING CIRCLE SOUTHEAST",
      "141 browning circle southeast",
    ]);
    assert.deepEqual(browningLabels, ["141 SE Browning Cir, Winter Haven, FL 33884"]);
    assert.deepEqual(await labelsFor([
      "141 Browning Cir",
      "141 BROWNING CIR",
      "141 browning cir",
      "141 browning CIR",
    ]), [
      "141 Browning Cir, Winter Haven, FL 33884",
      "141 SE Browning Cir, Winter Haven, FL 33884",
    ]);
    assert.deepEqual(await labelsFor([
      "3838 Whitedove",
      "3838 WhiteDove",
      "3838 WHITEDOVE",
      "3838 whitedove",
      "3838 Whitedove Dr",
      "3838 WHITEDOVE DR",
      "3838 whitedove dr",
      "3838 WhiteDove Drive",
    ]), ["3838 Whitedove Dr, Lakeland, FL 33813"]);
    assert.deepEqual(await labelsFor([
      "605 S Central Ave Bartow",
      "605 s CENTRAL ave bartow",
      "605 SOUTH CENTRAL AVENUE BARTOW",
    ]), ["605 South Central Avenue, Bartow, FL 33830"]);

    const capsParts = highlightAddressLabel(browningLabels[0], "141 BROWNING CIR");
    const capsMatched = capsParts.filter((part) => part.match).map((part) => part.text);
    assert.ok(capsMatched.includes("141"));
    assert.ok(capsMatched.includes("Browning"));
    assert.ok(capsMatched.includes("Cir"));
    const driveParts = highlightAddressLabel("3838 Whitedove Drive, Lakeland, FL 33812", "3838 WHITEDOVE DR");
    assert.ok(driveParts.some((part) => part.match && part.text === "Whitedove"));
    assert.ok(driveParts.some((part) => part.match && part.text === "Drive"));
    const doveParts = highlightAddressLabel("3838 Whitedove Drive, Lakeland, FL 33812", "3838 WhiteDove");
    assert.ok(doveParts.some((part) => part.match && part.text === "Whitedove"));

    const kept = {
      query: "141 Browning Cir",
      suggestions: [{ label: browningLabels[0] }],
      status: "ok",
    };
    for (const typed of ["141 BROWNING CIR", "141 browning cir", "141 browning CIR"]) {
      const merged = mergeAddressSuggestResponse(kept, { query: typed, suggestions: [], status: "throttled" });
      assert.equal(merged.suggestions.length, 1, typed);
      assert.equal(merged.status, "ok");
      assert.equal((merged.suggestions[0] as { label: string }).label, browningLabels[0]);
    }
    const emptySameLetters = mergeAddressSuggestResponse(kept, { query: "141 BROWNING CIR", suggestions: [], status: "empty" });
    assert.equal(emptySameLetters.suggestions.length, 1);
  } finally {
    globalThis.fetch = original;
  }

  globalThis.fetch = (async () => new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  try {
    const echoed = [
      "9999 Nowhere Rd Bartow",
      "9999 NOWHERE RD BARTOW",
      "9999 nowhere rd bartow",
    ];
    for (const typed of echoed) {
      const result = await suggestFloridaAddresses(typed, { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
      assert.equal(result.suggestions.length, 0, typed);
      assert.notEqual(result.status, "throttled", typed);
    }
    const places = [
      "10 Oak Street, Highland City, FL 33812",
      "10 OAK STREET, HIGHLAND CITY, FL 33812",
      "10 oak street, highland city, fl 33812",
    ];
    const placeLabels: string[] = [];
    for (const typed of places) {
      const result = await suggestFloridaAddresses(typed, { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
      placeLabels.push(result.suggestions[0].label);
      assert.equal(result.suggestions[0].city, "Babson Park");
    }
    assert.equal(new Set(placeLabels).size, 1);
    assert.equal(placeLabels[0], "10 Oak St, Babson Park, FL 33827");
  } finally {
    globalThis.fetch = original;
  }

  const picked = {
    label: "141 Browning Circle Southeast, Winter Haven, FL 33884",
    street: "141 Browning Circle Southeast",
    city: "Winter Haven" as const,
    state: "FL" as const,
    zip: "33884",
  };
  process.env.ADDRESS_SELECTION_SECRET = "test-selection-secret";
  const token = signAddressSelection(picked);
  for (const typed of [picked.street, picked.street.toUpperCase(), picked.street.toLowerCase(), "141 Browning CIRCLE Southeast"]) {
    assert.equal(evaluateAddressSubmission(typed, token).ok, true, typed);
    assert.equal(isAddressSearchEnabled({ mode: "address", text: typed, selected: { label: picked.street, token } }), true, typed);
    assert.equal(permitAddressMatches(parseAddressQuery(typed), { address: "141 BROWNING CIR SE", city: "WINTER HAVEN" }, "Winter Haven"), true, typed);
  }
  assert.equal(evaluateAddressSubmission(picked.label, token).ok, false);
  assert.equal(evaluateAddressSubmission("142 Browning Circle Southeast", token).ok, false);
  assert.equal(evaluateAddressSubmission(picked.street, null).ok, false);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: `${picked.street} x`, selected: { label: picked.street, token } }), false);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: picked.street.toUpperCase(), selected: { label: picked.street, token: "" } }), false);

  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ results: [], total: 0, page: 1, per_page: 100 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    process.env.PERMITSTACK_API_KEY = "test-key";
    const accepted = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(picked.street.toUpperCase())}&sel=${encodeURIComponent(token)}`));
    assert.equal(accepted.status, 200);
    assert.ok(calls > 0);
    const blocked = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(picked.street.toUpperCase())}`));
    assert.equal(blocked.status, 422);
  } finally {
    globalThis.fetch = original;
  }
});

test("compass points and street types match across case, abbreviation, and placement", { concurrency: false }, async () => {
  const compass = [
    ["N", "North"],
    ["S", "South"],
    ["E", "East"],
    ["W", "West"],
    ["NE", "Northeast"],
    ["NW", "Northwest"],
    ["SE", "Southeast"],
    ["SW", "Southwest"],
  ];
  for (const [abbr, full] of compass) {
    assert.equal(sameAddressCase(`10 ${abbr} Oak St`, `10 ${full} Oak Street`), true, abbr);
    assert.equal(sameAddressCase(`10 ${abbr.toLowerCase()} Oak ST`, `10 ${full.toUpperCase()} Oak street`), true, abbr);
    assert.equal(sameAddressCase(`10 Oak ${abbr}`, `10 Oak ${full}`), true, `${abbr} after`);
    assert.equal(sameAddressCase(`10 ${abbr} Oak St`, `10 Oak Street ${full}`), true, `${abbr} moved`);
  }
  assert.equal(sameAddressCase("10 South East Oak Street", "10 Oak St SE"), true);
  assert.equal(sameAddressCase("10 N Oak St", "10 S Oak St"), false);
  assert.equal(sameAddressCase("10 NE Oak Ave", "10 NW Oak Avenue"), false);
  assert.equal(sameAddressCase("10 SE Oak St", "10 SW Oak Street"), false);
  assert.equal(sameAddressCase("10 E Oak St", "10 W Oak St"), false);
  assert.equal(sameAddressCase("10 East Main Street", "10 East Main Street W"), false);

  const streetTypes = [
    ["St", "Street"],
    ["Dr", "Drive"],
    ["Cir", "Circle"],
    ["Rd", "Road"],
    ["Ln", "Lane"],
    ["Ct", "Court"],
    ["Ave", "Avenue"],
    ["Pl", "Place"],
    ["Blvd", "Boulevard"],
    ["Hwy", "Highway"],
    ["Pkwy", "Parkway"],
    ["Ter", "Terrace"],
    ["Trl", "Trail"],
  ];
  for (const [abbr, full] of streetTypes) {
    assert.equal(sameAddressCase(`10 Oak ${abbr}`, `10 Oak ${full}`), true, full);
    assert.equal(sameAddressCase(`10 Oak ${abbr.toUpperCase()}`, `10 oak ${full.toLowerCase()}`), true, full);
  }
  assert.equal(sameAddressCase("3533 Sam Allen Oaks CR", "3533 Sam Allen Oaks Circle"), false);
  assert.equal(sameAddressCase("3533 Sam Allen Oaks CR", "3533 Sam Allen Oaks County Road"), true);
  assert.equal(sameAddressCase("10 Oak CIRCL", "10 Oak Circle"), true);
  assert.equal(sameAddressCase("10 Oak Cir", "10 Oak CR"), false);
  assert.equal(sameAddressCase("10 CR 540", "10 County Road 540"), true);
  assert.equal(sameAddressCase("10 Oak St", "10 Oak Dr"), false);
  assert.equal(sameAddressCase("10 Oak Circle", "10 Oak Court"), false);
  assert.equal(sameAddressCase("141 Browning Circle Southeast", "141 BROWNING CIR SE"), true);
  assert.equal(sameAddressCase("141 Browning Circle Southeast", "141 SE Browning Cir"), true);
  assert.equal(sameAddressCase("141 Browning Circle Southeast", "141 Browning Circle Southwest"), false);
  assert.equal(sameAddressCase("141 Browning Circle Southeast", "141 Browning Circle Southeast, Winter Haven, FL 33884"), false);
  assert.equal(sameAddressCase("3838 Whitedove Drive", "3838 WHITEDOVE DR"), true);
  assert.equal(sameAddressCase("3838 Whitedove Drive", "3838 White Dove Dr"), true);
  assert.equal(sameAddressCase("3838 Whitedove Drive", "3838 Whitedove Street"), false);
  assert.equal(sameAddressCase("605 South Central Avenue", "605 S CENTRAL AVE"), true);
  assert.equal(sameAddressCase("605 South Central Avenue", "605 East Central Avenue"), false);
  assert.equal(sameAddressCase("605 South Central Avenue Bartow", "605 East Central Avenue Winter Haven"), false);
  assert.equal(sameAddressCase("605 South Central Avenue", "605 S Central Ave Bartow"), false);

  const foldPlan = (query: string) => suggestionQueryPlan(query).map((line) => line.toLowerCase().replace(/\s+/g, " ").trim());
  const samePlan = (queries: string[]) => {
    const [first, ...rest] = queries.map(foldPlan);
    for (const plan of rest) assert.deepEqual(plan, first);
  };
  samePlan([
    "141 Browning Circle Southeast",
    "141 BROWNING CIRCLE SOUTHEAST",
    "141 browning circle southeast",
    "141 Browning Circle SE",
    "141 BROWNING CIR SE",
    "141 browning circle se",
  ]);
  samePlan(["141 Browning Cir", "141 BROWNING CIR", "141 browning CIRCLE"]);
  samePlan(["3838 Whitedove Dr", "3838 WHITEDOVE DR", "3838 whitedove drive", "3838 whitedove DRIVE", "3838 WhiteDove Dr"]);
  samePlan(["605 S Central Ave Bartow", "605 s CENTRAL ave bartow", "605 South Central Avenue Bartow", "605 SOUTH CENTRAL AVENUE BARTOW"]);
  for (const fragment of ["3838 W", "3838 Wh"]) {
    assert.equal(suggestionQueryPlan(fragment).some((q) => /\b(drive|street|circle|dr|st|cir)\b/i.test(q)), false, fragment);
  }

  const browningLabel = "141 Browning Circle Southeast, Winter Haven, FL 33884";
  const southeastParts = highlightAddressLabel(browningLabel, "141 BROWNING CIR SE");
  const southeastMatched = southeastParts.filter((part) => part.match).map((part) => part.text);
  assert.ok(southeastMatched.includes("Browning"));
  assert.ok(southeastMatched.includes("Circle"));
  assert.ok(southeastMatched.includes("Southeast"));
  const placed = highlightAddressLabel("141 SE Browning Circle, Winter Haven, FL 33884", "141 Browning Circle Southeast");
  assert.ok(placed.some((part) => part.match && part.text === "SE"));
  assert.ok(placed.some((part) => part.match && part.text === "Circle"));
  const spaced = highlightAddressLabel(browningLabel, "141 Browning Circle South East");
  assert.ok(spaced.some((part) => part.match && part.text === "Southeast"));
  const driveParts = highlightAddressLabel("3838 Whitedove Drive, Lakeland, FL 33812", "3838 whitedove DRIVE");
  assert.ok(driveParts.some((part) => part.match && part.text === "Drive"));
  const centralParts = highlightAddressLabel("605 South Central Avenue, Bartow, FL 33830", "605 s CENTRAL ave");
  assert.ok(centralParts.some((part) => part.match && part.text === "South"));
  assert.ok(centralParts.some((part) => part.match && part.text === "Avenue"));

  const keptSoutheast = { query: "141 Browning Circle Southeast", suggestions: [{ label: browningLabel }], status: "ok" };
  for (const typed of ["141 BROWNING CIR SE", "141 browning circle se", "141 Browning Circle SE"]) {
    const merged = mergeAddressSuggestResponse(keptSoutheast, { query: typed, suggestions: [], status: "throttled" });
    assert.equal(merged.suggestions.length, 1, typed);
    assert.equal(merged.status, "ok");
  }
  const keptDrive = { query: "3838 Whitedove", suggestions: [{ label: "3838 Whitedove Drive, Lakeland, FL 33812" }], status: "ok" };
  const driveMerged = mergeAddressSuggestResponse(keptDrive, { query: "3838 WHITEDOVE DR", suggestions: [], status: "throttled" });
  assert.equal(driveMerged.suggestions.length, 1);
  assert.equal(addedStreetTypeKind("3838 Whitedove", "3838 WHITEDOVE DRIVE"), "complete");
  assert.equal(addedStreetTypeKind("3838 Whitedove", "3838 Whitedove Stre"), "incomplete");
  const unfinished = mergeAddressSuggestResponse(keptDrive, { query: "3838 Whitedove Stre", suggestions: [], status: "empty" });
  assert.equal(unfinished.suggestions.length, 1);
  const otherType = mergeAddressSuggestResponse(keptDrive, { query: "3838 Whitedove Street", suggestions: [], status: "empty" });
  assert.equal(otherType.suggestions.length, 0);

  const browning = {
    address: { house_number: "141", road: "Browning Circle Southeast", city: "Winter Haven", county: "Polk County", state: "Florida", postcode: "33884" },
  };
  const southwest = {
    address: { house_number: "141", road: "Browning Circle Southwest", city: "Winter Haven", county: "Polk County", state: "Florida", postcode: "33884" },
  };
  const northeast = {
    address: { house_number: "141", road: "Browning Circle Northeast", city: "Winter Haven", county: "Polk County", state: "Florida", postcode: "33884" },
  };
  const dove = {
    address: { house_number: "3838", road: "Whitedove Drive", city: "Lakeland", county: "Polk County", state: "Florida", postcode: "33812" },
  };
  const central = {
    address: { house_number: "605", road: "South Central Avenue", city: "Bartow", county: "Polk County", state: "Florida", postcode: "33830" },
  };
  const eastCentral = {
    address: { house_number: "605", road: "East Central Avenue", city: "Winter Haven", county: "Polk County", state: "Florida", postcode: "33880" },
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const hit = /browning/.test(q) && /\b(southwest|sw)\b/.test(q)
      ? southwest
      : /browning/.test(q) && /\b(northeast|ne)\b/.test(q)
        ? northeast
        : /browning/.test(q)
          ? browning
          : /white ?dove/.test(q) && /\b(drive|dr)\b/.test(q)
            ? dove
            : /central/.test(q) && /\b(east|e)\b/.test(q)
              ? eastCentral
              : /central/.test(q)
                ? central
                : null;
    return new Response(JSON.stringify(hit ? [hit] : []), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    async function labelsFor(queries: string[]) {
      const labels: string[][] = [];
      for (const typed of queries) {
        const result = await suggestFloridaAddresses(typed, { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
        assert.equal(result.status, "ok", typed);
        labels.push(result.suggestions.map((row) => row.label));
      }
      for (const row of labels) assert.deepEqual(row, labels[0], row.join(" | "));
      return labels[0];
    }
    assert.deepEqual(await labelsFor([
      "141 Browning Circle SE",
      "141 BROWNING CIR SE",
      "141 browning circle se",
      "141 Browning Circle Southeast",
      "141 BROWNING CIRCLE SOUTHEAST",
      "141 browning circle southeast",
    ]), ["141 SE Browning Cir, Winter Haven, FL 33884"]);
    assert.deepEqual(await labelsFor([
      "141 Browning Cir",
      "141 BROWNING CIR",
      "141 browning CIRCLE",
    ]), [
      "141 Browning Cir, Winter Haven, FL 33884",
      "141 SE Browning Cir, Winter Haven, FL 33884",
    ]);
    assert.deepEqual(await labelsFor([
      "3838 Whitedove",
      "3838 WHITEDOVE DR",
      "3838 whitedove drive",
      "3838 WhiteDove Dr",
      "3838 whitedove DRIVE",
    ]), ["3838 Whitedove Dr, Lakeland, FL 33813"]);
    assert.deepEqual(await labelsFor([
      "605 S Central Ave Bartow",
      "605 s CENTRAL ave bartow",
      "605 South Central Avenue Bartow",
      "605 SOUTH CENTRAL AVENUE BARTOW",
    ]), ["605 South Central Avenue, Bartow, FL 33830"]);
    const otherQuadrant = await suggestFloridaAddresses("141 Browning Circle Southwest", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(otherQuadrant.suggestions[0].label.includes("Southwest"), true);
    assert.equal(otherQuadrant.suggestions[0].label.includes("Southeast"), false);
    for (const fragment of ["3838 W", "3838 Wh"]) {
      const result = await suggestFloridaAddresses(fragment, { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
      assert.deepEqual(result.suggestions, [], fragment);
    }
  } finally {
    globalThis.fetch = original;
  }

  const picked = {
    label: browningLabel,
    street: "141 Browning Circle Southeast",
    city: "Winter Haven" as const,
    state: "FL" as const,
    zip: "33884",
  };
  process.env.ADDRESS_SELECTION_SECRET = "test-selection-secret";
  const token = signAddressSelection(picked);
  const acceptedStreets = [
    "141 Browning Cir",
    "141 BROWNING CIR",
    "141 browning CIRCLE",
    "141 Browning Circle SE",
    "141 BROWNING CIR SE",
    "141 browning circle se",
    "141 Browning Circle Southeast",
    "141 BROWNING CIRCLE SOUTHEAST",
    "141 browning circle southeast",
    "141 SE Browning Cir",
    "141 Southeast Browning Circle",
    "141 South East Browning Cir",
  ];
  for (const typed of acceptedStreets) {
    assert.equal(evaluateAddressSubmission(typed, token).ok, true, typed);
    assert.equal(isAddressSearchEnabled({ mode: "address", text: typed, selected: { label: picked.street, token } }), true, typed);
  }
  assert.equal(evaluateAddressSubmission(picked.label, token).ok, false);
  assert.equal(evaluateAddressSubmission("141 Browning Circle Southwest", token).ok, false);
  assert.equal(evaluateAddressSubmission("141 NE Browning Cir", token).ok, false);
  assert.equal(evaluateAddressSubmission("141 Browning Drive", token).ok, false);
  assert.equal(evaluateAddressSubmission("142 Browning Circle Southeast", token).ok, false);
  assert.equal(evaluateAddressSubmission(picked.street, null).ok, false);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: "141 Browning Circle Southwest", selected: { label: picked.street, token } }), false);

  const centralStreet = "605 South Central Avenue";
  const centralToken = signAddressSelection({
    label: "605 South Central Avenue, Bartow, FL 33830",
    street: centralStreet,
    city: "Bartow",
    state: "FL",
    zip: "33830",
  });
  for (const typed of ["605 S Central Ave", "605 s CENTRAL ave", "605 South Central Avenue", "605 SOUTH CENTRAL AVENUE", "605 Central Ave"]) {
    assert.equal(evaluateAddressSubmission(typed, centralToken).ok, true, typed);
    const parsed = parseAddressQuery(typed === "605 Central Ave" ? centralStreet : typed);
    assert.equal(permitAddressMatches(parsed, { address: "605 CENTRAL", city: "Winter Haven" }, "Bartow"), false, typed);
    assert.equal(permitAddressMatches(parsed, { address: "605 Central Ave E", city: "Winter Haven" }, "Bartow"), false, typed);
    assert.equal(permitAddressMatches(parsed, { address: "605 E CENTRAL AVE", city: "WINTER HAVEN" }, "Bartow"), false, typed);
  }
  assert.equal(evaluateAddressSubmission("605 E Central Ave", centralToken).ok, false);
  assert.equal(evaluateAddressSubmission("605 East Central Avenue", centralToken).ok, false);
  assert.equal(evaluateAddressSubmission("605 South Central Avenue, Bartow, FL 33830", centralToken).ok, false);

  function stackRow(partial: Record<string, unknown>) {
    return {
      id: "11111111-1111-4111-8111-111111111111",
      permit_number: "X",
      status: "final",
      category: "ROOFING",
      tags: [],
      description_raw: "work",
      address_street: "141 BROWNING CIR",
      address_city: "WINTER HAVEN",
      address_state: "FL",
      address_zip: "33884",
      jurisdiction_name: "City of Winter Haven",
      date_issued: "2020-01-01",
      ...partial,
    };
  }
  process.env.PERMITSTACK_API_KEY = "test-key";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.hostname !== "api.permit-stack.com") {
      return new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } });
    }
    const address = url.searchParams.get("address") ?? "";
    if (address === "141 Browning" || address === "141 Browning Cir") {
      return new Response(JSON.stringify({
        results: [
          stackRow({ id: "aaaaaaa1-1111-4111-8111-111111111111", permit_number: "BT-2024-4680", address_street: "141 BROWNING CIR", date_issued: "2024-03-21" }),
          stackRow({ id: "aaaaaaa2-2222-4222-8222-222222222222", permit_number: "BT-2022-1905", address_street: "141 BROWNING CIR", date_issued: "2022-02-04" }),
          stackRow({ id: "aaaaaaa3-3333-4333-8333-333333333333", permit_number: "NE-OTHER", address_street: "141 NE BROWNING CIR", date_issued: "2019-01-01" }),
        ],
        total: 3,
        page: 1,
        per_page: 100,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (/^141 (SE|Southeast) Browning( Cir)?$/.test(address)) {
      return new Response(JSON.stringify({
        results: [
          stackRow({ id: "aaaaaaa5-5555-4555-8555-555555555555", permit_number: "BLD-H-148765", address_street: "141 SE BROWNING CIR", date_issued: "2011-09-19" }),
        ],
        total: 1,
        page: 1,
        per_page: 100,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (/central/i.test(address)) {
      return new Response(JSON.stringify({
        results: [
          stackRow({
            id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
            permit_number: "2019-00116512",
            address_street: "605 CENTRAL",
            address_city: "WINTER HAVEN",
            address_zip: "33880",
            jurisdiction_name: "City of Winter Haven",
            date_issued: "2019-08-12",
          }),
          stackRow({
            id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc3",
            permit_number: "WH-EAST",
            address_street: "605 CENTRAL AVE E",
            address_city: "WINTER HAVEN",
            address_zip: "33880",
            jurisdiction_name: "City of Winter Haven",
            date_issued: "2019-08-12",
          }),
          stackRow({
            id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
            permit_number: "BT-EAST",
            address_street: "605 E CENTRAL AVE",
            address_city: "BARTOW",
            address_zip: "33830",
            jurisdiction_name: "City of Bartow",
            date_issued: "2018-01-01",
          }),
        ],
        total: 3,
        page: 1,
        per_page: 100,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ results: [], total: 0, page: 1, per_page: 100 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    for (const typed of acceptedStreets) {
      const res = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(typed)}&sel=${encodeURIComponent(token)}&city=Winter%20Haven&state=FL&zip=33884&county=Polk`));
      assert.equal(res.status, 200, typed);
      const body = await res.json();
      assert.deepEqual(body.permits.map((permit: { permitNumber: string }) => permit.permitNumber).sort(), ["BLD-H-148765", "BT-2022-1905", "BT-2024-4680"], typed);
    }
    const unsigned = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent("141 BROWNING CIR SE")}`));
    assert.equal(unsigned.status, 422);
    for (const typed of ["605 S Central Ave", "605 s CENTRAL ave", "605 SOUTH CENTRAL AVENUE", "605 Central Ave"]) {
      const res = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(typed)}&sel=${encodeURIComponent(centralToken)}&city=Bartow&state=FL&zip=33830&county=Polk`));
      assert.equal(res.status, 200, typed);
      const body = await res.json();
      assert.deepEqual(body.permits, [], typed);
      assert.equal(body.permits.some((permit: { permitNumber: string }) => permit.permitNumber === "2019-00116512"), false);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("a requested unit keeps that apartment and drops other units", () => {
  const rows = [
    { address: "10 Main St", unitNumber: "2" },
    { address: "10 Main St", unitNumber: "4" },
    { address: "10 Main St", unitNumber: null },
    { address: "10 Main St Apt 2", unitNumber: null },
    { address: "12 Main St", unitNumber: null },
  ];
  assert.deepEqual(filterPermitsByUnit(rows, "#02").map((row) => row.address), ["10 Main St", "10 Main St Apt 2", "12 Main St"]);
  assert.deepEqual(filterPermitsByUnit([{ address: "9 Oak St", unitNumber: null }], "3").map((row) => row.address), ["9 Oak St"]);
  assert.equal(filterPermitsByUnit(rows, "").length, rows.length);
});

test("suggest route source does not read the PermitStack key", () => {
  const route = readFileSync("src/app/api/address-suggest/route.ts", "utf8");
  const suggest = readFileSync("src/lib/address-suggest.ts", "utf8");
  assert.match(route, /NextResponse\.json/);
  assert.doesNotMatch(route + suggest, /PERMITSTACK_API_KEY/);
  assert.match(readFileSync("README.md", "utf8"), /\/api\/address-suggest/);
});
