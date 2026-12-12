import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Shard names are chosen at runtime, so the tracer cannot see them from the fs calls.
  // data/pa is about 25 MB gzipped and data/accela about 6.5 MB, together well under
  // Vercel's 250 MB uncompressed serverless function limit. Both routes that search
  // read the same files.
  outputFileTracingIncludes: {
    "/search": ["./data/pa/**/*", "./data/accela/**/*", "./data/davenport-harvest.json"],
    "/api/search": ["./data/pa/**/*", "./data/accela/**/*", "./data/davenport-harvest.json"],
    // The typeahead index is about 1.1 MB gzipped. It stays out of the JS bundle
    // and is read once per warm function. The permit shards are not needed here.
    "/api/address-suggest": ["./data/address-index.json.gz"],
  },
};

export default nextConfig;
