import { NextRequest, NextResponse } from "next/server";
import { ADDRESS_SELECTION_UNAVAILABLE, AddressSelectionConfigError } from "@/lib/address-selection";
import { LOCAL_ADDRESS_ATTRIBUTION, suggestFloridaAddresses } from "@/lib/address-suggest";

/**
 * GET /api/address-suggest?q=6568%20Sweetbriar%20Ln
 * GET /api/address-suggest?q=2971%20Warfield%20Dr%20Bartow&commit=1
 *
 * Polk addresses come from the local property and permit index. The Census
 * geocoder fills a missing ZIP or a full address the index does not have.
 * Nominatim is one last resort. `commit=1` verifies a finished typed address
 * and returns at most one signed row. The PermitStack key is not read.
 * ok and empty responses cache briefly. A failed lookup is not cached.
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q") ?? "";
  const commit = req.nextUrl.searchParams.get("commit") === "1";
  try {
    const body = await suggestFloridaAddresses(q, { signal: req.signal, commit });
    const failed = body.status === "throttled" || body.status === "unavailable";
    return NextResponse.json(body, {
      headers: { "Cache-Control": failed ? "no-store" : "private, max-age=30" },
    });
  } catch (e) {
    if (e instanceof AddressSelectionConfigError) {
      return NextResponse.json(
        { query: q, suggestions: [], attribution: LOCAL_ADDRESS_ATTRIBUTION, status: "unavailable", error: ADDRESS_SELECTION_UNAVAILABLE },
        { status: e.status, headers: { "Cache-Control": "no-store" } },
      );
    }
    throw e;
  }
}
