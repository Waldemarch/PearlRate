// Unit tests: GET /api/health, the address an uptime monitor watches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { onRequestGet } from "../../functions/api/health.js";
import { fakeD1, fakeKV } from "./fakes.js";

const NOW = Date.UTC(2026, 11, 23, 12);
const MIN = 60e3, HOUR = 60 * MIN;

// Readings `every` ms apart for `hours`, the newest `age` ms old. value(h) gets
// the reading's age in hours.
const readings = (hours, every, age, value) =>
  Array.from({ length: Math.floor((hours * HOUR) / every) + 1 }, (_, i) => {
    const old = age + i * every;
    return [NOW - old, value(old / HOUR)];
  }).reverse();

// A price and a difficulty that move a little, like the real ones.
const livePrice = (h) => 1.46 + 0.01 * (Math.floor(h) % 3);
const liveDifficulty = (h) => 67.8e6 + 1e4 * Math.sin(h);

const priceRows = (value = livePrice, { hours = 48, age = 2 * MIN } = {}) => readings(hours, 5 * MIN, age, value);
const difficultyRows = (value = liveDifficulty, { hours = 48, age = 20 * MIN } = {}) => readings(hours, HOUR, age, value);

function site({ price = priceRows(), difficulty = difficultyRows(), shownPrice = {}, shownDifficulty = {}, state } = {}) {
  const db = fakeD1();
  db.sqlite.exec(`CREATE TABLE prl_price (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, price REAL NOT NULL, source TEXT);
    CREATE INDEX idx_prl_price_ts ON prl_price (ts);
    CREATE TABLE prl_difficulty (ts INTEGER NOT NULL, difficulty REAL NOT NULL, source TEXT);
    CREATE INDEX idx_prl_difficulty_ts ON prl_difficulty (ts); BEGIN`);
  const p = db.sqlite.prepare("INSERT INTO prl_price (ts, price, source) VALUES (?, ?, 'test')");
  const d = db.sqlite.prepare("INSERT INTO prl_difficulty (ts, difficulty, source) VALUES (?, ?, 'test')");
  price.forEach((r) => p.run(...r));
  difficulty.forEach((r) => d.run(...r));
  db.sqlite.exec("COMMIT");
  const [pTs, pLast] = price.at(-1) || [NOW, 1.46];
  const [dTs, dLast] = difficulty.at(-1) || [NOW, 67.8e6];
  const kv = fakeKV({
    prl_state: JSON.stringify(state || {
      price: { price: pLast, ts: pTs, source: "test", ...shownPrice },
      diff: { mult: 3.75, difficulty: dLast, baseline: 18098085, ts: dTs, source: "test", ...shownDifficulty },
    }),
  });
  return { PRICE_DB: db, PRICE_KV: kv };
}

async function health(t, env) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const res = await onRequestGet({ request: new Request("https://site.example/api/health"), env });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers, ...JSON.parse(text) };
}

const alarms = (r, ...patterns) => {
  assert.equal(r.status, 503);
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, patterns.length, JSON.stringify(r.problems));
  patterns.forEach((p, i) => assert.match(r.problems[i], p));
};
const quiet = (r) => {
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
};

test("fresh, moving data is healthy, and says so in the text the monitor looks for", async (t) => {
  const r = await health(t, site());
  quiet(r);
  assert.ok(r.text.includes('"ok":true'), r.text);
  assert.equal(r.headers.get("cache-control"), "no-store");
});

test("no new price for over an hour is a problem", async (t) => {
  alarms(await health(t, site({ price: priceRows(livePrice, { age: 61 * MIN }) })), /^price: no new reading for 61 min/, /^price: the page shows a value from 61 min ago/);
});

test("a price the page can't refresh is a problem even while readings arrive", async (t) => {
  alarms(await health(t, site({ shownPrice: { ts: NOW - 70 * MIN } })), /^price: the page shows a value from 70 min ago/);
});

test("the usual pauses are healthy: an unchanged price is rewritten every 30 min, a difficulty every 6 h", async (t) => {
  quiet(await health(t, site({
    price: priceRows(livePrice, { age: 25 * MIN }),
    shownPrice: { ts: NOW - 40 * MIN },
    difficulty: difficultyRows(liveDifficulty, { age: 65 * MIN }),
    shownDifficulty: { ts: NOW - 7 * HOUR },
  })));
});

test("no new difficulty for over 3 hours is a problem", async (t) => {
  alarms(await health(t, site({ difficulty: difficultyRows(liveDifficulty, { age: 4 * HOUR }) })), /^difficulty: no new reading for 4(\.0)? h/);
});

test("readings that stopped days ago are a problem too", async (t) => {
  alarms(await health(t, site({ price: priceRows(livePrice, { age: 72 * HOUR }) })), /^price: no new reading for more than 38 h/, /^price: the page shows a value from 72 h ago/);
});

test("a difficulty that never changes is a problem: a pool's port setting was once read as 8,000,000 for 38 days", async (t) => {
  alarms(await health(t, site({ difficulty: difficultyRows(() => 8e6) })), /^difficulty: exactly the same value for 2[45](\.\d)? h/);
});

test("a price may stay the same for 19 hours, as in August 2026, but not for 36", async (t) => {
  quiet(await health(t, site({ price: priceRows((h) => (h < 19 ? 1.46 : 1.47)) })));
  t.mock.timers.reset();
  alarms(await health(t, site({ price: priceRows((h) => (h < 37 ? 1.46 : 1.47)) })), /^price: exactly the same value for 3[67](\.\d)? h/);
});

test("a price of another token is a problem", async (t) => {
  alarms(await health(t, site({ price: priceRows((h) => (h < 0.1 ? 3400 : livePrice(h))) })), /^price: 3400 is ×23\d\d(\.\d+)? of the last day's typical 1\.4\d/);
});

test("a price or a difficulty that suddenly falls is a problem", async (t) => {
  alarms(
    await health(t, site({
      price: priceRows((h) => (h < 1 ? 0.4 : livePrice(h))),
      difficulty: difficultyRows((h) => (h < 2 ? 8e6 + h : liveDifficulty(h))),
    })),
    /^price: 0\.4 is ×0\.27 of/,
    /^difficulty: 80000\d\d(\.\d+)? is ×0\.12 of/,
  );
});

test("the value the page shows is the one compared, not only the stored readings", async (t) => {
  alarms(await health(t, site({ shownPrice: { price: 14.6 } })), /^price: 14\.6 is ×(9\.\d+|10) of/);
});

test("a real market move is healthy: the largest in one day so far was ×1.88", async (t) => {
  quiet(await health(t, site({ price: priceRows((h) => (h < 8 ? 1.83 + 0.01 * (Math.floor(h) % 2) : 0.975)) })));
});

test("one wrong reading that has passed is healthy again", async (t) => {
  quiet(await health(t, site({ price: priceRows((h) => (h > 5 && h < 5.1 ? 3400 : livePrice(h))) })));
});

test("a short history alone raises nothing", async (t) => {
  quiet(await health(t, site({ price: priceRows(() => 1.46, { hours: 0.3 }), difficulty: difficultyRows(() => 67.8e6, { hours: 2 }) })));
});

test("a missing value on the page is a problem", async (t) => {
  alarms(await health(t, site({ state: {} })), /^price: the page has no value/, /^difficulty: the page has no value/);
});

test("a difficulty sent only as a multiplier is compared too", async (t) => {
  const only = (mult) => ({ state: { price: { price: 1.46, ts: NOW - 2 * MIN }, diff: { mult, ts: NOW - 20 * MIN, source: "test" } } });
  quiet(await health(t, site(only(3.75))));
  t.mock.timers.reset();
  alarms(await health(t, site(only(0.44))), /^difficulty: 7963157(\.\d+)? is ×0\.12 of/);
});

test("a stored value that is no number, or has no time, counts as missing", async (t) => {
  const state = { price: { price: null, ts: NOW }, diff: { mult: 3.75, difficulty: 67.8e6 } };
  alarms(await health(t, site({ state })), /^price: the page has no value/, /^difficulty: the page has no value/);
});

test("the price is named first, whichever table answers first", async (t) => {
  const env = site({ price: priceRows(() => 1.46), difficulty: difficultyRows(() => 8e6) });
  const prepare = env.PRICE_DB.prepare;
  env.PRICE_DB.prepare = (sql) => {
    const stmt = prepare(sql), all = stmt.all;
    if (sql.includes("prl_price")) stmt.all = async () => { for (let i = 0; i < 20; i++) await null; return all(); };
    return stmt;
  };
  alarms(await health(t, env), /^price: exactly/, /^difficulty: exactly/);
});

test("storage that doesn't answer is a problem, without its error text", async (t) => {
  const db = await health(t, { ...site(), PRICE_DB: fakeD1({ failWith: "D1_ERROR: secret detail" }) });
  alarms(db, /^price: the history database didn't answer/, /^difficulty: the history database didn't answer/);
  assert.ok(!db.text.includes("secret detail"));
  t.mock.timers.reset();
  const kv = await health(t, { ...site(), PRICE_KV: { get: async () => { throw new Error("secret detail"); } } });
  alarms(kv, /^the page's stored values didn't answer/);
  assert.ok(!kv.text.includes("secret detail"));
  t.mock.timers.reset();
  assert.equal((await health(t, {})).status, 503);
});

test("a check reads only the last two days through the index, not the whole history", async (t) => {
  const env = site();
  await health(t, env);
  const reads = env.PRICE_DB.statements.filter((s) => /^SELECT/i.test(s));
  assert.equal(reads.length, 2);
  for (const sql of reads) {
    const plan = env.PRICE_DB.sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(0).map((r) => r.detail).join("; ");
    assert.match(plan, /SEARCH .* USING INDEX idx_\w+_ts \(ts>\?\)/);
    assert.doesNotMatch(plan, /SCAN|TEMP B-TREE/);
  }
});
