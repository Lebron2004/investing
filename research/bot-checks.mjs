import { DATA, SESSIONS, RECORDS, M5, run, score, LIVE } from './lib.mjs';
import { auc } from '../public/js/lib/daymodel.js';
const seenFrom = Object.keys(M5.SPY).sort()[0], unseen = SESSIONS.filter((d) => d < seenFrom);
// 1. Hourly vs daily prices agree (splits, bad data)?
let bad = 0, n = 0; const worst = [];
for (const [sym, d] of Object.entries(DATA)) {
  const close = new Map(d.candles.map((c) => [new Date(c.t).toISOString().slice(0, 10), c.close]));
  for (const [day, h] of Object.entries(d.hours)) { const c = close.get(day); if (!c) continue; n++; const r = h.at(-1)[4] / c - 1; if (Math.abs(r) > 0.01) { bad++; worst.push([Math.abs(r), sym, day, r]); } }
}
worst.sort((a, b) => b[0] - a[0]);
console.log(`1. Hourly last price vs daily close: ${bad} of ${n} days differ by >1%. Worst: ${worst.slice(0, 5).map(([, s, d, r]) => `${s} ${d} ${(r * 100).toFixed(1)}%`).join(', ')}`);
// 2. Does the AI's "big move" ranking work in the walk-forward version?
const p = [], y = [];
for (const day of unseen) for (const r of RECORDS[day]) {
  const h = DATA[r.symbol].hours[day]; if (!h) continue;
  const hi = Math.max(...h.map((b) => b[2])), lo = Math.min(...h.map((b) => b[3]));
  p.push(r.pBig); y.push((hi - lo) / r.atr >= 1.2 ? 1 : 0);
}
const ord = p.map((v, i) => i).sort((a, b) => p[b] - p[a]), top = ord.slice(0, Math.floor(p.length / 10));
console.log(`2. AI pick quality on unseen days: AUC ${auc(p, y).toFixed(3)} (0.5 = coin flip); big-move days: top 10% picks ${(100 * top.reduce((a, i) => a + y[i], 0) / top.length).toFixed(0)}% vs all ${(100 * y.reduce((a, b) => a + b, 0) / y.length).toFixed(0)}%`);
// 3. How trades ended, all unseen days, $10,000
const res = run({ ...LIVE, startCash: 10000, budget: 10000 }, unseen);
const by = {}; for (const t of res.account.trades) { const k = t.why || t.reason || 'other'; (by[k] ||= []).push(t.R); }
console.log('3. How trades ended (unseen, $10k):'); for (const [k, v] of Object.entries(by).sort((a, b) => b[1].length - a[1].length)) console.log(`   ${k.padEnd(40)} ${String(v.length).padStart(4)} trades, avg ${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(2)}R`);
console.log('   sample trade fields:', Object.keys(res.account.trades[0]).join(','));
// 4. Random picks instead of the AI (same rules), 5 runs
const rnd = (seed) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const keep = Object.fromEntries(unseen.map((d) => [d, RECORDS[d].map((r) => r.pBig)]));
const R = [];
for (let k = 1; k <= 5; k++) { const g = rnd(k * 7919); for (const d of unseen) RECORDS[d].forEach((r) => { r.pBig = g(); }); R.push(score(run({ ...LIVE, startCash: 10000, budget: 10000 }, unseen), unseen[0], unseen.at(-1))); }
for (const d of unseen) RECORDS[d].forEach((r, i) => { r.pBig = keep[d][i]; });
console.log(`4. Random picks, same rules (5 runs): total R ${R.map((s) => s.totalR.toFixed(0)).join(', ')}; account ${R.map((s) => (s.ret * 100).toFixed(0) + '%').join(', ')}`);
