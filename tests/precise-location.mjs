// Precise-location and wider-coverage tests. Mocked services and a fake GPS:
// they prove UI behaviour, not live OpenStreetMap availability.
// ROAM_STUB_LEAFLET=1 runs offline with a Leaflet stand-in (map clicks are then skipped).
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.ROAM_ROOT ? path.resolve(process.env.ROAM_ROOT) : path.resolve(here, "..");
const mime = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };
const server = http.createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p === "/") p = "/index.html";
    const body = await readFile(path.join(root, p));
    res.writeHead(200, { "content-type": mime[path.extname(p)] || "text/plain" });
    res.end(body);
  } catch { res.writeHead(404); res.end("nf"); }
});
const stubLine = fs.readFileSync(path.join(here, "browser-features.mjs"), "utf8").split("\n").find((l) => l.startsWith("const LEAFLET_STUB"));
const LEAFLET_STUB = eval(stubLine.replace(/^const LEAFLET_STUB\s*=\s*/, "").replace(/;\s*$/, ""));

let core = [
  { type: "node", id: 1, lat: 27.7173, lon: 85.3241, tags: { amenity: "cafe", name: "Corner Cup" } },
  { type: "node", id: 2, lat: 27.7180, lon: 85.3250, tags: { amenity: "coffee_shop", name: "Bean There" } }
];
let extra = [
  { type: "node", id: 10, lat: 27.7176, lon: 85.3245, tags: { amenity: "fast_food", name: "Himalayan Cafe", cuisine: "coffee_shop" } },
  { type: "node", id: 11, lat: 27.7178, lon: 85.3246, tags: { shop: "coffee", name: "Roast House" } },
  { type: "node", id: 12, lat: 27.7179, lon: 85.3247, tags: { amenity: "restaurant", name: "Momo Place" } },
  { type: "node", id: 13, lat: 27.7181, lon: 85.3248, tags: { amenity: "pub", name: "Not a match" } }
];

const browser = await chromium.launch({ headless: true });
let failed = false;
const bodies = [];
async function open(geo, home) {
  const ctx = await browser.newContext();
  if (home) await ctx.addInitScript((h) => localStorage.setItem("roam-home-v1", JSON.stringify(h)), home);
  await ctx.addInitScript((g) => {
    window.__roamAllowSW = false;
    const real = navigator.geolocation;
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: {
      watchPosition(ok) { const ids = g.map((r, i) => setTimeout(() => ok({ coords: { latitude: r.lat, longitude: r.lon, accuracy: r.acc } }), 100 + i * 150)); return ids[0]; },
      clearWatch() {}, getCurrentPosition: real.getCurrentPosition.bind(real)
    } });
  }, geo);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => { if (r.url().includes("overpass-api.de") && r.method() === "POST") bodies.push(r.postData() || ""); });
  await page.route("https://overpass-api.de/**", (r) => {
    const q = decodeURIComponent((r.request().postData() || "").replace(/\+/g, " "));
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ elements: /fast_food/.test(q) ? extra : core }) });
  });
  for (const h of ["overpass.kumi.systems", "overpass.private.coffee", "photon.komoot.io", "nominatim.openstreetmap.org", "api.open-meteo.com", "t0.gstatic.com", "*.tile.openstreetmap.org", "fonts.googleapis.com", "fonts.gstatic.com"]) await page.route(`https://${h}/**`, (r) => r.abort());
  await page.route(/wikidata\.org|wikimedia\.org/, (r) => r.abort());
  if (process.env.ROAM_STUB_LEAFLET) await page.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await page.goto("http://127.0.0.1:4176/", { waitUntil: "domcontentloaded" });
  return { ctx, page, errors };
}

try {
  await new Promise((r) => server.listen(4176, "127.0.0.1", r));

  // 1. Poor reading first, then a precise one: the most accurate wins and is reported.
  let { ctx, page, errors } = await open([{ lat: 27.70, lon: 85.30, acc: 2400 }, { lat: 27.7172, lon: 85.3240, acc: 18 }]);
  await page.locator("#locateButton").click();
  await page.locator(".cafe-card").first().waitFor();
  await page.waitForFunction(() => /Location accuracy ±18 m/.test(document.getElementById("statusMessage").textContent));
  const status = await page.locator("#statusMessage").innerText();
  assert.match(status, /within 500 m/);
  assert.doesNotMatch(status, /may be off/);
  // The closest place is surfaced with a walking time and opens its sheet.
  const nearest = await page.locator(".nearest-card").innerText();
  assert.match(nearest, /Closest to you/);
  assert.match(nearest, /min on foot/);
  await page.locator(".nearest-card").click();
  await page.locator("#placeSheet").waitFor({ state: "visible" });
  await page.locator("#sheetClose").evaluate((e) => e.click());
  // Transparency: the search centre, accuracy and counts are shown, with OSM links.
  await page.locator(".search-info summary").click();
  const info = await page.locator(".search-info").innerText();
  assert.match(info, /27\.7172/);
  assert.match(info, /device accuracy ±18 m/);
  assert.match(info, /likely café/);
  assert.match(await page.locator('.search-info a[href*="edit?editor=id"]').getAttribute("href"), /#map=19\/27\.7172/);
  // Likely cafés mapped under other tags are included and labelled honestly.
  await page.waitForFunction(() => document.querySelectorAll(".cafe-card").length >= 5);
  const text = await page.locator("#cafeList").innerText();
  assert.match(text, /Himalayan Cafe/);
  assert.match(text, /Roast House/);
  assert.match(text, /Likely café/);
  assert.doesNotMatch(text, /Not a match/, "names that don't look like cafés are not guessed in");
  const q = decodeURIComponent(bodies.join("\n").replace(/\+/g, " "));
  assert.match(q, /fast_food/);
  assert.match(q, /"shop"~"\^\(coffee\|tea\)\$"/);
  await ctx.close();

  // 2. Only a rough fix: say so plainly and point to the exact-spot tool.
  ({ ctx, page, errors } = await open([{ lat: 27.7172, lon: 85.3240, acc: 3200 }]));
  await page.locator("#locateButton").click();
  await page.locator(".cafe-card").first().waitFor();
  await page.waitForFunction(() => /may be off/.test(document.getElementById("statusMessage").textContent), null, { timeout: 20000 });
  const rough = await page.locator("#statusMessage").innerText();
  assert.match(rough, /±3\.2 km/);
  assert.match(rough, /Pin my exact spot/);
  const warn = await page.locator(".loc-warning").innerText();
  assert.match(warn, /may be wrong/);
  assert.match(warn, /±3\.2 km/);
  await page.locator("#warnType").click();
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === "placeInput");
  await ctx.close();

  // 2b. A saved home spot replaces a rough device fix, and says so.
  ({ ctx, page, errors } = await open([{ lat: 27.74, lon: 85.30, acc: 4000 }], { lat: 27.7172, lon: 85.3240 }));
  await page.locator("#locateButton").click();
  await page.locator(".cafe-card").first().waitFor();
  await page.waitForFunction(() => /saved home spot/.test(document.getElementById("statusMessage").textContent), null, { timeout: 20000 });
  await page.locator(".search-info summary").click();
  assert.match(await page.locator(".search-info").innerText(), /27\.7172/);
  assert.match(await page.locator(".home-note").innerText(), /saved home spot/);
  assert.equal(await page.locator(".loc-warning").count(), 0, "no wrong-location warning when home is used");
  await page.locator("#forgetHome").click();
  assert.equal(await page.evaluate(() => localStorage.getItem("roam-home-v1")), null);
  await ctx.close();

  // 3. Pin my exact spot (needs real Leaflet for map clicks).
  if (!process.env.ROAM_STUB_LEAFLET) {
    ({ ctx, page, errors } = await open([{ lat: 27.7172, lon: 85.3240, acc: 20 }]));
    await page.locator("#locateButton").click();
    await page.locator(".cafe-card").first().waitFor();
    await page.locator("#pickSpot").click();
    assert.equal(await page.locator("#pickSpot").getAttribute("aria-pressed"), "true");
    await page.locator("#map").scrollIntoViewIfNeeded();
    await page.locator("#map").click({ position: { x: 200, y: 220 } });
    await page.waitForFunction(() => /your pinned spot/.test(document.getElementById("statusMessage").textContent));
    assert.equal(await page.locator("#pickSpot").getAttribute("aria-pressed"), "false");
    const ls = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
    assert.doesNotMatch(ls, /pinned spot/, "a pinned spot is never stored");
    await page.locator("#saveHome").click();
    assert.match(await page.evaluate(() => localStorage.getItem("roam-home-v1")), /"lat":/);
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  // 3b. Nearest mapped café far away: say so plainly and offer the fixes.
  const near = core, nearExtra = extra;
  extra = [];
  core = [{ type: "node", id: 50, lat: 27.7397, lon: 85.3240, tags: { amenity: "cafe", name: "Far Cup" } }];
  ({ ctx, page, errors } = await open([{ lat: 27.7172, lon: 85.3240, acc: 20 }]));
  await page.locator("#locateButton").click();
  await page.locator(".coverage-note").waitFor();
  const note = await page.locator(".coverage-note").innerText();
  assert.match(note, /2\.5 km/);
  assert.match(note, /Add it for yourself/);
  assert.match(await page.locator(".coverage-note a").getAttribute("href"), /openstreetmap\.org\/note\/new#map=18\/27\.7172/);
  await ctx.close();
  core = near;
  extra = nearExtra;

  // 4. Add a café you know (needs real Leaflet for map clicks) and the far-nearest notice.
  if (!process.env.ROAM_STUB_LEAFLET) {
    ({ ctx, page, errors } = await open([{ lat: 27.7172, lon: 85.3240, acc: 20 }]));
    await page.locator("#locateButton").click();
    await page.locator(".cafe-card").first().waitFor();
    await page.locator("#addPlaceBtn").click();
    await page.locator("#map").scrollIntoViewIfNeeded();
    await page.locator("#map").click({ position: { x: 200, y: 220 } });
    await page.locator("#addName").fill("Didi's Corner <b>x</b>");
    await page.locator("#addSave").click();
    await page.waitForFunction(() => /Added by you/.test(document.getElementById("cafeList").innerText));
    const list = await page.locator("#cafeList").innerText();
    assert.match(list, /Didi's Corner <b>x<\/b>/, "name rendered as text, not HTML");
    assert.equal(await page.locator("#cafeList .cafe-card b").count(), 0);
    const stored = await page.evaluate(() => localStorage.getItem("roam-mine-v1"));
    assert.match(stored, /Didi/);
    await page.reload({ waitUntil: "domcontentloaded" });
    assert.match(await page.evaluate(() => localStorage.getItem("roam-mine-v1")), /Didi/, "survives reload");
    await page.locator("#deleteData").click().catch(() => {});
    assert.deepEqual(errors, []);
    await ctx.close();
  }
  console.log("Precise-location tests passed: best-accuracy fix, accuracy disclosure, likely-café coverage, pin exact spot.");
} catch (e) { failed = true; console.error(e); }
finally { await browser.close(); server.close(); }
process.exit(failed ? 1 : 0);
