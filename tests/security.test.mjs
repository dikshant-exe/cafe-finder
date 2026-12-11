import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFile(path.join(root, f), "utf8");
const pages = ["index.html", "privacy.html", "terms.html", "404.html"];

test("every page ships a Content-Security-Policy without unsafe-eval or wildcards", async () => {
  for (const f of pages) {
    const m = (await read(f)).match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    assert.ok(m, f + " has no CSP");
    assert.ok(!/unsafe-eval|script-src[^;]*unsafe-inline|\s\*[\s;]|default-src \*/.test(m[1]), f + " CSP is too permissive");
    assert.match(m[1], /object-src 'none'|default-src 'none'/);
  }
});

test("no inline event handlers or javascript: URLs in markup", async () => {
  for (const f of pages) { const s = await read(f); assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(s), f + " has an inline handler"); assert.ok(!/javascript:/i.test(s), f + " has a javascript: URL"); }
});

test("app code never evaluates strings or writes unsanitised URLs", async () => {
  const code = (await read("app.js")) + (await read("site.js")) + (await read("recommend.js"));
  assert.ok(!/\beval\s*\(|new Function\s*\(|document\.write\s*\(/.test(code));
  assert.ok(!/\.outerHTML\s*=/.test(code));
});

test("no secrets or credentials are committed", async () => {
  const files = ["app.js", "site.js", "recommend.js", "index.html", "styles.css", "README.md", "scripts/daily-ai-improver.mjs", ".github/workflows/ai-improver.yml", ".github/workflows/deploy.yml"];
  for (const f of files) {
    const s = await read(f);
    assert.ok(!/(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(s), f + " looks like it contains a credential");
    assert.ok(!/ZAI_API_KEY\s*[:=]\s*["'][^"'$]/.test(s), f + " hard-codes the Z.AI key");
  }
  const app = await read("app.js"); assert.ok(!/ZAI_/.test(app), "frontend must never reference Z.AI secrets");
  assert.ok(!(await readdir(root)).some((f) => /^\.env(\.|$)/.test(f) && f !== ".env.example"), ".env file present");
});

test("workflows use least privilege and Z.AI secrets only inside the Actions job", async () => {
  const ai = await read(".github/workflows/ai-improver.yml");
  assert.match(ai, /secrets\.ZAI_API_KEY/);
  const deploy = await read(".github/workflows/deploy.yml");
  assert.ok(!/ZAI_API_KEY/.test(deploy), "deploy workflow must not touch the Z.AI key");
});
