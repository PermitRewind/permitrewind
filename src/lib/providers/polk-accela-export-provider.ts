import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { gunzipSync } from "zlib";
import type { PermitProvider } from "./types";
import { Permit, SearchQuery, SearchResult } from "../types";
import { isOtherRecord, parseAddress } from "./polk-accela";
import { AccelaExportRec, accelaShardKey } from "./polk-accela-export";
import { parseAddressQuery, permitAddressMatches } from "../address";
import { foldAddressCase, sameAddressCase, streetNameForms, streetNamesMatch } from "../address-normalize";
import { countyDatasetNotes, readCountyDataset } from "../county-files";
import { shouldMergePolkSources } from "../jurisdictions";

/**
 * Saved Polk County Accela record exports (unincorporated Polk building records, 2010+),
 * preprocessed by scripts/build-accela-permits.ts into gzipped street-key shards under
 * data/accela/. Same source label as the live portal search, so the composite dedupes the
 * two by record number and an address still returns these records when the portal is slow
 * or down.
 */
export const ACCELA_EXPORT_DIR = path.join(process.cwd(), "data", "accela");
const SOURCE = "Polk County Accela";
const RECORD_URL = "https://aca-prod.accela.com/POLKCO/Cap/GlobalSearchResults.aspx?QueryText=";
const cache = new Map<string, AccelaExportRec[]>();

export function exportRecToPermit(r: AccelaExportRec): Permit {
  const [num, type, status, date, project, desc, expires, notes, , street, city, zip] = r;
  const permit: Permit = {
    id: `polk-accela:${num}`,
    permitNumber: num,
    status,
    category: type,
    tags: [],
    description: [desc, project, notes].filter(Boolean).join(" — ") || null,
    address: street,
    city,
    state: "FL",
    zip,
    parcelId: null,
    jurisdiction: "Polk County",
    dateFiled: null,
    dateIssued: null,
    dateRecorded: date, // export "Date" is the record date, not an issue date
    dateCompleted: null,
    dateExpired: expires,
    estimatedValue: null,
    contractorName: null,
    ownerName: null,
    propertyType: null,
    latitude: null,
    longitude: null,
    source: SOURCE,
    sourceUrl: RECORD_URL + encodeURIComponent(num),
  };
  if (isOtherRecord(num, type)) permit.recordKind = "other";
  return permit;
}

export class PolkAccelaExportProvider implements PermitProvider {
  name = `${SOURCE} (saved exports)`;
  constructor(private dir = ACCELA_EXPORT_DIR) {}

  appliesTo(query: SearchQuery): boolean {
    return shouldMergePolkSources(query);
  }

  private async loadShard(key: string): Promise<AccelaExportRec[]> {
    const name = path.join(this.dir, `addr-${key}.json.gz`);
    const hit = cache.get(name);
    if (hit) return hit;
    let recs: AccelaExportRec[] = [];
    try {
      recs = JSON.parse(gunzipSync(await fs.readFile(name)).toString("utf8"));
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
    }
    if (cache.size > 40) cache.clear();
    cache.set(name, recs);
    return recs;
  }

  private async fileNotes() {
    return countyDatasetNotes(await readCountyDataset(this.dir, "accela"));
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    const notes = await this.fileNotes();
    if (query.mode !== "address") return { permits: [], total: 0, page: 1, perPage: 0, notices: notes.notices, freshness: notes.freshness };
    const q = query.q.trim();
    const parsed = parseAddressQuery(q);
    const { number, street } = parseAddress(q);
    if (!street) return { permits: [], total: 0, page: 1, perPage: 0, notices: notes.notices, freshness: notes.freshness };
    const forms = streetNameForms(street);
    const recs = (await this.loadShard(accelaShardKey(street))).filter((r) => {
      const stored = r[12];
      if (!stored) return false;
      const sameStreet = forms.some((form) => {
        const left = foldAddressCase(stored);
        const right = foldAddressCase(form);
        return left === right || streetNamesMatch(stored, form);
      });
      return sameStreet && (!number || (!!r[8] && sameAddressCase(r[8], number)));
    });
    const matched = recs.map(exportRecToPermit).filter((permit) => permitAddressMatches(parsed, permit, query.city));
    const permits = matched.slice(0, 200);
    return { permits, total: matched.length, page: 1, perPage: permits.length, notices: notes.notices, freshness: notes.freshness };
  }

  async getPermit(): Promise<Permit | null> {
    return null; // records link out to the county portal
  }
}
