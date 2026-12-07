import "server-only";
import type { PermitProvider } from "./types";
import { cityPreference, filterPermitsByUnit, hardCity, parseAddressQuery, permitAddressMatches, placeKeeps, selectPermitsByCity } from "../address";
import { Permit, SearchQuery, SearchResult } from "../types";

const norm = (n?: string | null) => (n ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
/** Dedupe keys: the permit number, plus legacy Hansen digits for "BLD-H-200423"-style numbers (scoped to address). */
function keys(p: Permit): string[] {
  const k = norm(p.permitNumber);
  if (!k) return [];
  const addr = norm(p.address).replace(/^(\d+).*$/, "$1");
  const out = [k];
  const legacy = (p.permitNumber ?? "").toUpperCase().match(/^[A-Z]+-H-(\d+)$/)?.[1];
  if (legacy) out.push(`L${legacy}@${addr}`);
  else if (/^\d+$/.test(k)) out.push(`L${k}@${addr}`);
  return out;
}

/** Issue date, else filed, else the county record date, else a final date so a final-only row is not dropped. */
function filterDate(p: Permit): string | null {
  return p.dateIssued || p.dateFiled || p.dateRecorded || p.dateCompleted || null;
}

/**
 * NEW_CONSTRUCTION matches a new building (PermitStack "NEW_CONSTRUCTION", county "RES NEW" / "COM NEW").
 * It does not match a word that merely contains "new", such as RENEWAL or NEW ROOF.
 */
function categoryMatches(category: string | null | undefined, wanted: string): boolean {
  const cat = (category ?? "").toUpperCase().replace(/[\s/-]+/g, "_");
  const want = wanted.toUpperCase().replace(/[\s/-]+/g, "_");
  if (!want) return true;
  if (want === "NEW_CONSTRUCTION") {
    if (cat.includes("RENEW")) return false;
    return cat === "NEW" || cat === "RES_NEW" || cat === "COM_NEW" || cat.includes("NEW_CONSTRUCTION") || cat.includes("NEW_BUILD") || cat.includes("NEW_HOME");
  }
  return cat.includes(want);
}

function applyFilters(p: Permit, q: SearchQuery, city = true): boolean {
  const d = filterDate(p);
  if (q.dateFrom && (!d || d < q.dateFrom)) return false;
  if (q.dateTo && (!d || d > q.dateTo)) return false;
  if (!addressKeeps(p, q)) return false;
  if (city && q.city && !supplementalCityKeeps(q, p)) return false;
  if (q.status && !(p.status ?? "").toLowerCase().replace(/[\s-]+/g, "_").includes(q.status.toLowerCase())) return false;
  if (q.category && !categoryMatches(p.category, q.category)) return false;
  return true;
}

/** Same house number and street. A different quadrant, or a bare street in another permitting city, is not this house. */
function addressKeeps(p: Permit, q: SearchQuery): boolean {
  if (q.mode !== "address" || !p.address?.trim()) return true;
  const parsed = parseAddressQuery(q.q);
  if (!parsed.streetName) return true;
  return permitAddressMatches(parsed, p, q.city);
}

/** A permitting city drops other permitting cities. An unofficial place keeps the same county or ZIP. */
function supplementalCityKeeps(q: SearchQuery, p: Permit): boolean {
  const wanted = q.city?.trim() ?? "";
  if (!wanted || q.broaden) return true;
  const resolved = hardCity(wanted);
  if (resolved) return cityPreference(resolved, p) < 2;
  return !p.city?.trim() || placeKeeps(p, q);
}

/**
 * Queries a primary provider plus supplemental providers in parallel, merges and
 * dedupes by permit number. Supplemental failures become notices, never errors.
 */
export class CompositeProvider implements PermitProvider {
  name = "Composite";
  constructor(private primary: PermitProvider, private extras: PermitProvider[]) {}

  async search(query: SearchQuery): Promise<SearchResult> {
    const extras = this.extras.filter((p) => p.appliesTo?.(query) !== false);
    const [main, ...rest] = await Promise.allSettled([
      this.primary.search(query),
      ...extras.map((p) => p.search(query)),
    ]);
    const notices: string[] = [];
    const freshness: string[] = [];
    const byNum = new Map<string, Permit>();
    const merged: Permit[] = [];
    let total: number | null = 0;

    const add = (p: Permit) => {
      const ks = keys(p);
      const existing = ks.map((k) => byNum.get(k)).find(Boolean);
      if (existing) {
        if (p.source && p.source !== existing.source && !existing.alsoIn?.includes(p.source)) {
          existing.alsoIn = [...(existing.alsoIn ?? []), p.source];
        }
        existing.sourceUrl ??= p.sourceUrl;
        existing.contractorName ??= p.contractorName;
        existing.contractorLicense ??= p.contractorLicense;
        existing.estimatedValue ??= p.estimatedValue;
        existing.dateIssued ??= p.dateIssued;
        existing.dateRecorded ??= p.dateRecorded;
        // Final date preference: City of Davenport iWorQ > county inspection (Accela) > PermitStack completed > Polk Property Appraiser FINAL_DT.
        const rank = (src?: string) => (src === "City of Davenport" ? 4 : src === "Polk County Accela" ? 3 : src === "PermitStack" ? 2 : 1);
        if (p.dateCompleted && (!existing.dateCompleted || rank(p.source) > (existing.finalFrom ? rank(existing.finalFrom) : rank(existing.source)))) {
          existing.dateCompleted = p.dateCompleted;
          existing.finalFrom = p.source;
        }
        existing.parcelId ??= p.parcelId;
        if (p.permitNumber && norm(p.permitNumber) !== norm(existing.permitNumber)) existing.description = [existing.description, `(also recorded as #${p.permitNumber})`].filter(Boolean).join(" ");
        existing.status = existing.status && existing.status !== "UNKNOWN" ? existing.status : p.status;
        return;
      }
      ks.forEach((k) => byNum.set(k, p));
      merged.push(p);
    };

    if (main.status === "fulfilled") {
      main.value.permits.forEach(add);
      notices.push(...main.value.notices);
      for (const line of main.value.freshness ?? []) if (!freshness.includes(line)) freshness.push(line);
      total = main.value.total;
    }
    const relaxedPools: Permit[][] = [];
    rest.forEach((r, i) => {
      const name = extras[i].name;
      if (r.status === "fulfilled") {
        const pool = r.value.permits.filter((p) => applyFilters(p, query, false));
        relaxedPools.push(pool);
        pool.filter((p) => applyFilters(p, query)).forEach(add);
        notices.push(...r.value.notices);
        for (const line of r.value.freshness ?? []) if (!freshness.includes(line)) freshness.push(line);
      } else {
        console.error(`${name} failed`, r.reason);
        notices.push(`${name} is unavailable right now; showing other sources only.`);
      }
    });
    if (!merged.length && query.city && !query.broaden) {
      selectPermitsByCity(relaxedPools.flat(), query).forEach(add);
    }
    if (main.status === "rejected") {
      if (rest.every((r) => r.status === "rejected")) throw main.reason;
      notices.unshift(`${this.primary.name} is unavailable right now (${main.reason?.message ?? "error"}).`);
    }
    const permits = filterPermitsByUnit(merged, query.unitNumber);
    permits.sort((a, b) => {
      const byCity = cityPreference(query.city, a) - cityPreference(query.city, b);
      if (byCity) return byCity;
      return (b.dateIssued ?? b.dateRecorded ?? b.dateFiled ?? b.dateCompleted ?? "") > (a.dateIssued ?? a.dateRecorded ?? a.dateFiled ?? a.dateCompleted ?? "") ? 1 : -1;
    });
    return { permits, total: Math.max(total ?? 0, permits.length), page: 1, perPage: permits.length, notices, freshness };
  }

  getPermit(id: string): Promise<Permit | null> {
    if (id.startsWith("davenport-iworq:")) {
      const city = this.extras.find((p) => p.name === "City of Davenport");
      if (city) return city.getPermit(id);
    }
    return this.primary.getPermit(id);
  }
}
