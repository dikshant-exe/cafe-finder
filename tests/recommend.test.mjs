import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { score, facts, dailySpanHours } = createRequire(import.meta.url)("../recommend.js");

const place = (tags, kind = "Café") => ({ tags, kind });

test("a place with no relevant tags is reported as not enough data, never guessed", () => {
  const r = score(place({ amenity: "cafe", name: "X", brand: "Chain" }), "work");
  assert.equal(r.enoughData, false);
  assert.equal(r.percent, 0);
});

test("study & work rewards verified wifi and long hours", () => {
  const r = score(place({ amenity: "cafe", internet_access: "wlan", "internet_access:fee": "no", opening_hours: "Mo-Su 08:00-21:00", indoor_seating: "yes" }), "work");
  assert.ok(r.percent >= 80, "got " + r.percent);
  assert.ok(r.signals.every((s) => s.kind === "verified"));
});

test("explicit negative tags lower the score instead of being ignored", () => {
  const r = score(place({ amenity: "cafe", internet_access: "no" }), "work");
  assert.equal(r.score, 0);
  assert.equal(r.enoughData, true);
  assert.ok(r.signals.some((s) => s.points < 0));
});

test("outdoor intent uses outdoor_seating only", () => {
  assert.equal(score(place({ outdoor_seating: "yes" }), "outdoor").percent, 100);
  assert.equal(score(place({ outdoor_seating: "no" }), "outdoor").percent, 0);
});

test("independence is labelled as an estimate, not a fact", () => {
  const r = score(place({ amenity: "cafe" }), "explore");
  const sig = r.signals.find((s) => /Independent/.test(s.text));
  assert.equal(sig.kind, "estimated");
});

test("brands are not treated as independent", () => {
  const r = score(place({ amenity: "cafe", brand: "Big Chain" }), "quiet");
  assert.ok(!r.signals.some((s) => /Independent/.test(s.text)));
});

test("every intent returns a bounded percentage", () => {
  for (const intent of ["work", "quiet", "social", "food", "outdoor", "explore"]) {
    const r = score(place({ amenity: "cafe", internet_access: "yes", outdoor_seating: "yes", cuisine: "coffee_shop", opening_hours: "24/7", website: "https://a.example" }), intent);
    assert.ok(r.percent >= 0 && r.percent <= 100, intent);
  }
});

test("opening-hours parsing handles overnight and 24/7 and rejects junk", () => {
  assert.equal(dailySpanHours("24/7"), 24);
  assert.equal(dailySpanHours("Mo-Su 08:00-20:30"), 12.5);
  assert.equal(dailySpanHours("18:00-02:00"), 8);
  assert.equal(dailySpanHours("by appointment"), null);
});

test("compare facts say 'Not listed' for missing tags", () => {
  const f = Object.fromEntries(facts(place({ outdoor_seating: "yes" })));
  assert.equal(f["Outdoor seating"], "yes");
  assert.equal(f["Opening hours"], "Not listed");
});

const { openNow, closesInMinutes } = createRequire(import.meta.url)("../recommend.js");
const at = (dayOffset, h, m = 0) => new Date(2026, 11, 7 + dayOffset, h, m); // Mon 7 Dec 2026

test("openNow: simple ranges, closed days, overnight spans", () => {
  assert.equal(openNow("Mo-Su 08:00-21:00", at(0, 10)), true);
  assert.equal(openNow("Mo-Su 08:00-21:00", at(0, 22)), false);
  assert.equal(openNow("Mo-Fr 08:00-18:00; Sa 09:00-14:00; Su off", at(6, 10)), false);
  assert.equal(openNow("Mo-Fr 08:00-18:00; Sa 09:00-14:00", at(5, 15)), false);
  assert.equal(openNow("Mo-Su 18:00-02:00", at(1, 1)), true);
  assert.equal(openNow("Mo-Su 08:00-12:00,14:00-20:00", at(0, 13)), false);
  assert.equal(openNow("24/7", at(0, 3)), true);
});

test("openNow: unsupported or missing syntax returns null, never a guess", () => {
  assert.equal(openNow("Mo-Su sunrise-sunset", at(0, 9)), null);
  assert.equal(openNow("Mo-Fr 08:00-18:00; PH off", at(0, 9)), null);
  assert.equal(openNow("by appointment", at(0, 9)), null);
  assert.equal(openNow("", at(0, 9)), null);
  assert.equal(openNow(undefined, at(0, 9)), null);
});

test("closesInMinutes: only when open under a simple rule", () => {
  assert.equal(closesInMinutes("Mo-Su 08:00-21:00", at(0, 20, 30)), 30);
  assert.equal(closesInMinutes("Mo-Su 08:00-21:00", at(0, 22)), null);
  assert.equal(closesInMinutes("24/7", at(0, 10)), null);
  assert.equal(closesInMinutes("Mo-Su 08:00-21:00; PH off", at(0, 20, 30)), null);
});
