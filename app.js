const DEFAULT_CENTER = [27.7172, 85.3240]; // Kathmandu fallback; user can search any area.
const DEFAULT_ZOOM = 13;
const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter"
];
const $ = (id) => document.getElementById(id);
let map;
let markers = [];
let cafes = [];
let userMarker = null;
let activeCafeId = null;
let currentCenter = DEFAULT_CENTER;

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
  return parts.length ? parts.join(", ") : (tags["addr:full"] || tags["addr:place"] || tags["description"] || "Address not listed");
}
function mapCafe(element) {
  const tags = element.tags || {};
  const lat = element.lat ?? element.center?.lat;
  const lon = element.lon ?? element.center?.lon;
  if (typeof lat !== "number" || typeof lon !== "number") return null;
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
async function fetchCafes(lat, lon) {
  const query = `[out:json][timeout:25];(node["amenity"~"^(cafe|coffee_shop)$"](around:4500,${lat},${lon});way["amenity"~"^(cafe|coffee_shop)$"](around:4500,${lat},${lon});relation["amenity"~"^(cafe|coffee_shop)$"](around:4500,${lat},${lon}););out center tags;`;
  let lastError;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams({ data: query })
      });
      if (!response.ok) throw new Error(`Map data service returned ${response.status}`);
      const data = await response.json();
      return (data.elements || []).map(mapCafe).filter(Boolean);
    } catch (error) { lastError = error; }
  }
  throw lastError || new Error("Cafe data is temporarily unavailable.");
}
function clearMarkers() {
  markers.forEach((marker) => map.removeLayer(marker));
  markers = [];
}
function renderMarkers() {
  clearMarkers();
  cafes.forEach((cafe) => {
    const marker = L.marker([cafe.lat, cafe.lon]).addTo(map);
    marker.bindPopup(`<b>${escapeHtml(cafe.name)}</b><br>${escapeHtml(cafe.kind)}<br><a href="https://www.google.com/maps/dir/?api=1&destination=${cafe.lat},${cafe.lon}" target="_blank" rel="noreferrer">Get directions ↗</a>`);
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
  $("resultMeta").textContent = cafes.length ? `Within 4.5 km · OpenStreetMap data` : "Try another area";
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
        <div class="cafe-actions"><a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(cafe.name + " " + cafe.address)}" target="_blank" rel="noreferrer">Reviews & details ↗</a><a href="https://www.google.com/maps/dir/?api=1&destination=${cafe.lat},${cafe.lon}" target="_blank" rel="noreferrer">Directions ↗</a></div>
      </div>
      <span class="cafe-distance">${formatDistance(cafe.distance)}</span>
    </article>`).join("");
  document.querySelectorAll(".cafe-card").forEach((card) => {
    const activate = () => selectCafe(card.dataset.id, true);
    card.addEventListener("click", activate);
    card.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } });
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
  currentCenter = [lat, lon];
  setStatus(`Looking for cafés around ${label}…`);
  $("cafeList").innerHTML = '<div class="loading">Finding nearby coffee spots…</div>';
  $("resultCount").textContent = "Searching…";
  if (userMarker) map.removeLayer(userMarker);
  userMarker = L.circleMarker([lat, lon], { radius: 7, color: "#fff", weight: 3, fillColor: "#d88a58", fillOpacity: 1 }).bindPopup("Your selected area");
  map.setView([lat, lon], 14);
  try {
    const found = await fetchCafes(lat, lon);
    cafes = found.map((cafe) => ({ ...cafe, distance: distanceKm([lat, lon], [cafe.lat, cafe.lon]) }));
    activeCafeId = null;
    renderMarkers();
    renderList();
    setStatus(cafes.length ? `Showing cafés near ${label}. Select a place to explore it.` : `No cafés found near ${label}. Try a different area.`);
  } catch (error) {
    cafes = [];
    clearMarkers();
    renderList();
    $("cafeList").innerHTML = `<div class="error-note">We couldn't load café data right now. The public map-data service may be busy. Please try again in a moment.<br><small>${escapeHtml(error.message)}</small></div>`;
    setStatus("Cafe data could not be loaded. Please try again.");
  }
}
function locateUser() {
  if (!navigator.geolocation) {
    setStatus("Your browser does not support location. Search for a city or area instead.");
    return;
  }
  setStatus("Requesting your location permission…");
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => discover(coords.latitude, coords.longitude, "your location"),
    (error) => {
      const message = error.code === error.PERMISSION_DENIED ? "Location permission was not granted. You can search for an area instead." : "We couldn't determine your location. Try searching for an area.";
      setStatus(message);
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
  );
}
async function searchPlace(place) {
  if (!place.trim()) { setStatus("Enter a city or neighbourhood to search."); return; }
  setStatus(`Finding ${place.trim()}…`);
  try {
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.search = new URLSearchParams({ q: place.trim(), format: "jsonv2", limit: "1" });
    const response = await fetch(url);
    if (!response.ok) throw new Error("Place search is temporarily unavailable.");
    const results = await response.json();
    if (!results.length) { setStatus("We couldn't find that place. Try a different search."); return; }
    const result = results[0];
    await discover(Number(result.lat), Number(result.lon), result.display_name.split(",").slice(0, 2).join(","));
  } catch (error) { setStatus(error.message || "Place search failed. Please try again."); }
}
$("locateButton").addEventListener("click", locateUser);
$("emptyLocateButton").addEventListener("click", locateUser);
$("searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  searchPlace($("placeInput").value);
});
$("sortSelect").addEventListener("change", renderList);
initMap();
