import "server-only";
import { promises as fs } from "fs";
import path from "path";

/**
 * Polk County files shipped with the app (`data/pa`, `data/accela`).
 *
 * Shard names are chosen at runtime, so Next traces them with
 * `outputFileTracingIncludes` on `/search` and `/api/search`. A missing
 * directory must not look like a street with no permits.
 */
export interface CountyDataset {
  present: boolean;
  asOf: string | null;
  /** Shown on results when the file is present. */
  freshness: string | null;
  /** Shown on every search of this source when the file is missing. */
  missingNotice: string;
}

const cache = new Map<string, CountyDataset>();

export async function readCountyDataset(dir: string, kind: "pa" | "accela"): Promise<CountyDataset> {
  const hit = cache.get(dir);
  if (hit) return hit;
  const missingNotice = kind === "pa"
    ? "The Polk County property appraiser file is not available on this server, so those county permits are missing from these results."
    : "The saved Polk County Accela export is not available on this server, so those saved county records are missing from these results.";
  let asOf: string | null = null;
  let meta = false;
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8")) as { asOf?: unknown };
    meta = true;
    if (typeof parsed.asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.asOf)) asOf = parsed.asOf;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  let shards = false;
  try {
    const names = await fs.readdir(dir);
    shards = names.some((name) => name.endsWith(".json.gz"));
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  const present = meta || shards;
  const freshness = present && asOf
    ? (kind === "pa" ? `County file as of ${asOf}.` : `Data as of ${asOf}.`)
    : null;
  const dataset: CountyDataset = { present, asOf, freshness, missingNotice };
  cache.set(dir, dataset);
  return dataset;
}

export function countyDatasetNotes(dataset: CountyDataset): { notices: string[]; freshness: string[] } {
  if (!dataset.present) return { notices: [dataset.missingNotice], freshness: [] };
  return { notices: [], freshness: dataset.freshness ? [dataset.freshness] : [] };
}

/** Test hook. Dataset presence is cached for the life of the server process. */
export function resetCountyDatasetCache(): void {
  cache.clear();
}
