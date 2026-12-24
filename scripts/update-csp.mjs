#!/usr/bin/env node
// Keeps the Content-Security-Policy in public/_headers in step with the pages.
//
// The policy names every inline <script> by its SHA-256, so a changed script
// doesn't run until its new hash is in the policy. After changing a script in
// public/, run:
//
//   node scripts/update-csp.mjs
//
// CI (worker/test/site.test.js) fails while the two don't match.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const scriptHashes = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(([, code]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`);

// The _headers text with script-src set to the scripts of these pages.
export function withScriptHashes(headers, pages) {
  const sources = [...new Set(pages.flatMap(scriptHashes))].join(" ");
  return headers.replace(/(Content-Security-Policy:.*?\bscript-src )[^;\n]*/, (_, before) => before + sources);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const site = new URL("../public/", import.meta.url);
  const pages = readdirSync(fileURLToPath(site), { recursive: true })
    .filter((f) => f.endsWith(".html")).sort()
    .map((f) => readFileSync(new URL(f, site), "utf8"));
  const file = new URL("_headers", site);
  const before = readFileSync(file, "utf8");
  const after = withScriptHashes(before, pages);
  if (after !== before) writeFileSync(file, after);
  console.log(after === before ? "public/_headers is up to date" : "public/_headers updated");
}
