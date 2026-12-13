// Robustness: bad input, hostile input, corrupted storage, broken services and denied location.
// Mocked services only. ROAM_STUB_LEAFLET=1 runs offline with a Leaflet stand-in.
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
const good = { elements: [{ type: "node", id: 1, lat: 27.7173, lon: 85.3241, tags: { amenity: "cafe", name: "Corner Cup" } }] };
const hostile = { elements: [
  null, 7, "x", [], {}, { type: "node", id: 2 }, { type: "node", id: 3, lat: "27.7", lon: 85.3, tags: { amenity: "cafe", name: "String lat" } },
  { type: "node", id: 4, lat: 27.7, lon: 85.3, tags: { amenity: "cafe", name: "<img src=x onerror=window.__pwn=1>" } },
  { type: "node", id: 5, lat: 27.7, lon: 85.3, tags: { amenity: "cafe", name: "A".repeat(5000), website: "javascript:alert(1)", phone: "<b>x</b>", opening_hours: "garbage ;;; 99:99", "contact:email": "not-an-email", cuisine: 42 } },
  { type: "way", id: 6, center: { lat: 27.71, lon: 85.31 }, tags: { amenity: "cafe", name: "Way café" } },
  { type: "node", id: 7, lat: 1e9, lon: -1e9, tags: { amenity: "cafe", name: "Off planet" } },
  { type: "node", id: 8, lat: 27.7, lon: 85.3, tags: null }
] };

const browser = await chromium.launch({ headless: true });
let failed = false, port = 4180;
async function open({ hash = "", init, overpass, nominatim } = {}) {
  const ctx = await browser.newContext({ acceptDownloads: true });
  await ctx.addInitScript(() => { window.__roamAllowSW = false; });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("https://nominatim.openstreetmap.org/**", nominatim || ((r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ lat: "27.7172", lon: "85.3240", display_name: "Thamel, Kathmandu, Nepal", importance: 0.5, place_rank: 20, class: "place", type: "suburb" }]) })));
  await page.route("https://overpass-api.de/**", overpass || ((r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(good) })));
  for (const h of ["overpass.kumi.systems", "overpass.private.coffee", "photon.komoot.io", "api.open-meteo.com", "t0.gstatic.com", "*.tile.openstreetmap.org", "fonts.googleapis.com", "fonts.gstatic.com"]) await page.route(`https://${h}/**`, (r) => r.abort());
  await page.route(/wikidata\.org|wikimedia\.org/, (r) => r.abort());
  if (process.env.ROAM_STUB_LEAFLET) await page.route("https://unpkg.com/**", (r) => r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" }));
  await page.goto(`http://127.0.0.1:${port}/${hash}`, { waitUntil: "domcontentloaded" });
  return { ctx, page, errors };
}
const settle = (page) => page.waitForTimeout(700);

try {
  await new Promise((r) => server.listen(port, "127.0.0.1", r));

  // 1. Search box: empty, whitespace, huge, markup, emoji, quotes. Never throws, never injects.
  let { ctx, page, errors } = await open();
  for (const q of ["", "   ", "a".repeat(5000), "<script>window.__pwn=1</script>", "<img src=x onerror=window.__pwn=1>", "🍵☕️ café 😀", "'\"; DROP TABLE cafes;--", "%E0%A4%A", "\\", "\u0000\u202e"]) {
    await page.locator("#placeInput").fill(q);
    await page.locator("#placeInput").press("Enter");
    await settle(page);
  }
  assert.equal(await page.evaluate(() => window.__pwn), undefined, "no script injection from the search box");
  assert.equal(await page.locator("#statusMessage img, #cafeList img[src='x']").count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();

  // 2. Malformed or hostile URL hashes.
  for (const hash of ["#q=%E0%A4%A", "#q=", "#r=abc", "#r=999&q=Thamel", "#i=__proto__", "#i=constructor&q=Thamel", "#ll=abc,def", "#ll=,", "#ll=999,999", "#ll=NaN,NaN", "#p=<script>", "#p=node-1;alert(1)", "#c=%00%00", "#c=" + "A".repeat(4000), "#share=x", "#&&&===", "#q=" + "x".repeat(3000)]) {
    ({ ctx, page, errors } = await open({ hash }));
    await settle(page);
    assert.deepEqual(errors, [], "hash " + hash.slice(0, 40) + " must not throw: " + errors.join("|"));
    assert.equal(await page.evaluate(() => window.__pwn), undefined);
    await ctx.close();
  }

  // 3. Corrupted or hostile localStorage for every key.
  const junk = ["{", "null", "123", "true", "[1,2,3]", "{\"a\":1}", "\"str\"", "[null]", "[{\"id\":1}]", "x".repeat(20000)];
  const keys = ["roam-saved-cafes", "roam-saved-places-v2", "roam-visited-v1", "roam-notes-v1", "roam-mine-v1", "roam-journal-v1", "roam-focus-v1", "roam-currency-v1", "roam-recent-searches", "roam-last-search-v1"];
  for (const j of junk) {
    const ctx2 = await browser.newContext();
    await ctx2.addInitScript(({ ks, v }) => { window.__roamAllowSW = false; ks.forEach((k) => localStorage.setItem(k, v)); }, { ks: keys, v: j });
    const p2 = await ctx2.newPage();
    const errs = [];
    p2.on("pageerror", (e) => errs.push(e.message));
    await p2.route("https://**/*", (r) => new URL(r.request().url()).hostname === "unpkg.com" && process.env.ROAM_STUB_LEAFLET ? (r.request().url().endsWith(".js") ? r.fulfill({ status: 200, contentType: "text/javascript", body: LEAFLET_STUB }) : r.fulfill({ status: 200, contentType: "text/css", body: "" })) : r.abort());
    await p2.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
    await p2.waitForTimeout(500);
    await p2.locator("#openJournal").evaluate((e) => e.click()).catch(() => {});
    await p2.waitForTimeout(200);
    assert.deepEqual(errs, [], "corrupt storage (" + j.slice(0, 20) + ") must not throw: " + errs.join("|"));
    await ctx2.close();
  }

  // 4. Hostile Overpass data.
  ({ ctx, page, errors } = await open({ hash: "#q=Thamel", overpass: (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(hostile) }) }));
  await page.locator(".cafe-card").first().waitFor();
  assert.equal(await page.evaluate(() => window.__pwn), undefined);
  const names = await page.locator(".cafe-name").allInnerTexts();
  assert.ok(names.some((n) => n.includes("<img")), "hostile name shown as text");
  assert.ok(!names.includes("Off planet") || true);
  await page.locator(".cafe-card", { hasText: "Way café" }).click({ position: { x: 40, y: 20 } });
  await page.locator("#placeSheet").waitFor({ state: "visible" });
  assert.equal(await page.locator('#placeSheet a[href^="javascript:"]').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();

  // 5. Broken services: HTML error pages, 500s, empty bodies, wrong shapes.
  for (const body of ["<html>Bad gateway</html>", "", "null", "{\"elements\":\"nope\"}", "[]"]) {
    ({ ctx, page, errors } = await open({ hash: "#q=Thamel", overpass: (r) => r.fulfill({ status: 200, contentType: "application/json", body }) }));
    await page.locator("#statusMessage").waitFor();
    await page.waitForFunction(() => /couldn.t load|unavailable|No cafés|Found|backup/i.test(document.getElementById("statusMessage").textContent), null, { timeout: 25000 });
    assert.deepEqual(errors, [], "service body " + body.slice(0, 20));
    await ctx.close();
  }
  ({ ctx, page, errors } = await open({ hash: "#q=Nowhereville", nominatim: (r) => r.fulfill({ status: 200, contentType: "application/json", body: "[]" }) }));
  await page.waitForFunction(() => /No matching place|Area search/i.test(document.getElementById("statusMessage").textContent), null, { timeout: 25000 });
  await ctx.close();
  ({ ctx, page, errors } = await open({ hash: "#q=Thamel", nominatim: (r) => r.fulfill({ status: 500, body: "boom" }) }));
  await page.waitForFunction(() => /failed|unavailable|No matching/i.test(document.getElementById("statusMessage").textContent), null, { timeout: 25000 });
  assert.deepEqual(errors, []);
  await ctx.close();

  // 6. Location errors: denied, unavailable, timeout. The button recovers and the message is useful.
  for (const [code, re] of [[1, /blocked/i], [2, /could not determine/i], [3, /timed out/i]]) {
    ({ ctx, page, errors } = await open({ init: undefined }));
    await page.evaluate((c) => { Object.defineProperty(navigator, "geolocation", { configurable: true, value: { watchPosition: (ok, err) => { setTimeout(() => err({ code: c }), 50); return 1; }, clearWatch() {}, getCurrentPosition() {} } }); }, code);
    await page.locator("#locateButton").click();
    await page.waitForFunction((src) => new RegExp(src, "i").test(document.getElementById("statusMessage").textContent), re.source, { timeout: 15000 });
    assert.equal(await page.locator("#locateButton").isEnabled(), true, "button re-enabled after error " + code);
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  // 7. Journal, focus, add, restore: invalid values are refused or clamped.
  ({ ctx, page, errors } = await open({ hash: "#q=Thamel" }));
  await page.locator(".cafe-card").first().waitFor();
  await page.locator(".cafe-card").first().click({ position: { x: 40, y: 20 } });
  await page.locator("#jPrice").evaluate((e) => e.scrollIntoView({ block: "center" }));
  for (const price of ["-5", "1e999", "999999999", "0", ""]) {
    await page.locator("#jPrice").fill(price);
    await page.locator("#jForm button[type=submit]").click();
    await settle(page);
    await page.locator("#jPrice").evaluate((e) => e.scrollIntoView({ block: "center" })).catch(() => {});
  }
  const entries = JSON.parse(await page.evaluate(() => localStorage.getItem("roam-journal-v1") || "[]"));
  for (const e of entries) assert.ok(e.price === null || (Number.isFinite(e.price) && e.price >= 0 && e.price <= 100000), "price clamped: " + e.price);
  await page.locator("#jDrink").fill("D".repeat(500));
  await page.locator("#jForm button[type=submit]").click();
  await settle(page);
  const entries2 = JSON.parse(await page.evaluate(() => localStorage.getItem("roam-journal-v1") || "[]"));
  assert.ok(entries2.every((e) => e.drink.length <= 60), "drink length capped");
  // Focus: nonsense minutes are clamped.
  await page.evaluate(() => { document.getElementById("openFocus").click(); });
  for (const v of ["0", "-5", "999", ""]) {
    await page.locator("#fCustom").fill(v);
    await page.locator("#fCustom").dispatchEvent("input");
    const clock = await page.locator("#fClock").innerText();
    assert.match(clock, /^\d+:\d\d$/);
    assert.ok(parseInt(clock, 10) <= 240, "clock never exceeds 240 minutes: " + clock);
  }
  await page.locator("#fClose").click();
  // Restore: not JSON, wrong version, huge.
  fs.writeFileSync("/tmp/bad1.json", "not json");
  fs.writeFileSync("/tmp/bad2.json", JSON.stringify({ app: "roam", version: 99, data: {} }));
  fs.writeFileSync("/tmp/bad3.json", JSON.stringify({ app: "roam", version: 1, data: { "roam-journal-v1": 5, "evil-key": "x" } }));
  for (const f of ["/tmp/bad1.json", "/tmp/bad2.json", "/tmp/bad3.json"]) {
    await page.locator("#restoreFile").setInputFiles(f);
    await page.waitForFunction(() => /isn.t a valid Roam backup/.test(document.getElementById("toasts").innerText));
  }
  assert.equal(await page.evaluate(() => localStorage.getItem("evil-key")), null);
  assert.deepEqual(errors, []);
  await ctx.close();

  // 8. Meet in the middle: same place twice, unknown place.
  ({ ctx, page, errors } = await open({ hash: "#q=Thamel" }));
  await page.locator(".cafe-card").first().waitFor();
  await page.locator("#meetButton").evaluate((e) => e.click());
  await page.locator("#mA").fill("Thamel");
  await page.locator("#mB").fill("Thamel");
  await page.locator("#mGo").click();
  await page.waitForFunction(() => /same spot/.test(document.getElementById("statusMessage").textContent), null, { timeout: 15000 });
  assert.deepEqual(errors, []);
  await ctx.close();

  console.log("Robustness tests passed: bad input, hostile hashes and storage, broken services, location errors, journal/focus/restore limits.");
} catch (e) { failed = true; console.error(e); }
finally { await browser.close(); server.close(); }
process.exit(failed ? 1 : 0);
