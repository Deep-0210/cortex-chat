const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const rootDir = path.join(__dirname, "..");

test("Google Search Console verification file exists in public/ with exact token", () => {
  const filePath = path.join(rootDir, "public", "googledb3070df944b3c1b.html");
  assert.equal(fs.existsSync(filePath), true);
  assert.equal(fs.readFileSync(filePath, "utf8"), "google-site-verification: googledb3070df944b3c1b.html");
});

test("app/robots.js, app/sitemap.js, and app/manifest.js generate valid SEO metadata", async (t) => {
  const prevUrl = process.env.NEXT_PUBLIC_SITE_URL;
  process.env.NEXT_PUBLIC_SITE_URL = "https://cortex.example.com";
  t.after(() => {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
    else process.env.NEXT_PUBLIC_SITE_URL = prevUrl;
  });

  const { default: robots } = await import(pathToFileURL(path.join(rootDir, "app", "robots.js")).href);
  const { default: sitemap } = await import(pathToFileURL(path.join(rootDir, "app", "sitemap.js")).href);
  const { default: manifest } = await import(pathToFileURL(path.join(rootDir, "app", "manifest.js")).href);

  const robotsResult = robots();
  assert.equal(robotsResult.sitemap, "https://cortex.example.com/sitemap.xml");
  assert.deepEqual(robotsResult.rules[0].disallow, ["/api/", "/c/"]);

  const sitemapResult = sitemap();
  assert.equal(sitemapResult[0].url, "https://cortex.example.com/");
  assert.equal(sitemapResult[0].priority, 1);

  const manifestResult = manifest();
  assert.equal(manifestResult.start_url, "/");
  assert.equal(manifestResult.icons[0].src, "/icon.svg");
});

test("next.config.js enables compression and sets security + cache headers", async () => {
  const nextConfig = require("../next.config");
  assert.equal(nextConfig.poweredByHeader, false);
  assert.equal(nextConfig.compress, true);
  const headerRules = await nextConfig.headers();
  assert.ok(headerRules.some((r) => r.headers.some((h) => h.key === "X-Content-Type-Options" && h.value === "nosniff")));
  assert.ok(headerRules.some((r) => r.source.includes("/api/") && r.headers.some((h) => h.key === "Cache-Control" && h.value === "no-store")));
});

test("Vercel Analytics is installed and wired into app/layout.jsx", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  assert.ok(pkg.dependencies["@vercel/analytics"]);
  const layout = fs.readFileSync(path.join(rootDir, "app", "layout.jsx"), "utf8");
  assert.match(layout, /@vercel\/analytics\/next/);
  assert.match(layout, /<Analytics\s*\/>/);
});

test("app/layout.jsx includes free AI chat and free chat CLI meta keywords", () => {
  const layout = fs.readFileSync(path.join(rootDir, "app", "layout.jsx"), "utf8");
  assert.match(layout, /free AI chat/i);
  assert.match(layout, /free chat CLI/i);
  assert.match(layout, /free Gemini chat/i);
});
