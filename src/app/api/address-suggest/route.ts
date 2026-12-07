import { NextRequest, NextResponse } from "next/server";
import { ADDRESS_SELECTION_UNAVAILABLE, AddressSelectionConfigError } from "@/lib/address-selection";
import { suggestFloridaAddresses } from "@/lib/address-suggest";

/**
 * GET /api/address-suggest?q=3533%20Sam%20Allen
 *
 * JSON body:
 * {
 *   "query": "3533 Sam Allen",
 *   "suggestions": [
 *     {
 *       "label": "3533 Sam Allen Oaks Circle, Plant City, FL 33563",
 *       "street": "3533 Sam Allen Oaks Circle",
 *       "city": "Plant City",
 *       "state": "FL",
 *       "zip": "33563"
 *     }
 *   ],
 *   "attribution": "© OpenStreetMap contributors",
 *   "status": "ok" | "empty" | "throttled" | "unavailable"
 * }
 *
 * The PermitStack key is not read or returned. Each suggestion token is signed
 * with ADDRESS_SELECTION_SECRET. Suggestions come from OpenStreetMap Nominatim,
 * paced to one upstream request per second. A street with a ZIP and no locality
 * takes that ZIP's preferred mailing city.
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q") ?? "";
  try {
    const body = await suggestFloridaAddresses(q, { signal: req.signal });
    return NextResponse.json(body, {
      headers: { "Cache-Control": "private, max-age=30" },
    });
  } catch (e) {
    if (e instanceof AddressSelectionConfigError) {
      return NextResponse.json(
        { query: q, suggestions: [], attribution: "© OpenStreetMap contributors", status: "unavailable", error: ADDRESS_SELECTION_UNAVAILABLE },
        { status: e.status, headers: { "Cache-Control": "no-store" } },
      );
    }
    throw e;
  }
}
