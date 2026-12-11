/*
 * Roam Match — transparent, tag-based recommendation logic.
 *
 * Every point a place earns comes from an OpenStreetMap tag the place actually
 * carries ("verified" signal) or from a clearly labelled inference
 * ("estimated" signal). A place with no relevant tags scores 0 and is reported
 * as "not enough data" — Roam never invents ratings, reviews, hours or photos.
 *
 * Pure functions only, so the logic is unit-tested in Node (tests/recommend.test.mjs).
 */
(function (root) {
  "use strict";

  var INTENTS = {
    work: { label: "Study & work", hint: "Wi-Fi, long opening hours, indoor seating" },
    quiet: { label: "Quiet", hint: "Independent places, no loud-venue signals" },
    social: { label: "Socialising", hint: "Seating for groups, food, outdoor space" },
    food: { label: "Coffee & food", hint: "Food listed, cuisine, takeaway" },
    outdoor: { label: "Outdoor seating", hint: "Outdoor seating mapped" },
    explore: { label: "Hidden gems", hint: "Independent, locally mapped, well described" }
  };

  function yes(v) { return v === "yes" || v === "customers" || v === "wlan" || v === "free"; }
  function no(v) { return v === "no"; }

  /* Rough weekly opening hours from simple OSM patterns; null when unparseable. */
  function dailySpanHours(opening) {
    if (!opening) return null;
    if (/^24\/7$/.test(opening.trim())) return 24;
    var m = opening.match(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/);
    if (!m) return null;
    var start = +m[1] * 60 + +m[2], end = +m[3] * 60 + +m[4];
    if (end <= start) end += 24 * 60;
    return (end - start) / 60;
  }

  /* Returns {score, max, signals:[{kind:"verified"|"estimated", text, points}]}. */
  function score(place, intent) {
    var t = place.tags || {};
    var s = [];
    function add(kind, text, points) { s.push({ kind: kind, text: text, points: points }); }
    var independent = !t.brand && !t["brand:wikidata"] && !t.operator;
    var span = dailySpanHours(t.opening_hours);
    var max = 0;

    if (intent === "work") {
      max = 10;
      if (yes(t.internet_access) && t.internet_access !== "no") add("verified", "Internet access: " + t.internet_access + (t["internet_access:fee"] === "no" ? " (free)" : ""), 4);
      else if (no(t.internet_access)) add("verified", "Mapped as having no internet access", -3);
      if (span !== null && span >= 9) add("verified", "Open about " + Math.round(span) + " h a day", 2);
      if (yes(t.indoor_seating)) add("verified", "Indoor seating mapped", 2);
      if (t.power_supply === "yes" || t.socket === "yes" || t["socket:type2"]) add("verified", "Power sockets mapped", 2);
      if (yes(t.outdoor_seating) && !yes(t.indoor_seating)) add("estimated", "Outdoor-only seating is less suited to long sessions", -1);
    } else if (intent === "quiet") {
      max = 6;
      if (independent) add("estimated", "Independent venue (no brand or operator tag) — often calmer than chains", 2);
      if (t.amenity === "cafe") add("estimated", "Classified as a café rather than a restaurant", 1);
      if (yes(t.indoor_seating)) add("verified", "Indoor seating mapped", 1);
      if (t.live_music === "yes" || t["music"] === "yes") add("verified", "Live music mapped", -3);
      if (t.amenity === "restaurant") add("estimated", "Restaurants tend to be busier at meal times", -1);
      if (t.cuisine && /pub|bar/.test(t.cuisine)) add("verified", "Cuisine suggests a bar", -2);
    } else if (intent === "social") {
      max = 8;
      if (yes(t.outdoor_seating)) add("verified", "Outdoor seating mapped", 2);
      if (yes(t.indoor_seating)) add("verified", "Indoor seating mapped", 1);
      if (t.cuisine || t.amenity === "restaurant") add("verified", "Food or cuisine listed", 2);
      if (t.live_music === "yes") add("verified", "Live music mapped", 2);
      if (span !== null && span >= 10) add("verified", "Long opening hours (about " + Math.round(span) + " h)", 1);
      if (t.website || t["contact:website"] || t["contact:instagram"] || t["contact:facebook"]) add("verified", "Has an online presence listed", 1);
    } else if (intent === "food") {
      max = 7;
      if (t.cuisine) add("verified", "Cuisine: " + t.cuisine.replace(/;/g, ", "), 3);
      if (t.amenity === "restaurant") add("verified", "Mapped as a restaurant that also serves coffee", 2);
      if (yes(t.takeaway)) add("verified", "Takeaway available", 1);
      if (t["diet:vegetarian"] || t["diet:vegan"]) add("verified", "Vegetarian/vegan options mapped", 1);
    } else if (intent === "outdoor") {
      max = 5;
      if (yes(t.outdoor_seating)) add("verified", "Outdoor seating: " + t.outdoor_seating, 5);
      else if (no(t.outdoor_seating)) add("verified", "Mapped as having no outdoor seating", -5);
      if (t.garden === "yes" || t.terrace === "yes") add("verified", "Garden or terrace mapped", 2);
    } else if (intent === "explore") {
      max = 6;
      if (independent) add("estimated", "Independent venue (no brand or operator tag)", 2);
      if (t.cuisine) add("verified", "Specialty/cuisine tag: " + t.cuisine.replace(/;/g, ", "), 1);
      if (t.website || t["contact:website"]) add("verified", "Website listed", 1);
      if (t.opening_hours) add("verified", "Opening hours listed", 1);
      if (t.description) add("verified", "Has a written description", 1);
    }

    var total = s.reduce(function (a, x) { return a + x.points; }, 0);
    var positives = s.filter(function (x) { return x.points > 0; }).length;
    return {
      intent: intent,
      score: Math.max(0, total),
      max: max,
      percent: max ? Math.round(Math.max(0, Math.min(total, max)) / max * 100) : 0,
      signals: s,
      enoughData: positives > 0 || s.some(function (x) { return x.points < 0; })
    };
  }

  /* Verified-only facts a person can compare side by side. */
  function facts(place) {
    var t = place.tags || {};
    function v(x) { return x ? String(x).replace(/;/g, ", ") : "Not listed"; }
    return [
      ["Type", place.kind],
      ["Opening hours", v(t.opening_hours)],
      ["Wi-Fi / internet", v(t.internet_access)],
      ["Outdoor seating", v(t.outdoor_seating)],
      ["Indoor seating", v(t.indoor_seating)],
      ["Takeaway", v(t.takeaway)],
      ["Cuisine", v(t.cuisine)],
      ["Wheelchair access", v(t.wheelchair)],
      ["Website", t.website || t["contact:website"] ? "Listed" : "Not listed"]
    ];
  }

  var api = { INTENTS: INTENTS, score: score, facts: facts, dailySpanHours: dailySpanHours };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.RoamRecommend = api;
})(typeof window !== "undefined" ? window : globalThis);
