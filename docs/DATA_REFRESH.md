# Refreshing the Polk County files

Search results show **County file as of YYYY-MM-DD** for the Property Appraiser shards and **Data as of YYYY-MM-DD** for the saved Accela export. Those dates come from `asOf` in `data/pa/meta.json` and `data/accela/meta.json`.

The Polk County Property Appraiser FTP and Accela Citizen Access block scripted downloads (their firewall rejects the kind of request a GitHub Action or a server would send). The weekly **County file refresh** workflow only prints the dates already committed. It does not download a new file. Refresh both datasets by hand, then commit the shards so the next deploy ships them.

## Property Appraiser (`data/pa`)

1. In a browser, download `ftp_permit.zip` from the Property Appraiser FTP page. The layout is documented at https://www.polkflpa.gov/PCPA_FTP_DATA_HELP/FTP_PERMITFileLayout.html.
2. Build the shards:

```bash
python3 scripts/build-pa-permits.py /path/to/ftp_permit.zip
```

That rewrites `data/pa/*.json.gz` and `data/pa/meta.json`. `built` and `asOf` are the day you ran the script. Results say "County file as of" that day. A permit issue, final, or CO date after the snapshot is left on the permit and is not the file date.

The committed snapshot was built **2026-11-03**. Forty rows in it have a date after that day (year typos such as 2040 and 2091, or a final or issue date after the snapshot, including issue date 2026-12-05 on permit 202501517). The site shows 2026-11-03.

## Saved Accela export (`data/accela`)

1. In a browser, signed in the way you usually are, search Polk County Accela Citizen Access (https://aca-prod.accela.com/POLKCO) and use **Download results** to save the CSV files.
2. Build the shards:

```bash
npx tsx scripts/build-accela-permits.ts /path/to/export-folder
```

That rewrites `data/accela/*.json.gz` and `data/accela/meta.json`. `asOf` is the newest record `Date` after duplicates are dropped, unless that date is after the day you ran the script. A later date is not used.

The committed export's newest record date is **2026-11-09**. The shards were built on 2026-11-30. No record date is after the build, so the site shows 2026-11-09.

## After either refresh

Commit `data/pa` or `data/accela`, including `meta.json`. Rebuild the address typeahead index so autocomplete sees the new streets:

```bash
npm run build:address-index
```

That rewrites `data/address-index.json.gz` (about 1.1 MB). Commit it with the shards. Deploy. The next search that uses Polk sources prints the new date. If a dataset is missing on the server, the search says so in plain language instead of returning an empty county list with no explanation.

`npm run build` traces both folders into the `/search` and `/api/search` functions (`outputFileTracingIncludes` in `next.config.ts`). Together the gzipped shards are about 32 MB, under the platform function size limit.
