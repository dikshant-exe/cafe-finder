// Journal, focus timer, meet-in-the-middle and backup/restore. Mocked services only.
// ROAM_STUB_LEAFLET=1 runs offline with a Leaflet stand-in.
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
const places = { A: ["27.7000", "85.3000", "Alpha Town, Nepal"], B: ["27.7200", "85.3400", "Beta Town, Nepal"] };
const cafesData = { elements: [
  { type: "node", id: 1, lat: 27.7101, lon: 85.3201, tags: { amenity: "cafe", name: "Midway Cup" } },
  { type: "node", id: 2, lat: 27.7105, lon: 85.3205, tags: { amenity: "cafe", name: "Second Cup" } }
] };

let openMenu;
const browser = await chromium.launch({ headless: true });
let failed = false;
try {
  await new Promise((r) => server.listen(4177, "127.0.0.1", r));
  const ctx = await browser.newContext({ acceptDownloads: true });
  await ctx.addInitScript(() => { window.__roamAllowSW = false; });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("https://nominatim.openstreetmap.org/**", (r) => {
    const q = new URL(r.request().url()).searchParams.get("q") || "";
    const k = /alpha/i.test(q) ? "A" : /beta/i.test(q) ? "B" : "A";
    const [lat, lon, name] = places[k];
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ lat, lon, display_name: name, importance: 0.5, place_rank: 20, class: "place", type: "suburb" }]) });
  });
  await page.route("https://overpass-api.de/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(cafesData) }));
  for (const h of ["overpass.kumi.systems", "overpass.private.coffee", "photon.komoot.io", "api.open-meteo.com", "t0.gstatic.com", "*.tile.openstreetmap.org", "fonts.googleapis.com", "fonts.gstatic.com"]) await page.route(`https://${h}/**`, (r) => r.abort());
  await page.route(/wikidata\.org|wikimedia\.org/, (r) => r.abort());
  if (process.env.ROAM_STUB_LEAFLET) await page.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await page.goto("http://127.0.0.1:4177/#q=Alpha%20Town", { waitUntil: "domcontentloaded" });
  await page.locator(".cafe-card").first().waitFor();
  openMenu = async () => { const sm = page.locator(".more-menu summary"); await sm.evaluate((el) => el.scrollIntoView({ block: "center" })); if (!(await page.locator(".more-menu").evaluate((el) => el.open))) await sm.click(); };

  // Journal: log a visit with hostile text; it must render as text.
  await page.locator(".cafe-card", { hasText: "Midway Cup" }).click({ position: { x: 40, y: 20 } });
  await page.locator("#placeSheet").waitFor({ state: "visible" });
  await page.locator("#jDrink").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.locator("#jDrink").fill('Flat white <img src=x onerror="window.__j=1">');
  await page.locator("#jPrice").fill("250");
  await page.locator("#jRating").selectOption("4");
  await page.locator("#jForm button[type=submit]").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.locator("#jForm button[type=submit]").click();
  await page.waitForFunction(() => /logged/i.test(document.getElementById("placeSheet").innerText) && /1<\/b> visit|You have logged 1 visit/.test(document.getElementById("placeSheet").innerText) || /You have logged\s+1 visit/.test(document.getElementById("placeSheet").innerText));
  await openMenu();
  await page.locator("#openJournal").click();
  await page.locator("#jBody .j-stat").first().waitFor();
  const jt = await page.locator("#jBody").innerText();
  assert.match(jt, /Rs 250/);
  assert.match(jt, /Flat white <img/);
  assert.match(jt, /First sip/);
  assert.equal(await page.locator("#jBody img").count(), 0);
  assert.equal(await page.evaluate(() => window.__j), undefined);
  await page.locator("#jCurrency").fill("NPR");
  await page.locator("#jCurrency").dispatchEvent("change");
  assert.match(await page.locator("#jBody").innerText(), /NPR 250/);
  const [csv] = await Promise.all([page.waitForEvent("download"), page.locator("#jCsv").click()]);
  const csvText = fs.readFileSync(await csv.path(), "utf8");
  assert.match(csvText, /"Date","Place","Drink"/);
  assert.match(csvText, /"Midway Cup"/);
  // Spreadsheet formula injection is neutralised.
  assert.doesNotMatch(csvText, /,"=/);
  await page.locator("#jClose").click();

  // Focus timer with a fake clock.
  await page.clock.install();
  await openMenu();
  await page.locator("#openFocus").click();
  await page.locator('#fPresets [data-min="25"]').click();
  await page.locator("#fCustom").fill("1");
  await page.locator("#fStart").click();
  await page.clock.fastForward(30000);
  assert.match(await page.locator("#fClock").innerText(), /00:[23]\d/);
  await page.clock.fastForward(35000);
  await page.waitForFunction(() => /Session complete/.test(document.getElementById("fLog").textContent));
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("roam-focus-v1")))[0].minutes, 1);
  await page.locator("#fClose").click();

  // Meet in the middle.
  await page.locator("#meetButton").click();
  await page.locator("#mA").fill("Alpha Town");
  await page.locator("#mB").fill("Beta Town");
  await page.locator("#mGo").click();
  await page.waitForFunction(() => /midpoint between Alpha Town and Beta Town/.test(document.getElementById("statusMessage").textContent) && /km apart/.test(document.getElementById("statusMessage").textContent), null, { timeout: 20000 });
  assert.match(await page.locator("#sectionTitle").innerText(), /midpoint/i);

  // Backup and restore.
  const [dl] = await Promise.all([page.waitForEvent("download"), (async () => { await openMenu(); await page.locator("#backupData").click(); })()]);
  const backupPath = await dl.path();
  const backup = JSON.parse(fs.readFileSync(backupPath, "utf8"));
  assert.equal(backup.app, "roam");
  assert.ok(backup.data["roam-journal-v1"], "journal is in the backup");
  await page.evaluate(() => { localStorage.removeItem("roam-journal-v1"); });
  page.once("dialog", (d) => d.accept());
  await openMenu();
  await page.locator("#restoreFile").setInputFiles(backupPath);
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => !!localStorage.getItem("roam-journal-v1"));
  // A foreign file is rejected without touching anything.
  fs.writeFileSync("/tmp/not-a-backup.json", JSON.stringify({ app: "other", data: { "roam-journal-v1": "[]" } }));
  await page.locator("#restoreFile").setInputFiles("/tmp/not-a-backup.json");
  await page.waitForFunction(() => /isn.t a valid Roam backup/.test(document.getElementById("toasts").innerText));
  assert.match(await page.evaluate(() => localStorage.getItem("roam-journal-v1")), /Midway Cup/);
  assert.deepEqual(errors, []);
  console.log("Journal tests passed: journal and CSV, focus timer, meet in the middle, backup and restore.");
} catch (e) { failed = true; console.error(e); }
finally { await browser.close(); server.close(); }
process.exit(failed ? 1 : 0);
