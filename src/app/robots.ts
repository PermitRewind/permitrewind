import type { MetadataRoute } from "next";

/** Result pages and the JSON API are not for crawlers. The home page and About stay open. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/search", "/permit/", "/api/"],
    },
  };
}
