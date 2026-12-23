// PearlRate economics: the Worker's copy of index.html's calc() and its
// benchmark table.
//
// index.html is a single static file with no modules or build step, so it
// keeps its own copy. tests/e2e/specs/calc-parity.spec.js (run in CI) loads
// the page in a browser, evaluates its window.PearlRate.econ over a grid of
// inputs and compares every figure (and the card table) with this module.
// Change both together; the test fails if they drift.

// Network difficulty at ×1.00 (17 Jun 2026); the yields below are stated there.
export const BASELINE_DIFFICULTY = 18098085;
// PRL per block on that day, the reward the yields below were earned at (±1.5%).
export const BASELINE_REWARD = 2636;

// A hashrate's yield in PRL/day at ×1.00: hashes a day ÷ hashes per block × reward.
// A block takes difficulty × 2^48 hashes, in the TH/s that miners and pools show.
export function yieldFromHashrate(ths) {
  return Math.round((ths * 1e12 * 86400 * BASELINE_REWARD) / (BASELINE_DIFFICULTY * 2 ** 48) * 100) / 100;
}

// Measured hashrate (TH/s, after the miner's dev fee) and power draw (W) — same
// as DEFAULT_CARDS in index.html. est: false = both measured by AlphaPool on its own
// card; true = median of published hashrates. Sources: AUTOMATION.md, "Card yields".
export const CARDS = [
  { id: "5090", name: "RTX 5090", arch: "Blackwell", ths: 411, power: 480, est: false },
  { id: "4090", name: "RTX 4090", arch: "Ada", ths: 320, power: 430, est: true },
  { id: "5080", name: "RTX 5080", arch: "Blackwell", ths: 234, power: 360, est: false },
  { id: "5070ti", name: "RTX 5070 Ti", arch: "Blackwell", ths: 190, power: 264, est: false },
  { id: "3090", name: "RTX 3090", arch: "Ampere", ths: 125, power: 320, est: true },
  { id: "5070", name: "RTX 5070", arch: "Blackwell", ths: 125, power: 235, est: true },
  { id: "4060ti", name: "RTX 4060 Ti", arch: "Ada", ths: 90, power: 155, est: true },
  { id: "3060", name: "RTX 3060", arch: "Ampere", ths: 45, power: 160, est: true },
].map((c) => ({ ...c, yield: yieldFromHashrate(c.ths) }));

export const cardById = (id) => CARDS.find((c) => c.id === String(id));

// Pearl pays less for every block: reward(h) = S·H / ((h+H)(h+H−1)) PRL, about
// 3% less each month. The page can't see the chain, so the height comes from the
// date: counted from a known block at ~190 s each, within 1% of the reward of
// every block checked from Aug to Dec 2026. See AUTOMATION.md, "Block reward".
const SUPPLY = 2.1e9, HALF_HEIGHT = 650226, BLOCK_S = 190;
const REF_HEIGHT = 160824, REF_TS = Date.UTC(2026, 11, 23, 8, 15);
export function blockReward(height) {
  return (SUPPLY * HALF_HEIGHT) / ((height + HALF_HEIGHT) * (height + HALF_HEIGHT - 1));
}
export function rewardAt(ts) {
  return blockReward(Math.max(1, REF_HEIGHT + Math.floor((ts - REF_TS) / 1000 / BLOCK_S)));
}
// What a stated yield is worth at `ts`: multiply it by this.
export const rewardFactor = (ts) => rewardAt(ts) / BASELINE_REWARD;

// One card at PRL price P (USDT) and difficulty multiplier D:
// (baseYield is the stated yield × rewardFactor for the day in question)
//   eff       PRL/day at that difficulty
//   grossDay  $/day before costs;  grossH = grossDay / 24
//   be        break-even rent $/h (what a renter mining PRL can pay, after pool fee)
//   net       self-mine net $/day (after pool fee and electricity)
//   bePrice   PRL price at which net = 0
export function econ(baseYield, power, P, D, feePct, elec) {
  D = Math.max(0.01, D);
  const F = Math.min(1, Math.max(0, feePct / 100));
  const eff = baseYield / D;
  const grossDay = eff * P;
  const grossH = grossDay / 24;
  const be = grossH * (1 - F);
  const elecDay = (power / 1000) * 24 * elec;
  const net = grossDay * (1 - F) - elecDay;
  const bePrice = eff > 0 && F < 1 ? elecDay / (eff * (1 - F)) : Infinity;
  return { eff, grossDay, grossH, be, net, bePrice };
}

// A whole fleet: items [{yield, power, qty}] summed the way the dashboard's
// "Fleet total" row sums them.
export function fleetEcon(items, P, D, feePct, elec) {
  const t = { gpus: 0, grossDay: 0, be: 0, net: 0 };
  for (const it of items) {
    const r = econ(it.yield, it.power, P, D, feePct, elec);
    t.gpus += it.qty;
    t.grossDay += r.grossDay * it.qty;
    t.be += r.be * it.qty;
    t.net += r.net * it.qty;
  }
  return t;
}
