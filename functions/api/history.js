// Cloudflare Pages Function — endpoint /api/history
//
//   GET /api/history?range=24h|7d|30d|all
//
// Returns downsampled PRL price history from D1 for charting:
//   {"range":"7d","points":[{"t":<ms>,"p":<price>}, ...]}
// The range is cut into ~300 equal groups. A point is the average price of its
// group at the average time of its readings. Four single readings are added as
// points of their own: the first, the last, the highest and the lowest. The
// page's change over the range, High and Low are then real prices, not averages.
//
// Binding: D1 database PRICE_DB -> "pearlrate-history" (see wrangler.toml).

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };
const NO_STORE = { ...JSON_HEADERS, "Cache-Control": "no-store" };

const RANGES = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  all: null,
};

const TARGET_POINTS = 300; // cap returned points; bucket-average the rest

// The averages, with the highest and lowest reading in front of the average of
// their group, between the first and the last reading of the range.
function chartPoints(rows, first, last) {
  if (!rows.length) return [];
  let low = rows[0], high = rows[0];
  for (const r of rows) {
    if (r.lo < low.lo) low = r;
    if (r.hi > high.hi) high = r;
  }
  const points = rows.flatMap((r) => {
    const group = [{ t: r.t, p: r.p }];
    if (r === high && r.hi > r.p) group.unshift({ t: r.t, p: r.hi });
    if (r === low && r.lo < r.p) group.unshift({ t: r.t, p: r.lo });
    return group;
  });
  // A group of one reading is that reading already.
  if (first && first.t < points[0].t) points.unshift(first);
  if (last && last.t > points[points.length - 1].t) points.push(last);
  return points;
}

export async function onRequestGet({ request, env }) {
  if (!env.PRICE_DB) {
    return new Response(JSON.stringify({ error: "history not configured" }), {
      status: 503,
      headers: NO_STORE,
    });
  }

  const url = new URL(request.url);
  const range = RANGES.hasOwnProperty(url.searchParams.get("range"))
    ? url.searchParams.get("range")
    : "7d";
  const span = RANGES[range];
  const since = span == null ? 0 : Date.now() - span;

  // Bucket width so we return roughly TARGET_POINTS averaged samples.
  // For "all", base the bucket on the actual data span.
  let bucket;
  if (span == null) {
    const row = await env.PRICE_DB
      .prepare("SELECT MIN(ts) AS lo, MAX(ts) AS hi FROM prl_price")
      .first();
    const dataSpan = row && row.hi ? Math.max(1, row.hi - row.lo) : 1;
    bucket = Math.max(60 * 1000, Math.floor(dataSpan / TARGET_POINTS));
  } else {
    bucket = Math.max(60 * 1000, Math.floor(span / TARGET_POINTS));
  }

  const reading = (order) => env.PRICE_DB
    .prepare(`SELECT ts AS t, price AS p FROM prl_price WHERE ts >= ?1 ORDER BY ts ${order} LIMIT 1`)
    .bind(since)
    .first();

  // D1 binds every JS number as REAL. Without the CAST, ts / ?1 keeps its
  // fraction and every reading becomes a group of its own.
  const averages = env.PRICE_DB
    .prepare(
      `SELECT CAST(AVG(ts) AS INTEGER) AS t, AVG(price) AS p, MIN(price) AS lo, MAX(price) AS hi
         FROM prl_price
        WHERE ts >= ?2
        GROUP BY ts / CAST(?1 AS INTEGER)
        ORDER BY t ASC`
    )
    .bind(bucket, since)
    .all();

  const [{ results }, first, last] = await Promise.all([averages, reading("ASC"), reading("DESC")]);
  const points = chartPoints(results || [], first, last);
  return new Response(JSON.stringify({ range, points }), { headers: NO_STORE });
}
