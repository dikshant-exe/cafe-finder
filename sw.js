/* Roam service worker: lets the app shell open offline. It never touches map data, search
   services or tiles (those always go to the network), and it stores no personal data. */
var VERSION = "roam-shell-v1";
var SHELL = ["./", "index.html", "privacy.html", "terms.html", "404.html", "styles.css", "app.js", "recommend.js", "site.js", "logo.svg", "manifest.webmanifest", "icons/icon-192.png"];
self.addEventListener("install", function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return Promise.all(SHELL.map(function (u) { return c.add(u).catch(function () {}); })); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (keys) { return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); })); }).then(function () { return self.clients.claim(); }));
});
self.addEventListener("fetch", function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== "GET") return;
  var sameOrigin = url.origin === self.location.origin, lib = url.origin === "https://unpkg.com";
  if (!sameOrigin && !lib) return; /* OSM, Nominatim, Photon, tiles, Google: always live */
  if (lib) { /* pinned library versions never change: cache-first */
    e.respondWith(caches.match(req).then(function (hit) {
      return hit || fetch(req).then(function (res) { var copy = res.clone(); caches.open(VERSION).then(function (c) { c.put(req, copy); }); return res; });
    }));
    return;
  }
  e.respondWith(fetch(req).then(function (res) { /* network first so updates show immediately */
    if (res.ok) { var copy = res.clone(); caches.open(VERSION).then(function (c) { c.put(req, copy); }); }
    return res;
  }).catch(function () { return caches.match(req, { ignoreSearch: true }).then(function (hit) { return hit || (req.mode === "navigate" ? caches.match("index.html") : Response.error()); }); }));
});
