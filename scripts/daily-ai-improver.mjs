import { readFile, writeFile } from "node:fs/promises";

const apiKey = process.env.ZAI_API_KEY;
if (!apiKey) {
  console.log("AI improvement skipped: add the ZAI_API_KEY repository secret to enable it.");
  process.exit(0);
}

// Standard Z.AI API default. For a GLM Coding Plan key, set
// ZAI_API_BASE_URL to https://api.z.ai/api/coding/paas/v4 instead.
const baseUrl = (process.env.ZAI_API_BASE_URL || "https://api.z.ai/api/paas/v4").replace(/\/$/, "");
const model = process.env.ZAI_MODEL || (baseUrl.includes("/coding/") ? "glm-5.4" : "glm-5.2");

const allowedFiles = ["index.html", "styles.css", "app.js", "README.md"];
const currentFiles = {};
for (const path of allowedFiles) {
  try {
    currentFiles[path] = await readFile(path, "utf8");
  } catch {
    // Optional files may not exist yet.
  }
}

const prompt = `
You are a careful maintainer improving the Cafe Finder portfolio project.
Make exactly ONE small, useful, user-facing improvement that fits the existing vanilla HTML/CSS/JS app.
Do not add paid services, API keys, trackers, analytics, dependencies, frameworks, build tools, or external scripts.
Do not change workflows, scripts, package files, licensing, or security/privacy behavior.
Do not invent cafe ratings, reviews, opening status, or data.
Keep the app accessible, responsive, and compatible with the existing architecture.
Avoid cosmetic-only churn and do not repeat an existing feature.
Return JSON only in this exact shape:
{"summary":"short explanation","files":[{"path":"one of: index.html, styles.css, app.js, README.md","content":"complete replacement file content"}]}
Return at most 3 changed files. If no safe, worthwhile improvement exists, return {"summary":"No safe improvement identified","files":[]}.
Current project files:
${JSON.stringify(currentFiles)}
`;

const response = await fetch(`${baseUrl}/chat/completions`, {
  method: "POST",
  headers: {
    "Authorization": `Bearer ${apiKey}`,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    model,
    messages: [
      { role: "system", content: "You are a careful software maintainer. Follow the user's constraints exactly and return valid JSON only." },
      { role: "user", content: prompt }
    ],
    response_format: { type: "json_object" },
    max_tokens: 6500,
    temperature: 0.2
  })
});

if (!response.ok) {
  const detail = await response.text();
  throw new Error(`Z.AI API request failed (${response.status}): ${detail.slice(0, 500)}. Check the key type, API base URL, model access, and account quota.`);
}
const payload = await response.json();
const output = payload.choices?.[0]?.message?.content;
if (typeof output !== "string" || !output.trim()) {
  throw new Error("Z.AI response did not contain choices[0].message.content.");
}

let proposal;
try {
  proposal = JSON.parse(output);
} catch {
  throw new Error("Z.AI response was not valid JSON.");
}
if (!Array.isArray(proposal.files) || proposal.files.length > 3) {
  throw new Error("AI proposal must contain no more than three files.");
}

const changed = [];
for (const item of proposal.files) {
  if (!item || !allowedFiles.includes(item.path) || typeof item.content !== "string") {
    throw new Error("AI proposed a file outside the permitted allowlist.");
  }
  if (item.content.length > 60000) {
    throw new Error(`Proposed file is too large: ${item.path}`);
  }
  const before = currentFiles[item.path] ?? "";
  if (before !== item.content) {
    await writeFile(item.path, item.content, "utf8");
    changed.push(item.path);
  }
}

if (changed.length === 0) {
  console.log(proposal.summary || "No useful changes proposed; nothing to commit.");
} else {
  console.log(`Proposed improvement: ${String(proposal.summary || "Small project improvement").slice(0, 240)}`);
  console.log(`Changed files: ${changed.join(", ")}`);
}
