import { parseAddressQuery } from "./address";
import { canonNumber, collapsedStreetName, fullStreet, preserveTypedDirectional, streetDisplay, suffixKey } from "./address-index-match";
import { canonicalAddressCase, compassAbbrev, correctFuzzyCity } from "./address-normalize";

/**
 * U.S. Census Bureau one-line address geocoder. No API key.
 * https://geocoding.geo.census.gov/geocoder/locations/onelineaddress
 */

const CENSUS_ENDPOINT = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress";

export interface CensusMatch {
  street: string;
  number: string;
  name: string;
  suffix: string;
  dir: string;
  city: string | null;
  zip: string | null;
  lat?: number;
  lng?: number;
}

export type CensusOutcome =
  | { ok: true; match: CensusMatch | null }
  | { ok: false };

interface CensusComponents {
  fromAddress?: string;
  toAddress?: string;
  preDirection?: string;
  preType?: string;
  streetName?: string;
  suffixType?: string;
  suffixDirection?: string;
  city?: string;
  state?: string;
  zip?: string;
}

interface CensusMatchBody {
  matchedAddress?: string;
  coordinates?: { x?: number; y?: number };
  addressComponents?: CensusComponents;
}

function numberInRange(typed: string, from: string | undefined, to: string | undefined): boolean {
  if (!from || !to) return true;
  const n = parseInt(typed, 10);
  const a = parseInt(from, 10);
  const b = parseInt(to, 10);
  if (!Number.isFinite(n) || !Number.isFinite(a) || !Number.isFinite(b)) return true;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  if (n < lo || n > hi) return false;
  if (a % 2 === b % 2 && n % 2 !== a % 2) return false;
  return true;
}

export function censusMatchFromBody(body: unknown, typedLine: string): CensusMatch | null {
  if (!body || typeof body !== "object") return null;
  const matches = (body as { result?: { addressMatches?: unknown } }).result?.addressMatches;
  if (!Array.isArray(matches) || !matches.length) return null;
  const typed = parseAddressQuery(typedLine);
  if (!typed.number) return null;
  const typedNumber = canonNumber(typed.number);
  for (const item of matches) {
    if (!item || typeof item !== "object") continue;
    const row = item as CensusMatchBody;
    const parts = row.addressComponents;
    if (!parts?.streetName) continue;
    const state = (parts.state ?? "").trim().toUpperCase();
    if (state !== "FL") continue;
    if (!numberInRange(typedNumber, parts.fromAddress, parts.toAddress)) continue;
    const pre = compassAbbrev(parts.preDirection ?? "") ?? "";
    const post = compassAbbrev(parts.suffixDirection ?? "") ?? "";
    const parsed = parseAddressQuery(
      [typedNumber, pre, parts.streetName, parts.suffixType, post].filter(Boolean).join(" "),
    );
    if (!parsed.streetName) continue;
    const name = collapsedStreetName(parsed.streetName);
    if (!name) continue;
    const city = parts.city?.trim() ? canonicalAddressCase(parts.city) : null;
    const zip = parts.zip?.match(/\d{5}/)?.[0] ?? null;
    const lat = typeof row.coordinates?.y === "number" ? row.coordinates.y : undefined;
    const lng = typeof row.coordinates?.x === "number" ? row.coordinates.x : undefined;
    const coords = lat != null && lng != null && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
      ? { lat, lng }
      : {};
    const street = preserveTypedDirectional(fullStreet(typedNumber, streetDisplay({
      ...parsed,
      number: typedNumber,
      preDirectional: pre || parsed.preDirectional,
      postDirectional: post || parsed.postDirectional,
      suffix: parts.suffixType || parsed.suffix,
    })), typedLine);
    const shown = parseAddressQuery(street);
    return {
      street,
      number: typedNumber,
      name: collapsedStreetName(shown.streetName || parsed.streetName) || name,
      suffix: suffixKey(shown.suffix || parts.suffixType || parsed.suffix),
      dir: (shown.preDirectional || shown.postDirectional || "").toUpperCase(),
      city,
      zip,
      ...coords,
    };
  }
  return null;
}

export function censusAddressLine(raw: string): string {
  const parsed = parseAddressQuery(correctFuzzyCity(raw) ?? raw);
  const leading = parsed.preDirectional || parsed.postDirectional;
  const trailing = parsed.preDirectional ? parsed.postDirectional : null;
  const street = [parsed.number, leading, parsed.streetName, parsed.suffix ? parsed.suffix : null, trailing]
    .filter(Boolean)
    .join(" ");
  return [street, parsed.city, "FL", parsed.zip].filter(Boolean).join(", ");
}

/** One Census lookup. A timeout or network error is `ok: false` so the caller can keep a local row. */
export async function geocodeCensusAddress(
  line: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  timeoutMs = 2500,
): Promise<CensusOutcome> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const url = new URL(CENSUS_ENDPOINT);
    url.searchParams.set("address", line);
    url.searchParams.set("benchmark", "Public_AR_Current");
    url.searchParams.set("format", "json");
    const res = await fetchImpl(url, {
      signal: combined,
      headers: {
        Accept: "application/json",
        "User-Agent": "PermitRewind/1.0 (+https://permitrewind.com)",
      },
    });
    if (!res.ok) return { ok: false };
    return { ok: true, match: censusMatchFromBody(await res.json(), line) };
  } catch {
    return { ok: false };
  }
}
