// Link and asset checker. Offline checks always run; pass --external to also HEAD every external URL.
import { readFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pages = ["index.html", "privacy.html", "terms.html", "404.html"];
const problems = [], external = new Set();
const exists = (p) => access(p).then(() => true, () => false);
const ids = {};
const html = {};
for (const f of pages) { html[f] = await readFile(path.join(root, f), "utf8"); ids[f] = new Set([...html[f].matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])); }
for (const f of pages) {
  const src = html[f];
  if (!/<title>[^<]{5,}<\/title>/.test(src)) problems.push(`${f}: missing or too-short <title>`);
  if (!/<meta name="description" content="[^"]{30,}"/.test(src)) problems.push(`${f}: missing meta description`);
  if (!/rel="icon"/.test(src)) problems.push(`${f}: missing favicon`);
  const titles = pages.map((p) => (html[p].match(/<title>([^<]*)<\/title>/) || [])[1]);
  if (new Set(titles).size !== titles.length) problems.push("page titles are not unique: " + titles.join(" | "));
  for (const m of src.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
    const url = m[1];
    if (/^(mailto:|tel:|data:)/.test(url)) continue;
    if (/^http:\/\//.test(url)) { problems.push(`${f}: insecure http link ${url}`); continue; }
    if (/^https:\/\//.test(url)) { external.add(url); continue; }
    if (url.startsWith("/cafe-finder/")) { const rel = url.slice("/cafe-finder/".length) || "index.html"; if (!(await exists(path.join(root, rel)))) problems.push(`${f}: broken absolute link ${url}`); continue; }
    const [file, hash] = url.split("#");
    const target = file === "" ? f : (file === "./" ? "index.html" : file.replace(/^\.\//, ""));
    if (!(await exists(path.join(root, target)))) { problems.push(`${f}: broken link/asset ${url}`); continue; }
    if (hash) { const t = pages.includes(target) ? target : null; if (t && !ids[t].has(hash)) problems.push(`${f}: anchor #${hash} not found in ${target}`); }
  }
  for (const m of src.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)) if (!/rel="[^"]*noopener/.test(m[0])) problems.push(`${f}: target=_blank without noopener: ${m[0].slice(0, 80)}`);
  for (const m of src.matchAll(/<img\b[^>]*>/g)) if (!/\salt=/.test(m[0])) problems.push(`${f}: <img> without alt`);
  if (/lorem ipsum|TODO|FIXME|coming soon/i.test(src)) problems.push(`${f}: placeholder text found`);
}
for (const f of ["manifest.webmanifest"]) { const j = JSON.parse(await readFile(path.join(root, f), "utf8")); for (const i of j.icons) if (!(await exists(path.join(root, i.src)))) problems.push(`manifest icon missing: ${i.src}`); }
if (process.argv.includes("--external")) {
  const skip = /wa\.me|google\.com\/maps|fonts\.g|unpkg\.com\/leaflet/;
  for (const url of [...external].filter((u) => !skip.test(u))) {
    try { const r = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(15000), headers: { "user-agent": "roam-link-check" } }); if (r.status >= 400 && r.status !== 405 && r.status !== 429) problems.push(`external ${url} -> HTTP ${r.status}`); }
    catch (e) { problems.push(`external ${url} -> ${e.message}`); }
  }
}
if (problems.length) { console.error("Link check FAILED:\n - " + problems.join("\n - ")); process.exit(1); }
console.log(`Link check passed: ${pages.length} pages, ${external.size} external links listed${process.argv.includes("--external") ? " and probed" : ""}.`);
