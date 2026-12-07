import { NextRequest, NextResponse } from "next/server";
import { ADDRESS_SELECTION_UNAVAILABLE, AddressSelectionConfigError, evaluateAddressSubmission } from "@/lib/address-selection";
import { getProvider } from "@/lib/providers";
import { clientIp, SEARCH_RATE_LIMIT, takeRateLimit } from "@/lib/rate-limit";
import { ProviderError, SearchMode } from "@/lib/types";

/** JSON search endpoint for statewide Florida. The API key stays on the server. */
export async function GET(req: NextRequest) {
  const limit = takeRateLimit(`search:${clientIp(req.headers.get("x-forwarded-for"))}`, SEARCH_RATE_LIMIT);
  if (!limit.ok) {
    return NextResponse.json(
      { error: "Too many searches from this network. Please wait a few minutes and try again." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }
  const s = req.nextUrl.searchParams;
  let q = (s.get("q") ?? "").trim();
  if (q.length < 2) return NextResponse.json({ error: "q must be at least 2 characters" }, { status: 400 });
  const mode = (["address", "parcel", "permit"].includes(s.get("mode") ?? "") ? s.get("mode") : "address") as SearchMode;
  if (mode === "address") {
    try {
      const gate = evaluateAddressSubmission(q, s.get("sel"));
      if (!gate.ok) return NextResponse.json({ error: gate.message }, { status: 422 });
      // The signed line keeps the compass point and street type when the typed
      // line abbreviated them or left one off. Permit matching uses that line.
      q = gate.selection.street;
    } catch (e) {
      if (e instanceof AddressSelectionConfigError) {
        return NextResponse.json({ error: ADDRESS_SELECTION_UNAVAILABLE }, { status: e.status });
      }
      throw e;
    }
  }
  try {
    const result = await getProvider().search({
      mode, q,
      city: s.get("city") ?? undefined, state: s.get("state") ?? undefined, zip: s.get("zip") ?? undefined,
      county: s.get("county") ?? undefined, unitType: s.get("unitType") ?? undefined, unitNumber: s.get("unit") ?? undefined,
      broaden: s.get("broad") === "1",
      category: s.get("category") ?? undefined, status: s.get("status") ?? undefined,
      dateFrom: s.get("from") ?? undefined, dateTo: s.get("to") ?? undefined,
    });
    return NextResponse.json(result);
  } catch (e) {
    const status = e instanceof ProviderError ? e.status : 500;
    return NextResponse.json({ error: e instanceof Error ? e.message : "error" }, { status });
  }
}
