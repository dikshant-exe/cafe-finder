# Security policy

## Reporting a vulnerability
Please open a **private** report via GitHub: *Security → Report a vulnerability* on this repository. If that is unavailable, open an issue titled "Security contact request" without technical details and the maintainer will arrange a private channel.

## Design
- Static site on GitHub Pages: no server, no database, no accounts, no cookies, no analytics.
- Strict Content-Security-Policy on every page (no `unsafe-eval`, no inline scripts, explicit `connect-src` allow-list).
- All OpenStreetMap-sourced text is untrusted: it is HTML-escaped, and only `http(s)` URLs become links.
- The Z.AI API key exists only as a GitHub Actions secret and is never present in the published site.
- CodeQL and Dependabot run on this repository; CI blocks deployment on failing security tests.

## Known limits
- Third-party scripts (Leaflet, markercluster) load from unpkg without Subresource Integrity hashes; vendoring them into the repository is planned.
- A `<meta>` CSP cannot set `frame-ancestors`; GitHub Pages does not allow custom response headers.
