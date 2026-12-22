import { writeFileSync } from 'node:fs';
import { SESSIONS, M5, run, score, spyHold, LIVE, daysFor } from './lib.mjs';
import { replay, tune, TUNE_GRID, applyLearned, normalizeRules } from '../public/js/lib/autopilot.js';
const t0 = Date.now(), out = {};
const seenFrom = Object.keys(M5.SPY).sort()[0];
const unseen = SESSIONS.filter((d) => d < seenFrom), seen = SESSIONS.filter((d) => d >= seenFrom);
const half = Math.floor(unseen.length / 2), A = unseen.slice(0, half), B = unseen.slice(half);
const P = { 'Part 1 (tune here)': A, 'Part 2 (judge here)': B, 'All unseen': unseen, 'Last 60 days (seen)': seen };
const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const line = (s) => `${pct(s.ret).padStart(7)} (${pct(s.cagr)}/yr) worst ${('-' + (s.dd * 100).toFixed(1) + '%').padStart(6)}  calmar ${s.calmar.toFixed(2).padStart(5)} | ${String(s.trades).padStart(3)} trades, win ${(s.win * 100).toFixed(0)}%, ${s.totalR >= 0 ? '+' : ''}${s.totalR.toFixed(1)}R, avg ${s.avgR.toFixed(2)}R, luck score t=${s.t.toFixed(2)}`;
const acct = (c) => ({ startCash: c, budget: c });

console.log('== 1. The bot\'s own settings (60-min range), AI picks retrained monthly ==');
for (const [name, list] of Object.entries(P)) {
  const h = spyHold(list[0], list.at(-1));
  console.log(`\n${name}: ${list[0]} to ${list.at(-1)} (${list.length} sessions). Holding SPY: ${pct(h.ret)} (${pct(h.cagr)}/yr), worst -${(h.dd * 100).toFixed(1)}%`);
  for (const c of [10000, 1000, 200]) { const s = score(run({ ...LIVE, ...acct(c) }, list), list[0], list.at(-1)); (out[name] ||= {})[c] = s; console.log(`  $${String(c).padEnd(6)} ${line(s)}`); }
}
console.log(`\nBy calendar year ($10,000):`);
for (const y of ['2024', '2025', '2026']) { const l = unseen.filter((d) => d.startsWith(y)); if (l.length > 20) console.log(`  ${y} (${l.length} sessions, before ${seenFrom}): ${line(score(run({ ...LIVE, ...acct(10000) }, l), l[0], l.at(-1)))}`); }
console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)}s]`);

console.log('\n== 2. Contest method: pick the best settings on Part 1 by return / worst drop, then judge them on Part 2 ==');
const grid = [];
for (const targetR of [1.5, 2, 3]) for (const breakevenR of [0, 1]) for (const marketFilter of [true, false]) for (const holdWinners of [true, false]) grid.push({ targetR, breakevenR, marketFilter, holdWinners });
const tried = grid.map((g) => ({ g, a: score(run({ ...LIVE, ...acct(10000), ...g }, A), A[0], A.at(-1)) })).filter((x) => x.a.trades >= 30).sort((x, y) => y.a.calmar - x.a.calmar);
for (const x of tried.slice(0, 3)) console.log(`  Part 1 top: ${JSON.stringify(x.g)} -> ${line(x.a)}`);
const best = tried[0];
const bB = score(run({ ...LIVE, ...acct(10000), ...best.g }, B), B[0], B.at(-1));
console.log(`  Judged on Part 2: ${line(bB)}`);
console.log(`  Bot's settings on Part 2: ${line(out['Part 2 (judge here)'][10000])}`);
console.log(`  How many of the ${tried.length} setting combos made money on Part 2: ${tried.filter((x) => score(run({ ...LIVE, ...acct(10000), ...x.g }, B), B[0], B.at(-1)).ret > 0).length}`);
out.contest = { best: best.g, partA: best.a, partB: bB };
console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)}s]`);

console.log('\n== 3. Auto-learn as the live bot does it: each week, Train on the last 40 sessions (20 + 20), use what held up ==');
TUNE_GRID.orMinutes = [60]; // hourly bars can't show a 15- or 30-minute range
const LEARN = { startCash: 10000, budget: 10000, riskPct: 0.01, maxDailyLoss: 300, maxTrades: 3, maxOpen: 2, pdt: false, cashAccount: false };
for (const c of [10000, 200]) {
  let account = null, used = 0, weeks = 0;
  const base = normalizeRules({ ...LIVE, ...acct(c), autoLearn: true });
  for (let i = 40; i < unseen.length; i += 5) {
    const t = tune(LEARN, daysFor(unseen.slice(i - 40, i)));
    const { rules } = applyLearned(base, { settings: t.best.settings, heldUp: t.heldUp });
    if (t.heldUp) used++; weeks++;
    const res = replay(rules, daysFor(unseen.slice(i, i + 5)), { account });
    account = res.account;
  }
  const from = unseen[40];
  const s = score({ account, stats: { trades: account.trades.length, winRate: account.trades.filter((x) => x.pl > 0).length / account.trades.length, totalR: account.trades.reduce((a, x) => a + x.R, 0) } }, from, unseen.at(-1));
  const fixed = score(run({ ...LIVE, ...acct(c) }, unseen.slice(40)), from, unseen.at(-1));
  console.log(`  $${String(c).padEnd(6)} auto-learn ${line(s)}  (learned settings used ${used} of ${weeks} weeks)`);
  console.log(`  $${String(c).padEnd(6)} fixed      ${line(fixed)}`);
  out[`autolearn${c}`] = s;
}
console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)}s]`);
writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify(out, null, 1));
