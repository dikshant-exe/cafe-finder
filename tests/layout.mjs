// Layout checks: no horizontal scrolling at common phone/tablet/desktop widths, on every page.
// Mocked services only. Set ROAM_STUB_LEAFLET=1 to run offline.
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = process.env.ROAM_ROOT ? path.resolve(process.env.ROAM_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mime = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const server = http.createServer(async (req, res) => {
  try { let p = new URL(req.url, "http://x").pathname; if (p === "/") p = "/index.html";
    res.writeHead(200, { "content-type": mime[path.extname(p)] || "text/plain" }); res.end(await readFile(path.join(root, p))); }
  catch { res.writeHead(404); res.end("nf"); }
});
const STUB = `window.L=(function(){const c=()=>new Proxy(function(){},{get:(t,k)=>k==="getBounds"?()=>({pad:()=>({})}):c(),apply:()=>c()});return{map:()=>c(),tileLayer:()=>c(),marker:()=>c(),circleMarker:()=>c(),featureGroup:()=>c(),divIcon:()=>({})}})();`;
const data = { elements: Array.from({ length: 6 }, (_, i) => ({ type: "node", id: i + 1, lat: 27.718 + i / 1000, lon: 85.325, tags: { amenity: "cafe", name: i === 0 ? "A Very Long Cafe Name That Should Wrap Instead Of Pushing The Page Wider Than The Screen" : "Cafe " + i, internet_access: "wlan", opening_hours: "Mo-Su 08:00-21:00", website: "https://example.org/a/really/long/path/that/should/not/overflow/the/card/layout", description: "A very long unbroken description " + "x".repeat(80) } })) };

const browser = await chromium.launch();
let failed = false;
try {
  await new Promise((r) => server.listen(4176, "127.0.0.1", r));
  for (const width of [320, 375, 414, 768, 1280]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await ctx.newPage();
    const csp = [];
    page.on("console", (m) => { if (/Content.Security.Policy|Refused to/i.test(m.text())) csp.push(m.text()); });
    await page.route("https://nominatim.openstreetmap.org/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ lat: "27.7172", lon: "85.3240", display_name: "Thamel, Kathmandu, Nepal", importance: 0.5, place_rank: 20, class: "place", type: "suburb" }]) }));
    await page.route("https://overpass-api.de/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(data) }));
    await page.route(/overpass\.(kumi\.systems|private\.coffee)|photon\.komoot|wikidata|wikimedia|example\.org|tile\.openstreetmap|fonts\.(googleapis|gstatic)/, (r) => r.abort());
    if (process.env.ROAM_STUB_LEAFLET) await page.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
    const check = async (label) => {
      const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, bad: [...document.querySelectorAll("body *")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > document.documentElement.clientWidth + 1 && !e.closest(".filter-chips,.intent-bar,.compare-scroll,.leaflet-container,.skip-link,.toasts") && getComputedStyle(e).position !== "fixed"; }).slice(0, 4).map((e) => e.tagName + "." + e.className) }));
      assert.ok(m.sw <= m.cw + 1, `${label} @${width}px scrolls horizontally (${m.sw}>${m.cw}); culprits: ${m.bad.join(", ")}`);
    };
    for (const file of ["index.html", "privacy.html", "terms.html"]) { await page.goto("http://127.0.0.1:4176/" + file, { waitUntil: "domcontentloaded" }); if (file === "index.html") await page.waitForFunction(() => Boolean(window.L)); await check(file); }
    await page.goto("http://127.0.0.1:4176/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.L));
    await page.locator("#placeInput").fill("Thamel");
    await page.getByRole("button", { name: "Explore ↗" }).click();
    await page.getByText("6 places shown").waitFor();
    await page.addStyleTag({ content: "html{scroll-behavior:auto!important}*{animation:none!important;transition:none!important}" });
    await check("results");
    await page.locator(".cafe-card").first().click({ position: { x: 30, y: 20 } });
    await page.locator("#placeSheet").waitFor({ state: "visible" });
    await check("place sheet");
    await page.keyboard.press("Escape");
    await page.locator(".compare-toggle").nth(0).click(); await page.locator(".compare-toggle").nth(1).click(); await page.locator("#comparePanel table").waitFor();
    await check("compare");
    if (width <= 820) {
      assert.equal(await page.locator("#siteNav").isHidden(), true, "menu closed by default on mobile");
      await page.locator("#navToggle").click();
      assert.equal(await page.locator("#siteNav").isVisible(), true);
      assert.equal(await page.locator("#navToggle").getAttribute("aria-expanded"), "true");
      await page.locator("#siteNav a", { hasText: "Privacy" }).click();
      await page.waitForURL("**/privacy.html");
    } else assert.equal(await page.locator("#navToggle").isHidden(), true, "no hamburger on desktop");
    assert.deepEqual(csp, [], "no Content-Security-Policy violations");
    await ctx.close();
  }
  console.log("Layout tests passed: no horizontal scroll at 320/375/414/768/1280px on all pages, mobile menu works, no CSP violations.");
} catch (e) { failed = true; console.error(e); }
finally { await browser.close(); server.close(); }
process.exit(failed ? 1 : 0);
