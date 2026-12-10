import { readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { Agent, setGlobalDispatcher } from "undici";
import { jsonrepair } from "jsonrepair";

// GitHub runners otherwise use a short default response-header timeout.
setGlobalDispatcher(new Agent({ connectTimeout: 30000, headersTimeout: 720000, bodyTimeout: 720000 }));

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
async function ask(messages, maxTokens = 64000) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(baseUrl + "/chat/completions", {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages, response_format: { type: "json_object" }, max_tokens: maxTokens, temperature: 0.1, reasoning_effort: "high" }),
        signal: AbortSignal.timeout(720000)
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 1000);
        const error = new Error("Z.AI request failed (" + response.status + "): " + detail);
        if (![408, 429, 500, 502, 503, 504].includes(response.status) || attempt === 2) throw error;
        lastError = error;
      } else {
        const data = await response.json();
        const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        if (typeof content !== "string" || !content.trim()) { const choice = data.choices && data.choices[0]; const message = choice && choice.message; throw new Error("Z.AI returned empty visible content. finish_reason=" + (choice && choice.finish_reason) + ", usage=" + JSON.stringify(data.usage) + ", reasoning_chars=" + ((message && message.reasoning_content) || "").length); }
        try {
          return JSON.parse(content);
        } catch (firstError) {
          try {
            const repaired = jsonrepair(content);
            const parsed = JSON.parse(repaired);
            console.log("Z.AI response needed JSON syntax repair; finish_reason=" + (data.choices[0].finish_reason || "unknown") + ", response_chars=" + content.length + ", usage=" + JSON.stringify(data.usage || {}));
            return parsed;
          } catch (repairError) {
            throw new Error("Z.AI response was not recoverable JSON. finish_reason=" + (data.choices[0].finish_reason || "unknown") + ", response_chars=" + content.length + ", usage=" + JSON.stringify(data.usage || {}) + ", response_tail=" + content.slice(-1200));
          }
        }
      }
    } catch (error) {
      lastError = error;
      const retryable = error.name === "TimeoutError" || error.name === "AbortError" || error.cause?.code?.startsWith("UND_ERR_") || /fetch failed|network|socket/i.test(error.message);
      if (!retryable || attempt === 2) throw error;
    }
    console.log("Z.AI connection was transiently unavailable; retrying once after 15 seconds (attempt 2/2).");
    await new Promise(resolve => setTimeout(resolve, 15000));
  }
  throw lastError;
}

const system = "You are operating at maximum engineering effort as the principal engineer for Roam, a public café-discovery product. Think deeply before coding. Inspect every supplied file and reason from the actual implementation and failure modes. Do not settle for superficial retries, cosmetic changes, speculative claims, or merely passing mocked tests. Deliver a production-minded fix to the actual user-visible discovery failure. Audit browser CORS, request method/content type, Overpass query validity and response shape, Nominatim behavior, endpoint availability, timeout/abort logic, coordinate parsing, map/list rendering, and Kathmandu coverage. Prefer the smallest robust architecture that works on static GitHub Pages without secrets or paid services. Add resilient fallback behavior only when technically valid and policy-compliant. Never fabricate businesses, ratings, reviews, hours, photos, location or API responses. Respect OSM attribution and public-service usage policies. Do not add paid services, expose secrets, analytics or trackers, weaken privacy/security, or change tests, workflows, scripts, dependencies, or files outside the allowlist. Existing browser tests are immutable acceptance criteria. Return complete replacement content only for files genuinely needing changes. Keep the product runnable as a static GitHub Pages site.";
const task = "CRITICAL P0 — USERS STILL SEE ZERO CAFÉS. The previous attempt did not solve live data and did not prove service connectivity. Do not repeat tag-only or cosmetic edits. Inspect the complete app and tests. Find a defensible root cause across browser CORS/preflight, Overpass POST versus URL-encoded GET, query syntax/output format, Nominatim request and ranking, node/way/relation coordinate parsing, timeout/abort handling, and result rendering. Evaluate a materially different reliable approach that works on static GitHub Pages and complies with OSM public-service policies. Do not guess or claim live proof from mocked tests. The app must display real results or a specific actionable error, never a fake empty success. No paid APIs, secret-dependent proxy, trackers, fabricated venues, or cosmetic extras. Editable files only: " + editable.join(", ") + ". Do not edit tests/browser-smoke.mjs. Return JSON with summary and files array, at most four complete file replacements. If no defensible fix, return zero files and explain why. PROJECT FILES: " + JSON.stringify(original);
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
