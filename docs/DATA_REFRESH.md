# Refreshing the Polk County files

Search results show **County file as of YYYY-MM-DD** for the Property Appraiser shards and **Data as of YYYY-MM-DD** for the saved Accela export. Those dates come from `asOf` in `data/pa/meta.json` and `data/accela/meta.json`.

The Polk County Property Appraiser FTP and Accela Citizen Access block scripted downloads (their firewall rejects the kind of request a GitHub Action or a server would send). The weekly **County file refresh** workflow only prints the dates already committed. It does not download a new file. Refresh both datasets by hand, then commit the shards so the next deploy ships them.

## Property Appraiser (`data/pa`)

1. In a browser, download `ftp_permit.zip` from the Property Appraiser FTP page. The layout is documented at https://www.polkflpa.gov/PCPA_FTP_DATA_HELP/FTP_PERMITFileLayout.html.
2. Build the shards:

```bash
python3 scripts/build-pa-permits.py /path/to/ftp_permit.zip
```

That rewrites `data/pa/*.json.gz` and `data/pa/meta.json`. `asOf` is the newest issue, final, or certificate-of-occupancy date in the file that is not after the day you run the script. Dates after that day (bad future years in the county file) are ignored. `built` is the day you ran the script.

The current committed file uses the newest plausible record date, **2026-12-05**. The `built` field on that snapshot is 2026-11-03, which is older than the newest record, so the site shows the record date. See `asOfBasis` in `data/pa/meta.json`.

## Saved Accela export (`data/accela`)

1. In a browser, signed in the way you usually are, search Polk County Accela Citizen Access (https://aca-prod.accela.com/POLKCO) and use **Download results** to save the CSV files.
2. Build the shards:

```bash
npx tsx scripts/build-accela-permits.ts /path/to/export-folder
```

That rewrites `data/accela/*.json.gz` and `data/accela/meta.json`. `asOf` is the newest `Date` in the export after duplicate record numbers are dropped.

The current committed export's newest record date is **2026-11-09** (`dateRange.last`). The shards were built on 2026-11-30. The site shows the newest record date.

## After either refresh

Commit `data/pa` or `data/accela`, including `meta.json`. Deploy. The next search that uses Polk sources prints the new date. If a dataset is missing on the server, the search says so in plain language instead of returning an empty county list with no explanation.

`npm run build` traces both folders into the `/search` and `/api/search` functions (`outputFileTracingIncludes` in `next.config.ts`). Together the gzipped shards are about 32 MB, under the platform function size limit.
