// Unit tests: the benchmark table. A card's yield follows from its measured
// hashrate, so it can be checked against what mining pools calculate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CARDS, BASELINE_DIFFICULTY, cardById, yieldFromHashrate, rewardFactor } from "../lib/calc.js";

// AlphaPool's /api/stats on 23 Dec 2026, 08:15 UTC.
const POOL = { ts: Date.UTC(2026, 11, 23, 8, 15), difficulty: 67724550, networkHash: 94.87e18, reward: 2075.816 };

test("a yield agrees with the pool's own calculator: your share of the network × blocks a day × reward", () => {
  const mult = POOL.difficulty / BASELINE_DIFFICULTY;
  for (const ths of [45, 190, 411]) {
    const pool = (ths * 1e12 / POOL.networkHash) * (86400 / 194) * POOL.reward;   // its formula
    const ours = yieldFromHashrate(ths) / mult * rewardFactor(POOL.ts);           // the page's
    assert.ok(Math.abs(ours / pool - 1) < 0.05, `${ths} TH/s: ${ours} vs ${pool} PRL/day`);
  }
});

test("every card's yield comes from its hashrate", () => {
  assert.equal(yieldFromHashrate(411), 18.38);             // worked out by hand for the RTX 5090
  for (const c of CARDS) assert.equal(c.yield, yieldFromHashrate(c.ths), c.name);
});

test("the cards AlphaPool measured carry its hashrate and the power it was measured at", () => {
  // Its fleet test of 6 Nov 2026: TH/s after the dev fee with four miners, and W.
  const measured = {
    5090: { ths: [418.2, 411.7, 409.7, 400.9], power: 480 },
    5080: { ths: [236.7, 234.3, 233.5, 230.4], power: 360 },
    "5070ti": { ths: [192.7, 190.6, 189.7, 187.5], power: 264 },
  };
  assert.deepEqual(CARDS.filter((c) => !c.est).map((c) => c.id), Object.keys(measured).sort((a, b) => cardById(b).ths - cardById(a).ths));
  for (const [id, m] of Object.entries(measured)) {
    assert.equal(cardById(id).ths, Math.round(median(m.ths)), id);
    assert.equal(cardById(id).power, m.power, id);
  }
});

test("the other cards are the median of published hashrates, less a 2% dev fee, to the nearest 5 TH/s", () => {
  // One figure per source, before the miner's fee. Sources: AUTOMATION.md, "Card yields".
  const published = {
    4090: [236, 288.9, 293, 308.2, 327.6, 329, 330, 337.7, 348.4],
    3090: [120, 125.1, 134.5, 141.1],
    5070: [117.8, 127.6, 144.5],
    "4060ti": [81.6, 85.2, 91.6, 92.5, 94.6],
    3060: [41, 43.75, 46.2, 53.5],
  };
  assert.deepEqual(CARDS.filter((c) => c.est).map((c) => c.id).sort(), Object.keys(published).sort());
  for (const [id, list] of Object.entries(published)) {
    assert.equal(cardById(id).ths, Math.round(median(list) * 0.98 / 5) * 5, id);
  }
});

function median(list) {
  const s = [...list].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
