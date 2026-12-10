const DEFAULT_CENTER = [27.7172, 85.3240]; // Neutral Kathmandu map view; never treated as the user's location.
const DEFAULT_ZOOM = 13;
const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter"
];
const $ = (id) => document.getElementById(id);
let map;
let markers = [];
let cafes = [];
let userMarker = null;
let activeCafeId = null;
let discoveryController = null;
let discoverySequence = 0;
let geocodeController = null;
let geocodeSequence = 0;

function initMap() {
  map = L.map("map", { scrollWheelZoom: false }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);
}
function setStatus(message) { $("statusMessage").textContent = message; }
function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[char]));
}
function distanceKm(a, b) {
  const rad = (n) => n * Math.PI / 180;
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
function formatDistance(km) {
  return km < 1 ? `${Math.round(km * 1000)} m away` : `${km.toFixed(1)} km away`;
}
function getAddress(tags) {
  const parts = [tags["addr:street"], tags["addr:suburb"], tags["addr:city"]].filter(Boolean);
  return parts.length ? parts.join(", ") : (tags["addr:full"] || tags["addr:place"] || tags.description || "Address not listed");
}
function mapCafe(element) {
  const tags = element.tags || {};
  const lat = element.lat ?? element.center?.lat;
  const lon = element.lon ?? element.center?.lon;
  if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const name = tags.name || tags.brand || tags.operator || "Unnamed café";
  const kind = tags.amenity === "cafe" ? "Café" : tags.amenity === "restaurant" ? "Coffee & dining" : "Coffee shop";
  const id = `${element.type}-${element.id}`;
  return {
    id, name, lat, lon, kind, address: getAddress(tags),
    cuisine: tags.cuisine || "", website: tags.website || tags["contact:website"] || "",
    phone: tags.phone || tags["contact:phone"] || "",
    opening: tags.opening_hours || "", wheelchair: tags.wheelchair || ""
  };
}
async function fetchCafes(lat, lon, signal) {
  const query = `[out:json][timeout:18];(node["amenity"~"^(cafe|coffee_shop)$"](around:6000,${lat},${lon});way["amenity"~"^(cafe|coffee_shop)$"](around:6000,${lat},${lon});relation["amenity"~"^(cafe|coffee_shop)$"](around:6000,${lat},${lon}););out center tags;`;
  const failures = [];
  for (const endpoint of OVERPASS_ENDPOINTS) {
    if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("Map data request timed out")), 20000);
    const abortParent = () => controller.abort();
    signal.addEventListener("abort", abortParent, { once: true });
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams({ data: query }),
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`${endpoint.includes("private.coffee") ? "Backup" : "Map"} data service returned HTTP ${response.status}`);
      const data = await response.json();
      if (!data || !Array.isArray(data.elements)) throw new Error("Map data service returned an unexpected response.");
      return data.elements.map(mapCafe).filter(Boolean);
    } catch (error) {
      if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      failures.push(error.message || "Request failed");
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abortParent);
    }
  }
  throw new Error("All public café-data services are temporarily unavailable. " + failures.join(" · "));
}
function clearMarkers() {
  markers.forEach((marker) => map.removeLayer(marker));
  markers = [];
}
function renderMarkers() {
  clearMarkers();
  cafes.forEach((cafe) => {
    const marker = L.marker([cafe.lat, cafe.lon]).addTo(map);
    marker.bindPopup(`<b>${escapeHtml(cafe.name)}</b><br>${escapeHtml(cafe.kind)}<br><a href="https://www.google.com/maps/dir/?api=1&destination=${cafe.lat},${cafe.lon}" target="_blank" rel="noopener noreferrer">Get directions ↗</a>`);
    marker.on("click", () => selectCafe(cafe.id, false));
    markers.push(marker);
  });
  if (cafes.length) {
    const group = L.featureGroup(markers);
    map.fitBounds(group.getBounds().pad(.15), { maxZoom: 15 });
  }
  if (userMarker) userMarker.addTo(map);
}
function renderList() {
  const sort = $("sortSelect").value;
  const ordered = [...cafes].sort((a, b) => sort === "name" ? a.name.localeCompare(b.name) : a.distance - b.distance);
  $("resultCount").textContent = `${cafes.length} ${cafes.length === 1 ? "place" : "places"} found`;
  $("resultMeta").textContent = cafes.length ? "Within 4.5 km · OpenStreetMap data" : "Try another area";
  if (!ordered.length) {
    $("cafeList").innerHTML = '<div class="empty-state"><div class="empty-icon">☕</div><h3>No cafés found nearby.</h3><p>Try another neighbourhood or search a different area.</p></div>';
    return;
  }
  $("cafeList").innerHTML = ordered.map((cafe) => `
    <article class="cafe-card ${activeCafeId === cafe.id ? "active" : ""}" data-id="${escapeHtml(cafe.id)}" tabindex="0" role="button" aria-label="Show ${escapeHtml(cafe.name)} on map">
      <div class="cafe-icon" aria-hidden="true">☕</div>
      <div class="cafe-info">
        <h3 class="cafe-name">${escapeHtml(cafe.name)}</h3>
        <p class="cafe-address">${escapeHtml(cafe.address)}</p>
        <div class="cafe-tags"><span class="cafe-tag">${escapeHtml(cafe.kind)}</span>${cafe.opening ? `<span class="cafe-tag">${escapeHtml(cafe.opening)}</span>` : ""}${cafe.cuisine ? `<span class="cafe-tag">${escapeHtml(cafe.cuisine.replace(/;/g, ", "))}</span>` : ""}</div>
        <div class="cafe-actions"><a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(cafe.name + " " + cafe.address)}" target="_blank" rel="noopener noreferrer">Reviews & details ↗</a><a href="https://www.google.com/maps/dir/?api=1&destination=${cafe.lat},${cafe.lon}" target="_blank" rel="noopener noreferrer">Directions ↗</a></div>
      </div>
      <span class="cafe-distance">${formatDistance(cafe.distance)}</span>
    </article>`).join("");
  document.querySelectorAll(".cafe-card").forEach((card) => {
    const activate = () => selectCafe(card.dataset.id, true);
    card.addEventListener("click", (event) => {
      if (event.target.closest("a")) return;
      activate();
    });
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    });
  });
}
function selectCafe(id, openPopup) {
  activeCafeId = id;
  const cafe = cafes.find((item) => item.id === id);
  if (!cafe) return;
  renderList();
  const markerIndex = cafes.findIndex((item) => item.id === id);
  const marker = markers[markerIndex];
  if (marker) {
    map.panTo([cafe.lat, cafe.lon]);
    if (openPopup) marker.openPopup();
  }
}
async function discover(lat, lon, label) {
  const requestId = ++discoverySequence;
  if (discoveryController) discoveryController.abort();
  discoveryController = new AbortController();
  const { signal } = discoveryController;

  setStatus(`Looking for cafés around ${label}…`);
  $("cafeList").innerHTML = '<div class="loading" role="status">Finding nearby coffee spots…</div>';
  $("resultCount").textContent = "Searching…";
  if (userMarker) map.removeLayer(userMarker);
  userMarker = L.circleMarker([lat, lon], { radius: 7, color: "#fff", weight: 3, fillColor: "#d88a58", fillOpacity: 1 }).bindPopup("Your selected area").addTo(map);
  map.setView([lat, lon], 14);

  try {
    const found = await fetchCafes(lat, lon, signal);
    if (requestId !== discoverySequence) return;
    cafes = found.map((cafe) => ({ ...cafe, distance: distanceKm([lat, lon], [cafe.lat, cafe.lon]) }));
    activeCafeId = null;
    renderMarkers();
    renderList();
    setStatus(cafes.length ? `Showing cafés near ${label}. Select a place to explore it.` : `No cafés found near ${label}. Try a different area.`);
  } catch (error) {
    if (requestId !== discoverySequence || error.name === "AbortError") return;
    cafes = [];
    activeCafeId = null;
    clearMarkers();
    renderList();
    $("cafeList").innerHTML = '<div class="error-note" role="alert">We couldn’t load café data right now. The public map-data services may be busy. Please try again in a moment.</div>';
    setStatus("Cafe data could not be loaded. Please try again.");
  }
}
function locateUser() {
  if (!window.isSecureContext) {
    setStatus("Location requires a secure HTTPS page. Open the official Cafe Finder link, not a preview.");
    return;
  }
  if (!navigator.geolocation) {
    setStatus("This browser does not provide location access. Search for your city or neighbourhood instead.");
    return;
  }
  const button = $("locateButton");
  const original = button.innerHTML;
  button.disabled = true;
  button.textContent = "Finding you…";
  setStatus("Waiting for your browser's location permission. Choose Allow if prompted…");
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      button.disabled = false;
      button.innerHTML = original;
      discover(coords.latitude, coords.longitude, "your current location");
    },
    (error) => {
      button.disabled = false;
      button.innerHTML = original;
      const messages = {
        1: "Location access is blocked. In your browser's site settings, allow Location for dikshant-exe.github.io, then press Use my location again.",
        2: "Your device couldn't determine its location. Check that device location services are enabled, or search for your area.",
        3: "Location took too long. Try again, or search for your neighbourhood."
      };
      setStatus(messages[error.code] || "Location is unavailable. Search for your city or neighbourhood instead.");
    },
    { enableHighAccuracy: false, timeout: 20000, maximumAge: 300000 }
  );
}
async function searchPlace(place) {
  const query = place.trim();
  if (!query) { setStatus("Enter a city or neighbourhood to search."); return; }
  if (geocodeController) geocodeController.abort();
  geocodeController = new AbortController();
  const requestId = ++geocodeSequence;
  setStatus(`Searching for ${query}…`);
  $("resultCount").textContent = "Finding area…";
  try {
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.search = new URLSearchParams({ q: query, format: "jsonv2", limit: "5", addressdetails: "1", countrycodes: "np" });
    const response = await fetch(url, { signal: geocodeController.signal, headers: { "Accept-Language": "en" } });
    if (!response.ok) throw new Error(`Place search service returned HTTP ${response.status}. Please try again shortly.`);
    const results = await response.json();
    if (requestId !== geocodeSequence) return;
    if (!results.length) {
      setStatus(`No matching place found for "${query}". Try a nearby landmark or neighbourhood name.`);
      $("resultCount").textContent = "No matching area";
      return;
    }
    const result = results[0];
    await discover(Number(result.lat), Number(result.lon), result.display_name.split(",").slice(0, 2).join(","));
  } catch (error) {
    if (error.name === "AbortError" || requestId !== geocodeSequence) return;
    setStatus(error.message || "Place search failed. Check your connection and try again.");
    $("resultCount").textContent = "Search unavailable";
  }
}
$("locateButton").addEventListener("click", locateUser);
$("emptyLocateButton").addEventListener("click", locateUser);
$("searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  searchPlace($("placeInput").value);
});
$("sortSelect").addEventListener("change", renderList);
initMap();
