import "server-only";
import { readFileSync } from "fs";
import path from "path";
import { gunzipSync } from "zlib";
import { matchAddressIndex, type AddressIndexData, type LocalHit } from "./address-index-match";

/** Compact Polk street index built by scripts/build-address-index.ts. Read from disk, not bundled as JS. */
export const ADDRESS_INDEX_FILE = path.join(process.cwd(), "data", "address-index.json.gz");

let cached: AddressIndexData | null | undefined;
let loggedMissing = false;

export function resetAddressIndexCache(): void {
  cached = undefined;
  loggedMissing = false;
}

function loadIndex(): AddressIndexData | null {
  if (cached !== undefined) return cached;
  try {
    const parsed = JSON.parse(gunzipSync(readFileSync(ADDRESS_INDEX_FILE)).toString("utf8")) as AddressIndexData;
    if (parsed?.v !== 1 || !parsed.b || !parsed.n) {
      console.error("Polk address index is unreadable. Suggestions will use the Census geocoder.");
      cached = null;
      return null;
    }
    cached = parsed;
    return parsed;
  } catch (error) {
    if (!loggedMissing) {
      loggedMissing = true;
      console.error("Polk address index is not available. Suggestions will use the Census geocoder.", error);
    }
    cached = null;
    return null;
  }
}

/** Local Polk matches for a typed house number and street. Empty when the index is missing. */
export function searchLocalAddresses(query: string, limit: number): LocalHit[] {
  const index = loadIndex();
  if (!index) return [];
  return matchAddressIndex(index, query, limit);
}
