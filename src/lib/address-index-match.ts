import { parseAddressQuery, queryWithoutIncompleteStreetType, suffixEquivalents, type ParsedAddress } from "./address";
import { canonicalAddressCase, citiesNear, correctFuzzyCity, intendedCity, stemTrailingS, streetNameForms } from "./address-normalize";

/**
 * Shared address identity for the Polk typeahead index.
 * Direction and street-suffix spellings use the same tables as search.
 */

export interface AddressIndexData {
  v: 1;
  /** Collapsed street name, lowercase, spaces removed ("sweetbriar", "whitedove", "34th"). */
  n: string[];
  /** Canonical suffix key ("ln", "dr", "cir") or "". */
  s: string[];
  /** Compass abbrev ("N", "SE") or "". */
  d: string[];
  /** Display street without the house number ("Sweetbriar Ln", "NW 34th St"). */
  t: string[];
  cities: string[];
  zips: string[];
  /** First two characters of the collapsed name → [house number, street id, city id + 1, zip id + 1]. */
  b: Record<string, [string, number, number, number][]>;
}

export interface IndexRow {
  number: string;
  name: string;
  suffix: string;
  dir: string;
  display: string;
  city: string | null;
  zip: string | null;
}

export type NameMatch = "exact" | "stem" | "prefix";

export interface LocalHit {
  number: string;
  name: string;
  suffix: string;
  dir: string;
  street: string;
  city: string | null;
  zip: string | null;
  nameMatch: NameMatch;
}

export function canonNumber(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^0*(\d+)([A-Za-z]?)$/);
  if (!match) return trimmed.toUpperCase();
  return `${match[1]}${match[2].toUpperCase()}`;
}

export function collapsedStreetName(streetName: string): string {
  const forms = streetNameForms(streetName);
  let collapsed = "";
  for (const form of forms) {
    const flat = form.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!flat) continue;
    if (!collapsed || !form.includes(" ")) collapsed = flat;
  }
  if (!collapsed) collapsed = streetName.toLowerCase().replace(/[^a-z0-9]/g, "");
  return collapsed;
}

export function suffixKey(suffix: string | null | undefined): string {
  if (!suffix) return "";
  const group = suffixEquivalents(suffix);
  return (group[0] ?? suffix).toLowerCase().replace(/[^a-z]/g, "");
}

function prettySuffix(suffix: string | null): string {
  const key = suffixKey(suffix);
  if (!key) return "";
  if (key === "cr") return "CR";
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function streetDisplay(parsed: ParsedAddress): string {
  const name = (parsed.streetName ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => canonicalAddressCase(word))
    .join(" ");
  return [parsed.preDirectional, name, prettySuffix(parsed.suffix), parsed.postDirectional].filter(Boolean).join(" ");
}

export function fullStreet(number: string, display: string): string {
  return [number, display].filter(Boolean).join(" ");
}

/**
 * A geocoder line that left the compass point off still shows the one the
 * visitor typed. "1021 Reynolds St" typed as "1021 W Reynolds St" is
 * "1021 W Reynolds St". West, W., and a trailing "St W" are the same point.
 * A compass point already on the line stays where the geocoder put it.
 */
export function preserveTypedDirectional(street: string, typedRaw: string): string {
  const typed = parseAddressQuery(typedRaw);
  const want = typed.preDirectional || typed.postDirectional;
  if (!want) return street;
  const got = parseAddressQuery(street);
  if (!got.number || !got.streetName) return street;
  if (got.preDirectional || got.postDirectional) return street;
  return fullStreet(got.number, streetDisplay({ ...got, preDirectional: want, postDirectional: null }));
}

export function bucketKey(name: string): string {
  return name.slice(0, 2).padEnd(2, "_");
}

export function rowFromLine(line: string, city: string | null, zip: string | null): IndexRow | null {
  const parsed = parseAddressQuery(line);
  if (!parsed.number || !parsed.streetName) return null;
  const number = canonNumber(parsed.number);
  if (!number || number === "0") return null;
  const name = collapsedStreetName(parsed.streetName);
  if (name.length < 2 || name.length > 40) return null;
  const display = streetDisplay(parsed);
  if (!display || display.length > 80) return null;
  const cityName = canonicalCity(city) ?? (parsed.city ? canonicalAddressCase(parsed.city) : null);
  const zip5 = (zip ?? parsed.zip ?? "").match(/\d{5}/)?.[0] ?? null;
  return {
    number,
    name,
    suffix: suffixKey(parsed.suffix),
    dir: (parsed.preDirectional || parsed.postDirectional || "").toUpperCase(),
    display,
    city: cityName,
    zip: zip5,
  };
}

function canonicalCity(city: string | null | undefined): string | null {
  if (!city) return null;
  const trimmed = city.trim();
  if (!trimmed || trimmed.toUpperCase() === "CITY") return null;
  return canonicalAddressCase(trimmed);
}

export function compareHouseNumbers(a: string, b: string): number {
  const na = parseInt(a, 10);
  const nb = parseInt(b, 10);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function matchStreetName(stored: string, typed: string): NameMatch | null {
  if (!typed || typed.length < 2 || !stored) return null;
  if (stored === typed) return "exact";
  const storedStem = stemTrailingS(stored);
  const typedStem = stemTrailingS(typed);
  if (storedStem === typedStem && typedStem.length >= 3) return "stem";
  if (stored.startsWith(typed)) return "prefix";
  if (typedStem.length >= 3 && storedStem.startsWith(typedStem)) return "prefix";
  return null;
}

function rankHit(hit: LocalHit, wantSuffix: string, wantDir: string, wantCity: string | null, wantZip: string | null): number {
  let score = hit.nameMatch === "exact" ? 0 : hit.nameMatch === "stem" ? 10 : 20;
  if (wantSuffix && hit.suffix === wantSuffix) score += 0;
  else if (!wantSuffix) score += 1;
  else if (!hit.suffix) score += 4;
  else score += 40;
  if (wantDir && hit.dir === wantDir) score += 0;
  else if (!wantDir) score += 1;
  else if (!hit.dir) score += 4;
  else score += 40;
  if (wantCity && hit.city && citiesNear(wantCity, hit.city)) score += 0;
  else if (wantCity && !hit.city) score += 8;
  else if (wantCity) score += 24;
  if (wantZip && hit.zip === wantZip) score += 0;
  else if (!hit.zip) score += 2;
  return score;
}

/**
 * Typeahead over an in-memory index. House number is exact. The street name
 * may be a prefix, and a trailing s (King / Kings) still matches.
 * N/S/E/W and NE/NW/SE/SW match their spelled forms, with or without periods,
 * before the name or after the street type. A typed compass point has to be
 * that point. An omitted one still matches every placement. St/Street and the
 * other street-type families match the same way.
 */
export function matchAddressIndex(index: AddressIndexData, query: string, limit: number): LocalHit[] {
  // "Lakland" is Lakeland before the street is parsed, so the city is not part of the name.
  const cleaned = queryWithoutIncompleteStreetType(correctFuzzyCity(query) ?? query);
  const parsed = parseAddressQuery(cleaned);
  if (!parsed.number || !parsed.streetName) return [];
  const number = canonNumber(parsed.number);
  const typedName = collapsedStreetName(parsed.streetName);
  if (!number || typedName.length < 2) return [];
  const bucket = index.b[bucketKey(typedName)];
  if (!bucket?.length) return [];
  const wantSuffix = suffixKey(parsed.suffix);
  const wantDir = (parsed.preDirectional || parsed.postDirectional || "").toUpperCase();
  const wantCity = intendedCity(query);
  const wantZip = parsed.zip;

  let lo = 0;
  let hi = bucket.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareHouseNumbers(bucket[mid][0], number) < 0) lo = mid + 1;
    else hi = mid;
  }

  const hits: LocalHit[] = [];
  for (let i = lo; i < bucket.length && bucket[i][0] === number; i++) {
    const [, streetId, cityId, zipId] = bucket[i];
    const name = index.n[streetId] ?? "";
    const kind = matchStreetName(name, typedName);
    if (!kind) continue;
    const suffix = index.s[streetId] ?? "";
    const dir = index.d[streetId] ?? "";
    if (wantSuffix && suffix && suffix !== wantSuffix) continue;
    // A typed compass point has to be that point. An omitted one still matches every placement.
    if (wantDir && dir !== wantDir) continue;
    const display = index.t[streetId] ?? "";
    if (!display) continue;
    hits.push({
      number,
      name,
      suffix,
      dir,
      street: fullStreet(number, display),
      city: cityId > 0 ? index.cities[cityId - 1] ?? null : null,
      zip: zipId > 0 ? index.zips[zipId - 1] ?? null : null,
      nameMatch: kind,
    });
  }

  const ranked = hits;
  ranked.sort((a, b) => rankHit(a, wantSuffix, wantDir, wantCity, wantZip) - rankHit(b, wantSuffix, wantDir, wantCity, wantZip));
  const seen = new Set<string>();
  const unique: LocalHit[] = [];
  for (const hit of ranked) {
    const key = `${hit.street}|${hit.city ?? ""}|${hit.zip ?? ""}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hit);
    if (unique.length >= limit) break;
  }
  return unique;
}
