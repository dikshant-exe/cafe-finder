// Assemble the publishable site into <outDir> and serve the map libraries from the site itself
// (no third-party script CDN at runtime). Needs network access to the npm registry, so it runs in CI.
// The Leaflet files are checked against the official Subresource Integrity hashes before use.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const out = process.argv[2];
if (!out) { console.error("usage: node scripts/assemble-site.mjs <outDir>"); process.exit(2); }
const SITE = ["index.html", "privacy.html", "terms.html", "404.html", "styles.css", "app.js", "recommend.js", "site.js", "sw.js", "logo.svg", "og-image.png", "manifest.webmanifest", "robots.txt", "sitemap.xml"];
const OFFICIAL = { // from the Leaflet 1.9.4 release notes
  "leaflet.js": "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=",
  "leaflet.css": "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=",
};
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of SITE) cpSync(f, path.join(out, f));
cpSync("icons", path.join(out, "icons"), { recursive: true });

const tmp = mkdtempSync(path.join(tmpdir(), "roam-vendor-"));
for (const spec of ["leaflet@1.9.4", "leaflet.markercluster@1.5.3"]) {
  const tgz = execFileSync("npm", ["pack", spec, "--silent"], { cwd: tmp }).toString().trim().split("\n").pop();
  execFileSync("tar", ["-xzf", tgz, "-C", tmp, "--one-top-level=" + spec.split("@")[0]], { cwd: tmp });
}
const lf = path.join(tmp, "leaflet", "package", "dist"), mc = path.join(tmp, "leaflet.markercluster", "package", "dist");
for (const [name, want] of Object.entries(OFFICIAL)) {
  const got = "sha256-" + createHash("sha256").update(readFileSync(path.join(lf, name))).digest("base64");
  if (got !== want) { console.error(`Integrity mismatch for ${name}: ${got}`); process.exit(1); }
}
mkdirSync(path.join(out, "vendor", "leaflet"), { recursive: true });
mkdirSync(path.join(out, "vendor", "markercluster"), { recursive: true });
cpSync(path.join(lf, "leaflet.js"), path.join(out, "vendor/leaflet/leaflet.js"));
cpSync(path.join(lf, "leaflet.css"), path.join(out, "vendor/leaflet/leaflet.css"));
cpSync(path.join(lf, "images"), path.join(out, "vendor/leaflet/images"), { recursive: true });
cpSync(path.join(mc, "leaflet.markercluster.js"), path.join(out, "vendor/markercluster/leaflet.markercluster.js"));
for (const [pkg, dest] of [["leaflet", "leaflet"], ["leaflet.markercluster", "markercluster"]]) {
  const lic = path.join(tmp, pkg, "package", "LICENSE");
  if (existsSync(lic)) cpSync(lic, path.join(out, "vendor", dest, "LICENSE"));
}

let html = readFileSync(path.join(out, "index.html"), "utf8");
const before = html;
html = html
  .replace(/<link rel="stylesheet" href="https:\/\/unpkg\.com\/leaflet@1\.9\.4\/dist\/leaflet\.css"[^>]*>/, '<link rel="stylesheet" href="vendor/leaflet/leaflet.css">')
  .replace(/<script src="https:\/\/unpkg\.com\/leaflet@1\.9\.4\/dist\/leaflet\.js"[^>]*><\/script>/, '<script src="vendor/leaflet/leaflet.js"></script>')
  .replace(/<script src="https:\/\/unpkg\.com\/leaflet\.markercluster@1\.5\.3\/dist\/leaflet\.markercluster\.js"[^>]*><\/script>/, '<script src="vendor/markercluster/leaflet.markercluster.js"></script>')
  .replace(/<link rel="preconnect" href="https:\/\/unpkg\.com">/, "")
  .replace(/ https:\/\/unpkg\.com/g, "");
if (html === before || html.includes("unpkg.com")) { console.error("Could not fully rewrite index.html"); process.exit(1); }
writeFileSync(path.join(out, "index.html"), html);

let sw = readFileSync(path.join(out, "sw.js"), "utf8");
sw = sw.replace('"icons/icon-192.png"]', '"icons/icon-192.png", "vendor/leaflet/leaflet.js", "vendor/leaflet/leaflet.css", "vendor/markercluster/leaflet.markercluster.js"]');
writeFileSync(path.join(out, "sw.js"), sw);
rmSync(tmp, { recursive: true, force: true });
console.log("Assembled", out, "with local Leaflet and markercluster (Leaflet verified against official SRI hashes).");
