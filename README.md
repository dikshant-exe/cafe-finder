# Roam ☕

Roam is a responsive café-discovery app for finding coffee places around a city, a neighbourhood, or your current location, exploring them on a map, filtering by category, saving favourites, and opening directions or external review pages.

**Live data. No API key, no backend, no build step.** Roam is a static site (published with GitHub Pages) that queries public OpenStreetMap ecosystem services directly from the browser: Nominatim and Photon for place lookup, and the Overpass API for nearby venues. The map is rendered with Leaflet on OpenStreetMap tiles.

## Features

- **Nearby discovery:** searches for cafés within approximately 3.5 km of a searched area, or of your position after you opt in to browser geolocation.
- **Two-phase loading:** cafés and coffee shops (a lean query) render first; restaurants for the “Coffee & food” filter load afterwards as a non-blocking enrichment and never block or break the café results.
- **Interactive map:** select a café from the list or map to focus its marker.
- **Useful place details:** shows available name, address, cuisine, opening-hours and contact tags from OpenStreetMap.
- **Directions and reviews:** opens an external map search or directions page.
- **Filters:** narrow results to cafés, coffee shops, coffee-and-food places, or saved favourites.
- **Saved places:** keep a personal favourites list in this browser using local storage.
- **Sorting:** sort nearby results by distance or name.
- **Honest states:** Roam distinguishes “OpenStreetMap has nothing mapped here” from “a public service failed”, tells you which service failed and why, and shows a retry action. It never fabricates venues, ratings, reviews, hours, or photos.
- **Responsive layout:** works on desktop and mobile.

## Run locally

No build step or package installation is required.

1. Download or clone this repository.
2. Open the project folder.
3. Start a local static server (recommended), for example with Python:

   ```bash
   python -m http.server 8000
   ```

4. Visit [http://localhost:8000](http://localhost:8000).

You can also open `index.html` directly, but browser location and network features work more reliably from localhost or HTTPS.

## How a search works

1. **Geocode the query.** The text is sent to Nominatim (one request per search; Roam never autocompletes, in line with the Nominatim usage policy). Results are ranked deterministically — place/boundary classes first, then importance, then name-token match — so “Thamel, Kathmandu” resolves to the Thamel neighbourhood instead of an arbitrary first row. If Nominatim is slow, errors, or returns nothing, Photon (komoot) is tried as an independent fallback. “No match” and “service unreachable” produce different, accurate messages.
2. **Core places query.** A deliberately lean Overpass query fetches cafés and coffee shops so the core product value does not depend on a heavy request:

   ```text
   [out:json][timeout:15];nwr["amenity"~"^(cafe|coffee_shop)$"](around:3500,LAT,LON);out center;
   ```

3. **Enrichment query.** Restaurants (for the “Coffee & food” filter) load in a second, non-blocking request. If it fails, the café results stay and the app says the category is temporarily unavailable.
4. **Transport and failover.** Each query goes to `overpass-api.de` first (form-encoded POST, a CORS “simple” request — no preflight), falling back to `overpass.kumi.systems`. After a fast low-level network failure the same endpoint is retried once with a URL-encoded GET; requests are never repeated after timeouts or rate limits, to keep load on the shared public instances bounded. Client abort timeouts always exceed the server-side query timeout by a safety margin, so slow-but-successful responses are not killed mid-download.
5. **Failure classification.** The public Overpass instance reports server-side query timeouts as HTTP 429 with a “timed out” remark in the body. Roam reads that body and separates timeouts from genuine rate limiting, HTTP errors, and network failures, then shows guidance that matches the actual cause (retry/smaller area vs wait a minute vs check connectivity). Per-endpoint failure details are also written to the browser console.

## Verifying the live services yourself

The automated browser tests use mocked responses so they are deterministic and repeatable. They verify the app's browser behaviour and UI contract — they intentionally do **not** prove the live availability of public services. To check live connectivity by hand:

1. Run a search for “Thamel, Kathmandu” with the browser DevTools Network panel open. Expect a 200 JSON response from `nominatim.openstreetmap.org` (or `photon.komoot.io` as fallback), followed by a 200 JSON response from `overpass-api.de` or `overpass.kumi.systems` whose body contains an `elements` array.
2. You can run the exact core places query manually in a browser address bar (please only occasionally — these are shared community services):

   ```text
   https://overpass-api.de/api/interpreter?data=%5Bout%3Ajson%5D%5Btimeout%3A15%5D%3Bnwr%5B%22amenity%22~%22%5E(cafe%7Ccoffee_shop)%24%22%5D(around%3A3500%2C27.7172%2C85.3240)%3Bout%20center%3B
   ```

   A JSON document with `elements` confirms the query and the service are healthy.
3. If a search fails in the app, open the browser console: Roam logs which endpoint failed and with what status or remark.

## Roam Match, compare and history

- **Roam Match** — pick a goal (Study & work, Quiet, Socialising, Coffee & food, Outdoor seating, Hidden gems) and places are ranked by a transparent score. Every point comes from an OpenStreetMap tag the place carries (*Verified*, e.g. `internet_access=wlan`) or from a labelled inference (*Estimated*, e.g. "no brand tag, so probably independent"). Expand "why?" on any card to see the exact signals. A place with too little tagged data shows **No match data** instead of a guess. See [`recommend.js`](recommend.js).
- **Compare** — add up to three places and see only the facts OpenStreetMap lists, side by side. "Not listed" means nobody has mapped it, not that the place lacks it.
- **Request a table** — prepares a message (people, date, time, note) and hands it to the phone, WhatsApp (international numbers only) or website the café published in OpenStreetMap, plus an `.ics` calendar file. Roam is **not** a booking system and never says a table is booked; places with no listed contact say so.
- **Backup data sources** — Roam tries three public Overpass servers (overpass-api.de, overpass.private.coffee, overpass.kumi.systems). If all fail (the public servers do get overloaded, e.g. HTTP 502), it falls back to Nominatim's, then Photon's, `amenity=cafe` search (smaller sets, no opening hours) and labels the list as possibly incomplete. If that also fails, you get an error, never invented results.
- **Open now** — a filter and badge computed from the place's listed `opening_hours` and your device clock. Hours Roam can't parse (holidays, sunrise, months) are never guessed: the card just says "Hours listed".
- **Search radius** (1–5 km), **Surprise me** (picks a place that fits your selected goal), **Share search** (a link that reopens the same area, radius and goal).
- **Service check** — if every data service fails, Roam tests tiles, Nominatim and both Overpass servers from *your* browser and shows which are reachable, so a blocked network or ad-blocker is visible instead of a vague error.
- **Place sheet** — click a place (card or map pin) for a detail sheet: description, amenities, hours, phone, email, website and social links, all from OpenStreetMap, plus a link to view or fix the listing. If no description exists it says so and links to where one can be added. A real logo is shown only when found (Wikimedia Commons via the brand's Wikidata item, or the café's own `favicon.ico`), requested only when you open that place; otherwise a lettered avatar is used. Nothing is invented.
- **Map clustering** — nearby pins merge into numbered clusters and expand as you zoom (uses `leaflet.markercluster`; the map still works without it).
- **Mobile-first layout** with a hamburger menu, no horizontal scrolling at 320–1280 px (tested), skip link, visible focus states and toast messages for success and errors.
- **Privacy and legal pages** — [privacy](privacy.html) and [terms](terms.html) describe exactly what is stored and which public services your browser contacts; a "Delete my saved data" button clears everything. No cookies, accounts or analytics. These pages are plain-language templates, not legal advice; if you operate Roam commercially, have them reviewed.
- **Security** — strict Content-Security-Policy, escaped untrusted data, CodeQL and Dependabot, CI security tests, `SECURITY.md`. Only the website files are published to Pages (never tests or scripts).
- **Directions that land on the right place** — links carry the café's name with the map centred on its OpenStreetMap position, so Google Maps resolves the actual business instead of the nearest building; the exact-pin walking route and OpenStreetMap directions are one click away. Walking time is shown as a labelled estimate.
- **Saved places that persist** — saved places keep their details, so the *Saved* filter works without searching again; export them as CSV. **Share place** copies a link that reopens the same area and selects that café.
- **Photos and logos** only when the OpenStreetMap listing links a Wikimedia Commons file or image URL, or the brand has a Wikidata logo / the café site serves its own icon. Roam has no Google reviews or photos: Google's data needs a paid API key that cannot safely live in a static site, so reviews open on Google Maps instead.
- **Recent searches** — your last five areas, stored only in this browser and clearable.

Roam never shows invented ratings, reviews, photos or opening hours. Rating and review links open external map services.

## Automated checks

Every pull request and every push to `main` runs:
- JavaScript syntax and required-file checks.
- Unit tests for the recommendation engine (`node --test tests/recommend.test.mjs`).
- The original Chromium acceptance suite (`tests/browser-smoke.mjs`, unchanged).
- Layout tests (`tests/layout.mjs`): no horizontal scroll at five widths on every page, mobile menu, no CSP violations.
- Link/metadata checks (`tests/links.mjs`: broken links and anchors, unique titles, meta descriptions, favicons, `rel=noopener`, alt text) and security tests (`tests/security.test.mjs`).
- Chromium feature tests (`tests/browser-features.mjs`) for Roam Match, compare, keyboard use and recent searches.
- On `main` only: GitHub Pages deployment, after all of the above pass.

The browser tests use mocked service responses so they are repeatable. They verify the app's behaviour, **not** the live availability or completeness of OpenStreetMap services; use the live-check steps above for that.

### Z.AI engineering workflow

`Autonomous Z.AI product engineering` runs weekly (Monday) or on demand. It skips itself if an automation pull request is already open, asks Z.AI for one improvement, runs all the tests above (with up to two repair attempts), and opens or updates a single review PR on `automation/zai-product-engineering`. Nothing is merged or deployed without review. `ZAI_API_KEY`, `ZAI_API_BASE_URL` and `ZAI_MODEL` exist only as GitHub Actions secrets; the site never contains them.

Note: pull requests opened by `GITHUB_TOKEN` do not trigger other workflows, so run the *Validate and deploy* workflow manually (or push an empty commit) on an automation PR to see its checks.

## Deployment

The repository is configured to publish through GitHub Pages after the validation and browser-test jobs pass. The expected site address is:

`https://dikshant-exe.github.io/cafe-finder/`

GitHub Pages must be enabled for the repository. The deployment workflow attempts to enable it automatically; check the Actions run if publishing does not complete.

## Tech stack

- HTML, CSS and vanilla JavaScript
- [Leaflet](https://leafletjs.org/) for interactive maps
- [OpenStreetMap](https://www.openstreetmap.org/) for map tiles and place data
- [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API) public instances (`overpass-api.de` with `overpass.kumi.systems` as fallback) for nearby place queries
- [Nominatim](https://nominatim.org/) for place search, with [Photon](https://photon.komoot.io/) as fallback

## Data notes and limitations

- OpenStreetMap is community-maintained. A café may be missing, renamed, closed, or have incomplete details. Coverage in the Kathmandu valley is good in central areas (Thamel, Durbar Marg, Jhamsikhel, Patan); an empty result means nothing is tagged `amenity=cafe`/`coffee_shop`/`restaurant` within 3.5 km of the searched point — try a more central neighbourhood.
- Ratings and written reviews are **not provided** by this app. The “Reviews & details” link opens an external map search; it does not mean Roam has verified ratings or reviews.
- Opening hours, addresses, websites and phone numbers appear only when mapped contributors have supplied them. Website links are accepted only over http/https.
- Public map and geocoding services have usage policies, rate limits and occasional downtime. Roam follows them: geocoding only on explicit submit (never per keystroke), at most two sequential Overpass requests per search, identifiable browser traffic, no caching proxies, and no background polling. Please use the app considerately; it is a portfolio/demo project, not a high-volume commercial service.
- External “Website” links point to third-party sites mapped in OpenStreetMap. “Reviews & details” and “Directions” open Google Maps.

## Privacy

Roam has no account system, analytics, trackers, or backend. If you choose location access, your browser supplies coordinates to the page so it can request nearby public map data; coordinates are not stored. Searching for an area sends that search text to Nominatim (and to Photon only if Nominatim fails). Saved favourites live in your browser's local storage. External links open third-party map services; review those services' privacy policies if you use them.

## Attribution

Map tiles and place data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). Geocoding by Nominatim and Photon; place queries by the public Overpass API instances — all community-run OpenStreetMap ecosystem services. Leaflet is provided under its own open-source license. Fonts are served by Google Fonts.

## Project structure

```text
cafe-finder/
├── index.html
├── styles.css
├── app.js
├── logo.svg
├── recommend.js
├── site.js
├── privacy.html / terms.html / 404.html
├── README.md
├── LICENSE
├── .gitignore
├── scripts/
│   └── daily-ai-improver.mjs
├── tests/
│   ├── browser-smoke.mjs
│   ├── browser-features.mjs
│   └── recommend.test.mjs
└── .github/workflows/
    ├── deploy.yml
    ├── daily-maintenance.yml
    └── ai-improver.yml
```

## License

MIT — see [LICENSE](LICENSE).

## Added in the "next level" pass (each covered by `tests/browser-features.mjs`)

- **Logos beside café names** – when a place lists a website in OpenStreetMap, its icon is requested from Google's favicon service and shown on the card; if it fails to load or is tiny, the letter avatar stays. Places without a website never show a logo.
- **Reviews link fixed** – opens a Google Maps *search* for the café's name near its coordinates. Roam has no reviews or ratings of its own and never invents any.
- **Google card in the sheet** – "Show Google rating & reviews here" embeds Google Maps only after you press it (sandboxed iframe, privacy note, fallback link). The embed is third-party and could not be tested live from CI; it may be blank for some places.
- **Stats strip**, **Roam's pick** (only when a mood is chosen, only from listed data, says so when there isn't enough), **similar places nearby**, **mood tiles**, **time-aware greeting**, **`/` to search**, **Search this area** after dragging the map, and **Plan a coffee crawl** from saved places (nearest-first, max 8 stops, straight-line distance estimate).

## Passport pass (covered by `tests/browser-features.mjs`)

- **Passport** – stamp a place "I've been here" (date stored), see a "Been here" mark on its card, filter by it, and see the count in the stats strip. Stored only in your browser.
- **Private notes** – a note per place (500 characters), stored only in your browser; "Delete my data" in the footer clears it.
- **Must-list filters** – Wi-Fi, outdoor seating, takeaway, wheelchair access. These match only what OpenStreetMap lists, so an untagged place is hidden, not assumed to lack the feature.
- **Copy saved list** – plain-text list with directions links for sharing.

## Offline pass (covered by `tests/offline.mjs`)

- **Works offline** – a service worker (`sw.js`) caches the app shell and the pinned Leaflet files so Roam opens without a connection. It never caches or intercepts OpenStreetMap, Nominatim, Photon, map tiles or Google; those always go live.
- **Last search** – your most recent successful search is kept in your browser; offline, Roam shows it under an explicit banner ("hours and details may be out of date"). New searches and map tiles still need a connection.

## Sharing pass (covered by `tests/recommend.test.mjs` and `tests/browser-features.mjs`)

- **Closes in N min** – shown on a card only when the place is open now under a simple, fully-parsed `opening_hours` rule and closes within an hour. Anything Roam can't parse shows nothing instead of a guess.
- **Share list link** – encodes up to 15 saved places (name and position only) in the URL fragment, which never reaches a server. The recipient sees the names and chooses "Save to my list"; nothing is saved automatically, and names are escaped.
- **Structured data** – a schema.org `WebApplication` block for search engines (static, no tracking).

## Supply-chain pass

- Leaflet 1.9.4 (script and stylesheet) is loaded with Subresource Integrity hashes, so a tampered CDN file is refused by the browser. CI loads the real files, so a wrong hash would fail the browser tests. leaflet.markercluster is still loaded without a hash (not yet verified from here).

## Landing redesign

- A roasted-coffee hero (espresso, milk and saffron) with a Young Serif headline and Instrument Sans body text, replacing the plainer first screen.
- New sections: How it works and Start somewhere (neighbourhood shortcuts). No statistics, testimonials or ratings were added.

- Lighter caramel hero with a subtle paper grain. Pins on the hero map pick a mood; "What do you need right now?" tiles apply Wi-Fi, outdoor, takeaway and open-now filters (only on what OpenStreetMap lists, and only after you have searched an area); "Pick up where you left off" reloads your last saved results.

## Map-page pass (covered by `tests/browser-features.mjs`)

- **Choosing an area scrolls you down** to the map section automatically (instant when reduced motion is on).
- **Best in this area, by mood** – the top match per mood from listed OpenStreetMap tags only; a mood with too little data says so instead of guessing.
- **How complete is the map here?** – what share of the places list hours, website, phone, Wi-Fi, outdoor seating and takeaway, with a link to improve the area on OpenStreetMap.
- **Export saved as GPX** (works with OsmAnd, Organic Maps and similar) and an **Open in your maps app** `geo:` link in each place sheet. These use no Google services.

## Self-hosted map libraries

The published site serves Leaflet 1.9.4 and leaflet.markercluster 1.5.3 from its own `vendor/` folder instead of loading them from a CDN, and its Content-Security-Policy no longer allows any third-party script host. `scripts/assemble-site.mjs` downloads the packages in CI, refuses to continue if the Leaflet files don't match the official integrity hashes, and rewrites the page. CI runs the feature, layout and offline tests against that exact published build before it can deploy. (The source `index.html` still points at the CDN so local development needs no build step.)

## Extras pass (covered by `tests/browser-features.mjs`)

- **Weather** – after a search, current temperature and the chance of rain over the next three hours for the searched area, from Open-Meteo (free, no key; position rounded to about 1 km). Shown only if the forecast loads; otherwise nothing appears.
- **Print saved list** – a clean printable list of your saved places with your private notes.
- **Keyboard shortcuts** – press `?` (or use the footer link) for the list.

## In-app walking route (covered by `tests/browser-features.mjs`)

- **Show walking route on the map** in a place's panel: draws a walking route from your search centre (or your location, if you used it) to the café and states its length and a rough walking time. It uses the public FOSSGIS router on OpenStreetMap data, with no key and no Google. If the router is unreachable Roam says so instead of showing anything made up. The test uses a mocked response; live router behaviour is not verified by CI.

## Location precision and coverage

- **Use my location** asks the device for its best fix (GPS where available) and keeps the most accurate reading for up to ~12 seconds. The reported accuracy is shown; if it is rough (over 300 m) the app says so instead of pretending.
- **Pin my exact spot** lets you click your real position on the map to search from there. Pinned and GPS positions are never stored.
- Besides `amenity=cafe|coffee_shop`, Roam also looks for places very likely to be cafés that were mapped under other tags (café-like names or coffee/tea cuisine on fast food, bars, pubs and ice-cream shops; coffee/tea shops; bakeries with café-like names). They are labelled "Likely café" and never presented as verified. Anything missing from OpenStreetMap itself can only be fixed by adding it at openstreetmap.org.

## Your own tools (all stored only in your browser)

- **Coffee journal** — log a visit from any place sheet (drink, price, your own 1–5 rating). Totals, monthly spend, badges and a CSV export come only from what you typed.
- **Focus timer** — 25/50/90 minute or custom work sessions; the time shows in the tab title; sessions are logged. It runs while the tab stays open.
- **Meet in the middle** — geocodes two places (Nominatim, Photon fallback) and searches around the straight-line midpoint. It is not a travel-time estimate.
- **Add a café I know** — pin a place that is missing from OpenStreetMap; it is shown as “Added by you”, never as verified data.
- **Back up / restore** — one JSON file with your saved places, journal, notes, visits and added cafés. Restores validate the file and ask before replacing anything.

Tests: `tests/journal.mjs`, `tests/precise-location.mjs` (mocked services; they prove UI behaviour, not live service availability).

## Location, robustness and honesty

- **Use my location** now shows a pulsing “You are here” dot and frames you together with the nearest places. “◎ Centre on me” recentres the map. A “Closest to you” card gives distance, walking minutes (a straight-line estimate) and whether it is open when the hours are listed.
- **How this search worked** under the list shows the exact search point, device accuracy, radius and counts by source.
- `tests/robustness.mjs` throws bad input at the app: junk and markup in the search box, malformed share links, corrupted saved data, hostile map-data records, broken or empty service responses, denied/unavailable/timed-out location, out-of-range journal and timer values, and invalid backup files.
