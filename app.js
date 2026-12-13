/*
 * Roam — static café discovery on top of OpenStreetMap public services.
 * No backend, no API keys, no build step; runs on GitHub Pages.
 *
 * Architecture (after a full audit of the previous zero-results failures):
 *  1. Geocoding: Nominatim first (deterministically ranked), then Photon as an
 *     independent fallback. "No match" and "service down" are distinct states.
 *  2. Places: a lean core Overpass query (amenity=cafe/coffee_shop) renders
 *     first; restaurants load as a non-blocking enrichment for the
 *     "Coffee & food" filter and may fail without taking the cafés down.
 *  3. Transport: form-encoded POST first; one URL-encoded GET retry per
 *     endpoint only after fast network failures (never after timeouts or
 *     rate limits, to keep load on the shared public instances bounded);
 *     then the second public Overpass instance.
 *  4. Overpass reports server-side query timeouts as HTTP 429 with a
 *     "timed out" remark. Those are classified separately from real rate
 *     limiting so the user gets accurate, actionable guidance instead of a
 *     generic "wait a minute" that never fixes a too-heavy query.
 */

const DEFAULT_CENTER=[27.7172,85.3240];
const OVERPASS_ENDPOINTS=["https://overpass-api.de/api/interpreter","https://overpass.private.coffee/api/interpreter","https://overpass.kumi.systems/api/interpreter"];
const NOMINATIM_URL="https://nominatim.openstreetmap.org/search";
const PHOTON_URL="https://photon.komoot.io/api/";
const NOMINATIM_TIMEOUT_MS=12000;
const PHOTON_TIMEOUT_MS=9000;
let SEARCH_RADIUS_METERS=3500;
let accuracyCircle=null;
let lastSearch=null,searchCircle=null;
const CORE_SERVER_TIMEOUT_S=15;
const ENRICH_SERVER_TIMEOUT_S=20;
const CLIENT_TIMEOUT_MARGIN_MS=4000;

const $=id=>document.getElementById(id);

let map=null;
let markers=[];
let cafes=[];
let userMarker=null;
let activeCafeId=null;
let discoveryController=null;
let geocodeController=null;
let sequence=0;
let activeFilter="all";
let hasSearched=false;
let restaurantsUnavailable=false;
let lastGoodEndpoint=null;
let activeIntent=null;
const compareIds=new Set();
const HISTORY_KEY="roam-recent-searches";
const Rec=window.RoamRecommend;
function matchOf(c){return activeIntent&&Rec?Rec.score(c,activeIntent):null}

function loadSaved(){try{const value=JSON.parse(localStorage.getItem("roam-saved-cafes")||"[]");return new Set(Array.isArray(value)?value.filter(x=>typeof x==="string"):[])}catch{return new Set()}}
const SAVED_KEY="roam-saved-places-v2";
const savedPlaces=new Map();
try{const raw=JSON.parse(localStorage.getItem(SAVED_KEY)||"[]");if(Array.isArray(raw))raw.forEach(p=>{if(p&&typeof p.id==="string"&&typeof p.name==="string"&&Number.isFinite(p.lat)&&Number.isFinite(p.lon))savedPlaces.set(p.id,p)})}catch{}
const saved=loadSaved();
savedPlaces.forEach((_,id)=>saved.add(id));
/* ---- Passport (places you have been) and private notes: stored only in this browser ---- */
const VISITED_KEY="roam-visited-v1",NOTES_KEY="roam-notes-v1";
const visitedPlaces=new Map();let notes={};
try{const r=JSON.parse(localStorage.getItem(VISITED_KEY)||"[]");if(Array.isArray(r))r.forEach(p=>{if(p&&typeof p.id==="string"&&typeof p.name==="string"&&Number.isFinite(p.lat)&&Number.isFinite(p.lon))visitedPlaces.set(p.id,p)})}catch{}
try{const r=JSON.parse(localStorage.getItem(NOTES_KEY)||"{}");if(r&&typeof r==="object"&&!Array.isArray(r))Object.keys(r).forEach(k=>{if(typeof r[k]==="string")notes[k]=r[k].slice(0,500)})}catch{}
/* ---- Home spot: one exact position you choose, kept only in this browser ---- */
const HOME_KEY="roam-home-v1";
let home=null;
try{const r=JSON.parse(localStorage.getItem(HOME_KEY)||"null");if(r&&Number.isFinite(r.lat)&&Number.isFinite(r.lon)&&Math.abs(r.lat)<=90&&Math.abs(r.lon)<=180)home={lat:r.lat,lon:r.lon}}catch{}
/* ---- Places you add yourself: stored only in this browser ---- */
const MINE_KEY="roam-mine-v1";
const minePlaces=new Map();
try{const r=JSON.parse(localStorage.getItem(MINE_KEY)||"[]");if(Array.isArray(r))r.forEach(p=>{if(p&&typeof p.id==="string"&&p.id.startsWith("mine-")&&typeof p.name==="string"&&Number.isFinite(p.lat)&&Number.isFinite(p.lon))minePlaces.set(p.id,p)})}catch{}
function withMine(list,lat,lon){
  const have=new Set(list.map(c=>c.id)),out=[...list];
  minePlaces.forEach(p=>{const d=distanceKm([lat,lon],[p.lat,p.lon]);if(d*1000<=SEARCH_RADIUS_METERS&&!have.has(p.id))out.push({...p,distance:d})});
  return out;
}
const amenFilters=new Set();
function persist(key,val){try{localStorage.setItem(key,JSON.stringify(val));return true}catch{status("Could not save: browser storage is blocked.");return false}}
function toggleVisited(c){
  if(visitedPlaces.has(c.id)){visitedPlaces.delete(c.id);toast("Removed from your passport.")}
  else{visitedPlaces.set(c.id,{...snapshotOf(c),visitedOn:new Date().toISOString().slice(0,10)});toast("Stamped! "+visitedPlaces.size+" place"+(visitedPlaces.size===1?"":"s")+" in your passport.","success")}
  persist(VISITED_KEY,[...visitedPlaces.values()]);renderList();refreshSheet();
}
function setNote(id,text){const t=text.slice(0,500);if(t.trim())notes[id]=t;else delete notes[id];persist(NOTES_KEY,notes)}
function copySavedList(){
  const items=[...savedPlaces.values()];
  if(!items.length){toast("Nothing saved yet. Tap ♡ on a place first.","error");return}
  const text="My Roam list\n"+items.map((p,i)=>(i+1)+". "+p.name+(p.address&&p.address!=="Address not listed"?" — "+p.address:"")+"\n   "+gmapsDirections(p)).join("\n")+"\n\nFound with Roam · map data © OpenStreetMap contributors";
  (navigator.clipboard&&navigator.clipboard.writeText?navigator.clipboard.writeText(text):Promise.reject()).then(()=>toast("Copied your saved list."),()=>{window.prompt("Copy your list:",text)});
}
const AMEN={wifi:["Wi-Fi",t=>["wlan","yes","free"].includes(t.internet_access)],outdoor:["Outdoor seating",t=>t.outdoor_seating==="yes"],takeaway:["Takeaway",t=>t.takeaway==="yes"],wheelchair:["Wheelchair access",t=>t.wheelchair==="yes"]};
function findPlace(id){return cafes.find(x=>x.id===id)||savedPlaces.get(id)||null}
function snapshotOf(c){const{distance,...rest}=c;return rest}

/* ---- Offline: keep the last successful search so it can be shown without a connection ---- */
const LAST_KEY="roam-last-search-v1";
/* Privacy: searches made from your device location are never stored, and the search centre itself is not stored
   (it is re-derived from the public café coordinates), so no personal position is kept. */
function rememberLast(label){if(label==="your current location"||label==="your pinned spot")return;try{localStorage.setItem(LAST_KEY,JSON.stringify({label,at:Date.now(),places:cafes.slice(0,120).map(p=>{const{distance,...rest}=p;return rest})}))}catch{}}
function offlineBanner(on,text){const b=$("offlineBanner");if(!b)return;b.hidden=!on;if(text)b.textContent=text}
function loadLastSearch(quiet){
  let last;try{last=JSON.parse(localStorage.getItem(LAST_KEY)||"null")}catch{}
  if(!last||!Array.isArray(last.places)||!last.places.length)return false;
  const mins=Math.max(1,Math.round((Date.now()-last.at)/60000)),ago=mins<90?mins+" min":Math.round(mins/60)+" h";
  const ok=last.places.filter(p=>p&&typeof p.id==="string"&&typeof p.name==="string"&&Number.isFinite(p.lat)&&Number.isFinite(p.lon));
  if(!ok.length)return false;
  const cLat=ok.reduce((s,p)=>s+p.lat,0)/ok.length,cLon=ok.reduce((s,p)=>s+p.lon,0)/ok.length;
  lastSearch={lat:cLat,lon:cLon,label:last.label};
  cafes=ok.map(p=>({...p,distance:distanceKm([cLat,cLon],[p.lat,p.lon])}));
  renderMarkers(true);renderList();
  if(quiet){status("Showing your saved results near "+last.label+" (from "+ago+" ago). Search again for fresh data.");document.getElementById("discover").scrollIntoView({behavior:"smooth"});return true}
  offlineBanner(true,"You’re offline. Showing your last search ("+last.label+", saved "+ago+" ago). Opening hours and details may be out of date.");
  status("Offline: showing your last search near "+last.label+".");
  return true;
}
window.addEventListener("offline",()=>{offlineBanner(true,"You’re offline. New searches and map tiles need a connection.");if(!cafes.length)loadLastSearch()});
window.addEventListener("online",()=>{offlineBanner(false);toast("Back online.")});
function status(message){$("statusMessage").textContent=message}
/* Toasts: polite live region, never role="alert" (the inline error note owns that). */
function toast(message,kind){
  const box=$("toasts");if(!box)return;
  const el=document.createElement("div");el.className="toast "+(kind==="error"?"toast-error":"toast-ok");
  el.textContent=(kind==="error"?"⚠ ":"✓ ")+message;box.appendChild(el);
  while(box.children.length>3)box.firstChild.remove();
  setTimeout(()=>{el.classList.add("out");setTimeout(()=>el.remove(),300)},kind==="error"?6000:3200);
}

function escapeHtml(value=""){return String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}

/* OSM tags are untrusted user data: only http(s) URLs may ever become links. */
function safeHttpUrl(value){
  if(!value)return null;
  let raw=String(value).trim();
  if(!raw)return null;
  if(!/^[a-z][a-z0-9+.-]*:/i.test(raw))raw="https://"+raw;
  try{const url=new URL(raw);return(url.protocol==="http:"||url.protocol==="https:")?url.href:null}catch{return null}
}

function initMap(){
  if(!window.L){const panel=$("map");if(panel)panel.innerHTML='<div class="empty-results">The map library could not load. You can still search and browse places in the results list.</div>';status("Map display is unavailable, but café search can still work.");return false}
  try{
    map=L.map("map",{scrollWheelZoom:false}).setView(DEFAULT_CENTER,13);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(map);
    return true
  }catch(error){
    map=null;
    const panel=$("map");
    if(panel)panel.innerHTML='<div class="empty-results">The map could not start. You can still use the café results and directions links.</div>';
    status("Map display failed to initialize. Café search remains available.");
    return false
  }
}

function distanceKm(a,b){const rad=n=>n*Math.PI/180,dLat=rad(b[0]-a[0]),dLon=rad(b[1]-a[1]),x=Math.sin(dLat/2)**2+Math.cos(rad(a[0]))*Math.cos(rad(b[0]))*Math.sin(dLon/2)**2;return 6371*2*Math.atan2(Math.sqrt(x),Math.sqrt(1-x))}


/* ---- Map links. Coordinates alone make Google pick whatever building is nearest the point,
   which can look like "a different place", so named links carry the café name with a
   viewport centred on its OpenStreetMap coordinates. ---- */
function gmapsDirections(c){return "https://www.google.com/maps/dir//"+encodeURIComponent(c.name)+"/@"+c.lat+","+c.lon+",18z"}
function areaHint(c){
  if(c.address&&c.address!=="Address not listed")return c.address;
  const l=lastSearch&&lastSearch.label;
  return l&&!/^(your current location|your pinned spot|the shared area|this map area)$/.test(l)?l.split(",")[0]:"";
}
/* Google's own search URL shape (…/search/<query>/@lat,lon,zoom): results are ranked near that viewport. */
function gmapsPlace(c){return "https://www.google.com/maps/search/"+encodeURIComponent([c.name,areaHint(c)].filter(Boolean).join(" ")).replace(/%20/g,"+")+"/@"+c.lat+","+c.lon+",17z"}
function gmapsEmbed(c){return "https://www.google.com/maps?q="+encodeURIComponent([c.name,areaHint(c)].filter(Boolean).join(" "))+"&ll="+c.lat+","+c.lon+"&z=17&output=embed"}
function gmapsExactPin(c){return "https://www.google.com/maps/dir/?api=1&travelmode=walking&destination="+c.lat+","+c.lon}
function osmDirections(c){return "https://www.openstreetmap.org/directions?engine=fossgis_osrm_foot&route=%3B"+c.lat+"%2C"+c.lon+"#map=18/"+c.lat+"/"+c.lon}
function walkMinutes(km){return Number.isFinite(km)?Math.max(1,Math.round(km*1.3/4.8*60)):null}
function distanceLabel(km){if(!Number.isFinite(km))return"Saved place";return km<1?Math.round(km*1000)+" m away":km.toFixed(1)+" km away"}

function addressOf(t){return [t["addr:street"],t["addr:suburb"]||t["addr:neighbourhood"],t["addr:city"]||t["addr:town"]].filter(Boolean).join(", ")||t["addr:full"]||t["addr:place"]||"Address not listed"}

/* Strictly validate elements against the amenity set the query asked for.
   This also makes the enrichment phase idempotent if a server returns
   unexpected elements. */
function mapElement(e,allowedAmenities){
  if(!e||typeof e!=="object"||Array.isArray(e))return null;
  /* Overpass tags are strings. Drop anything else and cap lengths so odd data can't break the UI. */
  const t={};
  if(e.tags&&typeof e.tags==="object"&&!Array.isArray(e.tags))for(const[k,v]of Object.entries(e.tags))if(typeof v==="string")t[k]=v.slice(0,1000);
  if(t.name)t.name=t.name.slice(0,120);
  const type=t.amenity&&allowedAmenities.includes(t.amenity)?t.amenity:(t.shop&&allowedAmenities.includes("shop:"+t.shop)?"shop:"+t.shop:null);
  if(!type)return null;
  /* Defence in depth: only guess "café" for other tags when the name or cuisine says so. */
  if(["fast_food","bar","pub","ice_cream","shop:bakery"].includes(type)){
    const nameOk=new RegExp(LIKELY_CAFE_NAME,"i").test(t.name||""),cuisineOk=type!=="shop:bakery"&&/coffee|tea/i.test(t.cuisine||"");
    if(!nameOk&&!cuisineOk)return null;
  }
  const lat=e.lat??e.center?.lat,lon=e.lon??e.center?.lon;
  if(typeof lat!=="number"||typeof lon!=="number"||!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180)return null;
  return{
    id:e.type+"-"+e.id,
    name:t.name||t.brand||t.operator||"Unnamed café",
    lat,lon,
    address:addressOf(t),
    amenity:t.amenity||type,
    likely:!(type==="cafe"||type==="coffee_shop"||type==="restaurant"),
    kind:type==="restaurant"?"Coffee & food":type==="coffee_shop"?"Coffee shop":type==="cafe"?"Café":type==="shop:coffee"||type==="shop:tea"?"Coffee & tea shop":type==="shop:bakery"?"Bakery (café-like name)":"Likely café (mapped as "+type.replace("_"," ")+")",
    cuisine:t.cuisine||"",
    opening:t.opening_hours||"",
    website:safeHttpUrl(t.website||t["contact:website"])||"",
    phone:t.phone||t["contact:phone"]||"",
    outdoor:t.outdoor_seating||"",
    wheelchair:t.wheelchair||"",
    tags:t
  }
}

function coreQuery(lat,lon){return `[out:json][timeout:${CORE_SERVER_TIMEOUT_S}];nwr["amenity"~"^(cafe|coffee_shop)$"](around:${SEARCH_RADIUS_METERS},${lat},${lon});out center;`}
const LIKELY_CAFE_NAME="caf[eé]|coffee|espresso|chiya|roast|brew|bakery|barista";
function enrichmentQuery(lat,lon){
  const a=`(around:${SEARCH_RADIUS_METERS},${lat},${lon})`;
  /* Restaurants (for "Coffee & food"), plus places that are very likely cafés
     but were mapped under another tag: café-like names or coffee/tea cuisine on
     fast-food/bar/pub/ice-cream, coffee/tea shops, and bakeries with café-like names. */
  return `[out:json][timeout:${ENRICH_SERVER_TIMEOUT_S}];(nwr["amenity"="restaurant"]${a};nwr["amenity"~"^(fast_food|bar|pub|ice_cream)$"]["name"~"${LIKELY_CAFE_NAME}",i]${a};nwr["amenity"~"^(fast_food|bar|pub|ice_cream)$"]["cuisine"~"coffee|tea",i]${a};nwr["shop"~"^(coffee|tea)$"]${a};nwr["shop"="bakery"]["name"~"${LIKELY_CAFE_NAME}",i]${a};);out center;`
}
const ENRICH_TYPES=["restaurant","fast_food","bar","pub","ice_cream","shop:coffee","shop:tea","shop:bakery"];

function hostOf(endpoint){try{return new URL(endpoint).host}catch{return endpoint}}

/* Best-effort read of an Overpass error remark (the public instance reports
   runtime timeouts as HTTP 429 with a "timed out" remark in the body). */
async function readOverpassRemark(response){
  try{const data=await response.json();return data&&typeof data.remark==="string"&&data.remark.trim()?data.remark.trim():null}catch{return null}
}

/* One endpoint, POST first, then a single URL-encoded GET retry only when the
   POST failed fast at the network layer. Timeouts and rate limits are never
   retried on the same endpoint. Throws AbortError only for user-initiated
   cancellation via the outer signal. */
async function requestOverpass(endpoint,query,options){
  const failures=[];
  for(const method of ["POST","GET"]){
    if(options.signal.aborted)throw new DOMException("Cancelled","AbortError");
    const controller=new AbortController();
    let timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;controller.abort()},options.clientTimeoutMs);
    const abort=()=>controller.abort();
    options.signal.addEventListener("abort",abort,{once:true});
    try{
      const response=method==="POST"
        ? await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded;charset=UTF-8"},body:new URLSearchParams({data:query}),signal:controller.signal})
        : await fetch(endpoint+"?data="+encodeURIComponent(query),{method:"GET",signal:controller.signal});
      if(response.status===429||response.status===403){
        const remark=await readOverpassRemark(response);
        failures.push({host:hostOf(endpoint),kind:/timed out|timeout/i.test(remark||"")?"timeout":"rate",detail:remark||"HTTP "+response.status});
        break;
      }
      if(!response.ok){
        failures.push({host:hostOf(endpoint),kind:"http",detail:"HTTP "+response.status});
        break;
      }
      let data;
      try{data=await response.json()}catch{failures.push({host:hostOf(endpoint),kind:"server",detail:"server returned an error page instead of data"});break}
      if(typeof data.remark==="string"&&data.remark.trim()){
        failures.push({host:hostOf(endpoint),kind:/timed out|timeout/i.test(data.remark)?"timeout":"server",detail:data.remark.trim().slice(0,120)});
        break;
      }
      if(!Array.isArray(data.elements)){
        failures.push({host:hostOf(endpoint),kind:"format",detail:"unexpected response shape"});
        break;
      }
      return{elements:data.elements};
    }catch(error){
      if(options.signal.aborted)throw new DOMException("Cancelled","AbortError");
      failures.push({host:hostOf(endpoint),kind:timedOut?"timeout":"network",detail:timedOut?"no response before timeout":String((error&&error.message)||"request failed").slice(0,120)});
      if(timedOut)break;
    }finally{
      clearTimeout(timer);
      options.signal.removeEventListener("abort",abort);
    }
  }
  return{failures};
}

async function fetchPlaces(query,allowedAmenities,signal,clientTimeoutMs){
  const ordered=lastGoodEndpoint?[lastGoodEndpoint,...OVERPASS_ENDPOINTS.filter(e=>e!==lastGoodEndpoint)]:[...OVERPASS_ENDPOINTS];
  const failures=[];
  for(const endpoint of ordered){
    if(signal.aborted)throw new DOMException("Cancelled","AbortError");
    const outcome=await requestOverpass(endpoint,query,{signal,clientTimeoutMs});
    if(outcome.elements){
      lastGoodEndpoint=endpoint;
      return outcome.elements.map(e=>mapElement(e,allowedAmenities)).filter(Boolean);
    }
    failures.push(...outcome.failures);
  }
  const err=new Error("Café data is temporarily unavailable. Please try again.");
  err.failures=failures;
  throw err;
}

/* Fallback when both Overpass servers fail: Nominatim's category search is an
   independent public service that also serves OpenStreetMap data. It returns a
   smaller set (<=40 places), so the UI says so. One request per user action. */
async function nominatimPlaces(lat,lon,signal){
  const dLat=SEARCH_RADIUS_METERS/111320,dLon=SEARCH_RADIUS_METERS/(111320*Math.max(.2,Math.cos(lat*Math.PI/180)));
  const url=new URL(NOMINATIM_URL);
  url.search=new URLSearchParams({q:"cafe",format:"jsonv2",limit:"40",bounded:"1",extratags:"1",viewbox:[lon-dLon,lat+dLat,lon+dLon,lat-dLat].join(",")}).toString();
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),NOMINATIM_TIMEOUT_MS),abort=()=>controller.abort();
  signal.addEventListener("abort",abort,{once:true});
  try{
    const response=await fetch(url,{signal:controller.signal});
    if(!response.ok)throw new Error("HTTP "+response.status);
    const rows=await response.json();
    if(!Array.isArray(rows))throw new Error("unexpected response");
    return rows.filter(r=>r&&r.class==="amenity"&&(r.type==="cafe"||r.type==="coffee_shop")&&r.osm_type&&r.osm_id).map(r=>mapElement({type:r.osm_type,id:r.osm_id,lat:parseFloat(r.lat),lon:parseFloat(r.lon),tags:{...(r.extratags||{}),amenity:r.type,name:r.name||(r.display_name||"").split(",")[0]}},["cafe","coffee_shop"])).filter(Boolean);
  }finally{clearTimeout(timer);signal.removeEventListener("abort",abort)}
}

/* Second independent fallback: Photon (komoot) category search, filtered to amenity=cafe. */
async function photonPlaces(lat,lon,signal){
  const dLat=SEARCH_RADIUS_METERS/111320,dLon=SEARCH_RADIUS_METERS/(111320*Math.max(.2,Math.cos(lat*Math.PI/180)));
  const url=new URL(PHOTON_URL);
  url.search=new URLSearchParams({q:"cafe",lat:String(lat),lon:String(lon),limit:"50",osm_tag:"amenity:cafe",bbox:[lon-dLon,lat-dLat,lon+dLon,lat+dLat].join(",")}).toString();
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),PHOTON_TIMEOUT_MS),abort=()=>controller.abort();
  signal.addEventListener("abort",abort,{once:true});
  try{
    const response=await fetch(url,{signal:controller.signal});
    if(!response.ok)throw new Error("HTTP "+response.status);
    const data=await response.json();
    if(!data||!Array.isArray(data.features))throw new Error("unexpected response");
    const types={N:"node",W:"way",R:"relation"};
    return data.features.map(f=>{
      const p=f&&f.properties||{},c=f&&f.geometry&&f.geometry.coordinates;
      if(p.osm_key!=="amenity"||!["cafe","coffee_shop"].includes(p.osm_value)||!types[p.osm_type]||!Array.isArray(c))return null;
      return mapElement({type:types[p.osm_type],id:p.osm_id,lat:c[1],lon:c[0],tags:{amenity:p.osm_value,name:p.name,"addr:street":p.street,"addr:city":p.city||p.district}},["cafe","coffee_shop"])
    }).filter(Boolean);
  }finally{clearTimeout(timer);signal.removeEventListener("abort",abort)}
}

function describeFailures(failures){
  const parts=(failures||[]).map(f=>(f.host?f.host+": ":"")+(f.detail||f.kind)).filter(Boolean);
  return parts.length?" ("+parts.slice(0,4).join(" · ")+")":"";
}

function friendlyOverpassError(failures){
  const has=kind=>(failures||[]).some(f=>f.kind===kind);
  let guidance;
  if(has("timeout"))guidance="The public map service could not finish this search in time. Try again, or search a smaller neighbourhood (for example Thamel instead of a whole city).";
  else if(has("rate"))guidance="The public map service is limiting requests from this network right now. Wait about a minute, then try again.";
  else if(has("server")||has("http")||has("format"))guidance="A public map data service responded with an error. This is usually temporary — try again in a moment.";
  else guidance="The public map data services could not be reached from this network. Check your connection, or temporarily allow this site in strict content blockers, then try again.";
  return guidance+describeFailures(failures);
}

let clusterLayer=null;
function clearMarkers(){if(clusterLayer)clusterLayer.clearLayers();if(map)markers.forEach(m=>map.removeLayer(m));markers=[]}
function clusterIcon(cluster){return L.divIcon({html:`<div class="roam-cluster"><span>${cluster.getChildCount()}</span></div>`,className:"roam-cluster-wrap",iconSize:[42,42]})}

function filteredCafes(){
  let list=[...cafes];
  if(activeFilter==="saved"){
    const live=new Set(cafes.map(c=>c.id));
    list=list.filter(c=>saved.has(c.id));
    savedPlaces.forEach((p,id)=>{if(!live.has(id))list.push({...p,distance:lastSearch?distanceKm([lastSearch.lat,lastSearch.lon],[p.lat,p.lon]):NaN})});
  }
  else if(activeFilter==="visited"){
    const live=new Set(cafes.map(c=>c.id));
    list=list.filter(c=>visitedPlaces.has(c.id));
    visitedPlaces.forEach((p,id)=>{if(!live.has(id))list.push({...p,distance:lastSearch?distanceKm([lastSearch.lat,lastSearch.lon],[p.lat,p.lon]):NaN})});
  }
  else if(activeFilter==="cafe")list=list.filter(c=>c.amenity==="cafe");
  else if(activeFilter==="coffee")list=list.filter(c=>c.amenity==="coffee_shop");
  else if(activeFilter==="restaurant")list=list.filter(c=>c.amenity!=="cafe"&&c.amenity!=="coffee_shop");
  else if(activeFilter==="open")list=list.filter(c=>Rec&&Rec.openNow(c.tags&&c.tags.opening_hours)===true);
  if(amenFilters.size)list=list.filter(c=>[...amenFilters].every(k=>AMEN[k][1](c.tags||{})));
  const mode=$("sortSelect").value,dist=x=>Number.isFinite(x.distance)?x.distance:1e9;
  if(mode==="match"&&activeIntent)return list.sort((a,b)=>matchOf(b).percent-matchOf(a).percent||dist(a)-dist(b));
  return list.sort((a,b)=>mode==="name"?a.name.localeCompare(b.name):dist(a)-dist(b))
}

function pinIcon(selected){return L.divIcon?L.divIcon({className:"roam-pin-wrap",html:`<span class="roam-pin${selected?" selected":""}"></span>`,iconSize:[30,38],iconAnchor:[15,36],popupAnchor:[0,-30]}):undefined}
function renderMarkers(fit){
  clearMarkers();
  if(!map)return;
  bindMapExtras();
  if(!clusterLayer&&L.markerClusterGroup&&L.divIcon){try{clusterLayer=L.markerClusterGroup({showCoverageOnHover:false,maxClusterRadius:46,iconCreateFunction:clusterIcon,spiderfyOnMaxZoom:true});map.addLayer(clusterLayer)}catch(e){clusterLayer=null;console.warn("Roam: clustering unavailable",e)}}
  cafes.forEach(c=>{
    const m=L.marker([c.lat,c.lon],pinIcon(c.id===activeCafeId)?{icon:pinIcon(c.id===activeCafeId),keyboard:false}:{});
    if(clusterLayer)clusterLayer.addLayer(m);else m.addTo(map);
    m.bindPopup(`<strong>${escapeHtml(c.name)}</strong><br>${escapeHtml(c.kind)}<br><a target="_blank" rel="noopener" href="${gmapsDirections(c)}">Directions ↗</a>`);
    m.on("click",()=>selectCafe(c.id,false));
    markers.push(m);
  });
  if(userMarker)userMarker.addTo(map);
  if(fit&&lastSearch&&/^(your current location|your pinned spot)$/.test(lastSearch.label||"")){
    /* Keep the person on screen: frame them together with the nearest few places. */
    const pts=[[lastSearch.lat,lastSearch.lon],...[...cafes].filter(c=>Number.isFinite(c.distance)).sort((a,b)=>a.distance-b.distance).slice(0,5).map(c=>[c.lat,c.lon])];
    try{map.fitBounds(L.latLngBounds?L.latLngBounds(pts).pad(.25):pts,{maxZoom:16})}catch{map.setView([lastSearch.lat,lastSearch.lon],15)}
  }else if(fit&&markers.length){
    const group=L.featureGroup(userMarker?[...markers,userMarker]:markers);
    map.fitBounds(group.getBounds().pad(.12),{maxZoom:15});
  }
}

/* ---- Roam Match: transparent, tag-based recommendations ---- */
function matchHtml(c){
  const m=matchOf(c);
  if(!m)return"";
  if(!m.enoughData)return `<div class="match-box"><span class="match-badge match-none">No match data</span><p class="match-note">OpenStreetMap lists too little about this place to judge “${escapeHtml(Rec.INTENTS[m.intent].label)}”. Roam won’t guess.</p></div>`;
  const rows=m.signals.map(x=>`<li class="${x.kind}"><b>${x.kind==="verified"?"Verified":"Estimated"}</b> ${escapeHtml(x.text)} <span>${x.points>0?"+":""}${x.points}</span></li>`).join("");
  return `<details class="match-box"><summary><span class="match-badge">${m.percent}% match</span> <span class="match-why">${escapeHtml(Rec.INTENTS[m.intent].label)} · why?</span></summary><ul class="match-signals">${rows}</ul><p class="match-note">Score = sum of signals from OpenStreetMap tags. “Estimated” signals are inferences, not facts.</p></details>`;
}
function setIntent(intent){
  activeIntent=activeIntent===intent?null:intent;
  document.querySelectorAll("[data-intent]").forEach(b=>{const on=b.dataset.intent===activeIntent;b.classList.toggle("active",on);b.setAttribute("aria-pressed",on)});
  $("sortSelect").value=activeIntent?"match":"distance";
  renderList();
  refreshSheet();
}
function renderCompare(){
  const panel=$("comparePanel");
  const picked=cafes.filter(c=>compareIds.has(c.id));
  if(!picked.length){panel.hidden=true;panel.innerHTML="";return}
  panel.hidden=false;
  const head=picked.map(c=>`<th scope="col">${escapeHtml(c.name)}<br><small>${distanceLabel(c.distance)}</small></th>`).join("");
  const labels=Rec.facts(picked[0]).map(r=>r[0]);
  const body=labels.map((label,i)=>`<tr><th scope="row">${escapeHtml(label)}</th>${picked.map(c=>{const v=Rec.facts(c)[i][1];return `<td class="${v==="Not listed"?"unlisted":""}">${escapeHtml(v)}</td>`}).join("")}</tr>`).join("");
  panel.innerHTML=`<div class="compare-head"><h3>Compare (${picked.length}/3)</h3><button type="button" id="clearCompare">Clear</button></div><div class="compare-scroll"><table><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table></div><p class="match-note">Only facts present in OpenStreetMap are shown. “Not listed” means nobody has mapped it — not that the place lacks it.</p>`;
  $("clearCompare").addEventListener("click",()=>{compareIds.clear();renderList()});
}
function toggleCompare(id){
  if(compareIds.has(id))compareIds.delete(id);
  else if(compareIds.size>=3){status("You can compare up to three places. Remove one first.");return}
  else compareIds.add(id);
  renderList();
  refreshSheet();
}
function loadHistory(){try{const v=JSON.parse(localStorage.getItem(HISTORY_KEY)||"[]");return Array.isArray(v)?v.filter(x=>typeof x==="string").slice(0,5):[]}catch{return[]}}
function remember(label){
  const next=[label,...loadHistory().filter(x=>x!==label)].slice(0,5);
  try{localStorage.setItem(HISTORY_KEY,JSON.stringify(next))}catch{}
  renderHistory();
}
function renderHistory(){
  const box=$("recentSearches"),items=loadHistory();
  if(!box)return;
  box.hidden=!items.length;
  box.innerHTML=items.length?"<span>RECENT:</span>"+items.map(x=>`<button type="button" data-recent="${escapeHtml(x)}">${escapeHtml(x.split(",")[0])}</button>`).join("")+'<button type="button" id="clearHistory" class="link-button">Clear</button>':"";
  box.querySelectorAll("[data-recent]").forEach(b=>b.addEventListener("click",()=>{$("placeInput").value=b.dataset.recent;searchPlace(b.dataset.recent)}));
  const clear=$("clearHistory");if(clear)clear.addEventListener("click",()=>{try{localStorage.removeItem(HISTORY_KEY)}catch{}renderHistory()});
}

function openBadge(c){
  if(!c.opening)return"";
  const o=Rec?Rec.openNow(c.opening):null;
  if(o===true){const left=Rec.closesInMinutes?Rec.closesInMinutes(c.opening):null;if(left!==null&&left<=60)return'<span class="cafe-tag tag-closing" title="Based on the hours listed in OpenStreetMap and your device clock">⏳ Closes in '+left+' min</span>'}
  if(o===true)return'<span class="cafe-tag tag-open" title="Based on the hours listed in OpenStreetMap and your device clock">● Open now</span>';
  if(o===false)return'<span class="cafe-tag tag-closed" title="Based on the hours listed in OpenStreetMap and your device clock">Closed now</span>';
  return'<span class="cafe-tag">Hours listed</span>';
}
function cardHtml(c){
  const isSaved=saved.has(c.id);
  const icon=c.amenity==="restaurant"?"🍽":c.amenity==="coffee_shop"?"☕":"♨";
  return `<article class="cafe-card ${activeCafeId===c.id?"active":""}" data-id="${escapeHtml(c.id)}" tabindex="0" role="button" aria-label="Show ${escapeHtml(c.name)} on map">${avatarHtml(c)}<div class="cafe-info"><h3 class="cafe-name">${escapeHtml(c.name)}</h3>${visitedPlaces.has(c.id)?`<span class="stamp" title="In your passport">✓ Been here</span>`:""}<p class="cafe-address">${escapeHtml(c.address)}</p><div class="cafe-tags"><span class="cafe-tag">${escapeHtml(c.kind)}</span>${c.cuisine?`<span class="cafe-tag">${escapeHtml(c.cuisine.replace(/;/g,", "))}</span>`:""}${openBadge(c)}</div>${matchHtml(c)}<div class="cafe-actions"><a href="${gmapsPlace(c)}" target="_blank" rel="noopener noreferrer">Reviews & details ↗</a><a href="${gmapsDirections(c)}" target="_blank" rel="noopener noreferrer">Directions ↗</a>${c.website?`<a href="${escapeHtml(c.website)}" target="_blank" rel="noopener noreferrer">Website ↗</a>`:""}<button type="button" class="reserve-toggle">Request a table</button><button type="button" class="compare-toggle" aria-pressed="${compareIds.has(c.id)}">${compareIds.has(c.id)?"✓ Comparing":"+ Compare"}</button></div></div><div><button class="save-button ${isSaved?"saved":""}" type="button" aria-label="${isSaved?"Remove saved place":"Save place"}" title="Save place">${isSaved?"♥":"♡"}</button><div class="cafe-distance">${distanceLabel(c.distance)}</div></div></article>`;
}

/* ---- Weather for the searched area: Open-Meteo (free, no key). Coordinates are rounded to ~1 km. Failure just hides it. ---- */
let weather=null,weatherSeq=0;
async function loadWeather(lat,lon){
  const id=++weatherSeq;weather=null;
  try{
    const url="https://api.open-meteo.com/v1/forecast?latitude="+lat.toFixed(2)+"&longitude="+lon.toFixed(2)+"&current=temperature_2m&hourly=precipitation_probability&forecast_hours=3&timezone=auto";
    const res=await fetch(url,{signal:AbortSignal.timeout(6000)});
    if(!res.ok)return;const d=await res.json();
    if(id!==weatherSeq)return;
    const t=d&&d.current&&d.current.temperature_2m,p=d&&d.hourly&&Array.isArray(d.hourly.precipitation_probability)?Math.max(...d.hourly.precipitation_probability.filter(Number.isFinite)):NaN;
    if(Number.isFinite(t)){weather={t:Math.round(t),rain:Number.isFinite(p)?p:null};renderStats()}
  }catch{}
}
function weatherHtml(){
  if(!weather)return"";
  const rainy=weather.rain!==null&&weather.rain>=50;
  return `<span class="stat weather-stat" title="Forecast from Open-Meteo"><b>${weather.t}°C</b> now${weather.rain!==null?`, ${weather.rain}% chance of rain in the next 3 h`:""}${rainy?` · covered seating may suit better`:""}</span>`;
}

function renderStats(){
  const el=$("statsStrip");if(!el)return;
  if(!cafes.length){el.hidden=true;el.innerHTML="";return}
  const n=f=>cafes.filter(f).length,t=c=>c.tags||{};
  const items=[[n(c=>Rec&&Rec.openNow(c.opening)===true),"open now"],[n(c=>["wlan","yes","free"].includes(t(c).internet_access)),"list Wi-Fi"],[n(c=>t(c).outdoor_seating==="yes"),"outdoor seating"],[n(c=>c.website),"have a website"]];
  el.hidden=false;
  el.innerHTML=`<span class="stat"><b>${cafes.length}</b> mapped</span>`+items.map(([v,l])=>`<span class="stat"><b>${v}</b> ${l}</span>`).join("")+weatherHtml()+`<span class="stat passport-stat"><b>${visitedPlaces.size}</b> in your passport</span><span class="stat-note">Counts only what OpenStreetMap lists.</span>`;
}
function coverageHtml(){
  if(!lastSearch||activeFilter!=="all"||!cafes.length)return"";
  const real=cafes.filter(c=>!c.mine&&Number.isFinite(c.distance));
  if(!real.length)return"";
  const nearest=Math.min(...real.map(c=>c.distance));
  if(nearest<0.75||cafes.some(c=>c.mine&&c.distance<0.75))return"";
  const dist=nearest<1?Math.round(nearest*1000)+" m":nearest.toFixed(1)+" km";
  const osm="https://www.openstreetmap.org/note/new#map=18/"+lastSearch.lat.toFixed(5)+"/"+lastSearch.lon.toFixed(5);
  return`<div class="coverage-note">The closest café OpenStreetMap knows about is <b>${dist}</b> from here. If there’s one nearer, it probably isn’t mapped yet. <button type="button" id="coverageAdd">Add it for yourself</button> or <a href="${osm}" target="_blank" rel="noopener noreferrer">tell OpenStreetMap ↗</a>.</div>`
}
function homeBannerHtml(){
  if(!lastSearch||lastSearch.label!=="your pinned spot")return"";
  if(home&&distanceKm([home.lat,home.lon],[lastSearch.lat,lastSearch.lon])<0.03)return`<div class="home-note">🏠 This is your saved home spot. “Use my location” uses it whenever your device can’t find you precisely. <button type="button" id="forgetHome">Forget it</button></div>`;
  return`<div class="home-note">Live here, or come often? <button type="button" id="saveHome">Save this as my home spot</button> so “Use my location” stays exact, even on a laptop that can’t find you itself. It is stored only in this browser.</div>`
}
function locWarningHtml(){
  if(!lastSearch||lastSearch.label!=="your current location"||!(lastSearch.accuracy>300))return"";
  const a=accuracyText(lastSearch.accuracy);
  return`<div class="loc-warning" role="alert"><b>This location may be wrong.</b> Your device could only place you within <b>${a}</b>. That usually means it guessed from your internet connection instead of GPS, so the results are centred on a guess. <span class="loc-warning-actions"><button type="button" id="warnPin">Pin my exact spot</button><button type="button" id="warnType">Type my area instead</button></span></div>`
}
function nearestHtml(list){
  const here=lastSearch&&/^(your current location|your pinned spot)$/.test(lastSearch.label||"");
  if(!here||activeFilter!=="all"||!list.length)return"";
  const c=list.filter(x=>Number.isFinite(x.distance)).sort((a,b)=>a.distance-b.distance)[0];
  if(!c)return"";
  const o=Rec?Rec.openNow(c.opening):null;
  const d=c.distance<1?Math.round(c.distance*1000)+" m":c.distance.toFixed(1)+" km";
  return`<button type="button" class="nearest-card" data-nearest="${escapeHtml(c.id)}"><span class="nearest-label">Closest to you</span><span class="nearest-name">${escapeHtml(c.name)}</span><span class="nearest-meta">${d} · about ${walkMinutes(c.distance)} min on foot${o===true?" · open now":o===false?" · closed now":" · hours not listed"}</span></button>`
}
function searchInfoHtml(){
  if(!lastSearch||!cafes.length)return"";
  const n=f=>cafes.filter(f).length;
  const tagged=n(c=>!c.mine&&(c.amenity==="cafe"||c.amenity==="coffee_shop")),likely=n(c=>!c.mine&&c.likely),food=n(c=>!c.mine&&c.amenity==="restaurant"),mine=n(c=>c.mine);
  const lat=lastSearch.lat.toFixed(5),lon=lastSearch.lon.toFixed(5),at=lat+"/"+lon;
  const acc=lastSearch.accuracy?" (device accuracy "+accuracyText(lastSearch.accuracy)+")":"";
  return`<details class="search-info"><summary>How this search worked</summary><ul><li>Searched from <b>${lat}, ${lon}</b>${acc} within <b>${SEARCH_RADIUS_METERS/1000} km</b>.</li><li>Found ${tagged} tagged café${tagged===1?"":"s"}/coffee shop${tagged===1?"":"s"}, ${likely} likely café${likely===1?"":"s"} (other tags), ${food} restaurant${food===1?"":"s"}${mine?", and "+mine+" added by you":""}.</li><li>All of it comes from OpenStreetMap volunteers, so a café nobody has mapped can’t appear.</li></ul><p><a href="https://www.openstreetmap.org/#map=18/${at}" target="_blank" rel="noopener noreferrer">See what is mapped here on OpenStreetMap ↗</a> · <a href="https://www.openstreetmap.org/edit?editor=id#map=19/${at}" target="_blank" rel="noopener noreferrer">Add a missing café in the OpenStreetMap editor ↗</a></p></details>`
}
function pickHtml(list){
  if(!activeIntent||!Rec)return"";
  const ranked=list.map(c=>({c,m:matchOf(c)})).filter(o=>o.m&&o.m.enoughData&&o.m.percent>0).sort((a,b)=>b.m.percent-a.m.percent||(a.c.distance||0)-(b.c.distance||0));
  if(!ranked.length)return`<div class="roam-pick pick-none"><span class="pick-label">✦ ROAM’S PICK</span><p>No place here lists enough data for “${escapeHtml(Rec.INTENTS[activeIntent].label)}”. Roam won’t guess.</p></div>`;
  const top=ranked[0],why=top.m.signals.filter(x=>x.points>0).slice(0,2).map(x=>x.text).join(" · ");
  return`<button type="button" class="roam-pick" data-pick="${escapeHtml(top.c.id)}"><span class="pick-label">✦ ROAM’S PICK FOR ${escapeHtml(Rec.INTENTS[activeIntent].label.toUpperCase())}</span><span class="pick-name">${escapeHtml(top.c.name)}</span><span class="pick-why">${top.m.percent}% match · ${escapeHtml(why)}</span></button>`;
}

function renderList(){
  const list=filteredCafes();
  renderStats();renderInsights();
  $("resultCount").textContent=(cafes.length||(activeFilter==="saved"&&list.length))?list.length+" places shown":(hasSearched?"No places found":"Ready when you are");
  $("panelCount").textContent=list.length+" "+(list.length===1?"result":"results");
  $("resultMeta").textContent=cafes.length?"Within "+(SEARCH_RADIUS_METERS/1000)+" km · Community-mapped place data":"Choose a location to see nearby cafés.";
  if(!list.length){
    let emptyHtml;
    if(activeFilter==="saved"){
      emptyHtml='<div class="empty-results">You haven’t saved any places yet. Tap ♡ on a place and it stays here, even after you search somewhere else.</div>';
    }else if(activeFilter==="restaurant"&&restaurantsUnavailable&&hasSearched){
      emptyHtml='<div class="empty-results">Coffee &amp; food places could not be loaded just now — the café results are unaffected. Run the search again to retry this category.</div>';
    }else if(cafes.length){
      emptyHtml='<div class="empty-results">No places match this filter. Try another category or view all places.</div>';
    }else if(hasSearched){
      emptyHtml='<div class="empty-results">No cafés were mapped in this area. Try a nearby neighbourhood.</div>';
    }else{
      emptyHtml='<div class="welcome-state"><div class="welcome-icon">⌖</div><h3>Where should we look?</h3><p>Search a neighbourhood above or use your current location to discover places around you.</p></div>';
    }
    $("cafeList").innerHTML=emptyHtml;
    return;
  }
  $("cafeList").innerHTML=homeBannerHtml()+locWarningHtml()+coverageHtml()+nearestHtml(list)+pickHtml(list)+list.map(cardHtml).join("")+searchInfoHtml();
  const sh=$("saveHome");if(sh)sh.addEventListener("click",()=>{home={lat:lastSearch.lat,lon:lastSearch.lon};persist(HOME_KEY,home);toast("Home spot saved in this browser.");renderList()});
  const fh=$("forgetHome");if(fh)fh.addEventListener("click",()=>{home=null;try{localStorage.removeItem(HOME_KEY)}catch{}toast("Home spot forgotten.");renderList()});
  const wp=$("warnPin");if(wp)wp.addEventListener("click",()=>{if(!map){status("The map is still loading. Try again in a moment.");return}togglePickSpot(true)});
  const wt=$("warnType");if(wt)wt.addEventListener("click",()=>{window.scrollTo({top:0,behavior:"smooth"});setTimeout(()=>$("placeInput").focus(),300);status("Type your neighbourhood or a nearby landmark, then press Explore.")});
  const nb=document.querySelector("[data-nearest]");if(nb)nb.addEventListener("click",()=>{selectCafe(nb.dataset.nearest,true);const c=findPlace(nb.dataset.nearest);if(c)openSheet(c)});
  const pickBtn=document.querySelector("[data-pick]");if(pickBtn)pickBtn.addEventListener("click",()=>selectCafe(pickBtn.dataset.pick,true));
  document.querySelectorAll(".cafe-card").forEach(card=>{
    const activate=()=>selectCafe(card.dataset.id,true);
    card.addEventListener("click",e=>{if(e.target.closest("a")||e.target.closest(".save-button"))return;activate()});
    card.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();activate()}});
    card.querySelector(".save-button").addEventListener("click",e=>{e.stopPropagation();toggleSaved(card.dataset.id)});
    card.querySelector(".reserve-toggle").addEventListener("click",e=>{e.stopPropagation();openReserve(card.dataset.id)});
    card.querySelector(".compare-toggle").addEventListener("click",e=>{e.stopPropagation();toggleCompare(card.dataset.id)});
    card.querySelector(".match-box")?.addEventListener("click",e=>e.stopPropagation());
  });
  renderCompare();
}

function selectCafe(id,openPopup){
  activeCafeId=id;
  const c=findPlace(id);
  if(!c)return;
  renderList();
  openSheet(c);
  if(!map)return;
  map.panTo([c.lat,c.lon]);
  markers.forEach((mk,i)=>{if(mk.setIcon&&pinIcon(false))mk.setIcon(pinIcon(cafes[i]&&cafes[i].id===id))});
  const m=markers[cafes.findIndex(x=>x.id===id)];
  if(m&&openPopup){
    /* No zoomToShowLayer(): its deferred callbacks throw if the layer is cleared mid-animation. */
    if(clusterLayer&&clusterLayer.getVisibleParent){
      map.setView([c.lat,c.lon],Math.max(map.getZoom(),17),{animate:false});
      const parent=clusterLayer.getVisibleParent(m);
      if(parent&&parent!==m&&parent.spiderfy)parent.spiderfy();
    }
    m.openPopup();
  }
}

function toggleSaved(id){
  const wasSaved=saved.has(id),place=findPlace(id);
  if(wasSaved){saved.delete(id);savedPlaces.delete(id)}else{saved.add(id);if(place)savedPlaces.set(id,snapshotOf(place))}
  toast(wasSaved?"Removed from your saved places.":"Saved to this browser. Only you can see it.");
  try{localStorage.setItem("roam-saved-cafes",JSON.stringify([...saved]));localStorage.setItem(SAVED_KEY,JSON.stringify([...savedPlaces.values()]))}catch{status("Saved places are unavailable because browser storage is blocked.");toast("Your browser is blocking storage, so saved places won’t be kept.","error")}
  renderList();
  refreshSheet();
}

function showError(message,retryFn){
  $("cafeList").innerHTML=`<div class="error-note" role="alert">${escapeHtml(message)}</div>`;
  if(retryFn){
    const wrap=document.createElement("div");
    wrap.style.textAlign="center";
    wrap.style.padding="0 14px 18px";
    const btn=document.createElement("button");
    btn.type="button";
    btn.className="location-button";
    btn.textContent="Try again";
    btn.addEventListener("click",retryFn);
    wrap.appendChild(btn);
    $("cafeList").after(wrap);
    const clean=()=>wrap.remove();
    const obs=new MutationObserver(()=>{if(!document.contains($("cafeList"))||!$("cafeList").querySelector(".error-note")){clean();obs.disconnect()}});
    obs.observe($("cafeList"),{childList:true});
  }
}

function goToMap(){
  const el=document.getElementById("discover");if(!el)return;
  el.scrollIntoView({behavior:matchMedia("(prefers-reduced-motion: reduce)").matches?"auto":"smooth",block:"start"});
}
function foundMessage(label){
  const n1=cafes.filter(c=>c.distance<=1).length,n5=cafes.filter(c=>c.distance<=0.5).length;
  return "Found "+cafes.length+" mapped places near "+label+" ("+n5+" within 500 m, "+n1+" within 1 km). Select one to explore."
}
async function discover(lat,lon,label,accuracyM){
  if(!Number.isFinite(lat)||!Number.isFinite(lon)){
    status("That area could not be located precisely. Try a more specific place name.");
    return;
  }
  goToMap();clearRoute();
  const id=++sequence;
  if(discoveryController)discoveryController.abort();
  discoveryController=new AbortController();
  const{signal}=discoveryController;
  restaurantsUnavailable=false;
  lastSearch={lat,lon,label,accuracy:accuracyM>0?accuracyM:null};
  if($("searchArea"))$("searchArea").hidden=true;
  status("Finding cafés around "+label+"…");
  $("cafeList").innerHTML='<div class="loading-state"><div class="skeletons" aria-hidden="true"><div class="skeleton"><i></i><div><b></b><u></u></div></div><div class="skeleton"><i></i><div><b></b><u></u></div></div><div class="skeleton"><i></i><div><b></b><u></u></div></div><div class="skeleton"><i></i><div><b></b><u></u></div></div></div><div class="spinner"></div>Finding places around you…</div>';
  $("resultCount").textContent="Searching…";
  $("panelCount").textContent="Searching";
  if(map){
    if(userMarker)map.removeLayer(userMarker);
    if(searchCircle)map.removeLayer(searchCircle);
    if(accuracyCircle){map.removeLayer(accuracyCircle);accuracyCircle=null}
    if(L.circle)searchCircle=L.circle([lat,lon],{radius:SEARCH_RADIUS_METERS,color:"#c9622f",weight:1.5,dashArray:"6 6",fillColor:"#c9622f",fillOpacity:.05,interactive:false}).addTo(map);
    userMarker=L.circleMarker([lat,lon],{radius:7,color:"#fff",weight:3,fillColor:"#df8b60",fillOpacity:1}).bindPopup("Selected search area").addTo(map);
    if(L.circle&&accuracyM>25)accuracyCircle=L.circle([lat,lon],{radius:accuracyM,color:"#7a3f22",weight:1,fillColor:"#7a3f22",fillOpacity:.08,interactive:false,className:"accuracy-ring"}).addTo(map);
    map.setView([lat,lon],accuracyM&&SEARCH_RADIUS_METERS<=2000?15:14);
  }
  try{
    /* Phase 1 — lean core query: cafés and coffee shops. This is the query
       the product depends on, so it is kept light enough to finish well
       inside the public instance's server-side time budget. */
    let core,usedFallback=false;
    try{
      core=await fetchPlaces(coreQuery(lat,lon),["cafe","coffee_shop"],signal,CORE_SERVER_TIMEOUT_S*1000+CLIENT_TIMEOUT_MARGIN_MS);
    }catch(primaryError){
      if(id!==sequence||primaryError.name==="AbortError"||signal.aborted)throw primaryError;
      console.warn("Roam: Overpass failed, trying Nominatim category search",primaryError.failures||primaryError);
      let fallback=[];
      for(const source of [nominatimPlaces,photonPlaces]){
        try{fallback=await source(lat,lon,signal)}catch(fallbackError){if(fallbackError.name==="AbortError")throw fallbackError;console.warn("Roam: backup source failed",fallbackError);fallback=[]}
        if(fallback.length)break;
      }
      if(!fallback.length)throw primaryError;
      core=fallback;usedFallback=true;
    }
    if(id!==sequence)return;
    cafes=withMine(core.map(c=>({...c,distance:distanceKm([lat,lon],[c.lat,c.lon])})),lat,lon);
    rememberLast(label);
    loadWeather(lat,lon);
    hasSearched=true;
    activeCafeId=null;
    renderMarkers(true);
    renderList();
    if(pendingPlace){const pid=pendingPlace;pendingPlace=null;if(cafes.some(x=>x.id===pid))setTimeout(()=>selectCafe(pid,true),0)}
    $("sectionTitle").textContent="Cafés near "+label.split(",")[0];
    if(label&&!/^(your current location|your pinned spot|the shared area|this map area)$/.test(label)&&!/^the midpoint between /.test(label))remember(label);
    if(usedFallback){status("Showing "+cafes.length+" cafés from a backup OpenStreetMap service because the main data servers are overloaded or unreachable. The list may be incomplete.");$("resultMeta").textContent="Backup service · up to 40 places · may be incomplete";return}
    if(cafes.length)status(foundMessage(label));
    else status("No cafés were mapped near "+label+". Try a nearby neighbourhood.");

    /* Phase 2 — non-blocking enrichment: restaurants for the "Coffee & food"
       filter. Heavier by nature; failure here degrades honestly and never
       removes the café results. */
    try{
      const extra=await fetchPlaces(enrichmentQuery(lat,lon),ENRICH_TYPES,signal,ENRICH_SERVER_TIMEOUT_S*1000+CLIENT_TIMEOUT_MARGIN_MS);
      if(id!==sequence)return;
      const known=new Set(cafes.map(c=>c.id));
      const additions=extra.filter(c=>!known.has(c.id)).map(c=>({...c,distance:distanceKm([lat,lon],[c.lat,c.lon])}));
      if(additions.length){
        const hadCafes=cafes.length>0;
        cafes=cafes.concat(additions);
        renderMarkers(false);
        renderList();
        status(hadCafes
          ?foundMessage(label)
          :"No cafés were mapped near "+label+", but "+additions.length+" coffee-and-food places are. Try a nearby neighbourhood for cafés.");
      }
    }catch(e){
      if(e&&e.name==="AbortError"||id!==sequence||signal.aborted)return;
      restaurantsUnavailable=true;
      console.warn("Roam: restaurant enrichment unavailable",e.failures||e);
      if(activeFilter==="restaurant")renderList();
    }
  }catch(e){
    if(id!==sequence||e.name==="AbortError")return;
    cafes=[];
    clearMarkers();
    renderList();
    console.warn("Roam: Overpass request failed",e.failures||e);
    showError("We couldn’t load nearby places just now. "+friendlyOverpassError(e.failures||[]),()=>discover(lat,lon,label));
    status("Café data is temporarily unavailable. Please try again.");
    toast("Couldn’t load café data right now. See the service check below.","error");
    runServiceCheck();
    $("resultCount").textContent="Search failed";
    $("panelCount").textContent="Unavailable";
  }
}

/* Precise location: ask for the device's best fix (GPS where available) and
   keep listening for a few seconds, using the most accurate reading. Wi-Fi/IP
   fixes can be kilometres off, so the reported accuracy is shown honestly. */
const GOOD_ACCURACY_M=40,POOR_ACCURACY_M=300,LOCATE_WINDOW_MS=12000;
function accuracyText(m){return m<1000?"±"+Math.round(m)+" m":"±"+(m/1000).toFixed(1)+" km"}
function locateUser(){
  if(!window.isSecureContext){status("Location requires HTTPS. Open the published Roam website.");return}
  if(!navigator.geolocation){status("This browser does not support location. Search for your neighbourhood instead.");return}
  const button=$("locateButton"),old=button.innerHTML;
  button.disabled=true;
  button.textContent="Finding you…";
  status("Requesting location permission. If prompted, choose Allow. Reading your most accurate position…");
  let best=null,watchId=null,finished=false,timer=null;
  const finish=()=>{
    if(finished)return;finished=true;
    if(watchId!==null)navigator.geolocation.clearWatch(watchId);
    clearTimeout(timer);
    button.disabled=false;button.innerHTML=old;
    if(!best)return;
    const acc=best.accuracy,rough=acc>POOR_ACCURACY_M;
    if(rough&&home){
      toast("Your device could only place you within "+accuracyText(acc)+". Using your saved home spot.");
      Promise.resolve(discover(home.lat,home.lon,"your pinned spot")).then(()=>{
        const el=$("statusMessage");if(el)el.textContent=(el.textContent||"")+" Using your saved home spot because your device could only place you within "+accuracyText(acc)+". Not at home? Use “Pin my exact spot” or type an area."
      });
      return;
    }
    toast("Location found ("+accuracyText(acc)+"). Searching nearby…");
    Promise.resolve(discover(best.latitude,best.longitude,"your current location",acc)).then(()=>{
      const note=rough
        ?" Your device only located you to "+accuracyText(acc)+" (probably Wi-Fi or network based), so this may be off. Use “Pin my exact spot” and click your real position on the map for precise results."
        :" Location accuracy "+accuracyText(acc)+".";
      const el=$("statusMessage");if(el)el.textContent=(el.textContent||"")+note;
    });
  };
  const fail=err=>{
    if(finished)return;
    if(best){finish();return}
    finished=true;
    if(watchId!==null)navigator.geolocation.clearWatch(watchId);
    clearTimeout(timer);
    button.disabled=false;button.innerHTML=old;
    const messages={
      1:"Location is blocked for this website. Open your browser’s site settings, allow Location for this site, reload, then try again.",
      2:"Your device could not determine your location. Check device location services, or search an area.",
      3:"Location timed out. Try again or search your neighbourhood."
    };
    status(messages[err.code]||"Location is unavailable. Search for an area instead.");
    toast(err.code===1?"Location is blocked for this site. Allow it in your browser settings, or search an area.":"Couldn’t get your location. Try searching an area instead.","error");
  };
  watchId=navigator.geolocation.watchPosition(({coords})=>{
    if(finished)return;
    if(!best||coords.accuracy<best.accuracy)best={latitude:coords.latitude,longitude:coords.longitude,accuracy:coords.accuracy};
    if(best.accuracy<=GOOD_ACCURACY_M)finish();
  },fail,{enableHighAccuracy:true,timeout:LOCATE_WINDOW_MS,maximumAge:0});
  timer=setTimeout(()=>{if(best)finish();else fail({code:3})},LOCATE_WINDOW_MS+500);
}

/* Add a café you know: click its spot on the map, name it, keep it in this browser. */
let pendingMine=null;
function startAddPlace(){
  if(!map){status("The map is still loading. Try again in a moment.");return}
  togglePickSpot(false);
  const btn=$("addPlaceBtn");btn.setAttribute("aria-pressed","true");btn.textContent="Click the café’s spot…";
  $("map").classList.add("picking");
  goToMap();
  status("Click the café’s exact spot on the map (zoom in first for precision).");
  pickHandler=e=>{
    pickHandler=null;btn.setAttribute("aria-pressed","false");btn.textContent="＋ Add a café I know";$("map").classList.remove("picking");
    pendingMine={lat:e.latlng.lat,lon:e.latlng.lng};
    $("addName").value="";$("addNote").value="";
    $("addOsm").href="https://www.openstreetmap.org/note/new#map="+"19/"+pendingMine.lat.toFixed(5)+"/"+pendingMine.lon.toFixed(5);
    const d=$("addDialog");if(d.showModal)d.showModal();else d.setAttribute("open","");
    setTimeout(()=>$("addName").focus(),0);
  };
  map.once("click",pickHandler);
}
$("addPlaceBtn").addEventListener("click",()=>{if($("addPlaceBtn").getAttribute("aria-pressed")==="true"){if(pickHandler)map.off("click",pickHandler);pickHandler=null;$("addPlaceBtn").setAttribute("aria-pressed","false");$("addPlaceBtn").textContent="＋ Add a café I know";$("map").classList.remove("picking");return}startAddPlace()});
function closeAdd(){const d=$("addDialog");if(d.close)d.close();else d.removeAttribute("open")}
$("addClose").addEventListener("click",closeAdd);
$("addForm").addEventListener("submit",e=>{
  e.preventDefault();
  const name=$("addName").value.trim().slice(0,80);
  if(!name||!pendingMine)return;
  const id="mine-"+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  const place={id,name,lat:pendingMine.lat,lon:pendingMine.lon,address:$("addNote").value.trim().slice(0,120)||"Added by you",amenity:"cafe",likely:false,mine:true,kind:"Added by you",cuisine:"",opening:"",website:"",phone:"",outdoor:"",wheelchair:"",tags:{name}};
  minePlaces.set(id,place);persist(MINE_KEY,[...minePlaces.values()]);
  const d=lastSearch?distanceKm([lastSearch.lat,lastSearch.lon],[place.lat,place.lon]):NaN;
  cafes.push({...place,distance:d});pendingMine=null;closeAdd();
  renderMarkers(false);renderList();
  toast("“"+name+"” added to your places (kept in this browser).");
});
document.addEventListener("click",e=>{
  if(e.target.closest("#coverageAdd")){startAddPlace();return}
  if(e.target.closest("#sheetRemoveMine")&&sheetId&&minePlaces.has(sheetId)){
    const id=sheetId;minePlaces.delete(id);persist(MINE_KEY,[...minePlaces.values()]);saved.delete(id);savedPlaces.delete(id);
    cafes=cafes.filter(c=>c.id!==id);closeSheet();renderMarkers(false);renderList();toast("Removed from your places.");
  }
});


/* ===================== Coffee journal, focus timer, meet in the middle, backup ===================== */
const JOURNAL_KEY="roam-journal-v1",FOCUS_KEY="roam-focus-v1",CURRENCY_KEY="roam-currency-v1";
let journal=[],focusLog=[],currency="Rs";
try{const r=JSON.parse(localStorage.getItem(JOURNAL_KEY)||"[]");if(Array.isArray(r))journal=r.filter(x=>x&&typeof x.id==="string"&&typeof x.name==="string"&&typeof x.date==="string"&&Number.isFinite(x.lat)&&Number.isFinite(x.lon)).slice(-1000)}catch{}
try{const r=JSON.parse(localStorage.getItem(FOCUS_KEY)||"[]");if(Array.isArray(r))focusLog=r.filter(x=>x&&Number.isFinite(x.minutes)&&typeof x.date==="string").slice(-500)}catch{}
try{const r=JSON.parse(localStorage.getItem(CURRENCY_KEY)||'"Rs"');if(typeof r==="string"&&r.trim())currency=r.trim().slice(0,6)}catch{}
const todayStr=()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0")};
const money=n=>currency+" "+(Math.round(n*100)/100).toLocaleString(undefined,{maximumFractionDigits:2});

function journalHereHtml(c){
  const mine=journal.filter(j=>j.placeId===c.id);
  if(!mine.length)return'<p class="sheet-empty">No visits logged here yet.</p>';
  const last=mine[mine.length-1];
  return'<p>You have logged <b>'+mine.length+'</b> visit'+(mine.length===1?"":"s")+' here. Last: '+escapeHtml(last.date)+(last.drink?" · "+escapeHtml(last.drink):"")+'.</p>';
}
function logVisit(c){
  const drink=$("jDrink").value.trim().slice(0,60),priceRaw=$("jPrice").value.trim(),rating=parseInt($("jRating").value,10)||0;
  const price=priceRaw===""?null:Math.max(0,Math.min(100000,parseFloat(priceRaw)));
  if(price!==null&&!Number.isFinite(price)){toast("Enter the price as a number.","error");return}
  journal.push({id:"j-"+Date.now().toString(36)+Math.random().toString(36).slice(2,5),placeId:c.id,name:c.name,lat:c.lat,lon:c.lon,date:todayStr(),drink,price,rating});
  journal=journal.slice(-1000);
  persist(JOURNAL_KEY,journal);
  if(!visitedPlaces.has(c.id))toggleVisited(c);else refreshSheet();
  toast("Visit logged in your coffee journal.");
}
function journalStats(){
  const places=new Set(journal.map(j=>j.placeId)),prices=journal.filter(j=>j.price!==null),ratings=journal.filter(j=>j.rating>0);
  const month=todayStr().slice(0,7),monthSpend=prices.filter(j=>j.date.startsWith(month)).reduce((a,j)=>a+j.price,0);
  const total=prices.reduce((a,j)=>a+j.price,0),focusMin=focusLog.reduce((a,f)=>a+f.minutes,0);
  const byPlace={};journal.forEach(j=>{byPlace[j.name]=(byPlace[j.name]||0)+1});
  const fav=Object.entries(byPlace).sort((a,b)=>b[1]-a[1])[0];
  return{visits:journal.length,places:places.size,total,avg:prices.length?total/prices.length:null,monthSpend,avgRating:ratings.length?ratings.reduce((a,j)=>a+j.rating,0)/ratings.length:null,focusMin,fav:fav&&fav[1]>1?fav[0]+" ("+fav[1]+" visits)":null,pricedCount:prices.length};
}
const BADGES=[["First sip","Log 1 visit",st=>st.visits>=1],["Regular","Log 5 visits",st=>st.visits>=5],["Explorer","Visit 5 different places",st=>st.places>=5],["Century","Log 25 visits",st=>st.visits>=25],["Deep work","Focus for 60 minutes in total",st=>st.focusMin>=60]];
function renderJournal(){
  const st=journalStats();
  const stat=(v,l)=>`<div class="j-stat"><b>${escapeHtml(String(v))}</b><span>${escapeHtml(l)}</span></div>`;
  const rows=[...journal].reverse().slice(0,200).map(j=>`<tr><td>${escapeHtml(j.date)}</td><td>${escapeHtml(j.name)}</td><td>${escapeHtml(j.drink||"—")}</td><td>${j.price===null?"—":escapeHtml(money(j.price))}</td><td>${j.rating?"★".repeat(j.rating):"—"}</td><td><button type="button" data-jdel="${escapeHtml(j.id)}" aria-label="Delete this entry">Delete</button></td></tr>`).join("");
  $("jBody").innerHTML=`<div class="j-stats">${stat(st.visits,"visits logged")}${stat(st.places,"different places")}${stat(st.pricedCount?money(st.total):"—","spent in total")}${stat(st.avg===null?"—":money(st.avg),"average per priced visit")}${stat(money(st.monthSpend),"spent this month")}${stat(st.avgRating===null?"—":st.avgRating.toFixed(1)+" / 5","your average rating")}${stat(st.focusMin+" min","focus time")}${stat(st.fav||"—","most visited")}</div>
  <div class="j-badges" aria-label="Badges">${BADGES.map(b=>b[2](st)?`<span class="j-badge">✓ ${b[0]}</span>`:`<span class="j-badge locked" title="${escapeHtml(b[1])}">${b[0]} · ${escapeHtml(b[1])}</span>`).join("")}</div>
  ${journal.length?`<div class="j-wrap"><table class="j-table"><thead><tr><th>Date</th><th>Place</th><th>Drink</th><th>Price</th><th>Rating</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`:'<p class="empty-results">Nothing logged yet. Open any place and use “Log this visit”.</p>'}`;
  $("jBody").querySelectorAll("[data-jdel]").forEach(b=>b.addEventListener("click",()=>{journal=journal.filter(j=>j.id!==b.dataset.jdel);persist(JOURNAL_KEY,journal);renderJournal();refreshSheet()}));
}
function openDialog(id){const d=$(id);if(d.showModal){if(!d.open)d.showModal()}else d.setAttribute("open","")}
function closeDialog(id){const d=$(id);if(d.close)d.close();else d.removeAttribute("open")}
$("openJournal").addEventListener("click",()=>{$("jCurrency").value=currency;renderJournal();openDialog("journalDialog");const m=document.querySelector(".more-menu");if(m)m.open=false});
$("jClose").addEventListener("click",()=>closeDialog("journalDialog"));
$("jCurrency").addEventListener("change",e=>{currency=e.target.value.trim().slice(0,6)||"Rs";persist(CURRENCY_KEY,currency);renderJournal()});
$("jCsv").addEventListener("click",()=>{
  if(!journal.length){toast("Nothing to export yet.","error");return}
  const rows=[["Date","Place","Drink","Price ("+currency+")","Rating (1-5)"],...journal.map(j=>[j.date,j.name,j.drink,j.price===null?"":j.price,j.rating||""])];
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob(["﻿"+rows.map(r=>r.map(csvCell).join(",")).join("\r\n")],{type:"text/csv;charset=utf-8"}));a.download="roam-coffee-journal.csv";document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
});

/* ---- Focus timer: counts down from a wall-clock end time, so tab throttling cannot drift it ---- */
let focusEnd=0,focusMinutes=25,focusTick=null,focusPlaceName="",baseTitle=document.title;
const fmtClock=ms=>{const t=Math.max(0,Math.ceil(ms/1000)),m=Math.floor(t/60),s=t%60;return String(m).padStart(2,"0")+":"+String(s).padStart(2,"0")};
function openFocus(placeName){
  focusPlaceName=placeName||focusPlaceName||"";
  $("fPlace").textContent=focusPlaceName?"Work session at "+focusPlaceName+". The timer runs while this tab stays open.":"A work session for your café visit. The timer runs while this tab stays open.";
  if(!focusEnd)$("fClock").textContent=fmtClock(focusMinutes*60000);
  const total=focusLog.reduce((a,f)=>a+f.minutes,0);
  $("fLog").textContent=focusLog.length?"Logged so far: "+focusLog.length+" session"+(focusLog.length===1?"":"s")+", "+total+" minutes in total.":"No sessions logged yet.";
  openDialog("focusDialog");const m=document.querySelector(".more-menu");if(m)m.open=false;
}
function focusRender(){
  const left=focusEnd-Date.now();
  if(left<=0){finishFocus(true);return}
  $("fClock").textContent=fmtClock(left);document.title="⏱ "+fmtClock(left)+" · "+baseTitle;
  const chip=$("focusChip");chip.hidden=false;chip.textContent="⏱ "+fmtClock(left);
}
function logFocus(minutes){
  if(minutes<1)return;
  focusLog.push({date:todayStr(),minutes,place:focusPlaceName||""});focusLog=focusLog.slice(-500);persist(FOCUS_KEY,focusLog);
}
function beep(){try{const A=window.AudioContext||window.webkitAudioContext;if(!A)return;const ctx=new A(),o=ctx.createOscillator(),g=ctx.createGain();o.frequency.value=660;g.gain.value=.15;o.connect(g);g.connect(ctx.destination);o.start();o.stop(ctx.currentTime+.4)}catch{}}
function finishFocus(completed){
  clearInterval(focusTick);focusTick=null;
  const elapsed=completed?focusMinutes:Math.floor((focusMinutes*60000-Math.max(0,focusEnd-Date.now()))/60000);
  focusEnd=0;document.title=baseTitle;$("focusChip").hidden=true;
  $("fStart").disabled=false;$("fStop").disabled=true;
  logFocus(elapsed);
  $("fClock").textContent=fmtClock(focusMinutes*60000);
  $("fLog").textContent=(completed?"Session complete. ":"Stopped. ")+(elapsed>=1?elapsed+" minute"+(elapsed===1?"":"s")+" logged.":"Under a minute, so nothing was logged.");
  if(completed){beep();toast("Focus session complete: "+focusMinutes+" minutes.")}
}
document.querySelectorAll("#fPresets [data-min]").forEach(b=>b.addEventListener("click",()=>{if(focusEnd)return;focusMinutes=parseInt(b.dataset.min,10);$("fCustom").value=String(focusMinutes);$("fClock").textContent=fmtClock(focusMinutes*60000)}));
$("fCustom").addEventListener("input",e=>{if(focusEnd)return;const v=Math.max(1,Math.min(240,parseInt(e.target.value,10)||0));if(v){focusMinutes=v;$("fClock").textContent=fmtClock(v*60000)}});
$("fStart").addEventListener("click",()=>{
  if(focusEnd)return;
  focusEnd=Date.now()+focusMinutes*60000;$("fStart").disabled=true;$("fStop").disabled=false;
  focusTick=setInterval(focusRender,500);focusRender();
});
$("fStop").addEventListener("click",()=>{if(focusEnd)finishFocus(false)});
$("fClose").addEventListener("click",()=>closeDialog("focusDialog"));
$("openFocus").addEventListener("click",()=>openFocus(""));
$("focusChip").addEventListener("click",()=>openFocus(focusPlaceName));

/* ---- Meet in the middle ---- */
function midpoint(a,b){
  const r=Math.PI/180,l1=a.lat*r,l2=b.lat*r,dl=(b.lon-a.lon)*r;
  const bx=Math.cos(l2)*Math.cos(dl),by=Math.cos(l2)*Math.sin(dl);
  const lat=Math.atan2(Math.sin(l1)+Math.sin(l2),Math.sqrt((Math.cos(l1)+bx)**2+by**2));
  const lon=a.lon*r+Math.atan2(by,Math.cos(l1)+bx);
  return{lat:lat/r,lon:((lon/r+540)%360)-180};
}
$("meetButton").addEventListener("click",()=>{$("mResult").hidden=true;openDialog("meetDialog");setTimeout(()=>$("mA").focus(),0)});
$("mClose").addEventListener("click",()=>closeDialog("meetDialog"));
$("meetForm").addEventListener("submit",async e=>{
  e.preventDefault();
  const qa=$("mA").value.trim(),qb=$("mB").value.trim(),out=$("mResult"),go=$("mGo");
  if(!qa||!qb)return;
  go.disabled=true;out.hidden=false;out.textContent="Looking up both places…";
  try{
    const ctl=new AbortController(),[ra,rb]=await Promise.all([geocodeArea(qa,ctl.signal),geocodeArea(qb,ctl.signal)]);
    if(!ra.found||!rb.found){out.textContent=(!ra.found&&!rb.found?"Neither place":!ra.found?"Place A":"Place B")+" could not be found"+((ra.error||rb.error)?" (the lookup service didn’t respond)":"")+". Check the spelling or add the city name.";return}
    const m=midpoint(ra,rb),dAB=distanceKm([ra.lat,ra.lon],[rb.lat,rb.lon]);
    closeDialog("meetDialog");
    const short=l=>String(l).split(",")[0];
    await discover(m.lat,m.lon,"the midpoint between "+short(ra.label)+" and "+short(rb.label));
    const el=$("statusMessage");
    if(el&&dAB<0.05)el.textContent=(el.textContent||"")+" Both places are the same spot, so this is a normal search there.";
    else if(el)el.textContent=(el.textContent||"")+" You are "+dAB.toFixed(1)+" km apart in a straight line, so each of you is about "+(dAB/2).toFixed(1)+" km from the centre."+(dAB/2>SEARCH_RADIUS_METERS/1000?" That is beyond the current search radius, so raise it for places nearer each of you.":"");
  }catch(err){
    out.textContent="Lookup failed. Check your connection and try again."
  }finally{go.disabled=false}
});

/* ---- Back up and restore everything stored in this browser ---- */
const BACKUP_KEYS=["roam-saved-cafes","roam-saved-places-v2","roam-visited-v1","roam-notes-v1","roam-mine-v1","roam-home-v1","roam-journal-v1","roam-focus-v1","roam-currency-v1","roam-recent-searches"];
$("backupData").addEventListener("click",()=>{
  const data={};BACKUP_KEYS.forEach(k=>{try{const v=localStorage.getItem(k);if(v!==null)data[k]=v}catch{}});
  if(!Object.keys(data).length){toast("Nothing to back up yet.","error");return}
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([JSON.stringify({app:"roam",version:1,exported:new Date().toISOString(),data})],{type:"application/json"}));a.download="roam-backup-"+todayStr()+".json";document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
  toast("Backup downloaded. Keep it somewhere safe.");
});
$("restoreData").addEventListener("click",()=>$("restoreFile").click());
$("restoreFile").addEventListener("change",async e=>{
  const f=e.target.files&&e.target.files[0];e.target.value="";
  if(!f)return;
  if(f.size>2*1024*1024){toast("That file is too large to be a Roam backup.","error");return}
  try{
    const obj=JSON.parse(await f.text());
    if(!obj||obj.app!=="roam"||obj.version!==1||!obj.data||typeof obj.data!=="object")throw new Error("not a backup");
    const keys=Object.keys(obj.data).filter(k=>BACKUP_KEYS.includes(k));
    for(const k of keys){if(typeof obj.data[k]!=="string")throw new Error("bad value");JSON.parse(obj.data[k])}
    if(!keys.length)throw new Error("empty");
    if(!window.confirm("Restore "+keys.length+" kind"+(keys.length===1?"":"s")+" of saved data from this backup? It replaces the matching data in this browser."))return;
    keys.forEach(k=>localStorage.setItem(k,obj.data[k]));
    toast("Backup restored. Reloading…");
    setTimeout(()=>location.reload(),900);
  }catch{toast("That file isn’t a valid Roam backup.","error")}
});

/* Pin my exact spot: one click on the map sets the search centre. */
let pickHandler=null;
function togglePickSpot(force){
  const btn=$("pickSpot");if(!btn||!map)return;
  const on=typeof force==="boolean"?force:btn.getAttribute("aria-pressed")!=="true";
  btn.setAttribute("aria-pressed",String(on));
  btn.textContent=on?"Click your spot on the map…":"⌖ Pin my exact spot";
  $("map").classList.toggle("picking",on);
  if(on){
    if(pickHandler){map.off("click",pickHandler);pickHandler=null;const ab=$("addPlaceBtn");ab.setAttribute("aria-pressed","false");ab.textContent="＋ Add a café I know"}
    status("Click your exact position on the map (zoom in first for street-level precision).");
    pickHandler=e=>{togglePickSpot(false);discover(e.latlng.lat,e.latlng.lng,"your pinned spot")};
    map.once("click",pickHandler);
  }else if(pickHandler){map.off("click",pickHandler);pickHandler=null}
}
$("goHome").addEventListener("click",()=>{if(!home){toast("No home spot yet. Use “Pin my exact spot”, click your home, then save it.","error");return}discover(home.lat,home.lon,"your pinned spot")});
$("recenterBtn").addEventListener("click",()=>{if(!map||!lastSearch){status("Search an area or use your location first.");return}map.setView([lastSearch.lat,lastSearch.lon],16)});
$("pickSpot").addEventListener("click",()=>{if(!map){status("The map is still loading. Try again in a moment.");return}togglePickSpot()});

/* Geocoding ------------------------------------------------------------- */

const PLACE_TYPES=new Set(["city","town","village","hamlet","suburb","neighbourhood","quarter","borough","municipality","administrative","county","state","state_district","country"]);

/* Deterministic ranking so "Thamel, Kathmandu" resolves to the Thamel
   neighbourhood rather than whichever row happens to be first. */
function pickNominatimResult(results,query){
  const tokens=query.toLowerCase().split(/[^a-z0-9]+/).filter(w=>w.length>1);
  const scored=results.map((r,index)=>{
    let score=0;
    const category=String(r.category||""),type=String(r.type||"");
    if(category==="boundary"||category==="place")score+=40;
    else if(category==="amenity"||category==="tourism"||category==="leisure"||category==="shop"||category==="building"||category==="landuse")score+=12;
    else score+=4;
    if(PLACE_TYPES.has(type))score+=14;
    const importance=Number(r.importance);
    if(Number.isFinite(importance)&&importance>0)score+=Math.min(10,importance*12);
    const hay=String(r.display_name||"").toLowerCase();
    for(const t of tokens)if(hay.includes(t))score+=4;
    return{result:r,score,index};
  });
  scored.sort((a,b)=>b.score-a.score||a.index-b.index);
  return scored[0].result;
}

function labelFromDisplayName(name){
  if(!name)return"selected area";
  const parts=name.split(",").slice(0,2).map(s=>s.trim()).filter(Boolean);
  return parts.length?parts.join(", "):"selected area";
}

async function nominatimSearch(query,outerSignal){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),NOMINATIM_TIMEOUT_MS);
  const abort=()=>controller.abort();
  outerSignal.addEventListener("abort",abort,{once:true});
  try{
    const url=new URL(NOMINATIM_URL);
    url.search=new URLSearchParams({q:query,format:"jsonv2",limit:"5",addressdetails:"1"});
    const response=await fetch(url,{signal:controller.signal});
    if(!response.ok)throw new Error("Nominatim HTTP "+response.status);
    const results=await response.json();
    if(!Array.isArray(results))throw new Error("unexpected Nominatim response");
    const valid=results.filter(r=>Number.isFinite(Number(r.lat))&&Number.isFinite(Number(r.lon)));
    if(!valid.length)return null;
    const best=pickNominatimResult(valid,query);
    return{lat:Number(best.lat),lon:Number(best.lon),label:labelFromDisplayName(best.display_name)};
  }finally{
    clearTimeout(timer);
    outerSignal.removeEventListener("abort",abort);
  }
}

function scorePhoton(p){
  let score=0;
  const key=String(p.osm_key||""),value=String(p.osm_value||"");
  if(key==="place"||key==="boundary")score+=30;
  if(["city","town","village","suburb","neighbourhood","quarter","administrative"].includes(value))score+=14;
  if(p.name)score+=6;
  return score;
}

function labelFromPhoton(p,query){
  const parts=[p.name,p.city||p.district||p.locality||p.county,p.state,p.country].filter(Boolean);
  const unique=[...new Set(parts)];
  return unique.length?unique.slice(0,2).join(", "):query;
}

async function photonSearch(query,outerSignal){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),PHOTON_TIMEOUT_MS);
  const abort=()=>controller.abort();
  outerSignal.addEventListener("abort",abort,{once:true});
  try{
    const url=new URL(PHOTON_URL);
    url.search=new URLSearchParams({q:query,limit:"5",lang:"en"});
    const response=await fetch(url,{signal:controller.signal});
    if(!response.ok)throw new Error("Photon HTTP "+response.status);
    const data=await response.json();
    const features=Array.isArray(data.features)?data.features:[];
    const candidates=[];
    for(const f of features){
      const coords=f&&f.geometry&&Array.isArray(f.geometry.coordinates)?f.geometry.coordinates:null;
      if(!coords)continue;
      const lon=Number(coords[0]),lat=Number(coords[1]);
      if(!Number.isFinite(lat)||!Number.isFinite(lon))continue;
      const p=f.properties||{};
      candidates.push({lat,lon,label:labelFromPhoton(p,query),score:scorePhoton(p)});
    }
    if(!candidates.length)return null;
    candidates.sort((a,b)=>b.score-a.score);
    return candidates[0];
  }finally{
    clearTimeout(timer);
    outerSignal.removeEventListener("abort",abort);
  }
}

/* Nominatim first; Photon as an independent fallback. Distinguishes a true
   "no match" from "services unreachable" so the UI never fakes either. */
async function geocodeArea(query,outerSignal){
  try{
    const hit=await nominatimSearch(query,outerSignal);
    if(hit)return{found:true,...hit};
  }catch(e){
    if(outerSignal.aborted)throw new DOMException("Cancelled","AbortError");
    console.info("Roam: Nominatim unavailable, trying Photon",(e&&e.message)||e);
  }
  try{
    const hit=await photonSearch(query,outerSignal);
    if(hit)return{found:true,...hit};
    return{found:false};
  }catch(e){
    if(outerSignal.aborted)throw new DOMException("Cancelled","AbortError");
    return{found:false,error:true,detail:(e&&e.message)||"geocoding failed"};
  }
}

async function searchPlace(place){
  const query=place.trim();
  if(!query){status("Enter a city, neighbourhood or landmark.");return}
  if(geocodeController)geocodeController.abort();
  geocodeController=new AbortController();
  const id=++sequence;
  status("Finding "+query+"…");
  $("cafeList").innerHTML='<div class="loading-state"><div class="spinner"></div>Looking up this area…</div>';
  $("resultCount").textContent="Searching…";
  try{
    const outcome=await geocodeArea(query,geocodeController.signal);
    if(geocodeController.signal.aborted||id!==sequence)return;
    if(!outcome.found){
      if(outcome.error){
        status("Area search failed. Check the place name and your connection, then try again.");
        showError("We couldn’t confirm that area just now — Nominatim and its fallback service did not return a match. Check the spelling (for example “Thamel, Kathmandu”) and your connection, then try again.",()=>searchPlace(query));
        $("resultCount").textContent="Search failed";
      }else{
        status('No matching place found for "'+query+'". Try a nearby landmark or neighbourhood.');
        $("cafeList").innerHTML='<div class="empty-results">No matching area. Try another search — for example a city name or well-known neighbourhood.</div>';
        $("resultCount").textContent="No match";
      }
      return;
    }
    await discover(outcome.lat,outcome.lon,outcome.label);
  }catch(e){
    if(e&&e.name==="AbortError")return;
    if(id!==sequence)return;
    status("Area search is temporarily unavailable. Check your connection and try again.");
    showError("We couldn’t look up that area just now. Check your connection, then try again. ("+((e&&e.message)||"request failed")+")",()=>searchPlace(query));
  }
}

$("locateButton").addEventListener("click",locateUser);
$("searchForm").addEventListener("submit",e=>{e.preventDefault();searchPlace($("placeInput").value)});
document.querySelectorAll("[data-place]").forEach(b=>b.addEventListener("click",()=>{$("placeInput").value=b.dataset.place;searchPlace(b.dataset.place)}));
document.querySelectorAll("[data-filter]").forEach(b=>b.addEventListener("click",()=>{activeFilter=b.dataset.filter;document.querySelectorAll("[data-filter]").forEach(x=>x.classList.toggle("active",x===b));renderList()}));
$("sortSelect").addEventListener("change",renderList);

/* ---- Place sheet: logo, description and everything OpenStreetMap lists ---- */
let sheetId=null;
const logoCache=new Map();
function hueOf(name){let h=0;for(const ch of String(name))h=(h*31+ch.codePointAt(0))%360;return 18+(h%30)}
function initialOf(name){const g=Array.from(String(name||"").trim().replace(/^[^\p{L}\p{N}]+/u,""))[0];return(g||"☕").toUpperCase()}
function faviconUrl(c){try{return"https://t0.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url="+encodeURIComponent(new URL(c.website).origin)+"&size=64"}catch{return null}}
function avatarHtml(c,size){const f=c.website?faviconUrl(c):null;return `<div class="cafe-icon avatar${size==="lg"?" avatar-lg":""}" style="--h:${hueOf(c.name)}" aria-hidden="true"><span>${escapeHtml(initialOf(c.name))}</span>${f?`<img class="avatar-logo" src="${escapeHtml(f)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`:""}</div>`}
/* A real logo covers the letter only if it loads and is a usable size; otherwise the letter stays. */
document.addEventListener("error",e=>{const t=e.target;if(t&&t.classList&&t.classList.contains("avatar-logo"))t.remove()},true);
document.addEventListener("load",e=>{const t=e.target;if(t&&t.classList&&t.classList.contains("avatar-logo")&&t.naturalWidth<32)t.remove()},true);
function socialUrl(kind,value){
  const v=String(value||"").trim();if(!v)return null;
  if(/^https?:\/\//i.test(v))return safeHttpUrl(v);
  const handle=v.replace(/^@/,"");if(!/^[A-Za-z0-9._-]{1,60}$/.test(handle))return null;
  return kind==="instagram"?"https://www.instagram.com/"+handle:"https://www.facebook.com/"+handle;
}
function osmUrl(c){const m=String(c.id).match(/^(node|way|relation)-(\d+)$/);return m?"https://www.openstreetmap.org/"+m[1]+"/"+m[2]:null}
function pretty(v){return String(v).replace(/_/g," ").replace(/;/g,", ")}
function hoursHtml(h){return String(h).split(";").map(x=>x.trim()).filter(Boolean).map(x=>`<li>${escapeHtml(x)}</li>`).join("")}
function amenityChips(t){
  const chips=[],yes=v=>v==="yes"||v==="customers"||v==="free"||v==="wlan";
  if(yes(t.internet_access))chips.push("Wi-Fi"+(t["internet_access:fee"]==="no"?" (free)":""));
  if(yes(t.outdoor_seating))chips.push("Outdoor seating");
  if(yes(t.indoor_seating))chips.push("Indoor seating");
  if(yes(t.takeaway))chips.push("Takeaway");
  if(yes(t.delivery))chips.push("Delivery");
  if(t.wheelchair==="yes")chips.push("Wheelchair accessible");else if(t.wheelchair==="limited")chips.push("Wheelchair: limited");
  if(t["diet:vegetarian"]==="yes"||t["diet:vegetarian"]==="only")chips.push("Vegetarian options");
  if(t["diet:vegan"]==="yes"||t["diet:vegan"]==="only")chips.push("Vegan options");
  if(yes(t.air_conditioning))chips.push("Air conditioning");
  if(t.smoking==="no")chips.push("Non-smoking");
  const pay=Object.keys(t).filter(k=>/^payment:/.test(k)&&t[k]==="yes").map(k=>k.slice(8).replace(/_/g," "));
  if(pay.length)chips.push("Pays: "+pay.slice(0,4).join(", "));
  return chips;
}
/* Similar places: shared listed attributes first, then nearest. Derived only from OSM tags. */
function similarHtml(c){
  const t=c.tags||{},attrs=x=>{const u=x.tags||{};return[u.cuisine&&"c:"+u.cuisine.split(";")[0],(u.internet_access==="wlan"||u.internet_access==="yes")&&"wifi",u.outdoor_seating==="yes"&&"out",u.takeaway==="yes"&&"take",x.amenity]};
  const mine=attrs(c).filter(Boolean);
  const near=cafes.filter(x=>x.id!==c.id&&Number.isFinite(x.lat)).map(x=>({x,d:distanceKm([c.lat,c.lon],[x.lat,x.lon]),shared:attrs(x).filter(a=>a&&mine.includes(a)).length})).filter(o=>o.d<=1.5).sort((a,b)=>b.shared-a.shared||a.d-b.d).slice(0,3);
  if(!near.length)return"";
  return `<section class="sheet-similar"><h4>Similar places nearby</h4><div class="sheet-chips">${near.map(o=>`<button type="button" class="similar-chip" data-id="${escapeHtml(o.x.id)}">${escapeHtml(o.x.name)} <small>${o.d<1?Math.round(o.d*1000)+" m":o.d.toFixed(1)+" km"}</small></button>`).join("")}</div></section>`;
}

function sheetHtml(c){
  const t=c.tags||{};
  const desc=t["description:en"]||t.description||"";
  const phone=c.phone,mail=t.email||t["contact:email"];
  const ig=socialUrl("instagram",t["contact:instagram"]||t.instagram),fb=socialUrl("facebook",t["contact:facebook"]||t.facebook);
  const o=Rec?Rec.openNow(c.opening):null;
  const chips=amenityChips(t),osm=osmUrl(c),m=matchHtml(c);
  const row=(k,v)=>v?`<div class="sheet-row"><dt>${k}</dt><dd>${v}</dd></div>`:"";
  const links=[c.website?`<a href="${escapeHtml(c.website)}" target="_blank" rel="noopener noreferrer">Website ↗</a>`:"",ig?`<a href="${escapeHtml(ig)}" target="_blank" rel="noopener noreferrer">Instagram ↗</a>`:"",fb?`<a href="${escapeHtml(fb)}" target="_blank" rel="noopener noreferrer">Facebook ↗</a>`:""].filter(Boolean).join(" · ");
  return `<button type="button" class="sheet-close" id="sheetClose" aria-label="Close details">✕</button>
  <header class="sheet-head"><div class="sheet-logo" id="sheetLogo">${avatarHtml(c,"lg")}</div><div><p class="sheet-kind">${escapeHtml(c.kind)}${o===true?' · <b class="tag-open-text">Open now</b>':o===false?" · Closed now":""}</p><h3 id="sheetTitle">${escapeHtml(c.name)}</h3><p class="sheet-addr">${escapeHtml(c.address)} · ${distanceLabel(c.distance)}${walkMinutes(c.distance)?` · ~${walkMinutes(c.distance)} min walk <span class="est">(estimate)</span>`:""}</p></div></header>
  <div id="sheetPhoto" class="sheet-photo" hidden></div>
  <section class="sheet-about"><h4>About</h4>${desc?`<p>${escapeHtml(desc)}</p><p class="match-note">Description written by OpenStreetMap contributors.</p>`:`<p class="sheet-empty">Nobody has written a description for this place on OpenStreetMap yet.${osm?` <a href="${osm}" target="_blank" rel="noopener noreferrer">Add one ↗</a>`:""}</p>`}</section>
  ${chips.length?`<section><h4>Good to know</h4><div class="sheet-chips">${chips.map(x=>`<span>${escapeHtml(x)}</span>`).join("")}</div></section>`:""}
  <dl class="sheet-facts">
    ${row("Hours",c.opening?`<ul class="sheet-hours">${hoursHtml(c.opening)}</ul>`:"")}
    ${row("Cuisine",c.cuisine?escapeHtml(pretty(c.cuisine)):"")}
    ${row("Phone",phone?`<a href="tel:${escapeHtml((phoneDigits(phone)||{}).tel||"")}">${escapeHtml(String(phone).split(/[;,]/)[0])}</a>`:"")}
    ${row("Email",mail&&/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(String(mail).split(";")[0].trim())?`<a href="mailto:${escapeHtml(String(mail).split(";")[0].trim())}">${escapeHtml(String(mail).split(";")[0].trim())}</a>`:"")}
    ${row("Online",links)}
  </dl>
  ${similarHtml(c)}
  ${c.mine?`<section><h4>Your place</h4><p class="match-note">Added by you. Stored only in this browser.</p><button type="button" class="btn ghost" id="sheetRemoveMine">Remove from my places</button></section>`:""}
  <section class="sheet-notes"><h4>Your passport &amp; notes</h4><button type="button" class="btn ghost" id="sheetVisited" aria-pressed="${visitedPlaces.has(c.id)}">${visitedPlaces.has(c.id)?"✓ Been here"+(visitedPlaces.get(c.id).visitedOn?" · "+escapeHtml(visitedPlaces.get(c.id).visitedOn):""):"Stamp: I’ve been here"}</button><label class="note-label" for="sheetNote">Private note (stays in this browser)</label><textarea id="sheetNote" maxlength="500" rows="3" placeholder="Best seat, what to order, who you went with…">${escapeHtml(notes[c.id]||"")}</textarea></section>
  <section class="sheet-journal"><h4>Coffee journal</h4>${journalHereHtml(c)}<form id="jForm" autocomplete="off"><input id="jDrink" maxlength="60" placeholder="What did you have?" aria-label="What did you have?"><input id="jPrice" type="number" min="0" max="100000" step="any" placeholder="Price (${escapeHtml(currency)})" aria-label="Price"><select id="jRating" aria-label="Your rating"><option value="0">Rating</option><option value="5">★★★★★</option><option value="4">★★★★</option><option value="3">★★★</option><option value="2">★★</option><option value="1">★</option></select><button type="submit" class="btn ghost">Log this visit</button><button type="button" class="btn ghost" id="sheetFocus">Start a focus session</button></form><p class="match-note">Private to this browser. Only what you type is saved.</p></section>
  <section class="sheet-route"><h4>Walking route</h4><button type="button" class="btn ghost" id="sheetRoute">Show walking route on the map</button><p id="routeResult" class="match-note" aria-live="polite"></p></section>
  <section class="sheet-google"><h4>Ratings &amp; reviews</h4><div id="googleSlot"><button type="button" class="btn ghost" id="sheetGoogle">Show Google rating &amp; reviews here</button><p class="match-note">Roam has no reviews of its own. This loads Google Maps inside the page, and Google will see your IP address once you press it. It may not find every café.</p></div></section>
  ${m?`<section class="sheet-match"><h4>Roam Match</h4>${m}</section>`:""}
  <div class="sheet-actions"><a class="btn" href="${gmapsDirections(c)}" target="_blank" rel="noopener noreferrer">Directions ↗</a><a class="btn ghost" href="${gmapsPlace(c)}" target="_blank" rel="noopener noreferrer">Reviews &amp; photos on Google Maps ↗</a><button type="button" class="btn ghost" id="sheetReserve">Request a table</button><button type="button" class="btn ghost" id="sheetSave">${saved.has(c.id)?"♥ Saved":"♡ Save"}</button><button type="button" class="btn ghost" id="sheetCompare">${compareIds.has(c.id)?"✓ Comparing":"+ Compare"}</button><button type="button" class="btn ghost" id="sheetShare">Share place</button></div>
  <details class="sheet-more"><summary>More ways to get there</summary><p><a href="geo:${c.lat},${c.lon}?q=${c.lat},${c.lon}(${encodeURIComponent(c.name)})">Open in your maps app (Organic Maps, OsmAnd…)</a> · <a href="${gmapsExactPin(c)}" target="_blank" rel="noopener noreferrer">Walking directions to the exact map pin ↗</a> · <a href="${osmDirections(c)}" target="_blank" rel="noopener noreferrer">OpenStreetMap directions ↗</a></p><p class="match-note">Google Maps links search by the café’s name near its mapped position. If the café is new or unlisted there, use the exact-pin link.</p></details>
  <p class="match-note">Listing data © OpenStreetMap contributors${osm?` · <a href="${osm}" target="_blank" rel="noopener noreferrer">View or fix this listing ↗</a>`:""}. Logo shown only if the café’s own website or Wikimedia provides one.</p>`;
}
/* ---- In-app walking route: FOSSGIS routing on OpenStreetMap data (no key, no Google) ---- */
let routeLayer=null,routeInfo=null;
function clearRoute(){if(routeLayer&&map){try{map.removeLayer(routeLayer)}catch{}}routeLayer=null;routeInfo=null}
async function showRoute(c){
  const out=$("routeResult"),btn=$("sheetRoute");if(!out||!btn)return;
  if(!lastSearch||!Number.isFinite(lastSearch.lat)){out.textContent="Search an area or use your location first, so Roam knows where to start.";return}
  btn.disabled=true;out.textContent="Finding a walking route…";
  const from=(lastSearch.label==="your current location"||lastSearch.label==="your pinned spot")?"your location":(lastSearch.label||"the search centre");
  try{
    const url="https://routing.openstreetmap.de/routed-foot/route/v1/foot/"+lastSearch.lon+","+lastSearch.lat+";"+c.lon+","+c.lat+"?overview=full&geometries=geojson";
    const res=await fetch(url,{signal:AbortSignal.timeout(9000)});
    if(!res.ok)throw new Error("HTTP "+res.status);
    const d=await res.json(),r=d&&d.routes&&d.routes[0];
    if(!r||!r.geometry||!Number.isFinite(r.distance))throw new Error("no route");
    clearRoute();
    if(map&&typeof L!=="undefined"&&L.geoJSON){routeLayer=L.geoJSON(r.geometry,{style:{color:"#7a3f22",weight:5,opacity:.85}}).addTo(map);try{map.fitBounds(routeLayer.getBounds().pad(.2))}catch{}}
    const km=r.distance/1000,min=Math.max(1,Math.round(km/4.8*60));
    routeInfo={id:c.id,text:"Walking route from "+from+": "+(km<1?Math.round(r.distance)+" m":km.toFixed(1)+" km")+", about "+min+" min at a steady pace. Route by FOSSGIS from OpenStreetMap data; check for closed paths before you go."};
    out.textContent=routeInfo.text;
  }catch{
    out.textContent="Couldn’t get a route right now. Use “More ways to get there” below instead.";
  }finally{btn.disabled=false}
}

function openSheet(c){
  const el=$("placeSheet");if(!el)return;
  if(routeInfo&&routeInfo.id!==c.id)clearRoute();
  sheetId=c.id;el.hidden=false;el.innerHTML=sheetHtml(c);el.scrollTop=0;
  $("sheetClose").addEventListener("click",closeSheet);
  $("sheetReserve").addEventListener("click",()=>openReserve(c.id));
  $("sheetSave").addEventListener("click",()=>toggleSaved(c.id));
  $("sheetCompare").addEventListener("click",()=>toggleCompare(c.id));
  $("sheetShare").addEventListener("click",()=>sharePlace(c));
  $("sheetVisited").addEventListener("click",()=>toggleVisited(c));
  $("sheetNote").addEventListener("input",e=>setNote(c.id,e.target.value));
  $("sheetRoute").addEventListener("click",()=>showRoute(c));
  $("jForm").addEventListener("submit",e=>{e.preventDefault();logVisit(c)});
  $("sheetFocus").addEventListener("click",()=>openFocus(c.name));
  if(routeInfo&&routeInfo.id===c.id)$("routeResult").textContent=routeInfo.text;
  $("sheetGoogle").addEventListener("click",()=>{const slot=$("googleSlot"),f=document.createElement("iframe");f.className="google-frame";f.title="Google Maps card for "+c.name;f.loading="lazy";f.referrerPolicy="strict-origin-when-cross-origin";f.setAttribute("sandbox","allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox");f.src=gmapsEmbed(c);slot.innerHTML="";slot.appendChild(f);const n=document.createElement("p");n.className="match-note";n.innerHTML='Shown by Google. Blank or wrong? <a target="_blank" rel="noopener noreferrer" href="'+escapeHtml(gmapsPlace(c))+'">Open it on Google Maps ↗</a>';slot.appendChild(n)});
  document.querySelectorAll(".similar-chip").forEach(b=>b.addEventListener("click",()=>selectCafe(b.dataset.id,true)));
  loadLogo(c);loadPhoto(c);
}
function refreshSheet(){if(!sheetId)return;const c=findPlace(sheetId);if(!c){closeSheet();return}const el=$("placeSheet"),top=el.scrollTop;openSheet(c);el.scrollTop=top}
function closeSheet(){sheetId=null;const el=$("placeSheet");if(el){el.hidden=true;el.innerHTML=""}}
document.addEventListener("keydown",e=>{if(e.key==="Escape"&&sheetId&&!($("reserveDialog")||{}).open)closeSheet()});

/* Real logos only: Wikimedia Commons (via the brand's Wikidata item) or the café's own favicon.
   Requested only when a place is opened; falls back silently to the lettered avatar. */
async function wikidataLogo(qid){
  if(!/^Q\d+$/.test(qid||""))return null;
  const r=await fetch("https://www.wikidata.org/wiki/Special:EntityData/"+qid+".json",{cache:"force-cache"});
  if(!r.ok)return null;
  const d=await r.json(),claims=d&&d.entities&&d.entities[qid]&&d.entities[qid].claims,file=claims&&claims.P154&&claims.P154[0]&&claims.P154[0].mainsnak&&claims.P154[0].mainsnak.datavalue&&claims.P154[0].mainsnak.datavalue.value;
  return typeof file==="string"?"https://commons.wikimedia.org/wiki/Special:FilePath/"+encodeURIComponent(file)+"?width=160":null;
}
function tryImage(src,min){return new Promise(resolve=>{const img=new Image();img.referrerPolicy="no-referrer";img.alt="";img.onload=()=>resolve(img.naturalWidth>=(min||24)?img:null);img.onerror=()=>resolve(null);img.src=src})}
async function loadLogo(c){
  const id=c.id;
  let src=logoCache.get(id);
  if(src===undefined){
    src=null;
    try{
      const t=c.tags||{};
      const wd=await wikidataLogo(t["brand:wikidata"]||t["operator:wikidata"]).catch(()=>null);
      const origin=c.website?new URL(c.website).origin:null;
      const candidates=[wd,origin&&origin+"/apple-touch-icon.png",origin&&origin+"/favicon.ico",origin&&origin+"/favicon.png"].filter(Boolean);
      for(const u of candidates){const img=await tryImage(u);if(img){src=u;break}}
    }catch{src=null}
    logoCache.set(id,src);
  }
  if(!src||sheetId!==id)return;
  const box=$("sheetLogo");if(!box)return;
  const img=document.createElement("img");img.src=src;img.alt="";img.referrerPolicy="no-referrer";img.className="sheet-logo-img";
  box.innerHTML="";box.appendChild(img);
}

/* A real photo only if the OSM listing links one (Wikimedia Commons file, or an https image URL). */
function photoUrl(c){
  const t=c.tags||{};
  const wc=t.wikimedia_commons;
  if(typeof wc==="string"&&/^File:[^;]{3,200}$/.test(wc))return"https://commons.wikimedia.org/wiki/Special:FilePath/"+encodeURIComponent(wc.slice(5))+"?width=720";
  const u=safeHttpUrl(t.image);return u&&u.startsWith("https://")?u:null;
}
async function loadPhoto(c){
  const url=photoUrl(c),id=c.id;if(!url)return;
  const img=await tryImage(url,120);
  const box=$("sheetPhoto");if(!img||sheetId!==id||!box)return;
  img.className="sheet-photo-img";img.alt="Photo linked from the OpenStreetMap listing for "+c.name;
  box.innerHTML="";box.appendChild(img);const cap=document.createElement("p");cap.className="match-note";cap.textContent="Photo linked from this place’s OpenStreetMap listing.";box.appendChild(cap);box.hidden=false;
}

/* ---- Table requests: honest by design ----
   Roam is not a booking system and has no agreement with any café. It prepares
   a request and hands it to the contact details the café itself published in
   OpenStreetMap (phone / website). It never claims a table is booked. */
let reserveFor=null;
function phoneDigits(p){const t=String(p||"").split(/[;,]/)[0].trim();const plus=t.startsWith("+");const d=t.replace(/\D/g,"");return d.length>=6?{tel:(plus?"+":"")+d,intl:plus?d:null}:null}
function reserveMessage(c,f){
  const when=f.date?new Date(f.date+"T"+(f.time||"12:00")).toLocaleString([], {weekday:"long",day:"numeric",month:"long",hour:"2-digit",minute:"2-digit"}):"";
  return `Hello ${c.name}, I'd like to request a table for ${f.party} ${f.party==1?"person":"people"}${when?" on "+when:""}${f.name?" under the name "+f.name:""}.${f.note?" "+f.note:""} Could you please let me know if that works? Thank you!`;
}
function icsFor(c,f){
  const start=new Date(f.date+"T"+(f.time||"12:00")),end=new Date(start.getTime()+90*60000);
  const fmt=d=>d.getFullYear()+String(d.getMonth()+1).padStart(2,"0")+String(d.getDate()).padStart(2,"0")+"T"+String(d.getHours()).padStart(2,"0")+String(d.getMinutes()).padStart(2,"0")+"00";
  const esc=v=>String(v).replace(/[\\;,]/g,m=>"\\"+m).replace(/\n/g," ");
  return ["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Roam//EN","BEGIN:VEVENT","UID:"+Date.now()+"@roam","DTSTAMP:"+new Date().toISOString().replace(/[-:]|\.\d{3}/g,""),"DTSTART:"+fmt(start),"DTEND:"+fmt(end),"SUMMARY:"+esc("Coffee at "+c.name+" (requested, unconfirmed)"),"LOCATION:"+esc(c.address),"END:VEVENT","END:VCALENDAR"].join("\r\n");
}
function openReserve(id){
  const c=findPlace(id),dlg=$("reserveDialog");
  if(!c||!dlg)return;
  reserveFor=c;
  $("reserveTitle").textContent="Request a table at "+c.name;
  const today=new Date(),iso=today.getFullYear()+"-"+String(today.getMonth()+1).padStart(2,"0")+"-"+String(today.getDate()).padStart(2,"0");
  $("rsvDate").min=iso;if(!$("rsvDate").value)$("rsvDate").value=iso;
  renderReserveActions();
  if(dlg.showModal)dlg.showModal();else dlg.setAttribute("open","");
}
function reserveForm(){return{name:$("rsvName").value.trim(),date:$("rsvDate").value,time:$("rsvTime").value,party:Math.max(1,Math.min(20,parseInt($("rsvParty").value,10)||2)),note:$("rsvNote").value.trim()}}
function renderReserveActions(){
  const c=reserveFor;if(!c)return;
  const f=reserveForm(),msg=reserveMessage(c,f),ph=phoneDigits(c.phone),acts=[];
  if(ph)acts.push(`<a class="btn" href="tel:${escapeHtml(ph.tel)}">Call ${escapeHtml(c.phone.split(/[;,]/)[0])}</a>`);
  if(ph&&ph.intl)acts.push(`<a class="btn" target="_blank" rel="noopener noreferrer" href="https://wa.me/${ph.intl}?text=${encodeURIComponent(msg)}">Message on WhatsApp</a>`);
  if(c.website)acts.push(`<a class="btn" target="_blank" rel="noopener noreferrer" href="${escapeHtml(c.website)}">Open their website</a>`);
  acts.push('<button type="button" class="btn" id="rsvCopy">Copy message</button>');
  if(f.date)acts.push('<button type="button" class="btn" id="rsvIcs">Add to calendar</button>');
  $("rsvPreview").textContent=msg;
  $("rsvActions").innerHTML=acts.join("");
  $("rsvContact").textContent=ph||c.website?"Contact details below come from this place’s OpenStreetMap listing.":"No phone or website is listed for this place on OpenStreetMap, so Roam can’t reach them. Copy the message or add it to your calendar.";
  const copy=$("rsvCopy");if(copy)copy.addEventListener("click",async()=>{try{await navigator.clipboard.writeText(msg);copy.textContent="Copied ✓";toast("Message copied. Paste it into WhatsApp, SMS or email.")}catch{copy.textContent="Select the text above to copy";toast("Couldn’t copy automatically. Select the text and copy it.","error")}});
  const ics=$("rsvIcs");if(ics)ics.addEventListener("click",()=>{const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([icsFor(c,f)],{type:"text/calendar"}));a.download="coffee-request.ics";a.click();toast("Calendar file downloaded. It is marked as unconfirmed.");setTimeout(()=>URL.revokeObjectURL(a.href),1000)});
}
document.querySelectorAll("#reserveForm input,#reserveForm select,#reserveForm textarea").forEach(el=>el.addEventListener("input",renderReserveActions));
$("rsvClose").addEventListener("click",()=>$("reserveDialog").close?$("reserveDialog").close():$("reserveDialog").removeAttribute("open"));

/* ---- Surprise me, share link, radius ---- */
function surpriseMe(){
  const list=filteredCafes();
  if(!list.length){status("Search an area first, then Roam can pick a place for you.");return}
  const pool=activeIntent?list.filter(c=>matchOf(c).enoughData&&matchOf(c).percent>0):list;
  const pick=(pool.length?pool:list)[Math.floor(Math.random()*(pool.length?pool.length:list.length))];
  selectCafe(pick.id,true);
  status("Roam picked "+pick.name+(activeIntent?" — a fit for “"+Rec.INTENTS[activeIntent].label+"” based on its OpenStreetMap tags.":"."));
  const card=document.querySelector(`.cafe-card[data-id="${CSS.escape(pick.id)}"]`);
  if(card){card.scrollIntoView({block:"nearest",behavior:"smooth"});card.focus({preventScroll:true})}
}
async function shareSearch(){
  if(!lastSearch||lastSearch.label==="your current location"||lastSearch.label==="your pinned spot"){status("Search a named area first, then you can share the link.");return}
  const params=new URLSearchParams({q:lastSearch.label,r:String(SEARCH_RADIUS_METERS/1000)});
  if(activeIntent)params.set("i",activeIntent);
  const url=location.origin+location.pathname+"#"+params.toString();
  try{await navigator.clipboard.writeText(url);status("Link copied — anyone can open this exact search.");toast("Link copied to your clipboard.")}catch{status("Copy this link: "+url);toast("Couldn’t copy automatically — the link is shown above.","error")}
}
/* ---- Share your saved list as a link (names + positions only, no personal data) ---- */
function listLink(){
  const items=[...savedPlaces.values()].slice(0,15).map(p=>[p.name.slice(0,60),+p.lat.toFixed(5),+p.lon.toFixed(5)]);
  return location.origin+location.pathname+"#c="+encodeURIComponent(JSON.stringify(items));
}
async function shareList(){
  if(!savedPlaces.size){toast("Save at least one place first.","error");return}
  const url=listLink();
  try{await navigator.clipboard.writeText(url);toast("List link copied ("+Math.min(15,savedPlaces.size)+" places, max 15).")}catch{window.prompt("Copy this link:",url)}
}
function importList(raw){
  let arr;try{arr=JSON.parse(raw)}catch{return}
  if(!Array.isArray(arr))return;
  const items=arr.slice(0,15).filter(x=>Array.isArray(x)&&typeof x[0]==="string"&&Number.isFinite(x[1])&&Number.isFinite(x[2])&&Math.abs(x[1])<=90&&Math.abs(x[2])<=180).map(x=>({id:"shared-"+x[1]+"-"+x[2],name:x[0].slice(0,60)||"Unnamed café",lat:x[1],lon:x[2],address:"Address not listed",kind:"Café",amenity:"cafe",tags:{}}));
  const box=$("shareBanner");if(!items.length||!box)return;
  box.hidden=false;
  box.innerHTML="<b>Someone shared "+items.length+" place"+(items.length===1?"":"s")+" with you:</b> "+items.map(p=>escapeHtml(p.name)).join(", ")+'. <button type="button" class="btn" id="importSave">Save to my list</button> <button type="button" class="btn ghost" id="importDismiss">Dismiss</button>';
  $("importDismiss").addEventListener("click",()=>{box.hidden=true;history.replaceState(null,"",location.pathname)});
  $("importSave").addEventListener("click",()=>{
    items.forEach(p=>{saved.add(p.id);savedPlaces.set(p.id,p)});
    try{localStorage.setItem("roam-saved-cafes",JSON.stringify([...saved]));localStorage.setItem(SAVED_KEY,JSON.stringify([...savedPlaces.values()]))}catch{status("Could not save: browser storage is blocked.")}
    box.hidden=true;history.replaceState(null,"",location.pathname);toast("Saved "+items.length+" shared place"+(items.length===1?"":"s")+".");
    const chip=document.querySelector('[data-filter="saved"]');if(chip)chip.click();
  });
}
$("shareListButton").addEventListener("click",shareList);

function applyHash(){
  const p=new URLSearchParams(location.hash.replace(/^#/,""));
  if(p.get("c"))importList(p.get("c"));
  const r=parseFloat(p.get("r"));
  if([1,2,3.5,5].includes(r)){SEARCH_RADIUS_METERS=r*1000;$("radiusSelect").value=String(r)}
  const i=p.get("i");if(i&&Rec&&Rec.INTENTS[i])setIntent(i);
  const place=p.get("p");if(place&&/^(node|way|relation)-\d+$/.test(place))pendingPlace=place;
  const q=p.get("q"),ll=(p.get("ll")||"").split(",").map(x=>x.trim()===""?NaN:Number(x));
  if(q){$("placeInput").value=q.slice(0,120);searchPlace(q.slice(0,120))}
  else if(ll.length===2&&ll.every(Number.isFinite)&&Math.abs(ll[0])<=90&&Math.abs(ll[1])<=180)discover(ll[0],ll[1],"the shared area")
}
$("radiusSelect").addEventListener("change",()=>{
  SEARCH_RADIUS_METERS=Math.round(parseFloat($("radiusSelect").value)*1000);
  if(lastSearch)discover(lastSearch.lat,lastSearch.lon,lastSearch.label);
});
$("reserveForm").addEventListener("submit",e=>e.preventDefault());
$("surpriseButton").addEventListener("click",surpriseMe);
$("shareButton").addEventListener("click",shareSearch);

/* ---- Share a place, export saved places ---- */
let pendingPlace=null;
async function sharePlace(c){
  const p=new URLSearchParams();
  if(lastSearch&&lastSearch.label&&lastSearch.label!=="your current location"&&lastSearch.label!=="your pinned spot"&&!/^the midpoint between /.test(lastSearch.label))p.set("q",lastSearch.label);else p.set("ll",c.lat.toFixed(5)+","+c.lon.toFixed(5));
  p.set("r",String(SEARCH_RADIUS_METERS/1000));p.set("p",c.id);
  const url=location.origin+location.pathname+"#"+p.toString();
  try{if(navigator.share){await navigator.share({title:c.name+" — Roam",url});return}}catch(e){if(e&&e.name==="AbortError")return}
  try{await navigator.clipboard.writeText(url);toast("Link to "+c.name+" copied.")}catch{status("Copy this link: "+url);toast("Couldn’t copy automatically — the link is shown above.","error")}
}
function csvCell(v){let t=String(v==null?"":v).replace(/\r?\n/g," ");if(/^[=+\-@\t]/.test(t))t="'"+t;return'"'+t.replace(/"/g,'""')+'"'}
function exportSaved(){
  if(!savedPlaces.size){toast("Nothing saved yet. Tap ♡ on a place first.","error");return}
  const rows=[["name","type","address","latitude","longitude","opening_hours","website","phone","openstreetmap"]];
  savedPlaces.forEach(p=>rows.push([p.name,p.kind,p.address,p.lat,p.lon,p.opening,p.website,p.phone,osmUrl(p)||""]));
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob(["\ufeff"+rows.map(r=>r.map(csvCell).join(",")).join("\r\n")],{type:"text/csv;charset=utf-8"}));a.download="roam-saved-places.csv";a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);toast("Exported "+savedPlaces.size+" saved places.");
}
$("exportSaved").addEventListener("click",exportSaved);

/* ---- Area insights: best-for-each-mood, how complete the map is here, GPX export. OpenStreetMap data only. ---- */
function renderInsights(){
  const el=$("insights");if(!el)return;
  if(!cafes.length||!Rec){el.hidden=true;el.innerHTML="";return}
  const best=Object.keys(Rec.INTENTS).map(k=>{
    const ranked=cafes.map(c=>({c,m:Rec.score(c,k)})).filter(o=>o.m&&o.m.enoughData&&o.m.percent>0).sort((x,y)=>y.m.percent-x.m.percent||(x.c.distance||0)-(y.c.distance||0));
    return{k,top:ranked[0]};
  });
  const tile=b=>b.top?`<button type="button" class="best-tile" data-best="${escapeHtml(b.top.c.id)}"><span class="best-mood">${escapeHtml(Rec.INTENTS[b.k].label)}</span><b>${escapeHtml(b.top.c.name)}</b><small>${b.top.m.percent}% match from listed data</small></button>`:`<div class="best-tile none"><span class="best-mood">${escapeHtml(Rec.INTENTS[b.k].label)}</span><b>Not enough listed data</b><small>Roam won’t guess</small></div>`;
  const n=cafes.length,t=c=>c.tags||{};
  const cov=[["Opening hours",cafes.filter(c=>c.opening).length],["Website",cafes.filter(c=>c.website).length],["Phone",cafes.filter(c=>c.phone).length],["Wi-Fi",cafes.filter(c=>["wlan","yes","free"].includes(t(c).internet_access)).length],["Outdoor seating",cafes.filter(c=>t(c).outdoor_seating==="yes").length],["Takeaway",cafes.filter(c=>t(c).takeaway==="yes").length]];
  const bar=([l,v])=>`<li><span>${l}</span><span class="cov-bar" aria-hidden="true"><i style="width:${Math.round(v/n*100)}%"></i></span><b>${v} of ${n}</b></li>`;
  const ll=lastSearch&&Number.isFinite(lastSearch.lat)?`https://www.openstreetmap.org/#map=16/${lastSearch.lat.toFixed(5)}/${lastSearch.lon.toFixed(5)}`:"https://www.openstreetmap.org/";
  el.hidden=false;
  el.innerHTML=`<div class="insight-col"><h3>Best in this area, by mood</h3><div class="best-grid">${best.map(tile).join("")}</div></div>
  <div class="insight-col"><h3>How complete is the map here?</h3><ul class="cov">${cov.map(bar).join("")}</ul><p class="cov-note">Missing details are usually just unmapped, not absent. Anyone can add them: <a href="${ll}" target="_blank" rel="noopener noreferrer">improve this area on OpenStreetMap ↗</a></p></div>`;
  el.querySelectorAll("[data-best]").forEach(b=>b.addEventListener("click",()=>{selectCafe(b.dataset.best,true);const m=document.getElementById("map");if(m)m.scrollIntoView({behavior:"smooth",block:"center"})}));
}
function xmlEsc(s){return String(s).replace(/[<>&"']/g,ch=>({"<":"&lt;",">":"&gt;","&":"&amp;",'"':"&quot;","'":"&apos;"}[ch]))}
function exportGpx(){
  if(!savedPlaces.size){toast("Nothing saved yet. Tap ♡ on a place first.","error");return}
  const wpts=[...savedPlaces.values()].map(p=>`  <wpt lat="${(+p.lat).toFixed(6)}" lon="${(+p.lon).toFixed(6)}"><name>${xmlEsc(p.name)}</name>${p.address&&p.address!=="Address not listed"?`<desc>${xmlEsc(p.address)}</desc>`:""}</wpt>`).join("\n");
  const xml=`<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Roam" xmlns="http://www.topografix.com/GPX/1/1">\n${wpts}\n</gpx>\n`;
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([xml],{type:"application/gpx+xml"}));a.download="roam-saved-places.gpx";document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);toast("Exported "+savedPlaces.size+" places as GPX for OsmAnd, Organic Maps and other apps.");
}
$("exportGpx").addEventListener("click",exportGpx);

/* ---- Print saved list ---- */
function printSaved(){
  if(!savedPlaces.size){toast("Nothing saved yet. Tap ♡ on a place first.","error");return}
  let el=$("printArea");if(!el){el=document.createElement("div");el.id="printArea";document.body.appendChild(el)}
  el.innerHTML="<h1>My Roam list</h1><ol>"+[...savedPlaces.values()].map(p=>"<li><b>"+escapeHtml(p.name)+"</b>"+(p.address&&p.address!=="Address not listed"?"<br>"+escapeHtml(p.address):"")+(notes[p.id]?"<br><i>"+escapeHtml(notes[p.id])+"</i>":"")+"<br><small>"+escapeHtml(p.lat.toFixed(5)+", "+p.lon.toFixed(5))+"</small></li>").join("")+"</ol><p>Made with Roam. Map data © OpenStreetMap contributors.</p>";
  document.body.classList.add("printing");
  window.print();
}
window.addEventListener("afterprint",()=>document.body.classList.remove("printing"));
$("printSaved").addEventListener("click",printSaved);

/* ---- Search this area (after the user drags the map) ---- */
function bindMapExtras(){
  if(!map||map.__roamExtras)return;map.__roamExtras=true;
  map.on("dragend",()=>{
    if(!lastSearch)return;
    const c=map.getCenter(),moved=distanceKm([lastSearch.lat,lastSearch.lon],[c.lat,c.lng]);
    $("searchArea").hidden=moved<0.3;
  });
}
$("searchArea").addEventListener("click",()=>{
  const c=map.getCenter();$("searchArea").hidden=true;
  discover(c.lat,c.lng,"this map area");
});

/* ---- Coffee crawl: a walking route through your saved places, nearest-first ---- */
function planCrawl(){
  const pts=[...savedPlaces.values()];
  if(pts.length<2){toast("Save at least two places to plan a crawl.","error");return}
  let here=lastSearch?{lat:lastSearch.lat,lon:lastSearch.lon}:{lat:pts[0].lat,lon:pts[0].lon};
  const left=pts.filter(p=>distanceKm([here.lat,here.lon],[p.lat,p.lon])<=15);
  if(left.length<2){toast("Your saved places are too far apart for a walking crawl (over 15 km from here).","error");return}
  const route=[];
  while(left.length&&route.length<8){left.sort((a,b)=>distanceKm([here.lat,here.lon],[a.lat,a.lon])-distanceKm([here.lat,here.lon],[b.lat,b.lon]));const p=left.shift();route.push(p);here={lat:p.lat,lon:p.lon}}
  const km=route.slice(1).reduce((a,p,i)=>a+distanceKm([route[i].lat,route[i].lon],[p.lat,p.lon]),0);
  const url="https://www.google.com/maps/dir/"+route.map(p=>p.lat+","+p.lon).join("/");
  status("Coffee crawl: "+route.map(p=>p.name).join(" → ")+" (about "+km.toFixed(1)+" km in a straight line between stops).");
  toast("Crawl planned: "+route.length+" stops. Opening Google Maps…");
  window.open(url,"_blank","noopener,noreferrer");
}
$("crawlButton").addEventListener("click",planCrawl);
$("copySaved").addEventListener("click",copySavedList);
document.querySelectorAll("[data-amen]").forEach(b=>b.addEventListener("click",()=>{
  const k=b.dataset.amen;if(amenFilters.has(k))amenFilters.delete(k);else amenFilters.add(k);
  b.setAttribute("aria-pressed",String(amenFilters.has(k)));b.classList.toggle("active",amenFilters.has(k));renderList();
  if(amenFilters.size&&cafes.length&&!filteredCafes().length)status("No place here lists "+[...amenFilters].map(x=>AMEN[x][0]).join(" + ")+". Many places simply aren’t tagged yet, so this only matches what OpenStreetMap lists.");
}));

/* ---- Small delights ---- */
(function greeting(){
  const h=new Date().getHours(),el=$("heroEyebrow");if(!el)return;
  el.textContent=h<5?"NIGHT OWL? WE KNOW PLACES":h<11?"GOOD MORNING — COFFEE O’CLOCK":h<16?"AFTERNOON PICK-ME-UP":h<21?"EVENING CUPS & CONVERSATION":"LATE-NIGHT CUP?";
})();
document.querySelectorAll("[data-mood]").forEach(b=>b.addEventListener("click",()=>{
  if(activeIntent!==b.dataset.mood)setIntent(b.dataset.mood);
  document.querySelectorAll("[data-mood]").forEach(x=>x.setAttribute("aria-pressed",String(x.dataset.mood===activeIntent)));
  toast("Mood set: "+Rec.INTENTS[b.dataset.mood].label+". Now pick an area and press Explore.");
  $("placeInput").focus();
}));
const SC=$("shortcutsDialog");
function openShortcuts(){if(SC&&!SC.open)SC.showModal()}
if($("shortcutsClose"))$("shortcutsClose").addEventListener("click",()=>SC.close());
if($("shortcutsLink"))$("shortcutsLink").addEventListener("click",openShortcuts);
document.addEventListener("keydown",e=>{
  if(e.key==="?"&&!e.ctrlKey&&!e.metaKey&&!/^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement||{}).tagName||"")){e.preventDefault();openShortcuts();return}
  if(e.key==="/"&&!e.ctrlKey&&!e.metaKey&&!/^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement||{}).tagName||"")){e.preventDefault();$("placeInput").focus()}
});

/* ---- On-screen service check: runs after a failed search so the cause is visible ---- */
async function probe(name,url){
  const t0=performance.now(),c=new AbortController(),timer=setTimeout(()=>c.abort(),8000);
  try{const r=await fetch(url,{signal:c.signal,cache:"no-store"});return{name,ok:r.ok,detail:r.ok?"reachable ("+Math.round(performance.now()-t0)+" ms)":"HTTP "+r.status}}
  catch(e){return{name,ok:false,detail:e&&e.name==="AbortError"?"no answer in 8 s":"blocked or offline (browser could not connect)"}}
  finally{clearTimeout(timer)}
}
async function runServiceCheck(){
  const host=$("cafeList");
  const box=document.createElement("details");box.className="service-check";box.open=true;
  box.innerHTML="<summary>Service check — what your browser can reach</summary><p class=\"match-note\">Testing…</p>";
  host.appendChild(box);
  const rows=await Promise.all([
    probe("Map tiles (OpenStreetMap)","https://tile.openstreetmap.org/0/0/0.png"),
    probe("Nominatim (area search)","https://nominatim.openstreetmap.org/status"),
    probe("Overpass · overpass-api.de","https://overpass-api.de/api/status"),
    probe("Overpass · private.coffee","https://overpass.private.coffee/api/status"),
    probe("Overpass · kumi.systems","https://overpass.kumi.systems/api/status")
  ]);
  if(!document.contains(box))return;
  box.innerHTML="<summary>Service check — what your browser can reach</summary><ul>"+rows.map(r=>`<li class="${r.ok?"ok":"bad"}"><b>${r.ok?"✓":"✕"}</b> ${escapeHtml(r.name)} <span>${escapeHtml(r.detail)}</span></li>`).join("")+"</ul><p class=\"match-note\">If the Overpass lines show “blocked”, an ad/tracker blocker, VPN or network filter is stopping them — try allowing this site, or another network.</p>";
}

document.querySelectorAll("[data-intent]").forEach(b=>b.addEventListener("click",()=>setIntent(b.dataset.intent)));
renderHistory();
initMap();
if(location.hash.length>1)applyHash();
else if(navigator.onLine===false){offlineBanner(true,"You’re offline.");loadLastSearch()}

$("anywhereButton").addEventListener("click",()=>{window.scrollTo({top:0});$("placeInput").focus()});

/* ---- Landing helpers ---- */
(function landing(){
  const chip=f=>document.querySelector('[data-filter="'+f+'"]');
  const goDiscover=()=>document.getElementById("discover").scrollIntoView({behavior:"smooth"});
  /* Pins on the hero map pick a mood */
  document.querySelectorAll("[data-pin-mood]").forEach(b=>b.addEventListener("click",()=>{const m=document.querySelector('.mood[data-mood="'+b.dataset.pinMood+'"]');if(m)m.click()}));
  /* "What do you need?" tiles */
  document.querySelectorAll("[data-need]").forEach(b=>b.addEventListener("click",()=>{
    const n=b.dataset.need;
    if(!cafes.length){toast("Pick an area first, then Roam can filter it for you.","error");window.scrollTo({top:0,behavior:"smooth"});$("placeInput").focus();return}
    if(n==="open"){chip("open").click()}
    else{const x=document.querySelector('[data-amen="'+n+'"]');if(x&&x.getAttribute("aria-pressed")!=="true")x.click()}
    goDiscover();
  }));
  /* Near me, open now */
  const nm=$("nearOpen");if(nm)nm.addEventListener("click",()=>{chip("open").click();$("locateButton").click()});
  /* Continue where you left off + passport count */
  const box=$("resume");if(!box)return;
  let last;try{last=JSON.parse(localStorage.getItem(LAST_KEY)||"null")}catch{}
  const parts=[];
  if(last&&Array.isArray(last.places)&&last.places.length)parts.push('<button type="button" class="resume-btn" id="resumeLast">Pick up where you left off: '+last.places.length+' places near '+escapeHtml(String(last.label).slice(0,60))+'</button>');
  if(savedPlaces.size)parts.push('<span class="resume-note">'+savedPlaces.size+' saved</span>');
  if(visitedPlaces.size)parts.push('<span class="resume-note">'+visitedPlaces.size+' in your passport</span>');
  if(parts.length){box.hidden=false;box.innerHTML=parts.join("");const r=$("resumeLast");if(r)r.addEventListener("click",()=>loadLastSearch(true))}
})();

/* "My list" menu: close after choosing an item, or when clicking elsewhere. */
document.addEventListener("click",e=>{
  document.querySelectorAll("details.more-menu[open]").forEach(m=>{
    const insideItem=e.target.closest&&e.target.closest(".more-pop button");
    if(insideItem||!m.contains(e.target))m.open=false;
  });
});
