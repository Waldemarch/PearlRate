// Unit tests: the cron Worker end to end through its public entry points
// (scheduled + fetch), with fake KV/D1 and a stubbed fetch for the sources.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../price-cron.js";
import { fakeD1, fakeKV, fakeCtx, stubFetch } from "./fakes.js";

const DIFF_CRON = "8 * * * *";
const PRICE_CRON = "*/5 * * * *";
let net, difficulty, price;

// AlphaPool's real /api/stats shape (Dec 2026), cut down to the difficulty-like fields.
const alphaStats = (d) => ({
  chain: { chain: "mainnet", difficulty: d, height: 160566 },
  coins: [{ symbol: "PRL", difficulty: d, network_hash: "84.17 EH/s" }],
  stratum: { standardPort: 5566, highDiffPort: 5566 },
});

beforeEach(() => {
  difficulty = 21_355_740;
  price = 0.92;
  net = stubFetch([
    ["https://pearl.alphapool.tech/api/stats", () => alphaStats(difficulty)],
    ["https://api.dexscreener.com/", () => ({ pairs: [{ chainId: "ethereum", priceUsd: String(price), liquidity: { usd: 1e6 }, baseToken: { symbol: "WPRL" } }] })],
  ]);
});
afterEach(() => net.restore());

async function tick(env, cron) {
  const ctx = fakeCtx();
  await worker.scheduled({ cron }, env, ctx);
  await ctx.done();
}

// The owner's manual addresses, called the way AUTOMATION.md shows.
const TOKEN = "s3cret-token-value";
const manual = (qs, env, token = TOKEN) => worker.fetch(
  new Request("https://cron.example/?" + qs, token ? { headers: { Authorization: "Bearer " + token } } : {}),
  { PRICE_TOKEN: TOKEN, ...env });

for (const qs of ["run=1", "diff=1", "diffdebug=1", "alerts=test"]) {
  test(`/?${qs} answers only with PRICE_TOKEN, and does nothing without it`, async () => {
    const env = { PRICE_KV: fakeKV(), PRICE_DB: priceDb() };
    const refused = async (res, status, why) => {
      assert.equal(res.status, status, why);
      assert.equal(res.headers.get("Cache-Control"), "no-store");
      assert.deepEqual(Object.keys(await res.json()), ["error"]);
    };
    await refused(await manual(qs, { ...env, PRICE_TOKEN: undefined }), 403, "closed until the Worker has a PRICE_TOKEN");
    await refused(await manual(qs, { ...env, PRICE_TOKEN: "" }, null), 403, "an empty secret opens nothing");
    await refused(await manual(qs, env, null), 401, "no token");
    await refused(await manual(qs, env, "s3cret-token-valuX"), 401, "wrong token");
    await refused(await manual(qs + "&token=" + TOKEN, env, null), 401, "a token in the URL would end up in logs");

    assert.equal(net.calls.length, 0, "no price or difficulty source was asked");
    assert.equal(env.PRICE_KV.reads + env.PRICE_KV.puts, 0);
    assert.equal(env.PRICE_DB.rows("prl_price").length, 0);
    assert.equal((await manual(qs, env)).status, 200, "the owner still gets in");
  });
}

test("the scheduled updates and the liveness text need no token", async () => {
  const env = { PRICE_KV: fakeKV(), PRICE_DB: priceDb() };
  await tick(env, PRICE_CRON);
  await tick(env, DIFF_CRON);
  assert.equal(env.PRICE_KV.json("prl_state").price.price, 0.92);
  assert.equal(env.PRICE_KV.json("prl_state").diff.mult, 1.18);
  const res = await worker.fetch(new Request("https://cron.example/"), env);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /ok/);
});

test("hourly tick appends a D1 history row every time, KV only on change", async () => {
  const env = { PRICE_KV: fakeKV(), PRICE_DB: fakeD1() };
  await tick(env, DIFF_CRON);
  assert.equal(env.PRICE_KV.puts, 1);
  assert.equal(env.PRICE_KV.json("prl_state").diff.mult, 1.18);
  let rows = env.PRICE_DB.rows("prl_difficulty");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].difficulty, 21_355_740);
  assert.equal(rows[0].source, "pearl.alphapool.tech:chain.difficulty");

  await tick(env, DIFF_CRON);                 // unchanged value: no KV write, still a history row
  assert.equal(env.PRICE_KV.puts, 1);
  rows = env.PRICE_DB.rows("prl_difficulty");
  assert.equal(rows.length, 2);

  difficulty = 22_000_000;                    // changed: KV write + row
  await tick(env, DIFF_CRON);
  assert.equal(env.PRICE_KV.puts, 2);
  assert.equal(env.PRICE_DB.rows("prl_difficulty").length, 3);
});

test("price ticks never touch the difficulty history", async () => {
  const db = fakeD1();
  db.sqlite.exec("CREATE TABLE prl_price (id INTEGER PRIMARY KEY, ts INTEGER, price REAL, source TEXT)");
  const env = { PRICE_KV: fakeKV(), PRICE_DB: db };
  await tick(env, PRICE_CRON);
  assert.equal(env.PRICE_KV.json("prl_state").price.price, 0.92);
  assert.equal(db.rows("prl_price").length, 1);
  assert.ok(!db.statements.some((s) => s.includes("prl_difficulty")));
});

test("?diff=1 reports the history write; a missing D1 binding is tolerated", async () => {
  const env = { PRICE_KV: fakeKV(), PRICE_DB: fakeD1() };
  let res = await manual("diff=1", env);
  let body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.history, "table created, row stored");
  res = await manual("diff=1", env);
  assert.equal((await res.json()).history, "row stored");

  const noDb = { PRICE_KV: fakeKV() };
  res = await manual("diff=1", noDb);
  body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.mult, 1.18);
  assert.equal(body.history, "no PRICE_DB binding");
  assert.equal(noDb.PRICE_KV.json("prl_state").diff.mult, 1.18, "KV still updated");
});

test("a failing D1 insert never breaks the difficulty update", async () => {
  const env = { PRICE_KV: fakeKV(), PRICE_DB: fakeD1({ failWith: "D1_ERROR: overloaded" }) };
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    const res = await manual("diff=1", env);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.history, "failed");
    assert.equal(env.PRICE_KV.json("prl_state").diff.difficulty, 21_355_740);
    assert.ok(errors.some((e) => /history write failed/.test(e)));
  } finally {
    console.error = orig;
  }
});

// ---- which number counts as the network difficulty ----
// LuckyPool lists its stratum ports with their share difficulty. ports[2] is the
// 8,000,000 that production stored as the network difficulty until Dec 2026.
const PORTS = [{ port: 3360, difficulty: 500_000 }, { port: 3361, difficulty: 2_000_000 }, { port: 3362, difficulty: 8_000_000 }];

function useSources(routes) {
  net.restore();
  net = stubFetch(routes);
}

test("the network difficulty comes from AlphaPool's /api/stats", async () => {
  useSources([["https://pearl.alphapool.tech/api/stats", () => alphaStats(67_654_651.27)]]);
  const env = { PRICE_KV: fakeKV(), PRICE_DB: fakeD1() };
  await tick(env, DIFF_CRON);
  const { diff } = env.PRICE_KV.json("prl_state");
  assert.equal(diff.difficulty, 67_654_651.27);
  assert.equal(diff.mult, 3.74);
  assert.equal(diff.source, "pearl.alphapool.tech:chain.difficulty");
});

test("a pool's port difficulty is never stored, even when nothing else is available", async () => {
  useSources([["https://pearl.luckypool.io/api/stats", () => ({ config: { ports: PORTS } })]]);
  const env = { PRICE_KV: fakeKV(), PRICE_DB: fakeD1() };
  const res = await manual("diff=1", env);
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /config\.ports\[2\]\.difficulty=8000000/, "the error names what was rejected");
  assert.equal(env.PRICE_KV.puts, 0);
  assert.ok(!env.PRICE_DB.statements.some((s) => s.startsWith("INSERT")));
});

test("the chain difficulty wins over a larger port difficulty in the same response", async () => {
  const ports = [...PORTS, { port: 3363, difficulty: 90_000_000 }];
  useSources([["https://pearl.luckypool.io/api/stats", () => ({ config: { ports }, chain: { difficulty: 67_654_651.27 } })]]);
  const env = { PRICE_KV: fakeKV(), PRICE_DB: fakeD1() };
  await tick(env, DIFF_CRON);
  assert.equal(env.PRICE_KV.json("prl_state").diff.source, "pearl.luckypool.io:chain.difficulty");
});

test("a miningcore pool set as DIFFICULTY_URL still works", async () => {
  useSources([["https://pool.example/api/pools", () => ({
    pools: [{ id: "prl", ports: { 3360: { difficulty: 30_000_000 } }, networkStats: { networkDifficulty: 67_654_651.27 } }],
  })]]);
  const env = { PRICE_KV: fakeKV(), PRICE_DB: fakeD1(), DIFFICULTY_URL: "https://pool.example/api/pools" };
  await tick(env, DIFF_CRON);
  assert.equal(env.PRICE_KV.json("prl_state").diff.source, "pool.example:pools[0].networkStats.networkDifficulty");
});

// ---- a price tick whose sources refuse the Worker ----
// Cloudflare sends every Worker's request to these APIs from one shared address,
// so a source can answer 429 because of other people's Workers.
const SLOT_10 = Date.UTC(2026, 11, 23, 6, 10);
const SLOT_05 = Date.UTC(2026, 11, 23, 6, 5);
const SEC = 1000;
const busy = () => new Response("slow down", { status: 429 });
const dexPrice = (p) => ({ pairs: [{ chainId: "ethereum", priceUsd: String(p), liquidity: { usd: 1e6 }, baseToken: { symbol: "WPEARL" } }] });

function priceDb() {
  const db = fakeD1();
  db.sqlite.exec("CREATE TABLE prl_price (id INTEGER PRIMARY KEY, ts INTEGER, price REAL, source TEXT)");
  return db;
}

// Runs one price tick on a fake clock. Cloudflare starts a tick up to a minute
// after its scheduled time, hence startDelay.
async function priceTick(t, env, scheduledTime, startDelay = 44 * SEC) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: scheduledTime + startDelay });
  const logs = [];
  for (const level of ["log", "warn", "error"]) t.mock.method(console, level, (...a) => logs.push(level + ": " + a.join(" ")));
  const ctx = fakeCtx();
  await worker.scheduled({ cron: PRICE_CRON, scheduledTime }, env, ctx);
  let finished = false;
  ctx.done().then(() => { finished = true; });
  for (let s = 0; s < 900 && !finished; s++) {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    if (!finished) t.mock.timers.tick(SEC);
  }
  assert.ok(finished, "the tick ends within 15 minutes");
  return logs;
}

test("a price tick tries again when every source refuses it", async (t) => {
  let asked = 0;
  useSources([["https://api.dexscreener.com/", () => (++asked < 3 ? busy() : dexPrice(1.47))]]);
  const env = { PRICE_KV: fakeKV(), PRICE_DB: priceDb() };
  await priceTick(t, env, SLOT_10);
  const rows = env.PRICE_DB.rows("prl_price");
  assert.equal(rows.length, 1, "one row for the slot");
  assert.equal(rows[0].price, 1.47);
  assert.equal(env.PRICE_KV.json("prl_state").price.price, 1.47);
});

test("a price tick gives up before the next one is due and logs why", async (t) => {
  const askedAt = [];
  useSources([["https://api.dexscreener.com/", () => { askedAt.push(Date.now()); return busy(); }]]);
  const env = { PRICE_KV: fakeKV(), PRICE_DB: priceDb() };
  const logs = await priceTick(t, env, SLOT_10, 100 * SEC); // a late start leaves less time
  assert.ok(askedAt.length > 1, "it did try again");
  assert.ok(askedAt.at(-1) < SLOT_10 + 300 * SEC, "last try is inside the slot");
  assert.equal(env.PRICE_DB.rows("prl_price").length, 0);
  assert.equal(env.PRICE_KV.puts, 0);
  const errors = logs.filter((l) => l.startsWith("error:"));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /price update failed:.*dexscreener http 429.*geckoterminal http 404/);
});

test("retries of the :05 tick stay clear of the difficulty tick at minute 8", async (t) => {
  const askedAt = [];
  useSources([["https://api.dexscreener.com/", () => { askedAt.push(Date.now()); return busy(); }]]);
  await priceTick(t, { PRICE_KV: fakeKV(), PRICE_DB: priceDb() }, SLOT_05);
  assert.ok(askedAt.length > 1, "it did try again");
  assert.ok(askedAt.at(-1) < SLOT_05 + 180 * SEC, "nothing is asked, so nothing is written, from 06:08 on");
});

for (const [name, slot] of [[":10", SLOT_10], [":05", SLOT_05]]) {
  test(`a refusal of about a minute costs the ${name} tick no reading, even when it starts with the tick`, async (t) => {
    const openAgain = slot + (44 + 65) * SEC;
    // Open for 25 s only, then refused again: the tries must be dense enough to hit it.
    useSources([["https://api.dexscreener.com/", () => (Date.now() >= openAgain && Date.now() < openAgain + 25 * SEC ? dexPrice(1.47) : busy())]]);
    const env = { PRICE_KV: fakeKV(), PRICE_DB: priceDb() };
    await priceTick(t, env, slot);
    assert.equal(env.PRICE_DB.rows("prl_price").length, 1);
  });
}

// The Worker routes a tick by its exact cron string: a schedule it does not
// know counts as a price tick, and the difficulty would silently stop updating.
test("wrangler.toml deploys exactly the schedules the Worker routes", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const crons = JSON.parse(toml.match(/^crons = (\[.*\])$/m)[1]);
  assert.deepEqual(crons, [PRICE_CRON, DIFF_CRON]);
});

// Every deployed version keeps its own address (<version id>-<worker>.workers.dev)
// and the ids are printed in the public deploy log. Those from before Dec 2026
// answer /?run=1 to anyone, so the addresses have to be off.
test("the deploy turns off the addresses of old Worker versions", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(toml.split(/^\[/m)[0], /^preview_urls = false$/m, "a top-level key, before the first [table]");
  // Wrangler ignores the key before 3.91.
  const yml = readFileSync(new URL("../../.github/workflows/deploy-worker.yml", import.meta.url), "utf8");
  const [, major, minor] = yml.match(/^\s+wranglerVersion: "(\d+)\.(\d+)\.\d+"$/m) || [];
  assert.ok(Number(major) > 3 || (Number(major) === 3 && Number(minor) >= 91), "wranglerVersion must be pinned to 3.91 or newer");
});

test("CoinGecko is asked only with an API key", async () => {
  const gecko = ["https://api.coingecko.com/", () => ({ "wrapped-pearl": { usd: 1.45 } })];
  const run = async (extra) => {
    useSources([gecko]);
    const res = await manual("run=1", { PRICE_KV: fakeKV(), PRICE_DB: priceDb(), ...extra });
    return { res, asked: net.calls.filter((c) => c.url.startsWith(gecko[0])).length };
  };
  const without = await run({});
  assert.equal(without.asked, 0);
  assert.equal(without.res.status, 502);
  const withKey = await run({ COINGECKO_API_KEY: "demo" });
  assert.equal(withKey.asked, 1);
  assert.equal((await withKey.res.json()).source, "coingecko:wrapped-pearl");
});

test("a source that never answers does not hold up the next one", async (t) => {
  useSources([
    ["https://api.dexscreener.com/", () => new Promise(() => {})],
    ["https://api.geckoterminal.com/", () => ({ data: { attributes: { token_prices: { "0x07696dcab55e62cfef953666b29fe1970518cb00": "1.46" } } } })],
  ]);
  const env = { PRICE_KV: fakeKV(), PRICE_DB: priceDb() };
  await priceTick(t, env, SLOT_10);
  const rows = env.PRICE_DB.rows("prl_price");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, "geckoterminal:eth");
  assert.ok(rows[0].ts < SLOT_10 + 60 * SEC, "stored within seconds, not after a retry");
});
