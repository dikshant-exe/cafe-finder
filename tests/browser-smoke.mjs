import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mime = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };
const server = http.createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const filePath = path.join(root, pathname === "/" ? "index.html" : pathname);
    if (!filePath.startsWith(root)) throw new Error("Invalid path");
    const body = await readFile(filePath);
    res.writeHead(200, { "Content-Type": mime[path.extname(filePath)] || "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
});

const sampleCafes = {
  elements: [
    { type: "node", id: 101, lat: 27.718, lon: 85.325, tags: { amenity: "cafe", name: "Brew & Bean", "addr:street": "Durbar Marg", cuisine: "coffee_shop", opening_hours: "08:00-20:00" } },
    { type: "way", id: 202, center: { lat: 27.720, lon: 85.329 }, tags: { amenity: "cafe", name: '<img src=x onerror="window.__xss=true">', "addr:suburb": "Thamel" } }
  ]
};

let overpassMode = "normal";
const browser = await chromium.launch({ headless: true });
try {
  await new Promise((resolve) => server.listen(4173, "127.0.0.1", resolve));
  const context = await browser.newContext({
    permissions: ["geolocation"],
    geolocation: { latitude: 27.7172, longitude: 85.3240 }
  });
  const page = await context.newPage();

  await page.route("https://nominatim.openstreetmap.org/**", async (route) => {
    const query = new URL(route.request().url()).searchParams.get("q") || "";
    if (query.toLowerCase().includes("not a real place")) {
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ lat: "27.7172", lon: "85.3240", display_name: "Kathmandu, Bagmati, Nepal" }])
    });
  });
  await page.route("https://overpass.api/**", (route) => route.abort());
  await page.route("https://overpass-api.de/**", async (route) => {
    if (overpassMode === "error") return route.abort();
    const body = overpassMode === "empty" ? { elements: [] } : sampleCafes;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.route("https://overpass.kumi.systems/**", (route) => route.abort());
  await page.route("https://*.tile.openstreetmap.org/**", (route) => route.abort());
  await page.route("https://fonts.googleapis.com/**", (route) => route.abort());
  await page.route("https://fonts.gstatic.com/**", (route) => route.abort());

  await page.goto("http://127.0.0.1:4173", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.L), { timeout: 20000 });
  assert.match(await page.title(), /Cafe Finder/);
  assert.match(await page.locator("#resultCount").innerText(), /Discover cafés near you/);

  await page.locator("#placeInput").fill("Kathmandu");
  await page.getByRole("button", { name: "Explore" }).click();
  await page.getByText("2 places found").waitFor();
  assert.equal(await page.locator(".cafe-card").count(), 2);
  assert.equal(await page.locator(".cafe-name").first().innerText(), "Brew & Bean");
  assert.equal(await page.locator(".cafe-list img").count(), 0, "untrusted cafe names must be rendered as text, not HTML");
  assert.equal(await page.evaluate(() => window.__xss === true), false);

  await page.locator("#sortSelect").selectOption("name");
  assert.equal(await page.locator(".cafe-name").first().innerText(), '<img src=x onerror="window.__xss=true">');
  await page.locator(".cafe-card").first().press("Enter");
  assert.equal(await page.locator(".cafe-card.active").count(), 1);
  assert.equal(await page.locator(".cafe-actions a").count(), 4);

  overpassMode = "empty";
  await page.locator("#placeInput").fill("Empty Place");
  await page.getByRole("button", { name: "Explore" }).click();
  await page.getByText("No cafés found nearby.").waitFor();
  assert.match(await page.locator("#statusMessage").innerText(), /No cafés found near/);

  overpassMode = "error";
  await page.locator("#placeInput").fill("Kathmandu");
  await page.getByRole("button", { name: "Explore" }).click();
  await page.getByRole("alert").waitFor();
  assert.match(await page.locator("#statusMessage").innerText(), /could not be loaded/);

  overpassMode = "normal";
  await page.getByRole("button", { name: /Use my location/ }).click();
  await page.getByText("2 places found").waitFor();
  assert.match(await page.locator("#statusMessage").innerText(), /Showing cafés near your location/);

  console.log("Browser smoke tests passed: page load, map initialization, area search, cafe rendering, safe text rendering, sorting, keyboard selection, empty results, service failure, and geolocation.");
  await context.close();
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
