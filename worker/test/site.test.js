// What Cloudflare Pages publishes, and the security headers it is sent with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repo = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, repo), "utf8");
const SITE = "public/";
const filesIn = (dir) => readdirSync(fileURLToPath(new URL(dir, repo)), { recursive: true, withFileTypes: true })
  .filter((f) => !f.isDirectory())
  .map((f) => `${f.parentPath}/${f.name}`.slice(fileURLToPath(new URL(dir, repo)).length).replace(/^\//, ""))
  .sort();

test("only the site itself is published: no Worker code, tests or notes", () => {
  const dir = /^pages_build_output_dir\s*=\s*"([^"]+)"/m.exec(read("wrangler.toml"))[1];
  assert.equal(dir.replace(/^\.\//, "").replace(/\/?$/, "/"), SITE);
  assert.deepEqual(filesIn(SITE), ["_headers", "index.html", "presentation-app/index.html"]);
  assert.ok(existsSync(new URL("functions/api/price.js", repo)), "Pages Functions stay at the repo root");
});

// The policy every page gets, as {directive: [sources]}.
function policy() {
  const rules = read(SITE + "_headers").split(/\n(?=\S)/);
  const everyPage = rules.find((r) => r.startsWith("/*\n"));
  const lines = rules.join("\n").match(/^\s+Content-Security-Policy:.*$/gm) || [];
  assert.equal(lines.length, 1, "one policy: Pages joins a second one with a comma, and both would apply");
  const line = /^\s+Content-Security-Policy: (.*)$/m.exec(everyPage);
  assert.ok(line, "the policy covers every page");
  assert.ok(line[0].length <= 2000, "Pages ignores longer lines");
  return Object.fromEntries(line[1].split(";").map((d) => d.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
}

test("the policy lets only the pages' own scripts run, and only fonts load from elsewhere", () => {
  const p = policy();
  assert.deepEqual(p["default-src"], ["'none'"]);
  assert.ok(p["script-src"].length && p["script-src"].every((s) => /^'sha256-[A-Za-z0-9+/]{43}='$/.test(s)), p["script-src"].join(" "));
  assert.deepEqual(p["connect-src"], ["'self'"]);
  assert.deepEqual(p["frame-ancestors"], ["'self'"]);
  assert.deepEqual(p["base-uri"], ["'none'"]);
  const outside = Object.values(p).flat().filter((s) => /^(https?:|\*|\/\/)/.test(s));
  assert.deepEqual(outside.sort(), ["https://fonts.googleapis.com", "https://fonts.gstatic.com"]);
});

test("the policy fits the scripts in the pages: after a change run `node scripts/update-csp.mjs`", async () => {
  const { withScriptHashes } = await import(new URL("scripts/update-csp.mjs", repo));
  const pages = filesIn(SITE).filter((f) => f.endsWith(".html")).map((f) => read(SITE + f));
  const headers = read(SITE + "_headers");
  assert.equal(withScriptHashes(headers, pages), headers, "public/_headers is out of date: run `node scripts/update-csp.mjs`");
  // Not only equal to itself: a changed script gives another policy.
  assert.notEqual(withScriptHashes(headers, pages.map((p) => p.replace("<script>", "<script>;"))), headers);
  // The policy can't allow these, so they would silently not run.
  for (const html of pages) {
    assert.doesNotMatch(html, /<script\s[^>]*>/i, "scripts are inline, without attributes");
    assert.doesNotMatch(html, /<[a-z][^<>]*\son[a-z]+\s*=/i, "no on…= attributes");
  }
});
