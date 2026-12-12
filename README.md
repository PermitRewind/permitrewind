# PermitRewind

Fast building-permit history lookups for **Florida**, built for home inspectors.
PermitStack supplies statewide records. Polk County searches also merge Polk County Accela and the Polk County Property Appraiser.
By Agner Building & Solutions (https://theagner.com).

Stack: Next.js 16 (App Router) · TypeScript · Tailwind CSS v4 · PermitStack API (server-side only).

## Setup

```bash
npm install
cp .env.example .env.local   # then set PERMITSTACK_API_KEY
npm run dev                  # http://localhost:3000
npm test                     # coverage and provider tests (no live API key required)
npm run build && npm start   # production
```

### Environment variables

| Name | Required | Notes |
| --- | --- | --- |
| `PERMITSTACK_API_KEY` | yes | PermitStack key (`X-API-Key`). Server-only — never prefix with `NEXT_PUBLIC_`. Not used to sign search tokens. |
| `ADDRESS_SELECTION_SECRET` | yes on Vercel Production and Preview | Signs `sel` tokens for address search and Street View. Server-only. Never `NEXT_PUBLIC_` and never the PermitStack key. Local dev and tests use a built-in default when this is unset. A production or preview deploy without it logs an error and address search returns 503. |
| `PERMITSTACK_BASE_URL` | no | Defaults to `https://api.permit-stack.com`. |
| `POLK_ACCELA_ENABLED` | no | Set to `false` to skip the Polk County Accela portal. |
| `POLK_ACCELA_EXPORT_ENABLED` | no | Set to `false` to skip the saved Polk County Accela exports (`data/accela/`). |
| `POLK_PA_ENABLED` | no | Set to `false` to skip the Polk County Property Appraiser file. |
| `DAVENPORT_IWORQ_ENABLED` | no | Set to `false` to skip the saved Davenport harvest. Visitor search does not call the city portal. |
| `DAVENPORT_CAPTCHA_API_KEY` | no | Not used during a visitor search. Left for a manual harvest only. Server-only. |
| `DAVENPORT_CAPTCHA_PROVIDER` | no | `2captcha` (default) or `anticaptcha`. Not called from search. |
| `GOOGLE_STREET_VIEW_API_KEY` | no | Server-only Google Street View key. Never `NEXT_PUBLIC_`. Address results show one property photo. If unset, search still runs and the photo area says "No street view available". |

## Features

- Search by street address (primary), parcel ID, or permit number (`/search?mode=address|parcel|permit&q=...`)
- Filters: any Florida city (suggestions include Polk and other major cities), permit type, status, date range (passed to the API)
- Results table (desktop) / cards (mobile), permit detail page (`/permit/[id]`)
- Print-friendly CSS (Print button) and CSV export of current results
- Loading, empty, and error states (incl. API quota / plan-limit messages)
- About & Contact page; JSON proxy at `/api/search`
- Address typeahead (`/api/address-suggest`) for the address box. Parcel and permit search are unchanged.
- Address results show one Street View photo of the searched property, next to the results heading (not on each permit row)

## Address suggestions

PermitStack does not offer an autocomplete endpoint, and autocomplete does not call it. `GET /api/address-suggest?q=` reads a compact Polk County index built from the property appraiser and Accela address files (`data/address-index.json.gz`, about 1.1 MB gzipped, loaded once per warm server). Direction and street-type spellings share the same rules as permit search (`N` / `North`, `Ln` / `Lane`). A lookup needs a house number and a few characters of the street name. The browser waits about 550 ms after typing stops.

When the index has no match, or a Polk row has no ZIP, one request goes to the U.S. Census Bureau geocoder (`geocoding.geo.census.gov`, no key) and that ZIP is used. OpenStreetMap Nominatim is a single last resort, with a User-Agent, and only when both of those miss. A failed or timed-out lookup is not cached. `commit=1` checks a finished typed address (number, street, and city or ZIP) and returns one signed row so Enter can search without picking from the list. `/api/search` still rejects a missing or forged `sel`. `q` on that search is the street line only; city and ZIP are separate parameters.

```json
{
  "query": "6568 Sweetbriar Ln",
  "suggestions": [
    {
      "label": "6568 Sweetbriar Ln, Lakeland, FL 33813",
      "street": "6568 Sweetbriar Ln",
      "city": "Lakeland",
      "state": "FL",
      "zip": "33813"
    }
  ],
  "attribution": "Polk County address records",
  "status": "ok"
}
```

`status` is `ok`, `empty`, or `unavailable`. A suggestion the index already knows includes the city and ZIP from the county files. Choosing one fills the separate fields. Pressing Enter on a full address (house number, street, and city or ZIP) asks the server to verify it and sign `sel`; the search box then sends the street line as `q` and the city and ZIP as their own fields. An unverified typed line is not signed.

The address form is separate fields: street, city, state, ZIP, and county (Polk by default, any Florida county). Apt/Unit/Suite fields appear only when the chosen suggestion includes a unit. City stays editable after a pick. If Nominatim names a different city than the one in the typed query, the typed city is kept (so `3749 Feather Dr Lakeland` is not rewritten to Highland City).

When a permitting city is set, other permitting cities are left out. `605 South Central Avenue` with city Bartow does not return a Winter Haven house, even when no Bartow row matches. “Include other cities” keeps other cities of that same street. An unofficial place name (a census place such as Highland City, or any label that is not a permitting city) is not a hard filter. The street is searched, Polk County sources still run when the county is Polk, and ZIP or county keeps the overlapping city — so `3938 WhiteDove Dr` in Highland City returns the same Lakeland permits as a Lakeland search. A mailing city such as Lakeland may be sent as `city`. A permitting city that matches nothing stays empty instead of taking another permitting city's rows. A row that names no permitting city can still match on ZIP or county. The results heading and the city field use that city. When the query city is blank and every permit names the same city, the heading, the city field, and each permit's address line still show it. PermitStack is sent `state` plus an abbreviated `address` (`605 S Central Ave`, not the spelled-out Nominatim line) and `city` only when that city issues permits. `zip_code` is not sent: filters are AND, and a Nominatim ZIP or a blank permit ZIP would hide the row. If that query is empty, the search retries with the core street name (`Central`) and then without city. A compound street is queried with and without the space (`WhiteDove` and `White Dove`, `OakRidge` and `Oak Ridge`). County and unit stay on the selection token and on the result when the record has them.

Each suggestion includes an opaque `token` signed with `ADDRESS_SELECTION_SECRET`. The Search button is on after a suggestion is chosen, and also when the street box (plus the city or ZIP field) is a full address. Editing the text clears a previous choice. `GET /api/search` and the results page still require that token in `sel` and check that the address has a street number and street name before calling PermitStack. The server signs a typed address only after the local index or the Census geocoder accepts it. A production or preview server missing `ADDRESS_SELECTION_SECRET` does not sign with the PermitStack key; address search returns 503. A pasted or bookmarked address without `sel` is not searched. Parcel and permit search do not use `sel`. When a geocoder includes a point, that latitude and longitude are stored on the signed `sel` token. Street View uses them only if the address itself has no imagery.

Typed addresses are parsed before the PermitStack call. A normal suffix such as Dr is sent as typed, so `19156 Dove Creek Dr` is the same PermitStack query as before normalization and still returns all three Tampa rows (including roofing permit BTR-23-0567345). `3533 Sam Allen Oaks Cir Plant City` is the exception: Cir, Circle, and CIRCL are widened to street `3533 Sam Allen Oaks` and city `Plant City`, then rows outside that suffix family (such as Blvd or County Road) are dropped. CR is County Road, not Circle. That keeps historical Cir/Circle rows together. A compass point before the name or after the suffix (N, S, E, W, NE, NW, SE, SW, the spelled-out word, or two words such as South East) is a quadrant, not part of the street. `141 Browning Circle Southeast` is searched as `141 Browning Cir`: without that quadrant and with it moved in front (`141 SE Browning Cir`, `141 Southeast Browning Cir`). A permit may omit the quadrant or use that same one in front or behind; a different quadrant does not match. An omitted quadrant still matches in the selected city, including when the source left the city blank. It does not match a bare street that names a different permitting city, so South Central is not East Central and is not a bare Central in another city. `North St` stays the street name North.

## Street View

An address result shows one photo of the searched property beside the permit-count heading. Parcel and permit searches do not. The browser loads it from `GET /api/streetview?address=...` (optional `lat` and `lng` from the signed suggestion). That route reads `GOOGLE_STREET_VIEW_API_KEY` on the server. The key is not a `NEXT_PUBLIC_` variable, not in client components, and not in an `<img src="https://maps.googleapis.com/...">` URL.

The route calls the Street View Metadata API first. Metadata requests are free and unlimited. The Static image (640×360, outdoor) is requested only when metadata status is `OK`. Static image requests count toward Google's 10,000 free images per month. If metadata is not `OK`, the key is missing, or the image fails to load, the page shows "No street view available" instead of a broken image. Search still runs when the key is unset.

Metadata decisions and image bytes are cached in server memory for 24 hours, keyed by the normalized address and by coordinates when a coordinate fallback is used. A repeat search of the same house reuses that cache and does not spend another Static image request. The image response also uses `Cache-Control` so a refresh can be served without calling Google again.

## Code map

- `src/lib/jurisdictions.ts` — Florida is the default statewide region. Polk County remains a county allowlist used only to decide when county sources merge.
- `src/lib/providers/types.ts` — `PermitProvider` interface; `permitstack.ts` implements it; `index.ts` selects it. `appliesTo` lets a source skip a query.
- `src/lib/types.ts` — normalized `Permit` / `SearchQuery` / `SearchResult`.
- `src/app/search/page.tsx`, `src/app/permit/[id]/page.tsx` — server components that call the provider.

## PermitStack notes

- Search uses `GET /v1/permits/search` with `state=FL` plus `address` / `parcel` / `permit_number`. The default region is statewide Florida, so a Tampa address such as `19156 Dove Creek Dr` is not discarded for being outside Polk County.
- An explicit `regionId` of `polk-fl` still allowlists Polk jurisdictions. The app does not send that id. Rows whose state is explicitly outside Florida are still hidden.
- Current key is on the **Indie** plan (1,000 requests/day, full history). The **free tier** allows 100 requests/day and only the last 30 days; Date filters older than that return HTTP 403 `feature_locked`
  on free keys older date filters return HTTP 403 `feature_locked` (shown to the user as a clear message). The 30-day notice in results only appears when the API reports a tier window. Successful responses are cached in server memory for 10 minutes. Each search makes at most two PermitStack calls, using the best address variants first, and each call times out after 12 seconds.
- Some Polk County PermitStack rows have `parcel_id: null`, so a parcel search may miss those until the source publishes parcels. Other Florida counties are unaffected.
- Each result is labeled `PermitStack · statewide Florida`. Polk-only rows are labeled `Polk County Accela · Polk County only` or `Polk County Property Appraiser · Polk County only`.
- PermitStack ids (36-character ids) open `/permit/[id]`, including records outside Polk. `polk-accela:` and `polk-pa:` ids link to the county site instead of the PermitStack detail route.

## Tests

`npm test` runs `src/lib/coverage.test.ts`, `src/lib/address.test.ts`, `src/lib/streetview.test.ts`, `src/lib/providers/search-coverage.test.ts`, `src/lib/providers/davenport-iworq.test.ts`, and `src/lib/providers/davenport-harvest.test.ts`. The suite mocks PermitStack and Google Street View, so it does not need `PERMITSTACK_API_KEY` or `GOOGLE_STREET_VIEW_API_KEY`. It checks that:

- `19156 Dove Creek Dr` keeps three Tampa / Hillsborough PermitStack rows and does not add a "hidden" notice
- `3749 Feather Dr, Lakeland, FL` still merges Polk County Accela and Property Appraiser rows onto PermitStack
- a Tampa city filter does not call the Polk portals
- PermitStack ids route to `/permit/[id]`
- user-facing copy describes Florida coverage
- `1832 Buckeye Rd, Davenport, FL` resolves permit 210405 from the Davenport harvest cache, an empty address returns nothing, and ingesting the same HTML twice does not duplicate the row
- Street View serves an image only after metadata status `OK`, returns the fallback with no image request when metadata is not `OK`, and does not call Google when `GOOGLE_STREET_VIEW_API_KEY` is missing

If `PERMITSTACK_API_KEY` is set, one additional test calls the live API for `19156 Dove Creek Dr` and expects three permits at that house in Tampa. The key is read from the environment and is not printed.

## Deploying to Vercel

1. Import the GitHub repo in Vercel (framework preset: Next.js; defaults are fine).
2. Project Settings → Environment Variables: add `PERMITSTACK_API_KEY` and `ADDRESS_SELECTION_SECRET` (Production + Preview), marked Sensitive. The selection secret is only for signing `sel` tokens. Add `GOOGLE_STREET_VIEW_API_KEY` the same way for Street View photos. Leave the Google key unset and address search still works; the photo area says "No street view available". Leave `ADDRESS_SELECTION_SECRET` unset and address search returns 503.
3. Deploy; preview URLs are created per branch/PR.
4. Custom domain: add `permitrewind.com` in Vercel → Domains, then at GoDaddy set an `A` record `@ → 76.76.21.21` and `CNAME www → cname.vercel-dns.com` (or follow the values Vercel shows).

## Second source: Polk County Accela

`src/lib/providers/polk-accela.ts` searches Polk County BOCC's public Accela Citizen Access portal
(https://aca-prod.accela.com/POLKCO; unincorporated Polk building permits, 2010+) the way a browser does
(anonymous GET + form postback, no login or captcha) by street number + street name, parcel number, or
permit number, parses the results grid (up to 5 pages), and links each record to its county detail page.
`composite.ts` runs PermitStack and Accela in parallel when the search is in Polk (a Polk city filter, a city in the query such as `3749 Feather Dr, Lakeland, FL`, or an address with no city). A named city outside Polk, such as Tampa, does not call the county portal. Results are deduped by permit number. If the county portal is slow (12 s timeout) or down, the search shows a notice instead of failing.
Disable with `POLK_ACCELA_ENABLED=false`. City-issued permits (Lakeland, Bartow, etc.) and pre-2010 scanned
county records (ERecords) are not in Accela.

## Third source: Polk County Property Appraiser permit file

The Property Appraiser publishes `ftp_permit.zip` daily (layout:
https://www.polkflpa.gov/PCPA_FTP_DATA_HELP/FTP_PERMITFileLayout.html). It covers permits from the county
and every city that can change taxable value (new homes, additions, pools, etc.), back to the 1990s, but
not re-roofs, most trade work, or contractor names. `src/lib/providers/polk-pa.ts` reads it, labeled
"Polk County Property Appraiser", and dedupes against the others by permit number (legacy `200423` = `BLD-H-200423`
at the same house number). It uses the same Polk-only `appliesTo` gate as Accela.

Refresh (download the zip in a browser from the PA's FTP page; their firewall blocks scripts):

```bash
python3 scripts/build-pa-permits.py /path/to/ftp_permit.zip   # writes data/pa/*.json.gz (~25 MB)
```

`data/pa/` is committed and bundled via `outputFileTracingIncludes` in `next.config.ts`
(about 25 MB gzipped, with the Accela shards, under the serverless size limit).
`data/pa/meta.json` `built` is the snapshot day. Results say "County file as of" that day, never a permit date later than it.
If the folder is missing at runtime, every Polk search that would have used it says so
instead of returning an empty county list. See `docs/DATA_REFRESH.md`. Disable with `POLK_PA_ENABLED=false`.

## Saved Polk County Accela exports

Accela Citizen Access (https://aca-prod.accela.com/POLKCO) lets you download a search as CSV
(Record Number, Record Type, Address, Status, Date, Project Name, Description, Expiration Date,
Short Notes). `src/lib/providers/polk-accela-export-provider.ts` searches those saved records by
address with the same parser and matching rules as the other sources (`parseAddressQuery`,
`permitAddressMatches`, compass and street-type equivalence, city rules). Rows carry the same
"Polk County Accela" label as the live portal search and run after it, so a record both return
shows once (the live row keeps its detail link and contractor). When the portal is slow or down,
the saved rows still show. Saved rows link to the portal's record lookup by number.

Rebuild after adding exports (any mix of quoted/trailing-comma and plain files):

```bash
npx tsx scripts/build-accela-permits.ts /path/to/export-folder \
  --normalized combined.csv --summary summary.json   # writes data/accela/*.json.gz (~6.5 MB)
```

Rows are deduped by Record Number (most informative copy wins). Rows with no address (some
exports put it in Description) stay in the normalized file but are not searchable by address.
`data/accela/` is committed and bundled the same way (about 6.5 MB gzipped).
`data/accela/meta.json` stores `asOf` as the newest record date when that is not after `built`. Results say "Data as of" that date.
A missing folder is reported on the search instead of a silent empty list.
Disable with `POLK_ACCELA_EXPORT_ENABLED=false`.

## City of Davenport iWorQ

`src/lib/providers/davenport-iworq.ts` runs only when the city or the address says Davenport. Lakeland, Tampa, and a street with no city do not call it. It merges beside PermitStack and the Polk county sources. Rows are labeled `City of Davenport · city only`.

Address search reads `data/davenport-harvest.json` only (version 1, permits plus an address index). Street, city, and ZIP match loosely, so `1832 Buckeye Rd, Davenport, FL` hits `1832 BUCKEYE RD` and returns permit 210405 (issued 2021-06-25, completed 2022-04-18, Finaled). That file is not a city-wide permit list.

The portal is https://portal.iworq.net/DAVENPORT/permits/600. A live address search is `searchField=text6&search=1832%20Buckeye` (house number plus street name, suffix dropped). That request is invisible reCAPTCHA v2 (site key `6Les_AYkAAAAACw9NzcxkcDVfvExxeyw2KS1cao_`). A request with no token is HTTP 302 back to the form, and a 2captcha token often fails the same way because the portal binds the challenge to the solver IP. Detail pages are public: https://portal.iworq.net/DAVENPORT/permit/600/15350875 is permit 210405 at 1832 BUCKEYE RD.

Davenport city permits aren't covered yet. The harvest is one saved address, not a city-wide file. A visitor search never waits on 2captcha and does not call the portal. A miss says the city permits aren't covered yet. Statewide and Polk results still return. Disable the source with `DAVENPORT_IWORQ_ENABLED=false`.

Refresh the cache: solve the captcha in a real browser, save the search results HTML and any permit detail HTML, then:

```bash
npx tsx scripts/ingest-davenport-harvest.ts path/to/search.html path/to/detail.html
# writes data/davenport-harvest.json; running it again is idempotent
```

Commit that JSON (and the HTML under `fixtures/davenport-iworq/` if you want the capture in git) and deploy.
