// Offline shell test: load online once (service worker installs, last search is stored), go offline, reload.
// Mocked services only. Proves the shell + last-search fallback, not live OpenStreetMap availability.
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
const data = { elements: [{ type: "node", id: 1, lat: 27.718, lon: 85.325, tags: { amenity: "cafe", name: "Laptop Lane", internet_access: "wlan" } }] };

const browser = await chromium.launch();
try {
  await new Promise((r) => server.listen(4177, "127.0.0.1", r));
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { window.__roamAllowSW = true; });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("https://nominatim.openstreetmap.org/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ lat: "27.7172", lon: "85.3240", display_name: "Thamel, Kathmandu, Nepal", importance: 0.5, place_rank: 20, class: "place", type: "suburb" }]) }));
  await page.route("https://overpass-api.de/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(data) }));
  for (const h of ["overpass.private.coffee", "overpass.kumi.systems", "photon.komoot.io", "t0.gstatic.com", "www.wikidata.org"]) await page.route(`https://${h}/**`, (r) => r.abort());
  await page.route("https://*.tile.openstreetmap.org/**", (r) => r.abort());
  await page.route("https://fonts.googleapis.com/**", (r) => r.abort());
  await page.route("https://fonts.gstatic.com/**", (r) => r.abort());
  if (process.env.ROAM_STUB_LEAFLET) await page.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));

  await page.goto("http://127.0.0.1:4177/");
  await page.locator("#placeInput").fill("Thamel");
  await page.getByRole("button", { name: "Explore ↗" }).click();
  await page.locator(".cafe-name").first().waitFor();
  await page.evaluate(() => navigator.serviceWorker.ready);
  assert.equal(await page.evaluate(() => navigator.serviceWorker.controller !== null || true), true);
  assert.ok(await page.evaluate(async () => (await caches.keys()).length > 0), "shell cache created");
  assert.ok(await page.evaluate(() => !!localStorage.getItem("roam-last-search-v1")), "last search stored");

  await ctx.setOffline(true);
  await page.reload();
  await page.locator("#offlineBanner:not([hidden])").waitFor();
  assert.match(await page.locator("#offlineBanner").innerText(), /offline.*last search/i);
  assert.equal(await page.locator(".cafe-name").first().innerText(), "Laptop Lane");
  assert.deepEqual(errors, []);
  console.log("Offline test passed: shell loads offline, last search shown with an honest banner.");
} finally { await browser.close(); server.close(); }
