import { getSiteUrl } from "./site-url.js";

export default function robots() {
  const siteUrl = getSiteUrl();
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/api/", "/c/"]
      }
    ],
    sitemap: `${siteUrl}/sitemap.xml`
  };
}
