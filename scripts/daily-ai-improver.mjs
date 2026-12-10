import { readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const apiKey = process.env.ZAI_API_KEY;
if (!apiKey) throw new Error("ZAI_API_KEY is missing. Add it under repository Actions secrets.");
const baseUrl = (process.env.ZAI_API_BASE_URL || "https://api.z.ai/api/coding/paas/v4").replace(/\/$/, "");
const model = process.env.ZAI_MODEL || (baseUrl.includes("/coding/") ? "glm-5.4" : "glm-5.2");
const editable = ["index.html", "styles.css", "app.js", "README.md"];
const contextFiles = [...editable, "tests/browser-smoke.mjs"];
const original = {};
for (const file of contextFiles) original[file] = await readFile(file, "utf8");

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  return { ok: result.status === 0, output: [result.stdout, result.stderr].filter(Boolean).join("\n").slice(-12000) };
}
function validateLocal() {
  const checks = [
    ["JavaScript syntax", () => run("node", ["--check", "app.js"])],
    ["Browser end-to-end tests", () => run("node", ["tests/browser-smoke.mjs"])],
    ["Patch whitespace", () => run("git", ["diff", "--check"])]
  ];
  const failures = [];
  for (const entry of checks) {
    const result = entry[1]();
    if (!result.ok) failures.push(entry[0] + ":\n" + result.output);
  }
  return failures;
}
async function ask(messages, maxTokens = 32000) {
  const response = await fetch(baseUrl + "/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, response_format: { type: "json_object" }, max_tokens: maxTokens, temperature: 0.15, reasoning_effort: "low" }),
    signal: AbortSignal.timeout(600000)
  });
  if (!response.ok) throw new Error("Z.AI request failed (" + response.status + "): " + (await response.text()).slice(0, 1000));
  const data = await response.json();
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (typeof content !== "string" || !content.trim()) { const choice = data.choices && data.choices[0]; const message = choice && choice.message; throw new Error("Z.AI returned empty visible content. finish_reason=" + (choice && choice.finish_reason) + ", usage=" + JSON.stringify(data.usage) + ", reasoning_chars=" + ((message && message.reasoning_content) || "").length); }
  try { return JSON.parse(content); } catch { throw new Error("Z.AI did not return valid JSON: " + content.slice(0, 800)); }
}

const system = "You are the autonomous senior engineer for Roam, a real public cafe-discovery product. You own product quality, UX, reliability, accessibility, security and maintainability. Inspect the complete supplied project before deciding what to do. Deliver one coherent, substantial product milestone per run, not random cosmetic tweaks. Never fabricate businesses, ratings, reviews, hours, photos, user location or API responses. Respect OpenStreetMap, Nominatim and Overpass usage constraints. Do not add paid services, expose secrets, add analytics or trackers, weaken privacy/security, change tests, workflows, scripts, dependencies, or files outside the allowed list. Existing browser tests are immutable acceptance criteria. Return complete replacement content only for files that genuinely need changes. Keep the product runnable as a static GitHub Pages site.";
const task = "P0 PRODUCT BUG: users report that Roam cannot find cafés in real use. Fix the core discovery journey before adding any secondary feature. Audit searchPlace (Nominatim), fetchCafes (Overpass), query construction, browser CORS behavior, endpoint reliability, request timeouts, cancellation, parsing, and Kathmandu-area results. Make the real café search robust and give users clear, actionable errors. Do not spend this milestone on cosmetic changes, metadata labels, opening-hours extras, or documentation-only work while discovery is unreliable. The current browser suite uses mocked services, so passing it does NOT prove live OpenStreetMap services work; do not claim live verification unless you actually perform it. Preserve attribution, privacy, and public-service usage policies; never fabricate café results. Review the entire codebase and existing browser tests. Implement the fix as a coherent milestone, including UI and logic as needed. Editable files only: " + editable.join(", ") + ". Do not edit tests/browser-smoke.mjs. Return JSON exactly: {\"summary\":\"what changed and why\",\"files\":[{\"path\":\"allowed filename\",\"content\":\"complete file contents\"}]}. Return no more than 4 files. If no safe useful change is possible, return {\"summary\":\"No safe milestone available\",\"files\":[]}.\nPROJECT FILES:\n" + JSON.stringify(original);
let proposal = await ask([{ role: "system", content: system }, { role: "user", content: task }]);
if (!Array.isArray(proposal.files)) throw new Error("Agent response did not contain a files array.");

// If the model ignores the file-count limit, ask it to consolidate the same
// milestone. Never silently drop files, because that can leave a broken build.
for (let attempt = 1; proposal.files.length > 4 && attempt <= 2; attempt++) {
  console.log("Proposal contains " + proposal.files.length + " files; asking Z.AI to consolidate (attempt " + attempt + "/2).");
  const compactTask = "Your previous proposal exceeded the hard limit of four files. Consolidate the SAME coherent milestone into at most four complete replacement files. Keep all essential UI, logic and styling. Do not edit tests, workflows, scripts, dependencies, or files outside this allowlist: " + editable.join(", ") + ". Return JSON with a summary and a files array containing 0-4 objects with path and complete content.\nPREVIOUS PROPOSAL:\n" + JSON.stringify(proposal) + "\nORIGINAL PROJECT FILES:\n" + JSON.stringify(original);
  proposal = await ask([{ role: "system", content: system }, { role: "user", content: compactTask }]);
  if (!Array.isArray(proposal.files)) throw new Error("Consolidation response did not contain a files array.");
}
if (proposal.files.length > 4) throw new Error("Z.AI still returned more than four files after two consolidation attempts; no project files were changed.");
const changed = [];
for (const item of proposal.files) {
  if (!item || !editable.includes(item.path) || typeof item.content !== "string" || item.content.length > 100000) throw new Error("Agent proposed an invalid path or file payload.");
  if (original[item.path] !== item.content) { await writeFile(item.path, item.content, "utf8"); changed.push(item.path); }
}
if (!changed.length) { console.log("Z.AI report: " + String(proposal.summary || "No changes").slice(0, 1000)); process.exit(0); }

let failures = validateLocal();
for (let attempt = 1; failures.length && attempt <= 2; attempt++) {
  console.log("Validation failed; asking Z.AI to repair (attempt " + attempt + "/2).\n" + failures.join("\n"));
  const current = {};
  for (const file of changed) current[file] = await readFile(file, "utf8");
  const repairTask = "Your implementation failed immutable acceptance checks. Fix the implementation; do not weaken tests or remove functionality. Edit only: " + changed.join(", ") + ". Return JSON exactly {\"summary\":\"repair summary\",\"files\":[{\"path\":\"allowed filename\",\"content\":\"complete replacement\"}]}.\nCURRENT FILES:\n" + JSON.stringify(current) + "\nVALIDATION FAILURES:\n" + failures.join("\n");
  const repair = await ask([{ role: "system", content: system }, { role: "user", content: repairTask }]);
  if (!Array.isArray(repair.files)) throw new Error("Repair response did not contain files.");
  for (const item of repair.files) {
    if (!item || !changed.includes(item.path) || typeof item.content !== "string" || item.content.length > 100000) throw new Error("Repair tried to modify an unapproved file.");
    await writeFile(item.path, item.content, "utf8");
  }
  failures = validateLocal();
}
if (failures.length) throw new Error("Z.AI could not pass validation after two repair attempts:\n" + failures.join("\n"));
console.log("Z.AI milestone: " + String(proposal.summary || "Implementation completed").slice(0, 1000));
console.log("Changed files: " + changed.join(", "));
console.log("Validation passed: JavaScript syntax, full browser acceptance tests, and git diff check.");
