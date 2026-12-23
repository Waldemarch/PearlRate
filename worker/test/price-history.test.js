// Unit tests: the Pages Function behind the price chart, GET /api/history.
import { test } from "node:test";
import assert from "node:assert/strict";
import { onRequestGet } from "../../functions/api/history.js";
import { fakeD1 } from "./fakes.js";

const NOW = Date.UTC(2026, 11, 23, 12);
const MIN = 60e3, DAY = 864e5;

function dbWith(readings) {
  const db = fakeD1();
  db.sqlite.exec("CREATE TABLE prl_price (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, price REAL NOT NULL, source TEXT)");
  const insert = db.sqlite.prepare("INSERT INTO prl_price (ts, price, source) VALUES (?, ?, 'test')");
  db.sqlite.exec("BEGIN");
  for (const [ts, price] of readings) insert.run(ts, price);
  db.sqlite.exec("COMMIT");
  return db;
}

async function history(t, db, range) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const res = await onRequestGet({ request: new Request("https://site.example/api/history?range=" + range), env: { PRICE_DB: db } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.range, range);
  return body.points;
}

// One reading every 5 min for `days`, 44 s into the slot like the real cron.
const every5min = (days, price) => Array.from({ length: days * 288 }, (_, i) => {
  const ts = NOW - days * DAY + i * 5 * MIN + 44e3;
  return [ts, price(i)];
});

for (const [range, days] of [["7d", 7], ["30d", 30], ["all", 60]]) {
  test(`${range}: readings are grouped into about 300 points`, async (t) => {
    const readings = every5min(days, () => 1.5);
    const points = await history(t, dbWith(readings), range);
    assert.ok(points.length >= 290 && points.length <= 305, `${points.length} points from ${readings.length} readings`);
  });
}

test("a point is the average of its group, at the average time of its readings", async (t) => {
  // 7d groups are 33.6 min wide; these three fall into one, the fourth into the next.
  const width = 7 * DAY / 300, start = Math.ceil((NOW - DAY) / width) * width;
  const points = await history(t, dbWith([[start + 1 * MIN, 1.0], [start + 6 * MIN, 1.2], [start + 11 * MIN, 1.1], [start + 40 * MIN, 1.1]]), "7d");
  const averages = points.filter((p) => p.t === start + 6 * MIN).map((p) => +p.p.toFixed(6));
  assert.ok(averages.includes(1.1), JSON.stringify(points));
  assert.deepEqual(points.at(-1), { t: start + 40 * MIN, p: 1.1 });
});

test("24h: a lone reading keeps its exact time and price", async (t) => {
  const readings = [[NOW - 3 * 60 * MIN + 44e3, 1.42], [NOW - 2 * 60 * MIN + 51e3, 1.5], [NOW - 60 * MIN + 38e3, 1.47]];
  assert.deepEqual(await history(t, dbWith(readings), "24h"), readings.map(([ts, p]) => ({ t: ts, p })));
});

test("the highest and lowest single readings survive the averaging", async (t) => {
  const readings = every5min(30, (i) => (i === 3000 ? 2.53 : i === 6000 ? 0.2256 : 1.5));
  const points = await history(t, dbWith(readings), "30d");
  const prices = points.map((p) => p.p);
  assert.equal(Math.max(...prices), 2.53);
  assert.equal(Math.min(...prices), 0.2256);
  assert.ok(Math.abs(points[prices.indexOf(2.53)].t - readings[3000][0]) < 144 * MIN, "near the time it happened");
  assert.ok(points.every((p, i) => i === 0 || p.t >= points[i - 1].t), "still in time order");
});

// The page computes "change over this range" from the first and the last point.
for (const [range, days] of [["24h", 1], ["7d", 7], ["30d", 30], ["all", 60]]) {
  test(`${range}: starts and ends with real readings, so the change is exact`, async (t) => {
    const readings = every5min(days, (i) => 1 + i / 1000); // rising, so an average is off
    const older = range === "all" ? [] : [[readings[0][0] - 10 * MIN, 9]]; // outside the range
    const points = await history(t, dbWith([...older, ...readings]), range);
    const [firstTs, firstPrice] = readings[0], [lastTs, lastPrice] = readings.at(-1);
    assert.deepEqual(points[0], { t: firstTs, p: firstPrice });
    assert.deepEqual(points.at(-1), { t: lastTs, p: lastPrice });
  });
}

test("an extreme in the first or last group does not become the start or end price", async (t) => {
  const n = 30 * 288;
  const points = await history(t, dbWith(every5min(30, (i) => (i === 5 ? 3 : i === n - 5 ? 0.5 : 1.5))), "30d");
  assert.equal(points[0].p, 1.5);
  assert.equal(points.at(-1).p, 1.5);
  assert.equal(Math.max(...points.map((p) => p.p)), 3);
  assert.equal(Math.min(...points.map((p) => p.p)), 0.5);
  assert.ok(points.every((p, i) => i === 0 || p.t >= points[i - 1].t), "still in time order");
});

test("an empty table gives an empty chart, for every range", async (t) => {
  for (const range of ["24h", "7d", "30d", "all"]) {
    assert.deepEqual(await history(t, dbWith([]), range), []);
    t.mock.timers.reset();
  }
});
