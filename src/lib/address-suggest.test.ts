import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { GET as suggestGET } from "../app/api/address-suggest/route";
import { GET as searchGET } from "../app/api/search/route";
import { addressSuggestReady, isCompleteTypedAddress } from "./address";
import { isAddressSearchEnabled } from "./address-combobox";
import { resetAddressSuggestState, suggestFloridaAddresses } from "./address-suggest";

const EXAMPLES = [
  ["6568 Sweetbriar Ln", "33813", "Lakeland"],
  ["6568 Sweetbriar Lane", "33813", "Lakeland"],
  ["2971 Warfield Dr Bartow", "33830", "Bartow"],
  ["2971 Warfield Drive Bartow", "33830", "Bartow"],
  ["2126 NW 34th St Winter Haven", "33881", "Winter Haven"],
  ["2126 Northwest 34th Street Winter Haven", "33881", "Winter Haven"],
  ["6835 N Scenic Hwy Lake Wales", "33898", "Lake Wales"],
  ["6835 North Scenic Highway Lake Wales", "33898", "Lake Wales"],
] as const;

test("local Polk suggestions include the ZIP and do not call the network", { concurrency: false }, async () => {
  resetAddressSuggestState();
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("autocomplete should answer from the local index");
  }) as typeof fetch;
  try {
    await suggestFloridaAddresses("6568 Sweetbriar Ln", { state: { lastAt: 0, cache: new Map() } });
    for (const [typed, zip, city] of EXAMPLES) {
      const started = performance.now();
      const result = await suggestFloridaAddresses(typed, { state: { lastAt: 0, cache: new Map() } });
      const elapsed = performance.now() - started;
      assert.equal(result.status, "ok", typed);
      assert.equal(result.suggestions[0]?.zip, zip, typed);
      assert.equal(result.suggestions[0]?.city, city, typed);
      assert.equal(result.suggestions[0]?.state, "FL", typed);
      assert.doesNotMatch(result.suggestions[0]?.street ?? "", /Bartow|Winter Haven|Lake Wales|Lakeland/, typed);
      assert.ok(elapsed < 50, `${typed} took ${elapsed.toFixed(1)}ms`);
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
    resetAddressSuggestState();
  }
});

test("Census fills a ZIP the county files do not have, and a miss makes at most two outbound calls", { concurrency: false }, async () => {
  resetAddressSuggestState();
  const original = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    hosts.push(url.hostname);
    if (url.hostname === "geocoding.geo.census.gov") {
      return new Response(JSON.stringify({
        result: {
          addressMatches: [{
            matchedAddress: "1712 ALTAVISTA CIR, LAKELAND, FL, 33810",
            coordinates: { x: -81.99, y: 28.09 },
            addressComponents: {
              fromAddress: "1700",
              toAddress: "1898",
              preDirection: "",
              streetName: "ALTAVISTA",
              suffixType: "CIR",
              suffixDirection: "",
              city: "LAKELAND",
              state: "FL",
              zip: "33810",
            },
          }],
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const spelled = await suggestFloridaAddresses("1712 Altavista Circle Lakeland", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(spelled.status, "ok");
    assert.equal(spelled.suggestions[0]?.street, "1712 Altavista Cir");
    assert.equal(spelled.suggestions[0]?.city, "Lakeland");
    assert.equal(spelled.suggestions[0]?.zip, "33810");
    assert.match(spelled.attribution, /Census/);
    assert.deepEqual(hosts, ["geocoding.geo.census.gov"]);

    hosts.length = 0;
    const missed = await suggestFloridaAddresses("99999 Zzzzzzz Rd Bartow", { minIntervalMs: 0, state: { lastAt: 0, cache: new Map() } });
    assert.equal(missed.suggestions.length, 0);
    assert.ok(hosts.length <= 2);
    assert.equal(hosts.filter((host) => host === "nominatim.openstreetmap.org").length <= 1, true);
  } finally {
    globalThis.fetch = original;
    resetAddressSuggestState();
  }
});

test("Enter on a full typed address is signed by the server and unsigned search is rejected", { concurrency: false }, async () => {
  resetAddressSuggestState();
  process.env.ADDRESS_SELECTION_SECRET = "test-selection-secret";
  assert.equal(addressSuggestReady("2971 Wa"), false);
  assert.equal(addressSuggestReady("2971 War"), true);
  assert.equal(isCompleteTypedAddress("2971 Warfield Dr"), false);
  assert.equal(isCompleteTypedAddress("2971 Warfield Dr Bartow"), true);
  assert.equal(isCompleteTypedAddress("2971 Warfield Drive 33830"), true);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: "2971 Warfield Dr", selected: null }), false);
  assert.equal(isAddressSearchEnabled({ mode: "address", text: "2971 Warfield Dr", city: "Bartow", selected: null }), true);

  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ results: [], total: 0, page: 1, per_page: 100 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;
  try {
    const res = await suggestGET(new NextRequest("http://localhost/api/address-suggest?q=2971%20Warfield%20Dr%20Bartow&commit=1"));
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.suggestions.length, 1);
    const suggestion = body.suggestions[0];
    assert.equal(suggestion.street, "2971 Warfield Dr");
    assert.equal(suggestion.city, "Bartow");
    assert.equal(suggestion.zip, "33830");
    assert.equal(typeof suggestion.token, "string");

    const unsigned = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(suggestion.street)}&city=Bartow&zip=33830`));
    assert.equal(unsigned.status, 422);
    const forged = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(suggestion.street)}&sel=${encodeURIComponent(`${suggestion.token}x`)}`));
    assert.equal(forged.status, 422);
    process.env.PERMITSTACK_API_KEY = "test-key";
    const signed = await searchGET(new NextRequest(`http://localhost/api/search?mode=address&q=${encodeURIComponent(suggestion.street)}&city=Bartow&state=FL&zip=33830&sel=${encodeURIComponent(suggestion.token)}`));
    assert.notEqual(signed.status, 422);
    assert.notEqual(signed.status, 503);
  } finally {
    globalThis.fetch = original;
    resetAddressSuggestState();
  }
});
