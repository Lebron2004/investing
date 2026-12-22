// Stress test of "buy at the close after a weak close (IBS low), sell at the next close" on QQQ.
import { readFileSync } from 'node:fs';
const load = (s) => JSON.parse(readFileSync(new URL(`./.data/max/${s}.json`, import.meta.url)));
const pct = (z) => `${z >= 0 ? '+' : ''}${(z * 100).toFixed(1)}%`;
const ibs = (y) => (y.h > y.l ? (y.c - y.l) / (y.h - y.l) : 0.5);
// Signal from `sig` bars, traded in `trade` bars (same dates). exit: 'next' = sell at the next close;
// 'ibsUp' = hold until a close in the top half of the day's range; 'aboveHigh' = until close > yesterday's high.
function run(sig, trade, from, to, { th = 0.2, exit = 'next', cost = 0.0002, lev = 1, drag = 0 } = {}) {
  const T = new Map(trade.map((y, i) => [y.d, i]));
  let v = 1, peak = 1, dd = 0, inPos = false, days = 0, held = 0, buys = 0; const yr = {}, rets = [];
  for (let i = 1; i < sig.length; i++) {
    const d = sig[i].d; if (d < from || d > to) continue; const ti = T.get(d), tp = T.get(sig[i - 1].d);
    if (ti == null || tp == null) continue;
    let r = 0;
    if (inPos) { r = lev * (trade[ti].c / trade[tp].c - 1) - drag / 252; held++; }
    const y = sig[i]; let next = inPos;
    if (inPos) next = exit === 'next' ? false : exit === 'ibsUp' ? !(ibs(y) > 0.5) : !(y.c > sig[i - 1].h);
    if (!next && ibs(y) < th) next = true; // a new weak close: (stay) in
    if (next !== inPos) { r -= cost; if (next) buys++; }
    inPos = next; v *= 1 + r; days++; rets.push(r);
    yr[d.slice(0, 4)] = (yr[d.slice(0, 4)] ?? 1) * (1 + r);
    peak = Math.max(peak, v); dd = Math.max(dd, 1 - v / peak);
  }
  const yrs = days / 252, m = rets.reduce((a, b) => a + b, 0) / rets.length, sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / rets.length);
  return { cagr: v ** (1 / yrs) - 1, dd, calmar: dd ? (v ** (1 / yrs) - 1) / dd : 0, inv: held / days, buys: buys / yrs, t: m / (sd / Math.sqrt(rets.length)), yr, mult: v };
}
const hold = (b, from, to) => { const s = b.filter((y) => y.d >= from && y.d <= to); let pk = 0, dd = 0; for (const y of s) { pk = Math.max(pk, y.c); dd = Math.max(dd, 1 - y.c / pk); } const yrs = s.length / 252; return { cagr: (s.at(-1).c / s[0].c) ** (1 / yrs) - 1, dd }; };
const Q = load('QQQ'), SP = load('SPY');
const D = ['1999-03-11', '2012-12-31'], J = ['2013-01-01', '2026-12-31'];
console.log('1. Neighbouring settings on QQQ (cost 0.02%): design 1999-2012 | judge 2013-2026');
for (const exit of ['next', 'ibsUp', 'aboveHigh']) for (const th of [0.1, 0.15, 0.2, 0.25, 0.3]) {
  const a = run(Q, Q, ...D, { th, exit }), b = run(Q, Q, ...J, { th, exit });
  console.log(`   IBS<${th.toFixed(2)} exit ${exit.padEnd(9)} ${pct(a.cagr).padStart(7)}/yr dd ${(a.dd * 100).toFixed(0).padStart(2)}% | ${pct(b.cagr).padStart(7)}/yr dd ${(b.dd * 100).toFixed(0).padStart(2)}% c ${b.calmar.toFixed(2)} in ${(b.inv * 100).toFixed(0)}% t=${b.t.toFixed(1)}`);
}
console.log('\n2. Costs (IBS<0.2, sell next close), judge 2013-2026:');
for (const cost of [0, 0.0002, 0.0005, 0.001]) { const b = run(Q, Q, ...J, { cost }); console.log(`   ${(cost * 100).toFixed(2)}% per buy or sell: ${pct(b.cagr)}/yr, worst ${(b.dd * 100).toFixed(0)}%`); }
console.log('\n3. Year by year on QQQ: the rule vs just holding QQQ');
const all = run(Q, Q, '1999-03-11', '2026-12-31'); let wins = 0, beat = 0, n = 0; const rows = [];
for (const [y, g] of Object.entries(all.yr)) { const s = Q.filter((z) => z.d.startsWith(y)); const h = s.at(-1).c / Q[Q.indexOf(s[0]) - 1 >= 0 ? Q.indexOf(s[0]) - 1 : 0].c; n++; if (g > 1) wins++; if (g > h) beat++; rows.push(`${y} ${pct(g - 1).padStart(6)} (hold ${pct(h - 1)})`); }
for (let i = 0; i < rows.length; i += 4) console.log('   ' + rows.slice(i, i + 4).map((r) => r.padEnd(30)).join(''));
console.log(`   Rule made money in ${wins} of ${n} years; beat holding in ${beat}.`);
console.log('\n4. Same rule on other funds (judge 2013-2026; IWM, XLK from 2013):');
for (const s of ['SPY', 'IWM', 'XLK', 'XLF', 'XLE']) { const b = load(s); const a = run(b, b, ...D), c = run(b, b, ...J); console.log(`   ${s.padEnd(4)} design ${pct(a.cagr)}/yr | judge ${pct(c.cagr)}/yr dd ${(c.dd * 100).toFixed(0)}% (hold ${pct(hold(b, ...J).cagr)}/yr)`); }
console.log('\n5. Traded in funds a small account can buy (signal from the big fund, real prices of the cheap one):');
for (const [sig, tr, from, lab] of [['QQQ', 'QQQM', '2020-10-20', 'QQQM ($279 a share)'], ['QQQ', 'TQQQ', '2010-03-01', 'TQQQ, 3x Nasdaq ($54 a share)'], ['SPY', 'SPYM', '2006-01-03', 'SPYM ($81 a share)'], ['SPY', 'UPRO', '2009-07-01', 'UPRO, 3x S&P']]) {
  const a = load(sig), b = load(tr), r = run(a, b, from, '2026-12-31', { cost: tr.length === 4 && tr.startsWith('T') || tr === 'UPRO' ? 0.0005 : 0.0003 }), h = hold(b, from, '2026-12-31');
  const r21 = run(a, b, '2021-01-01', '2026-12-31', { cost: 0.0005 }), h21 = hold(b, '2021-01-01', '2026-12-31');
  console.log(`   ${lab.padEnd(30)} since ${from.slice(0, 4)}: rule ${pct(r.cagr)}/yr worst ${(r.dd * 100).toFixed(0)}% (hold ${pct(h.cagr)}/yr worst ${(h.dd * 100).toFixed(0)}%) | 2021-26: rule ${pct(r21.cagr)}/yr worst ${(r21.dd * 100).toFixed(0)}% (hold ${pct(h21.cagr)}/yr worst ${(h21.dd * 100).toFixed(0)}%)`);
}
const t3d = run(Q, Q, ...D, { lev: 3, drag: 0.05, cost: 0.0005 }); console.log(`   3x Nasdaq simulated 1999-2012 (dot-com crash, 2008): rule ${pct(t3d.cagr)}/yr worst ${(t3d.dd * 100).toFixed(0)}%`);
