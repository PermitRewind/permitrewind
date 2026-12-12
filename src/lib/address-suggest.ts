import { addressSuggestReady, isCompleteTypedAddress, leadingDirectionalQuery, parseAddressQuery, queryWithoutIncompleteStreetType, splitStreetUnit, streetLineWithoutLocality } from "./address";
import { searchLocalAddresses } from "./address-index";
import { canonNumber, collapsedStreetName, matchStreetName, preserveTypedDirectional, suffixKey, type LocalHit } from "./address-index-match";
import { ADDRESS_SUGGEST_LIMIT, STREET_TYPE_FALLBACK_CAP, STREET_TYPE_FALLBACKS, addressQueryVariants, citiesNear, compassFull, expandAddress, foldAddressCase, intendedCity, isSubstantialStreetToken, sameAddressCase, streetNameForms, streetTokenRank } from "./address-normalize";
import { requireAddressSelectionSecret, signAddressSelection } from "./address-selection";
import { censusAddressLine, geocodeCensusAddress, type CensusMatch } from "./census-geocode";
import { isPolkCity } from "./jurisdictions";
import { resetZipLocalityCache } from "./zip-locality";

/**
 * Florida address suggestions for the search box.
 *
 * Polk County property and permit addresses answer first, from a compact index,
 * in milliseconds. The U.S. Census geocoder fills a missing ZIP or confirms a
 * full address the index does not have. OpenStreetMap Nominatim is a single
 * last resort, with a User-Agent and a short queue so two lookups cannot burst.
 * Nothing here calls PermitStack.
 */

export const ADDRESS_SUGGEST_ATTRIBUTION = "© OpenStreetMap contributors";
export const LOCAL_ADDRESS_ATTRIBUTION = "Polk County address records";
export const CENSUS_ADDRESS_ATTRIBUTION = "U.S. Census Bureau";

export interface AddressSuggestion {
  /** Line placed in the search box, e.g. "6568 Sweetbriar Ln, Lakeland, FL 33813". */
  label: string;
  street: string;
  city: string | null;
  state: "FL";
  zip: string | null;
  unitType: string | null;
  unitNumber: string | null;
  county: string | null;
  /** Geocoder latitude, when that response had a point. */
  lat?: number;
  /** Geocoder longitude, when that response had a point. */
  lng?: number;
  /** Opaque proof that this row was chosen from a server suggestion. */
  token: string;
}

export type AddressSuggestStatus = "ok" | "empty" | "throttled" | "unavailable";

export interface AddressSuggestResponse {
  query: string;
  suggestions: AddressSuggestion[];
  attribution: string;
  status: AddressSuggestStatus;
}

interface SuggestState {
  lastAt: number;
  cache: Map<string, AddressSuggestResponse>;
}

const shared: SuggestState = { lastAt: 0, cache: new Map() };
const flights = new WeakMap<SuggestState, Map<string, Promise<AddressSuggestResponse>>>();
const CACHE_LIMIT = 200;
const CENSUS_TIMEOUT_MS = 2500;
const NOMINATIM_TIMEOUT_MS = 2500;

/** Whole state, not a county. left, top, right, bottom. */
export const FLORIDA_VIEWBOX = "-87.7,31.1,-79.8,24.4";

export function resetAddressSuggestState(): void {
  shared.lastAt = 0;
  shared.cache.clear();
  flights.delete(shared);
  resetZipLocalityCache();
}

interface NominatimAddress {
  house_number?: string;
  road?: string;
  city?: string;
  town?: string;
  village?: string;
  hamlet?: string;
  municipality?: string;
  county?: string;
  unit?: string;
  state?: string;
  postcode?: string;
  country_code?: string;
}

interface NominatimHit {
  lat?: string | number;
  lon?: string | number;
  address?: NominatimAddress;
}

function coordinatesFromHit(hit: NominatimHit): { lat: number; lng: number } | undefined {
  const lat = typeof hit.lat === "number" ? hit.lat : Number(hit.lat);
  const lng = typeof hit.lon === "number" ? hit.lon : Number(hit.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return undefined;
  return { lat, lng };
}

function empty(query: string, status: AddressSuggestStatus, attribution = LOCAL_ADDRESS_ATTRIBUTION): AddressSuggestResponse {
  return { query, suggestions: [], attribution, status };
}

function isFlorida(address: NominatimAddress | undefined): boolean {
  if (!address) return false;
  const state = (address.state ?? "").toLowerCase();
  return state === "florida" || state === "fl";
}

export function suggestionFromNominatim(hit: NominatimHit, typedQuery = ""): AddressSuggestion | null {
  const address = hit.address;
  if (!isFlorida(address) || !address?.road) return null;
  const typed = parseAddressQuery(typedQuery);
  const house = (address.house_number ?? "").trim() || typed.number || "";
  const combined = [house, address.road, address.unit].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  const split = splitStreetUnit(combined);
  const street = preserveTypedDirectional(split.street, typedQuery);
  if (!street) return null;
  const nominatimCity = address.city || address.town || address.village || address.hamlet || address.municipality || null;
  const typedCity = intendedCity(typedQuery);
  // A city the visitor typed wins when Nominatim names a different place (Highland City vs Lakeland, Winter Haven vs Bartow).
  const city = typedCity && nominatimCity && !sameAddressCase(typedCity, nominatimCity)
    ? typedCity
    : nominatimCity || typedCity;
  const zip = address.postcode?.match(/\d{5}/)?.[0] ?? null;
  const county = address.county?.replace(/\s+county$/i, "") || null;
  const stateZip = ["FL", zip].filter(Boolean).join(" ");
  const label = [street, city, stateZip].filter(Boolean).join(", ");
  const parsed = parseAddressQuery(street);
  if (!parsed.number || !parsed.streetName) return null;
  const coords = coordinatesFromHit(hit);
  const token = signAddressSelection({
    label, street, city, state: "FL", zip, county,
    unitType: split.unitType, unitNumber: split.unitNumber,
    ...coords,
  });
  return { label, street, city, state: "FL", zip, county, unitType: split.unitType, unitNumber: split.unitNumber, ...coords, token };
}

/**
 * Nominatim misses a full "street + city" query when the house has no city tag.
 * The typed city is applied later. One lookup sends only the first plan entry.
 */
export function nominatimQueryPlan(raw: string): string[] {
  const query = raw.trim().slice(0, 120);
  const full = /\b(fl|florida)\b/i.test(query) ? query : `${query}, Florida`;
  const parsed = parseAddressQuery(query);
  const street = streetLineWithoutLocality(query);
  const plan = [full];
  if (parsed.city && street && !sameAddressCase(street, query)) {
    const streetQuery = /\b(fl|florida)\b/i.test(street) ? street : `${street}, Florida`;
    if (!sameAddressCase(streetQuery, full)) plan.push(streetQuery);
  }
  return plan;
}

/** Street types a short name still expands through. Only the first plan entry is sent upstream. */
function streetTypeFallbackVariants(raw: string): string[] {
  const parsed = parseAddressQuery(raw);
  if (!parsed.number || !parsed.streetName || parsed.suffix) return [];
  if (!parsed.streetName.split(/\s+/).some((token) => isSubstantialStreetToken(token))) return [];
  const names = streetNameForms(expandAddress(parsed.streetName)).slice(0, 2);
  if (!names.length) return [];
  const pre = parsed.preDirectional ? compassFull(parsed.preDirectional)?.toLowerCase() ?? parsed.preDirectional.toLowerCase() : null;
  const post = parsed.postDirectional ? compassFull(parsed.postDirectional)?.toLowerCase() ?? parsed.postDirectional.toLowerCase() : null;
  const line = (name: string, suffix: string) => [parsed.number, pre, name, suffix, post].filter(Boolean).join(" ");
  const lines: string[] = [];
  const seen = new Set<string>();
  const push = (name: string, suffix: string) => {
    const text = line(name, suffix);
    const key = foldAddressCase(text);
    if (!text || seen.has(key)) return;
    seen.add(key);
    lines.push(text);
  };
  const [primary, alternate] = names;
  for (const type of STREET_TYPE_FALLBACKS) push(primary, type.full);
  if (!alternate) {
    for (const type of STREET_TYPE_FALLBACKS) push(primary, type.abbrev);
  } else {
    for (const type of STREET_TYPE_FALLBACKS.slice(0, 4)) push(primary, type.abbrev);
    for (const type of STREET_TYPE_FALLBACKS.slice(0, 4)) push(alternate, type.full);
  }
  return lines.slice(0, STREET_TYPE_FALLBACK_CAP);
}

/**
 * Expanded form first, then the abbreviated form, then near-matches.
 * A house number and street name with no finished street type also lists
 * common types. Callers that leave the machine send only the first entry.
 */
export function suggestionQueryPlan(raw: string): string[] {
  const query = leadingDirectionalQuery(queryWithoutIncompleteStreetType(raw));
  const seen = new Set<string>();
  const plan: string[] = [];
  const add = (variant: string) => {
    let added = 0;
    for (const q of nominatimQueryPlan(variant)) {
      const key = foldAddressCase(q).replace(/\s+/g, " ");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      plan.push(q);
      added += 1;
    }
    return added;
  };
  for (const variant of addressQueryVariants(query)) add(variant);
  let extra = 0;
  for (const variant of streetTypeFallbackVariants(query)) {
    if (extra >= STREET_TYPE_FALLBACK_CAP) break;
    extra += add(variant);
  }
  return plan;
}

export function isPolkSuggestion(suggestion: { city?: string | null; county?: string | null }): boolean {
  if (suggestion.county && isPolkCity(suggestion.county)) return true;
  if (suggestion.city && isPolkCity(suggestion.city)) return true;
  return false;
}

/**
 * Typed city first, then Polk County and its cities, then the rest of Florida.
 * Order inside a group stays as the geocoder returned it.
 */
export function rankAddressSuggestions<T extends { city: string | null; county: string | null; street?: string }>(
  suggestions: T[],
  typedQuery: string,
): T[] {
  const typedCity = intendedCity(typedQuery);
  const score = (suggestion: T) => {
    if (typedCity && suggestion.city && citiesNear(typedCity, suggestion.city)) return 0;
    if (isPolkSuggestion(suggestion)) return 1;
    return 2;
  };
  const streetScore = (suggestion: T) => suggestion.street ? streetTokenRank(typedQuery, suggestion.street) : 0;
  return suggestions
    .map((suggestion, index) => ({ suggestion, index, score: score(suggestion), street: streetScore(suggestion) }))
    .sort((a, b) => a.score - b.score || a.street - b.street || a.index - b.index)
    .map((row) => row.suggestion);
}

function remember(cache: Map<string, AddressSuggestResponse>, key: string, value: AddressSuggestResponse) {
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, value);
}

function signSuggestion(input: {
  street: string;
  city: string | null;
  zip: string | null;
  county: string | null;
  lat?: number;
  lng?: number;
}): AddressSuggestion {
  const stateZip = ["FL", input.zip].filter(Boolean).join(" ");
  const label = [input.street, input.city, stateZip].filter(Boolean).join(", ");
  const coords = input.lat != null && input.lng != null ? { lat: input.lat, lng: input.lng } : {};
  const token = signAddressSelection({
    label,
    street: input.street,
    city: input.city,
    state: "FL",
    zip: input.zip,
    county: input.county,
    unitType: null,
    unitNumber: null,
    ...coords,
  });
  return {
    label,
    street: input.street,
    city: input.city,
    state: "FL",
    zip: input.zip,
    county: input.county,
    unitType: null,
    unitNumber: null,
    ...coords,
    token,
  };
}

function censusAgrees(match: CensusMatch, query: string): boolean {
  const parsed = parseAddressQuery(queryWithoutIncompleteStreetType(query));
  if (!parsed.number || !parsed.streetName) return false;
  if (match.number !== canonNumber(parsed.number)) return false;
  const typedName = collapsedStreetName(parsed.streetName);
  const kind = matchStreetName(match.name, typedName);
  if (!kind || (kind === "prefix" && typedName.length < 4)) return false;
  const wantSuffix = suffixKey(parsed.suffix);
  if (wantSuffix && match.suffix && wantSuffix !== match.suffix) return false;
  const wantDir = (parsed.preDirectional || parsed.postDirectional || "").toUpperCase();
  if (wantDir && match.dir && wantDir !== match.dir) return false;
  if (parsed.zip && match.zip && parsed.zip !== match.zip) return false;
  if (parsed.city && match.city && !citiesNear(parsed.city, match.city)) return false;
  return true;
}

function sameCensusStreet(row: LocalHit, match: CensusMatch): boolean {
  return row.name === match.name || matchStreetName(row.name, match.name) === "stem" || matchStreetName(match.name, row.name) === "stem";
}

function commitRows(rows: LocalHit[], query: string): LocalHit[] {
  const parsed = parseAddressQuery(query);
  let chosen = rows.filter((row) => row.nameMatch !== "prefix");
  const wantSuffix = suffixKey(parsed.suffix);
  if (wantSuffix) {
    const suffixed = chosen.filter((row) => !row.suffix || row.suffix === wantSuffix);
    if (suffixed.length) chosen = suffixed;
  }
  const wantDir = (parsed.preDirectional || parsed.postDirectional || "").toUpperCase();
  if (wantDir && chosen.some((row) => row.dir === wantDir)) {
    chosen = chosen.filter((row) => row.dir === wantDir);
  }
  if (parsed.city) {
    const inCity = chosen.filter((row) => row.city && citiesNear(parsed.city as string, row.city));
    if (inCity.length) chosen = inCity;
    else if (chosen.some((row) => row.city)) chosen = chosen.filter((row) => !row.city);
  }
  if (parsed.zip) chosen = chosen.filter((row) => !row.zip || row.zip === parsed.zip);
  return chosen.slice(0, 1);
}

function fromCensus(match: CensusMatch): AddressSuggestion {
  const county = match.city && isPolkCity(match.city) ? "Polk" : null;
  return signSuggestion({
    street: match.street,
    city: match.city,
    zip: match.zip,
    county,
    lat: match.lat,
    lng: match.lng,
  });
}

function fromLocal(row: LocalHit, census: CensusMatch | null): AddressSuggestion {
  const enrich = census && sameCensusStreet(row, census) ? census : null;
  const street = enrich && ((!row.suffix && enrich.suffix) || (!row.dir && enrich.dir)) ? enrich.street : row.street;
  return signSuggestion({
    street,
    city: row.city ?? enrich?.city ?? null,
    zip: row.zip ?? enrich?.zip ?? null,
    county: "Polk",
    lat: enrich?.lat,
    lng: enrich?.lng,
  });
}

function nominatimAgrees(suggestion: AddressSuggestion, query: string, commit: boolean): boolean {
  const parsed = parseAddressQuery(queryWithoutIncompleteStreetType(query));
  const street = parseAddressQuery(suggestion.street);
  if (!parsed.number || !parsed.streetName || !street.number || !street.streetName) return false;
  if (canonNumber(street.number) !== canonNumber(parsed.number)) return false;
  const typedName = collapsedStreetName(parsed.streetName);
  const kind = matchStreetName(collapsedStreetName(street.streetName), typedName);
  if (!kind || (kind === "prefix" && (commit || typedName.length < 4))) return false;
  const wantSuffix = suffixKey(parsed.suffix);
  const gotSuffix = suffixKey(street.suffix);
  if (wantSuffix && gotSuffix && wantSuffix !== gotSuffix) return false;
  const wantDir = (parsed.preDirectional || parsed.postDirectional || "").toUpperCase();
  const gotDir = (street.preDirectional || street.postDirectional || "").toUpperCase();
  if (wantDir && gotDir && wantDir !== gotDir) return false;
  if (parsed.city && suggestion.city && !citiesNear(parsed.city, suggestion.city)) return false;
  if (parsed.zip && suggestion.zip && parsed.zip !== suggestion.zip) return false;
  return true;
}

function cacheKey(query: string, commit: boolean): string {
  const normalized = expandAddress(queryWithoutIncompleteStreetType(query)).replace(/\s+/g, " ").toLowerCase();
  return commit ? `commit\0${normalized}` : normalized;
}

function censusWorthy(query: string, commit: boolean): boolean {
  if (commit) return isCompleteTypedAddress(query);
  const parsed = parseAddressQuery(queryWithoutIncompleteStreetType(query));
  const name = collapsedStreetName(parsed.streetName ?? "");
  return name.length >= 4 || !!parsed.suffix || !!parsed.city || !!parsed.zip;
}

function nominatimWorthy(query: string): boolean {
  const parsed = parseAddressQuery(queryWithoutIncompleteStreetType(query));
  const name = (parsed.streetName ?? "").replace(/[^A-Za-z0-9]/g, "");
  return name.length >= 5 || !!parsed.suffix || !!parsed.city || !!parsed.zip;
}

let nominatimChain: Promise<void> = Promise.resolve();

function paceNominatim<T>(task: () => Promise<T>, minInterval: number, state: SuggestState): Promise<T> {
  const run = nominatimChain.then(async () => {
    const wait = Math.max(0, minInterval - (Date.now() - state.lastAt));
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    state.lastAt = Date.now();
    return task();
  });
  nominatimChain = run.then(() => undefined, () => undefined);
  return run;
}

async function fetchNominatim(q: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<NominatimHit[] | null> {
  const timeout = AbortSignal.timeout(NOMINATIM_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("countrycodes", "us");
  url.searchParams.set("layer", "address");
  url.searchParams.set("limit", String(ADDRESS_SUGGEST_LIMIT));
  url.searchParams.set("dedupe", "1");
  url.searchParams.set("viewbox", FLORIDA_VIEWBOX);
  url.searchParams.set("bounded", "1");
  url.searchParams.set("q", q);
  const res = await fetchImpl(url, {
    signal: combined,
    headers: {
      Accept: "application/json",
      "User-Agent": "PermitRewind/1.0 (+https://permitrewind.com)",
    },
  });
  if (!res.ok) return null;
  const body = await res.json();
  return Array.isArray(body) ? body as NominatimHit[] : null;
}

function attributionFor(usedLocal: boolean, usedCensus: boolean, usedNominatim: boolean): string {
  if (usedNominatim && !usedLocal && !usedCensus) return ADDRESS_SUGGEST_ATTRIBUTION;
  const parts: string[] = [];
  if (usedLocal) parts.push(LOCAL_ADDRESS_ATTRIBUTION);
  if (usedCensus) parts.push(CENSUS_ADDRESS_ATTRIBUTION);
  if (usedNominatim) parts.push(ADDRESS_SUGGEST_ATTRIBUTION);
  return parts.join("; ") || LOCAL_ADDRESS_ATTRIBUTION;
}

async function runSuggest(
  query: string,
  commit: boolean,
  state: SuggestState,
  opts: {
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    minIntervalMs?: number;
  },
): Promise<AddressSuggestResponse> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const minInterval = opts.minIntervalMs ?? 1100;
  const key = cacheKey(query, commit);
  let outbound = 0;
  let upstreamFailed = false;

  const found = searchLocalAddresses(query, ADDRESS_SUGGEST_LIMIT);
  const local = commit ? commitRows(found, query) : found;
  const parsed = parseAddressQuery(query);
  const solid = local.some((row) => row.zip && (!parsed.city || (row.city && citiesNear(parsed.city, row.city))));
  let census: CensusMatch | null = null;
  let censusFailed = false;
  if (!solid && censusWorthy(query, commit) && outbound < 2) {
    outbound += 1;
    const outcome = await geocodeCensusAddress(censusAddressLine(query), fetchImpl, opts.signal, CENSUS_TIMEOUT_MS);
    if (!outcome.ok) censusFailed = true;
    else if (outcome.match && censusAgrees(outcome.match, query)) census = outcome.match;
    if (censusFailed) upstreamFailed = true;
  }

  let suggestions: AddressSuggestion[] = [];
  let usedLocal = false;
  let usedCensus = false;
  if (local.length) {
    usedLocal = true;
    suggestions = local.slice(0, commit ? 1 : ADDRESS_SUGGEST_LIMIT).map((row) => fromLocal(row, census));
    usedCensus = !!census && local.some((row) => sameCensusStreet(row, census) && (!row.zip || !row.city || !row.suffix || !row.dir));
  } else if (census) {
    usedCensus = true;
    suggestions = [fromCensus(census)];
  }

  let usedNominatim = false;
  if (!suggestions.length && nominatimWorthy(query) && outbound < 2) {
    const plan = suggestionQueryPlan(query);
    const q = plan[0];
    if (q) {
      outbound += 1;
      try {
        const hits = await paceNominatim(() => fetchNominatim(q, fetchImpl, opts.signal), minInterval, state);
        if (!hits) {
          upstreamFailed = true;
        } else {
          const parsedHits = hits
            .map((hit) => suggestionFromNominatim(hit, query))
            .filter((hit): hit is AddressSuggestion => !!hit);
          const ranked = rankAddressSuggestions(parsedHits, query).filter((hit) => nominatimAgrees(hit, query, commit));
          suggestions = ranked.slice(0, commit ? 1 : ADDRESS_SUGGEST_LIMIT);
          usedNominatim = suggestions.length > 0;
        }
      } catch {
        upstreamFailed = true;
      }
    }
  }

  if (!suggestions.length) {
    return empty(query, upstreamFailed ? "unavailable" : "empty", attributionFor(false, false, false));
  }
  const missingZip = suggestions.some((row) => !row.zip);
  const result: AddressSuggestResponse = {
    query,
    suggestions,
    attribution: attributionFor(usedLocal, usedCensus, usedNominatim),
    status: "ok",
  };
  if (!(censusFailed && missingZip)) remember(state.cache, key, result);
  return result;
}

export async function suggestFloridaAddresses(
  raw: string,
  opts?: {
    fetchImpl?: typeof fetch;
    state?: SuggestState;
    signal?: AbortSignal;
    minIntervalMs?: number;
    /** Verify a finished typed address and return at most one signed row. */
    commit?: boolean;
  },
): Promise<AddressSuggestResponse> {
  const query = raw.trim().slice(0, 120);
  const commit = opts?.commit === true;
  const state = opts?.state ?? shared;
  if (!addressSuggestReady(query) || (commit && !isCompleteTypedAddress(query))) return empty(query, "empty");
  requireAddressSelectionSecret();
  const key = cacheKey(query, commit);
  const cached = state.cache.get(key);
  if (cached) return { ...cached, query };

  let inflight = flights.get(state);
  if (!inflight) {
    inflight = new Map();
    flights.set(state, inflight);
  }
  const pending = inflight.get(key);
  if (pending) return pending.then((result) => ({ ...result, query }));

  const promise = runSuggest(query, commit, state, opts ?? {}).finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}
