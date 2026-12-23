// Cloudflare Pages Function — endpoint /api/health
//
//   GET /api/health  -> is the live price and difficulty data still good?
//     200 {"ok":true,"problems":[],...}
//     503 {"ok":false,"problems":["difficulty: exactly the same value for 24 h ..."],...}
//
// For an uptime monitor (see "Monitoring" in AUTOMATION.md). It must look for
// the text "ok":true and not only for status 200: Pages answers an address that
// doesn't exist with the home page and status 200.
//
// It compares the values the page shows (KV) with the readings the cron Worker
// stores (D1), and reads only about 500 rows per call.

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// Limits, set from the readings of June to December 2026:
//   reading  the newest stored reading may be this old
//   shown    the page's value may be this old; an unchanged price is rewritten
//            every 30 min and an unchanged difficulty every 6 h
//   same     the value may stay exactly the same this long. The price has done
//            so for 19 h; the difficulty differs at every hourly reading
//   jump     the page's value may be this many times above or below the median
//            of the last 24 h. The price has moved ×1.88 within one day
const CHECKS = {
  price: { table: "prl_price", column: "price", reading: HOUR, shown: HOUR, same: 36 * HOUR, jump: 3 },
  difficulty: { table: "prl_difficulty", column: "difficulty", reading: 3 * HOUR, shown: 8 * HOUR, same: 24 * HOUR, jump: 2 },
};
const JUMP_WINDOW = 24 * HOUR;
const JUMP_MIN_READINGS = 6;
const BASELINE_DIFFICULTY = 18098085; // the page's ×1.00
const NO_VALUE = "the page has no value";

const readBack = (limits) => limits.same + 2 * HOUR; // room for a late or missing reading
const round = (n, digits) => Number(n.toFixed(digits));
const span = (ms) => (ms < 2 * HOUR ? `${Math.round(ms / MIN)} min` : `${round(ms / HOUR, 1)} h`);

const stored = (v, ts) => (v > 0 && ts > 0 ? { v, ts } : null);

function median(values) {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

// rows: the readings of the last readBack() ms, newest first.
function judge(rows, shown, limits, now) {
  const problems = [];
  const newest = rows[0];

  if (!newest) problems.push(`no new reading for more than ${span(readBack(limits))}`);
  else if (now - newest.ts > limits.reading) {
    problems.push(`no new reading for ${span(now - newest.ts)} (limit ${span(limits.reading)})`);
  }

  if (!shown) problems.push(NO_VALUE);
  else if (now - shown.ts > limits.shown) {
    problems.push(`the page shows a value from ${span(now - shown.ts)} ago (limit ${span(limits.shown)})`);
  }

  if (newest) {
    const change = rows.findIndex((r) => r.v !== newest.v);
    const since = change < 0 ? rows[rows.length - 1] : rows[change - 1];
    const same = newest.ts - since.ts;
    if (same >= limits.same) problems.push(`exactly the same value for ${span(same)} (limit ${span(limits.same)})`);
  }

  const day = rows.filter((r) => r.ts >= now - JUMP_WINDOW).map((r) => r.v);
  if (shown && day.length >= JUMP_MIN_READINGS) {
    const typical = median(day);
    const ratio = shown.v / typical;
    if (ratio >= limits.jump || ratio <= 1 / limits.jump) {
      problems.push(`${shown.v} is ×${round(ratio, 2)} of the last day's typical ${round(typical, 4)}`);
    }
  }
  return problems;
}

async function readRows(db, limits, now) {
  const { results } = await db
    .prepare(`SELECT ts, ${limits.column} AS v FROM ${limits.table} WHERE ts >= ?1 ORDER BY ts DESC`)
    .bind(now - readBack(limits))
    .all();
  return results || [];
}

export async function onRequestGet({ env }) {
  const now = Date.now();
  const problems = [];

  let state = null;
  try {
    state = JSON.parse(await env.PRICE_KV.get("prl_state")) || {};
  } catch {
    problems.push("the page's stored values didn't answer");
  }
  const price = (state && state.price) || {};
  const diff = (state && state.diff) || {};
  const shown = {
    price: stored(price.price, price.ts),
    // POST /api/difficulty may send the multiplier alone.
    difficulty: stored(diff.difficulty || diff.mult * (diff.baseline || BASELINE_DIFFICULTY), diff.ts),
  };

  const found = await Promise.all(Object.entries(CHECKS).map(async ([name, limits]) => {
    let own;
    try {
      own = judge(await readRows(env.PRICE_DB, limits, now), shown[name], limits, now);
      // Said once above, not again for each value.
      if (!state) own = own.filter((p) => p !== NO_VALUE);
    } catch {
      own = ["the history database didn't answer"];
    }
    return own.map((p) => `${name}: ${p}`);
  }));
  problems.push(...found.flat());

  const ok = problems.length === 0;
  return new Response(JSON.stringify({ ok, problems, checkedAt: new Date(now).toISOString() }), {
    status: ok ? 200 : 503,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
