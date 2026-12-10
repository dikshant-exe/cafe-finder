# Roam — Roam ☕

Roam is a responsive café discovery experience for finding coffee spots around a city or your current location, exploring them on a map, filtering categories, saving favourites, and opening directions or external review information.

**Live data. No API key required.** The app uses OpenStreetMap data and browser geolocation, with Leaflet for the map.

## Features

- **Nearby discovery:** asks permission to use your browser location and searches for cafés within approximately 6 km.
- **Area search:** look up a city or neighbourhood and explore cafés there.
- **Interactive map:** select a café from the list or map to focus its marker.
- **Useful place details:** shows available name, address, cuisine, opening-hours and contact tags from OpenStreetMap.
- **Directions and reviews:** opens an external map search or directions page.
- **Filters:** narrow results to cafés, coffee shops, coffee-and-food places, or saved favourites.\n- **Saved places:** keep a personal favourites list in this browser using local storage.\n- **Sorting:** sort nearby results by distance or name.
- **Responsive layout:** works on desktop and mobile.
- **Privacy-minded location:** location is requested only after you press the location button; coordinates are used in the current page session and are not sent to a Cafe Finder account or stored by this app.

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

## Automated checks

Every push to `main` runs:
- JavaScript syntax and required-file checks.
- Chromium browser smoke tests for area search, nearby discovery, sorting, keyboard selection, empty/error states, and safe rendering of map data.
- GitHub Pages deployment only after the checks pass.

The browser tests use mocked map-data responses so they are repeatable. They verify the app's browser behavior, not the live availability or completeness of OpenStreetMap data services.

## Deployment

The repository is configured to publish through GitHub Pages after the validation and browser-test jobs pass. The expected site address is:

`https://dikshant-exe.github.io/cafe-finder/`

GitHub Pages must be enabled for the repository. The deployment workflow attempts to enable it automatically; check the Actions run if publishing does not complete.

## Tech stack

- HTML, CSS and vanilla JavaScript
- [Leaflet](https://leafletjs.com/) for interactive maps
- [OpenStreetMap](https://www.openstreetmap.org/) for map tiles and place data
- [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API) for nearby café queries
- [Nominatim](https://nominatim.org/) for place search

## Data notes and limitations

- OpenStreetMap is community-maintained. A café may be missing, renamed, closed, or have incomplete details.
- Ratings and written reviews are **not provided by this app's OpenStreetMap query**. The “Reviews & details” link opens an external map search; it does not mean Cafe Finder has verified ratings or reviews.
- Opening hours, addresses, websites and phone numbers appear only when mapped contributors have supplied them.
- Public map and geocoding services have usage policies, rate limits and occasional downtime. Please use the app considerately; it is a portfolio/demo project, not a high-volume commercial service.
- A location search uses Nominatim. Nearby café searches use public Overpass instances, with a fallback endpoint if the first is unavailable.
- The app starts with Kathmandu as a neutral map view. It does not silently assume that this is your current location. Press “Use my location” and allow location access when the browser asks. If access was previously blocked, open the browser site settings for dikshant-exe.github.io, allow Location, reload, and try again. You can always search for a city or neighbourhood instead. The app tries multiple public Overpass endpoints when one is unavailable.

## Privacy

Roam has no account system, analytics, or Cafe Finder backend. If you choose location access, your browser supplies coordinates to the page so it can request nearby public map data. Searching for an area sends that search text to Nominatim. External links open third-party map services. Review the privacy policies of those services if you use them.

## Attribution

Map tiles and place data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). Leaflet is provided under its own open-source license. Fonts are served by Google Fonts.

## Project structure

```text
cafe-finder/
├── index.html
├── styles.css
├── app.js
├── README.md
├── LICENSE
├── .gitignore
├── scripts/
│   └── daily-ai-improver.mjs
├── tests/
│   └── browser-smoke.mjs
└── .github/workflows/
    ├── deploy.yml
    ├── daily-maintenance.yml
    └── ai-improver.yml
```

## License

MIT — see [LICENSE](LICENSE).
