// Cloudflare Worker — scheduled PRL price updater.
//
// Runs on Cron Triggers (see worker/wrangler.toml: price every 5 min, difficulty
// hourly), fetches the PRL price/difficulty, and writes them to the SAME stores
// the PearlRate Pages Functions read from:
//   - KV  PRICE_KV  key "prl_state" -> {price, diff} (served by /api/price,
//         /api/difficulty). One combined key, written only on change (+ a
//         heartbeat), to stay well under the free KV write quota.
//   - D1  PRICE_DB  table prl_price -> full history (served by /api/history)
//   - D1  PRICE_DB  table prl_difficulty -> one row per hourly difficulty tick
//         (served by /api/difficulty-history; created on first write)
//
// After each update it evaluates the owner's Telegram alert rules (see
// lib/alerts.js and AUTOMATION.md). Alerts are off unless the
// TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID secrets are set.
//
// This replaces the Mac-mini updater: no machine to keep awake, no shared
// token (the writes happen inside Cloudflare via bindings, not over HTTP).
//
// PRICE SOURCE — IMPORTANT:
//   CoinGecko's public API returns HTTP 403 to Cloudflare Workers egress IPs
//   (it blocks datacenter IPs without an API key). So we prefer sources that
//   *do* accept Worker traffic and fall back in order:
//     1. DexScreener      (no key, by token address — primary)
//     2. GeckoTerminal    (no key, by token address)
//     3. CoinGecko        (only works if COINGECKO_API_KEY is set)
//   All three price the same asset (WPRL on Ethereum/Uniswap, ~the SafeTrade
//   PRL price within a few %). The first source that returns a sane price wins.
//   When all of them fail, a scheduled tick tries again (PRICE_RETRY_EVERY_MS).
//
// Optional vars (set with `wrangler secret put NAME` or in the dashboard):
//   PRL_TOKEN_ADDRESS   ERC-20 address (default WPRL on Ethereum)
//   PRL_DEX_CHAIN       DexScreener chainId filter (default "ethereum")
//   PRL_GT_NETWORK      GeckoTerminal network slug (default "eth")
//   PRL_COINGECKO_ID    CoinGecko coin id (default "wrapped-pearl")
//   COINGECKO_API_KEY   demo key, sent as x-cg-demo-api-key

import { appendDifficulty } from "./lib/difficulty-history.js";
import { alertsEnabled, marketFrom, runAlerts, testAlerts } from "./lib/alerts.js";

// KV is one combined key (prl_state = {price, diff}) so each scheduled run
// touches a single key, and we only PUT when the value actually changed — the
// daily KV write quota was the bottleneck. The legacy single keys are still
// read as a fallback by the Pages Functions during the first deploy.
const STATE_KEY = "prl_state";
const KV_KEY = "prl_price"; // legacy, read-only fallback
const DIFF_KV_KEY = "prl_diff"; // legacy, read-only fallback

// Cron schedules (UTC). Price polls often; difficulty moves slowly so it gets
// its own hourly trigger. Minute 8 never coincides with the */5 price ticks,
// so the two never read-modify-write the combined key in the same minute.
const PRICE_CRON = "*/5 * * * *";
const DIFF_CRON = "8 * * * *";

// The price sources limit requests per IP address, and Cloudflare sends every
// Worker's request to them from one shared address. So they refuse us (HTTP 429)
// when other people's Workers are busy: for about a minute at a time, measured
// Dec 2026. One try per tick stored only ~40% of the prices, so a scheduled
// price tick keeps trying at this interval.
const PRICE_RETRY_EVERY_MS = 20 * 1000;
// No try starts later than this after the tick's scheduled time, so a tick is
// over before the next one is due. The :05 tick also has to be over before the
// difficulty tick at minute 8, because both rewrite the combined KV key.
const PRICE_RETRY_WINDOW_MS = 270 * 1000;
const PRICE_RETRY_WINDOW_BEFORE_DIFF_MS = 155 * 1000;
const PRICE_SOURCE_TIMEOUT_MS = 8 * 1000;

// Write-on-change with a heartbeat: even when the value is unchanged, refresh
// it (and its `ts`) at least this often so the page's "updated N min ago" hint
// stays honest. Between heartbeats an unchanged value costs zero KV writes.
const PRICE_HEARTBEAT_MS = 30 * 60 * 1000; // 30 min
const DIFF_HEARTBEAT_MS = 6 * 60 * 60 * 1000; // 6 h
const DEFAULT_TOKEN = "0x07696dcab55e62cfef953666b29fe1970518cb00"; // WPRL / Ethereum
const DEFAULT_DEX_CHAIN = "ethereum";
const DEFAULT_GT_NETWORK = "eth";
const DEFAULT_COIN_ID = "wrapped-pearl";

// --- network-difficulty sources ---
// Most PRL explorers (prlscan, hashrate.no, kryptex) 403 datacenter IPs, but
// the mining pools' own JSON APIs accept Worker traffic. Shapes differ between
// pools, so we try a list and use the first that yields a sane network
// difficulty. Override the list with DIFFICULTY_URLS (comma-separated);
// DIFFICULTY_URL still works as a single override and is tried first. Any
// source must name the figure as the network's or chain's (see scoreCandidate).
const DEFAULT_DIFF_URLS = [
  "https://pearl.alphapool.tech/api/stats", // chain.difficulty
  "https://pearl.luckypool.io/api/stats",
  "https://pearl.luckypool.io/api/network/stats",
  "https://pearlpool.io/api/stats",
];
// Current network difficulty = the page's ×1.00 baseline (the point the table
// yields are stated at). Confirmed 18,098,085 on 17 Jun 2026. Override with the
// BASELINE_DIFFICULTY var to re-anchor to a newer snapshot.
const DEFAULT_BASELINE_DIFFICULTY = 18098085;

const JSON_HEADERS = { accept: "application/json" };
const sane = (p) => isFinite(p) && p > 0 && p <= 1e6;
const saneMult = (m) => isFinite(m) && m > 0 && m <= 100;

// 1. DexScreener — pick the most-liquid pair on the target chain.
async function fromDexScreener(env) {
  const addr = env.PRL_TOKEN_ADDRESS || DEFAULT_TOKEN;
  const chain = env.PRL_DEX_CHAIN || DEFAULT_DEX_CHAIN;
  const res = await fetch(
    "https://api.dexscreener.com/latest/dex/tokens/" + addr,
    { headers: JSON_HEADERS, cf: { cacheTtl: 0 } }
  );
  if (!res.ok) throw new Error("dexscreener http " + res.status);
  const data = await res.json();
  const pairs = (data.pairs || [])
    .filter((p) => !chain || p.chainId === chain)
    .sort(
      (a, b) =>
        Number((b.liquidity && b.liquidity.usd) || 0) -
        Number((a.liquidity && a.liquidity.usd) || 0)
    );
  const top = pairs[0];
  const price = Number(top && top.priceUsd);
  if (!sane(price)) throw new Error("dexscreener: no sane price");
  const sym = ((top.baseToken && top.baseToken.symbol) || "wprl").toLowerCase();
  return { price, source: "dexscreener:" + sym + "-" + chain };
}

// 2. GeckoTerminal — onchain price by token address.
async function fromGeckoTerminal(env) {
  const addr = (env.PRL_TOKEN_ADDRESS || DEFAULT_TOKEN).toLowerCase();
  const net = env.PRL_GT_NETWORK || DEFAULT_GT_NETWORK;
  const res = await fetch(
    "https://api.geckoterminal.com/api/v2/simple/networks/" +
      net +
      "/token_price/" +
      addr,
    { headers: JSON_HEADERS, cf: { cacheTtl: 0 } }
  );
  if (!res.ok) throw new Error("geckoterminal http " + res.status);
  const data = await res.json();
  const prices =
    (data && data.data && data.data.attributes && data.data.attributes.token_prices) ||
    {};
  const price = Number(prices[addr] != null ? prices[addr] : Object.values(prices)[0]);
  if (!sane(price)) throw new Error("geckoterminal: no sane price");
  return { price, source: "geckoterminal:" + net };
}

// 3. CoinGecko — only reachable from Workers with an API key.
async function fromCoinGecko(env) {
  const id = env.PRL_COINGECKO_ID || DEFAULT_COIN_ID;
  const headers = { ...JSON_HEADERS };
  if (env.COINGECKO_API_KEY) headers["x-cg-demo-api-key"] = env.COINGECKO_API_KEY;
  const res = await fetch(
    "https://api.coingecko.com/api/v3/simple/price?ids=" +
      encodeURIComponent(id) +
      "&vs_currencies=usd",
    { headers, cf: { cacheTtl: 0 } }
  );
  if (!res.ok) throw new Error("coingecko http " + res.status);
  const data = await res.json();
  const price = Number(data && data[id] && data[id].usd);
  if (!sane(price)) throw new Error("coingecko: no sane price");
  return { price, source: "coingecko:" + id };
}

// Read the combined KV state (never throws — a missing/corrupt key is {}).
async function readState(env) {
  try {
    const raw = await env.PRICE_KV.get(STATE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Rejects when `promise` has not settled after `ms`.
function withTimeout(promise, ms) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer after " + ms / 1000 + " s")), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

// Ask each source once, in order; the first sane price wins.
async function fetchPrice(env) {
  const sources = [fromDexScreener, fromGeckoTerminal];
  if (env.COINGECKO_API_KEY) sources.push(fromCoinGecko); // always 403 without a key
  const errors = [];
  for (const fn of sources) {
    try {
      const result = await withTimeout(fn(env), PRICE_SOURCE_TIMEOUT_MS);
      if (result && sane(result.price)) return result;
    } catch (e) {
      errors.push((fn.name || "source") + ": " + ((e && e.message) || e));
    }
  }
  throw new Error("all price sources failed -> " + errors.join(" | "));
}

// fetchPrice for a scheduled tick: on failure, wait and ask again while the
// tick's time window lasts.
async function fetchPriceWithRetries(env, scheduledTime) {
  const beforeDiff = new Date(scheduledTime).getUTCMinutes() === 5;
  const lastStart = scheduledTime + (beforeDiff ? PRICE_RETRY_WINDOW_BEFORE_DIFF_MS : PRICE_RETRY_WINDOW_MS);
  for (let i = 1; ; i++) {
    try {
      return await fetchPrice(env);
    } catch (e) {
      if (Date.now() + PRICE_RETRY_EVERY_MS > lastStart) {
        throw new Error(e.message + " (tries: " + i + ")");
      }
      console.warn("price try " + i + " failed:", e.message);
      await sleep(PRICE_RETRY_EVERY_MS);
    }
  }
}

// opts.scheduledTime: set by a cron tick, turns the retries on. The manual
// ?run=1 trigger asks once, so it shows right away what the sources answer.
async function updatePrice(env, opts) {
  const result = opts && opts.scheduledTime
    ? await fetchPriceWithRetries(env, opts.scheduledTime)
    : await fetchPrice(env);

  const record = { price: result.price, ts: Date.now(), source: result.source };

  // Latest price -> KV, but only when it changed (or the heartbeat is due), so
  // a flat price between polls costs no KV writes. Merge into the combined key
  // so we never clobber the difficulty half.
  const state = await readState(env);
  const prev = state.price;
  const changed = !prev || Number(prev.price) !== record.price;
  const stale = !prev || !prev.ts || record.ts - prev.ts >= PRICE_HEARTBEAT_MS;
  const wrote = (opts && opts.force) || changed || stale;
  if (wrote) {
    state.price = record;
    await env.PRICE_KV.put(STATE_KEY, JSON.stringify(state));
  }
  record.wrote = wrote;
  if (opts && opts.out) opts.out.state = { ...state, price: record }; // fresh market for the alerts

  // Full history -> D1 (for the chart). Don't fail the run if this hiccups.
  if (env.PRICE_DB) {
    try {
      await env.PRICE_DB
        .prepare("INSERT INTO prl_price (ts, price, source) VALUES (?, ?, ?)")
        .bind(record.ts, record.price, record.source)
        .run();
    } catch (e) {
      console.error("D1 history write failed:", e && e.message);
    }
  }

  return record;
}

// --- network difficulty multiplier (relative to the current baseline) ---
// Pool APIs vary in shape (AlphaPool: chain.difficulty; miningcore:
// pools[].networkStats.networkDifficulty; etc.), so rather than hard-code one
// path we recursively pull every "*diff*" number out of the JSON and pick the
// most network-difficulty-like one that produces a sane multiplier vs the
// baseline. A number that nothing marks as the network's is never used: a
// failed tick keeps the last good value, a wrong one corrupts every yield.

function diffCandidates(obj) {
  const out = [];
  const walk = (node, path) => {
    if (node == null) return;
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, path + "[" + i + "]"));
    if (typeof node === "object") {
      for (const k of Object.keys(node)) walk(node[k], path ? path + "." + k : k);
      return;
    }
    const num = Number(node);
    const key = (path.split(/[.\[]/).pop() || path).toLowerCase();
    if (isFinite(num) && num > 0 && /diff/.test(key)) out.push({ path, value: num });
  };
  walk(obj, "");
  return out;
}

// Higher score = more likely the *network* difficulty (not pool/share/var diff
// or a stratum port's starting difficulty). Only a score above 0 is usable.
function scoreCandidate(path) {
  const p = path.toLowerCase();
  let s = 0;
  if (/network/.test(p)) s += 3;
  if (/networkdifficulty/.test(p)) s += 2;
  if (/chain/.test(p)) s += 2;
  if (/(pool|share|worker|miner|vardiff|var_diff|target|min|port|stratum)/.test(p)) s -= 4;
  return s;
}

function diffSources(env) {
  if (env.DIFFICULTY_URLS) {
    return env.DIFFICULTY_URLS.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const list = DEFAULT_DIFF_URLS.slice();
  if (env.DIFFICULTY_URL) list.unshift(env.DIFFICULTY_URL);
  return list;
}

async function probeDiff(url) {
  const result = { url };
  try {
    const res = await fetch(url, { headers: JSON_HEADERS, cf: { cacheTtl: 0 } });
    result.status = res.status;
    if (!res.ok) { result.error = "http " + res.status; return result; }
    const data = await res.json();
    result.candidates = diffCandidates(data)
      .map((c) => ({ ...c, score: scoreCandidate(c.path) }))
      .sort((a, b) => b.score - a.score || b.value - a.value);
  } catch (e) {
    result.error = (e && e.message) || String(e);
  }
  return result;
}

async function pickDifficulty(env, baseline) {
  const errors = [];
  for (const url of diffSources(env)) {
    const r = await probeDiff(url);
    if (!r.candidates || !r.candidates.length) {
      errors.push(url + ": " + (r.error || "no diff field"));
      continue;
    }
    const best = r.candidates.find((c) => c.score > 0 && saneMult(Math.round((c.value / baseline) * 100) / 100));
    if (best) return { difficulty: best.value, source: new URL(url).hostname + ":" + best.path };
    errors.push(url + ": no usable network diff (" + r.candidates.slice(0, 3).map((c) => c.path + "=" + c.value).join(", ") + ")");
  }
  throw new Error("no difficulty source worked -> " + errors.join(" | "));
}

async function updateDifficulty(env, opts) {
  const baseline = Number(env.BASELINE_DIFFICULTY) > 0
    ? Number(env.BASELINE_DIFFICULTY)
    : DEFAULT_BASELINE_DIFFICULTY;
  const { difficulty, source } = await pickDifficulty(env, baseline);
  const mult = Math.round((difficulty / baseline) * 100) / 100;
  if (!saneMult(mult)) throw new Error("computed insane multiplier: " + mult);

  const record = { mult, difficulty, baseline, ts: Date.now(), source };

  // Write-on-change with a (long) heartbeat, merged into the combined key —
  // difficulty barely moves, so this is almost always a no-op write.
  const state = await readState(env);
  const prev = state.diff;
  const changed = !prev || Number(prev.difficulty) !== difficulty || Number(prev.mult) !== mult;
  const stale = !prev || !prev.ts || record.ts - prev.ts >= DIFF_HEARTBEAT_MS;
  const wrote = (opts && opts.force) || changed || stale;
  if (wrote) {
    state.diff = record;
    await env.PRICE_KV.put(STATE_KEY, JSON.stringify(state));
  }
  record.wrote = wrote;
  if (opts && opts.out) opts.out.state = { ...state, diff: record };

  // History -> D1: one row per tick regardless of the KV write-on-change (D1
  // has its own, far larger quota). The table is created on first use; a
  // missing binding or a failed insert never affects the KV update above.
  try {
    const h = await appendDifficulty(env.PRICE_DB, record);
    record.history = h.stored ? (h.created ? "table created, row stored" : "row stored") : h.reason;
  } catch (e) {
    record.history = "failed";
    console.error("D1 difficulty history write failed:", e && e.message);
  }
  return record;
}

// Diagnostics for /?diffdebug=1 — every source's HTTP status and the
// difficulty-like numbers found (with the resulting mult), so the correct
// endpoint/field can be confirmed without shell access to the pools.
async function debugDifficulty(env) {
  const baseline = Number(env.BASELINE_DIFFICULTY) > 0
    ? Number(env.BASELINE_DIFFICULTY)
    : DEFAULT_BASELINE_DIFFICULTY;
  const sources = [];
  for (const url of diffSources(env)) {
    const r = await probeDiff(url);
    if (r.candidates) {
      r.candidates = r.candidates.slice(0, 8).map((c) => ({
        ...c,
        mult: Math.round((c.value / baseline) * 100) / 100,
      }));
    }
    sources.push(r);
  }
  return { baseline, sources };
}

// Telegram alerts after an update. Never throws: an alert problem must not
// look like a failed price/difficulty update. Costs nothing when disabled.
async function checkAlerts(env, state) {
  if (!alertsEnabled(env) || !state) return;
  try {
    const r = await runAlerts(env, marketFrom(state));
    const notable = (r.results || []).filter((x) => x.notified || x.suppressed || x.error);
    if (notable.length || r.skipped) console.log("alerts:", JSON.stringify({ skipped: r.skipped, results: notable }));
  } catch (e) {
    console.error("alerts failed:", e && e.message);
  }
}

// Constant-time Bearer check against the PRICE_TOKEN secret.
function tokenOk(request, env) {
  const want = env.PRICE_TOKEN || "";
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!want || given.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= given.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

export default {
  // Cron Trigger entry point. Two schedules share this Worker: the frequent
  // price tick and the hourly difficulty tick (see PRICE_CRON / DIFF_CRON).
  // Each is followed by an alert check on the fresh market data.
  async scheduled(event, env, ctx) {
    const out = {};
    if (event.cron === DIFF_CRON) {
      // Difficulty is best-effort and independent — its failure can't affect price.
      ctx.waitUntil(
        updateDifficulty(env, { out })
          .then((r) => { console.log("updated PRL difficulty:", JSON.stringify(r)); return checkAlerts(env, out.state); })
          .catch((e) => console.error("difficulty update failed:", e && e.message))
      );
      return;
    }
    ctx.waitUntil(
      updatePrice(env, { out, scheduledTime: event.scheduledTime })
        .then((r) => { console.log("updated PRL price:", JSON.stringify(r)); return checkAlerts(env, out.state); })
        .catch((e) => console.error("price update failed:", e && e.message))
    );
  },

  // Manual trigger / health check:
  //   GET /        -> liveness text
  //   GET /?run=1  -> fetch + store now, return the record (handy for testing)
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.searchParams.get("run") === "1") {
      try {
        const record = await updatePrice(env, { force: true });
        return Response.json(record);
      } catch (e) {
        return Response.json({ error: String((e && e.message) || e) }, { status: 502 });
      }
    }
    if (url.searchParams.get("diff") === "1") {
      try {
        const record = await updateDifficulty(env, { force: true });
        return Response.json(record);
      } catch (e) {
        return Response.json({ error: String((e && e.message) || e) }, { status: 502 });
      }
    }
    if (url.searchParams.get("diffdebug") === "1") {
      return Response.json(await debugDifficulty(env));
    }
    // Alert test trigger (owner only): evaluates the rules against the stored
    // market without changing any alert state and sends one test message.
    //   curl -H "Authorization: Bearer $PRICE_TOKEN" ".../?alerts=test"   (&send=0: no message)
    if (url.searchParams.get("alerts") === "test") {
      const noStore = { "Cache-Control": "no-store" };
      if (!env.PRICE_TOKEN) {
        return Response.json({ error: "test trigger disabled: set the PRICE_TOKEN secret on this Worker" }, { status: 403, headers: noStore });
      }
      if (!tokenOk(request, env)) return Response.json({ error: "unauthorized" }, { status: 401, headers: noStore });
      const report = await testAlerts(env, marketFrom(await readState(env)), { send: url.searchParams.get("send") !== "0" });
      return Response.json(report, { headers: noStore });
    }
    return new Response("pearlrate price cron worker — ok\n", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};
