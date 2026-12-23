// Unit tests: the block reward and how far it has fallen since the yields were
// stated (17 Jun 2026). The blocks below are real ones, paid by AlphaPool.
import { test } from "node:test";
import assert from "node:assert/strict";
import { blockReward, rewardAt, rewardFactor, BASELINE_REWARD } from "../lib/calc.js";

const DAY = 86400e3;
const BLOCKS = [                                  // height, found at, PRL paid
  [95563, Date.UTC(2026, 7, 4, 17, 14, 46), 2455.00432411],
  [116260, Date.UTC(2026, 8, 20, 20, 57), 2324.212],
  [138088, Date.UTC(2026, 10, 4, 3, 53), 2197.281],
  [153129, Date.UTC(2026, 11, 5, 23, 26, 54), 2115.77345718],
  [157392, Date.UTC(2026, 11, 15, 15, 23, 19), 2093.5134543],
];

test("blockReward follows Pearl's emission curve, block for block", () => {
  for (const [height, , paid] of BLOCKS) assert.ok(Math.abs(blockReward(height) - paid) < 0.02, `block ${height}: ${blockReward(height)} vs ${paid}`);
  assert.equal(blockReward(1).toFixed(2), "3229.64");       // the published genesis reward
});

test("rewardAt lands within 1% of what real blocks paid on that date", () => {
  for (const [height, ts, paid] of BLOCKS) assert.ok(Math.abs(rewardAt(ts) / paid - 1) < 0.01, `block ${height}: ${rewardAt(ts)} vs ${paid}`);
});

test("rewardFactor: 1 when the yields were stated, 0.79 in Dec 2026, still falling after", () => {
  assert.equal(BASELINE_REWARD, 2636);
  assert.ok(Math.abs(rewardFactor(Date.UTC(2026, 5, 17)) - 1) < 0.02);
  const now = Date.UTC(2026, 11, 23, 8, 15);
  assert.equal(rewardFactor(now).toFixed(3), "0.787");      // 2,075.8 PRL per block ÷ 2,636
  const month = rewardFactor(now + 30.44 * DAY) / rewardFactor(now) - 1;
  assert.ok(month < -0.03 && month > -0.035, `about -3.3% a month, got ${month}`);
  assert.ok(rewardFactor(now + 365 * DAY) < rewardFactor(now + 180 * DAY));
});

test("a date before launch gets the first block's reward, never more", () => {
  assert.equal(rewardAt(Date.UTC(2025, 0, 1)), blockReward(1));
});
