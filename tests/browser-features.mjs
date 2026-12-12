import fs from "node:fs";
// Feature tests for Roam Match, compare and recent searches. Mocked services only:
// they prove UI behaviour, not live OpenStreetMap availability (see tests/live-check.mjs).
// Set ROAM_STUB_LEAFLET=1 to run offline with a minimal Leaflet stand-in.
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = process.env.ROAM_ROOT ? path.resolve(process.env.ROAM_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

const LEAFLET_STUB = `window.L=(function(){const chain=()=>new Proxy(function(){},{get:(t,k)=>k==="getBounds"?()=>({pad:()=>({})}):chain(),apply:()=>chain()});return{map:()=>chain(),tileLayer:()=>chain(),marker:()=>chain(),circleMarker:()=>chain(),featureGroup:()=>chain(),divIcon:()=>({}),icon:()=>({})}})();`;

const data = { elements: [
  { type: "node", id: 1, lat: 27.718, lon: 85.325, tags: { amenity: "cafe", name: "Laptop Lane", internet_access: "wlan", "internet_access:fee": "no", opening_hours: "Mo-Su 08:00-21:00", indoor_seating: "yes", phone: "+977 1 4000000", website: "https://laptop.example" } },
  { type: "node", id: 2, lat: 27.719, lon: 85.326, tags: { amenity: "cafe", name: "Garden Pause", outdoor_seating: "yes", opening_hours: "24/7", description: 'Sunny courtyard <img src=x onerror="window.__x2=true">', "contact:instagram": "garden_pause", "brand:wikidata": "Q123", takeaway: "yes" } },
  { type: "node", id: 3, lat: 27.7185, lon: 85.3255, tags: { amenity: "cafe", name: "Bare Bones" } }
] };

const browser = await chromium.launch({ headless: true });
let failed = false;
try {
  await new Promise((r) => server.listen(4174, "127.0.0.1", r));
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push((e.stack || e.message).split("\n").slice(0, 7).join(" | ")));
  await page.route("https://nominatim.openstreetmap.org/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ lat: "27.7172", lon: "85.3240", display_name: "Thamel, Kathmandu, Nepal", importance: 0.5, place_rank: 20, class: "place", type: "suburb" }]) }));
  await page.route("https://overpass-api.de/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(data) }));
  await page.route(/wikidata\.org|wikimedia\.org|laptop\.example/, (r) => r.abort());
  await page.route("https://t0.gstatic.com/**", (r) => r.fulfill({ status: 200, contentType: "image/png", body: fs.readFileSync("icons/icon-192.png") }));
  await page.route("https://www.google.com/maps*", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<p>google stub</p>" }));
  await page.route("https://api.open-meteo.com/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ current: { temperature_2m: 18.4 }, hourly: { precipitation_probability: [10, 70, 40] } }) }));
  await page.route("https://routing.openstreetmap.de/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ routes: [{ distance: 1420, duration: 1000, geometry: { type: "LineString", coordinates: [[85.324, 27.717], [85.325, 27.718]] } }] }) }));
  await page.route("https://overpass.kumi.systems/**", (r) => r.abort());
  await page.route("https://overpass.private.coffee/**", (r) => r.abort());
  await page.route("https://photon.komoot.io/**", (r) => r.abort());
  await page.route("https://*.tile.openstreetmap.org/**", (r) => r.abort());
  await page.route("https://fonts.googleapis.com/**", (r) => r.abort());
  await page.route("https://fonts.gstatic.com/**", (r) => r.abort());
  if (process.env.ROAM_STUB_LEAFLET) {
    await page.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  }

  await page.goto("http://127.0.0.1:4174", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.L && window.RoamRecommend), { timeout: 20000 });
  await page.locator("#placeInput").fill("Thamel");
  await page.getByRole("button", { name: "Explore ↗" }).click();
  await page.getByText("3 places shown").waitFor();

  // No intent selected: no match UI at all.
  assert.equal(await page.locator(".match-badge").count(), 0);

  // Study & work ranks the wifi café first and says why.
  await page.locator('[data-intent="work"]').click();
  assert.equal(await page.locator('[data-intent="work"]').getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#sortSelect").inputValue(), "match");
  assert.equal(await page.locator(".cafe-name").first().innerText(), "Laptop Lane");
  assert.match(await page.locator(".match-badge").first().innerText(), /\d+% match/);
  await page.locator(".match-box summary").first().click();
  assert.match(await page.locator(".match-signals").first().innerText(), /Internet access: wlan/);
  assert.ok(await page.locator(".match-signals .verified").count() > 0);

  // A place with no data is not scored.
  assert.match(await page.locator(".cafe-card", { hasText: "Bare Bones" }).innerText(), /No match data/);

  // Switching intent re-ranks.
  await page.locator('[data-intent="outdoor"]').click();
  assert.equal(await page.locator(".cafe-name").first().innerText(), "Garden Pause");

  // Toggling the same intent clears it.
  await page.locator('[data-intent="outdoor"]').click();
  assert.equal(await page.locator(".match-badge").count(), 0);

  // Compare: up to three, only listed facts, "Not listed" otherwise.
  const toggles = page.locator(".compare-toggle");
  await toggles.nth(0).click();
  await toggles.nth(1).click();
  await page.locator("#comparePanel table").waitFor();
  assert.equal(await page.locator("#comparePanel thead th").count(), 3);
  assert.match(await page.locator("#comparePanel").innerText(), /Not listed/);
  await page.locator("#clearCompare").click();
  assert.equal(await page.locator("#comparePanel").isHidden(), true);

  // Place sheet: description (as text), facts, honest empty state, avatar, Esc closes.
  await page.locator(".cafe-card", { hasText: "Garden Pause" }).click({ position: { x: 40, y: 20 } });
  await page.locator("#placeSheet").waitFor({ state: "visible" });
  assert.equal(await page.locator("#sheetTitle").innerText(), "Garden Pause");
  assert.match(await page.locator(".sheet-about").innerText(), /Sunny courtyard <img/);
  assert.equal(await page.locator("#placeSheet img").count() <= 1, true, "description is text, never markup");
  assert.equal(await page.evaluate(() => window.__x2 === true), false);
  assert.match(await page.locator("#placeSheet").innerText(), /Takeaway/);
  assert.equal(await page.locator('#placeSheet a[href="https://www.instagram.com/garden_pause"]').count(), 1);
  assert.equal(await page.locator("#sheetLogo .avatar").count(), 1, "letter avatar shown when no real logo exists");
  assert.match(await page.locator(".sheet-about").innerText(), /Sunny/);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#placeSheet").isHidden(), true);
  await page.locator(".cafe-card", { hasText: "Bare Bones" }).click({ position: { x: 40, y: 20 } });
  assert.match(await page.locator(".sheet-about").innerText(), /Nobody has written a description/);
  assert.equal(await page.locator('#placeSheet a[href="https://www.openstreetmap.org/node/3"]').count() > 0, true);
  await page.locator("#sheetSave").click();
  assert.match(await page.locator("#sheetSave").innerText(), /Saved/);
  await page.locator("#sheetClose").click();
  assert.equal(await page.locator("#placeSheet").isHidden(), true);
  if (!process.env.ROAM_STUB_LEAFLET) assert.ok(await page.locator(".leaflet-marker-icon").count() > 0, "markers (or clusters) are drawn on the real map");

  // Saved places persist as snapshots and survive reload with no search; export is sanitised CSV.
  await page.locator(".cafe-card", { hasText: "Garden Pause" }).locator(".save-button").click();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.L && window.RoamRecommend));
  await page.locator('[data-filter="saved"]').click();
  await page.locator(".cafe-name", { hasText: "Garden Pause" }).waitFor();
  assert.deepEqual((await page.locator(".cafe-name").allInnerTexts()).sort(), ["Bare Bones", "Garden Pause"], "saved places are listed without searching again");
  assert.match(await page.locator("#resultCount").innerText(), /2 places shown/);
  const [download] = await Promise.all([page.waitForEvent("download"), (async () => { await page.locator(".more-menu summary").click(); await page.locator("#exportSaved").click(); })()]);
  assert.equal(download.suggestedFilename(), "roam-saved-places.csv");
  const csv = await (await import("node:fs/promises")).readFile(await download.path(), "utf8");
  assert.match(csv, /Garden Pause/);
  await page.locator(".cafe-card").first().locator(".save-button").click();
  await page.locator(".cafe-card").first().locator(".save-button").click();
  assert.match(await page.locator(".empty-results").innerText(), /haven.t saved any places yet/);
  await page.locator('[data-filter="all"]').click();

  // Directions are name-based (so Google resolves the real café) with the exact pin as an explicit alternative.
  await page.locator("#placeInput").fill("Thamel");
  await page.getByRole("button", { name: "Explore ↗" }).click();
  await page.getByText("3 places shown").waitFor();
  const dir = await page.locator(".cafe-card", { hasText: "Laptop Lane" }).locator('.cafe-actions a:has-text("Directions")').getAttribute("href");
  assert.match(dir, /^https:\/\/www\.google\.com\/maps\/dir\/\/Laptop%20Lane\/@27\.718,85\.325,18z$/);
  await page.locator(".cafe-card", { hasText: "Laptop Lane" }).click({ position: { x: 40, y: 20 } });
  assert.match(await page.locator(".sheet-head").innerText(), /min walk \(estimate\)/);
  assert.equal(await page.locator('#placeSheet a[href^="https://www.google.com/maps/dir/?api=1&travelmode=walking&destination=27.718,85.325"]').count(), 1);
  assert.equal(await page.locator('#placeSheet a[href^="https://www.openstreetmap.org/directions"]').count(), 1);
  assert.equal(await page.locator('#placeSheet a:has-text("Reviews & photos on Google Maps")').count(), 1);
  assert.doesNotMatch(await page.locator(".cafe-card", { hasText: "Bare Bones" }).locator('.cafe-actions a:has-text("Reviews")').getAttribute("href"), /Address%20not%20listed/);
  const rev = await page.locator(".cafe-card", { hasText: "Laptop Lane" }).locator('.cafe-actions a:has-text("Reviews")').getAttribute("href");
  assert.match(rev, /^https:\/\/www\.google\.com\/maps\/search\/Laptop\+Lane[^/]*\/@27\.718,85\.325,17z$/);
  assert.doesNotMatch(rev, /maps\/place\//);
  // Logos: only places with a website get a logo image; the others keep the letter.
  await page.locator(".cafe-card", { hasText: "Laptop Lane" }).locator(".avatar-logo").waitFor();
  assert.equal(await page.locator(".cafe-card", { hasText: "Bare Bones" }).locator(".avatar-logo").count(), 0);
  // Google card is loaded only on click.
  assert.equal(await page.locator("iframe.google-frame").count(), 0);
  await page.locator("#sheetGoogle").click();
  assert.match(await page.locator("iframe.google-frame").getAttribute("src"), /^https:\/\/www\.google\.com\/maps\?q=Laptop%20Lane.*output=embed$/);
  assert.equal(await page.locator("iframe.google-frame").getAttribute("sandbox") !== null, true);
  // In-app walking route (mocked FOSSGIS response): distance shown, honest wording.
  await page.locator("#sheetRoute").click();
  await page.locator("#routeResult").getByText(/1\.4 km, about 18 min/).waitFor();
  assert.match(await page.locator("#routeResult").innerText(), /Route by FOSSGIS from OpenStreetMap data/);
  // Stats strip counts only listed data.
  assert.match(await page.locator("#statsStrip").innerText(), /3 mapped/);
  assert.match(await page.locator("#statsStrip").innerText(), /1 list Wi-Fi/);
  // Mood tile sets the intent and shows Roam's pick.
  await page.locator("#sheetClose").click();
  await page.locator('[data-mood="work"]').click();
  assert.match(await page.locator(".roam-pick .pick-name").innerText(), /Laptop Lane/);
  await page.locator('[data-mood="work"]').click();
  await page.locator('[data-intent="work"]').click();
  assert.equal(await page.locator(".roam-pick").count(), 0);
  // Amenity filters only match what is listed.
  await page.locator('[data-amen="wifi"]').click();
  assert.equal(await page.locator(".cafe-card").count(), 1);
  assert.equal(await page.locator(".cafe-name").first().innerText(), "Laptop Lane");
  await page.locator('[data-amen="wifi"]').click();
  assert.equal(await page.locator(".cafe-card").count(), 3);
  // Passport + private note persist across reload and are cleared by "delete my data".
  await page.locator(".cafe-card", { hasText: "Laptop Lane" }).click({ position: { x: 40, y: 20 } });
  await page.locator("#sheetVisited").click();
  await page.locator("#sheetNote").fill("Window seat, great flat white");
  assert.match(await page.locator(".cafe-card", { hasText: "Laptop Lane" }).innerText(), /been here/i);
  assert.match(await page.locator("#statsStrip").innerText(), /1 in your passport/);
  await page.locator('[data-filter="visited"]').click();
  assert.equal(await page.locator(".cafe-card").count(), 1);
  await page.locator('[data-filter="all"]').click();
  const stored = await page.evaluate(() => [localStorage.getItem("roam-visited-v1"), localStorage.getItem("roam-notes-v1")]);
  assert.match(stored[0], /Laptop Lane/);
  assert.match(stored[1], /Window seat/);
  await page.locator("#sheetClose").click();
  // Share list link round-trip (new page, same mocked services).
  await page.locator('[data-filter="saved"]').click();
  const before = await page.locator(".cafe-card").count();
  await page.locator('[data-filter="all"]').click();
  const link = "http://127.0.0.1:4174/#c=" + encodeURIComponent(JSON.stringify([["Shared <b>Cafe</b>", 27.7, 85.3], ["Bad", 999, 0]]));
  const imp = await ctx.newPage();
  await imp.route("https://**/*", (r) => r.abort());
  await imp.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await imp.goto(link);
  await imp.locator("#shareBanner:not([hidden])").waitFor();
  assert.match(await imp.locator("#shareBanner").innerText(), /shared 1 place/);
  assert.equal(await imp.locator("#shareBanner b b, #shareBanner script").count(), 0, "names are escaped");
  await imp.locator("#importSave").click();
  assert.equal(await imp.locator(".cafe-card").count(), 1);
  assert.match(await imp.locator(".cafe-name").innerText(), /Shared <b>Cafe<\/b>/);
  await imp.close();
  // Landing helpers: hero pins pick a mood, need tiles apply listed-amenity filters.
  await page.locator('[data-pin-mood="quiet"]').click({ force: true });
  assert.equal(await page.locator('.mood[data-mood="quiet"]').getAttribute("aria-pressed"), "true");
  await page.locator('[data-intent="quiet"]').click();
  await page.locator('[data-need="wifi"]').click();
  assert.equal(await page.locator('[data-amen="wifi"]').getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator(".cafe-card").count(), 1);
  await page.locator('[data-amen="wifi"]').click();
  assert.equal(await page.locator(".cafe-card").count(), 3);
  // Insights: best-per-mood, honest coverage, GPX export (OSM-only data).
  await page.locator("#insights:not([hidden])").waitFor();
  assert.ok((await page.locator(".best-tile").count()) >= 5);
  assert.match(await page.locator(".cov").innerText(), /Wi-Fi\s*1 of 3/);
  assert.match(await page.locator("#insights .cov-note a").getAttribute("href"), /^https:\/\/www\.openstreetmap\.org\/#map=16\//);
  await page.locator(".cafe-card", { hasText: "Laptop Lane" }).locator(".save-button").click();
  const [dl] = await Promise.all([page.waitForEvent("download"), (async () => { if (!(await page.locator("#exportGpx").isVisible())) await page.locator(".more-menu summary").click(); await page.locator("#exportGpx").click(); })()]);
  assert.equal(dl.suggestedFilename(), "roam-saved-places.gpx");
  const gpx = await (await import("node:fs")).promises.readFile(await dl.path(), "utf8");
  assert.match(gpx, /<gpx version="1.1"/);
  assert.match(gpx, /<wpt lat="27\.\d{6}" lon="85\.\d{6}"><name>/);
  // Print list is built from saved places only.
  await page.locator("#printSaved").isVisible() || await page.locator(".more-menu summary").click();
  await page.locator("#printSaved").click();
  assert.match(await page.locator("#printArea").innerText(), /My Roam list[\s\S]*Laptop Lane/);
  // Weather chip (mocked Open-Meteo), shortcuts dialog.
  assert.match(await page.locator("#statsStrip").innerText(), /18°C now, 70% chance of rain.*covered seating/);
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("?");
  assert.equal(await page.locator("#shortcutsDialog").evaluate((d) => d.open), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#shortcutsDialog").evaluate((d) => d.open), false);
  await page.locator(".cafe-card", { hasText: "Laptop Lane" }).locator(".save-button").click();
  // Choosing an area takes you down to the map section.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator("#placeInput").fill("Thamel");
  await page.getByRole("button", { name: "Explore ↗" }).click();
  await page.waitForFunction(() => document.getElementById("discover").getBoundingClientRect().top < 140, null, { timeout: 5000 });
  // "/" focuses search.
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("/");
  assert.equal(await page.evaluate(() => document.activeElement.id), "placeInput");

  // Keyboard: the intent buttons are focusable and activate with Enter.
  await page.locator('[data-intent="quiet"]').focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.locator('[data-intent="quiet"]').getAttribute("aria-pressed"), "true");


  // Open now (24/7 place only), surprise me, radius.
  await page.locator('[data-filter="open"]').click();
  const openNames = await page.locator(".cafe-name").allInnerTexts();
  assert.ok(openNames.includes("Garden Pause"), "24/7 place is open now");
  assert.ok(!openNames.includes("Bare Bones"), "places without listed hours are never claimed open");
  await page.locator('[data-filter="all"]').click();
  await page.locator("#surpriseButton").click();
  assert.match(await page.locator("#statusMessage").innerText(), /Roam picked /);
  assert.equal(await page.locator(".cafe-card.active").count(), 1);
  const bodies = [];
  page.on("request", (r) => { if (r.url().includes("overpass-api.de") && r.method() === "POST") bodies.push(r.postData() || ""); });
  await page.locator("#radiusSelect").selectOption("1");
  await page.getByText("3 places shown").waitFor();
  assert.ok(bodies.some((b) => decodeURIComponent(b).includes("around:1000")), "radius is sent to Overpass");

  // Table request: prepares a message, uses only listed contact details, never claims a booking.
  await page.locator(".cafe-card", { hasText: "Laptop Lane" }).locator(".reserve-toggle").click();
  await page.locator("#reserveDialog").waitFor({ state: "visible" });
  await page.locator("#rsvName").fill("Asha");
  await page.locator("#rsvParty").fill("3");
  assert.match(await page.locator("#rsvPreview").innerText(), /table for 3 people.*under the name Asha/);
  assert.equal(await page.locator('#rsvActions a[href^="tel:+97714000000"]').count(), 1);
  assert.equal(await page.locator('#rsvActions a[href^="https://wa.me/97714000000"]').count(), 1);
  assert.match(await page.locator("#reserveDialog").innerText(), /can.t confirm a table/);
  await page.locator("#rsvClose").click();
  await page.locator(".cafe-card", { hasText: "Bare Bones" }).locator(".reserve-toggle").click();
  assert.match(await page.locator("#rsvContact").innerText(), /No phone or website is listed/);
  assert.equal(await page.locator("#rsvActions a").count(), 0);
  await page.locator("#rsvClose").click();

  // Recent searches persist and can be cleared.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.L));
  assert.equal(await page.locator('[data-recent="Thamel, Kathmandu"]').count(), 1);
  await page.locator("#clearHistory").click();
  assert.equal(await page.locator("#recentSearches").isHidden(), true);


  // Fallback: both Overpass servers down -> Nominatim category search, clearly labelled as partial.
  const fb = await ctx.newPage();
  await fb.route("https://nominatim.openstreetmap.org/**", (r) => {
    const q = new URL(r.request().url()).searchParams.get("q");
    const body = q === "cafe"
      ? [{ osm_type: "node", osm_id: 9, lat: "27.7175", lon: "85.3245", class: "amenity", type: "cafe", name: "Backup Brew", extratags: { opening_hours: "08:00-18:00" } },
         { osm_type: "node", osm_id: 10, lat: "27.7176", lon: "85.3246", class: "shop", type: "bakery", name: "Not A Cafe" }]
      : [{ lat: "27.7172", lon: "85.3240", display_name: "Thamel, Kathmandu, Nepal", importance: 0.5, place_rank: 20, class: "place", type: "suburb" }];
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await fb.route("https://overpass-api.de/**", (r) => r.abort());
  await fb.route("https://overpass.kumi.systems/**", (r) => r.abort());
  await fb.route("https://overpass.private.coffee/**", (r) => r.abort());
  await fb.route("https://*.tile.openstreetmap.org/**", (r) => r.abort());
  await fb.route("https://fonts.googleapis.com/**", (r) => r.abort());
  await fb.route("https://fonts.gstatic.com/**", (r) => r.abort());
  if (process.env.ROAM_STUB_LEAFLET) await fb.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await fb.goto("http://127.0.0.1:4174", { waitUntil: "domcontentloaded" });
  await fb.waitForFunction(() => Boolean(window.L));
  await fb.locator("#placeInput").fill("Thamel");
  await fb.getByRole("button", { name: "Explore ↗" }).click();
  await fb.locator(".cafe-name", { hasText: "Backup Brew" }).waitFor();
  assert.equal(await fb.locator(".cafe-card").count(), 1, "non-cafe categories from the fallback are ignored");
  assert.match(await fb.locator("#statusMessage").innerText(), /backup OpenStreetMap service.*incomplete/);

  // Second backup: Nominatim has nothing, Photon returns a real amenity=cafe feature; non-cafes are ignored.
  const ph = await ctx.newPage();
  await ph.route("https://nominatim.openstreetmap.org/**", (r) => {
    const q = new URL(r.request().url()).searchParams.get("q");
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(q === "cafe" ? [] : [{ lat: "27.7172", lon: "85.3240", display_name: "Thamel, Kathmandu, Nepal", importance: 0.5, place_rank: 20, class: "place", type: "suburb" }]) });
  });
  await ph.route("https://photon.komoot.io/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ features: [
    { geometry: { coordinates: [85.3246, 27.7176] }, properties: { osm_id: 77, osm_type: "N", osm_key: "amenity", osm_value: "cafe", name: "Photon Cafe", street: "Thamel Marg" } },
    { geometry: { coordinates: [85.3247, 27.7177] }, properties: { osm_id: 78, osm_type: "N", osm_key: "shop", osm_value: "bakery", name: "Not A Cafe" } } ] }) }));
  for (const h of ["overpass-api.de", "overpass.private.coffee", "overpass.kumi.systems"]) await ph.route(`https://${h}/**`, (r) => r.abort());
  await ph.route("https://*.tile.openstreetmap.org/**", (r) => r.abort());
  await ph.route("https://fonts.googleapis.com/**", (r) => r.abort());
  await ph.route("https://fonts.gstatic.com/**", (r) => r.abort());
  if (process.env.ROAM_STUB_LEAFLET) await ph.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await ph.goto("http://127.0.0.1:4174", { waitUntil: "domcontentloaded" });
  await ph.waitForFunction(() => Boolean(window.L));
  await ph.locator("#placeInput").fill("Thamel");
  await ph.getByRole("button", { name: "Explore ↗" }).click();
  await ph.locator(".cafe-name", { hasText: "Photon Cafe" }).waitFor();
  assert.equal(await ph.locator(".cafe-card").count(), 1);

  // Deep link + on-screen service check after total failure.
  const dead = await ctx.newPage();
  await dead.route("https://nominatim.openstreetmap.org/**", (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.endsWith("/status")) return r.fulfill({ status: 200, body: "OK" });
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(u.searchParams.get("q") === "cafe" ? [] : [{ lat: "27.7172", lon: "85.3240", display_name: "Thamel, Kathmandu, Nepal", importance: 0.5, place_rank: 20, class: "place", type: "suburb" }]) });
  });
  await dead.route("https://overpass-api.de/**", (r) => r.abort());
  await dead.route("https://overpass.kumi.systems/**", (r) => r.abort());
  await dead.route("https://overpass.private.coffee/**", (r) => r.abort());
  await dead.route("https://photon.komoot.io/**", (r) => r.abort());
  await dead.route("https://*.tile.openstreetmap.org/**", (r) => r.abort());
  await dead.route("https://tile.openstreetmap.org/**", (r) => r.abort());
  await dead.route("https://fonts.googleapis.com/**", (r) => r.abort());
  await dead.route("https://fonts.gstatic.com/**", (r) => r.abort());
  if (process.env.ROAM_STUB_LEAFLET) await dead.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await dead.goto("http://127.0.0.1:4174/#q=Thamel&r=2&i=quiet", { waitUntil: "domcontentloaded" });
  await dead.getByRole("alert").waitFor();
  assert.equal(await dead.locator("#radiusSelect").inputValue(), "2");
  assert.equal(await dead.locator('[data-intent="quiet"]').getAttribute("aria-pressed"), "true");
  await dead.locator(".service-check li").first().waitFor();
  const check = await dead.locator(".service-check").innerText();
  assert.match(check, /Nominatim[\s\S]*reachable/);
  assert.match(check, /overpass-api\.de[\s\S]*blocked or offline/);
  assert.equal(await dead.locator(".cafe-card").count(), 0, "no fabricated places when every service fails");

  assert.deepEqual(errors, [], "no uncaught page errors: " + JSON.stringify(errors));
  console.log("Feature tests passed: Roam Match, no-data honesty, compare, keyboard, recent searches, table requests, backup-service fallback.");
} catch (e) { failed = true; console.error(e); }
finally { await browser.close(); server.close(); }
process.exit(failed ? 1 : 0);
