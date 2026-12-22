// Batch 1: one-fund rules on SPY / QQQ. Each day has two parts: overnight (yesterday's close -> today's
// open) and daytime (open -> close). A rule decides how much is invested in each part using only what was
// known at that moment. Costs are charged on every change.
import { readFileSync } from 'node:fs';
const load = (s) => JSON.parse(readFileSync(new URL(`./.data/max/${s}.json`, import.meta.url)));
const COST = Number(process.env.COST ?? 0.0002); // per buy or sell, as a share of the trade
const sma = (a, n, i) => { if (i < n - 1) return null; let s = 0; for (let k = i - n + 1; k <= i; k++) s += a[k]; return s / n; };
function prep(b) {
  const c = b.map((x) => x.c), n = b.length, x = { c, s5: [], s50: [], s150: [], s200: [], rsi2: [], ibs: [], tom: [] };
  for (let i = 0; i < n; i++) { x.s5[i] = sma(c, 5, i); x.s50[i] = sma(c, 50, i); x.s150[i] = sma(c, 150, i); x.s200[i] = sma(c, 200, i); x.ibs[i] = b[i].h > b[i].l ? (b[i].c - b[i].l) / (b[i].h - b[i].l) : 0.5; }
  let g = 0, l = 0; for (let i = 1; i < n; i++) { const d = c[i] - c[i - 1]; g = (g * 1 + Math.max(d, 0)) / 2; l = (l * 1 + Math.max(-d, 0)) / 2; x.rsi2[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
  // Turn of month: the last trading day of a month and the first 3 of the next.
  for (let i = 0; i < n; i++) { const m = b[i].d.slice(0, 7); const last = i + 1 < n && b[i + 1].d.slice(0, 7) !== m; let k = 0; while (i - k - 1 >= 0 && b[i - k - 1].d.slice(0, 7) === m) k++; x.tom[i] = last || k < 3; }
  return x;
}
// Each rule: (i, b, x, st) -> [overnight position into day i, daytime position on day i]. Only bars < i (and b[i].o for daytime) may be used.
const up = (x, j) => x.s200[j] != null && x.c[j] > x.s200[j];
const RULES = {
  'Hold': () => [1, 1],
  'Hold above 200-day avg': (i, b, x) => { const p = up(x, i - 1) ? 1 : 0; return [p, p]; },
  'Grok thirds (50/150/200)': (i, b, x) => { const j = i - 1; if (x.s200[j] == null) return [0, 0]; const p = [x.s50[j], x.s150[j], x.s200[j]].filter((a) => x.c[j] > a).length / 3; return [p, p]; },
  'Overnight only': () => [1, 0],
  'Overnight only, above 200-day': (i, b, x) => [up(x, i - 1) ? 1 : 0, 0],
  'Daytime only (day trade the fund)': () => [0, 1],
  'Turn of month': (i, b, x) => { const p = x.tom[i] ? 1 : 0; return [p, p]; },
  'Weak close (IBS<0.2) -> hold 1 day': (i, b, x) => { const p = x.ibs[i - 1] < 0.2 ? 1 : 0; return [p, p]; },
  'Weak close + above 200-day': (i, b, x) => { const p = x.ibs[i - 1] < 0.2 && up(x, i - 1) ? 1 : 0; return [p, p]; },
  'RSI-2 dip (<10) above 200-day, sell > 5-day avg': (i, b, x, st) => {
    const j = i - 1;
    if (st.in && x.c[j] > x.s5[j]) st.in = false;
    if (!st.in && x.rsi2[j] < 10 && up(x, j)) st.in = true;
    const p = st.in ? 1 : 0; return [p, p];
  },
  'Gap down >0.5%: buy open, sell close': (i, b) => [0, b[i].o / b[i - 1].c - 1 < -0.005 ? 1 : 0],
  'Gap up >0.5%: buy open, sell close': (i, b) => [0, b[i].o / b[i - 1].c - 1 > 0.005 ? 1 : 0],
  'Hold above 200-day + weak-close dips below it': (i, b, x) => { const p = up(x, i - 1) || x.ibs[i - 1] < 0.2 ? 1 : 0; return [p, p]; },
};
export function run(b, x, rule, from, to, { lev = 1, drag = 0, cost = COST } = {}) {
  let v = 1, peak = 1, dd = 0, prev = 0, days = 0, inv = 0, trades = 0; const st = {};
  const i0 = b.findIndex((y) => y.d >= from); let i1 = b.findLastIndex((y) => y.d <= to);
  for (let i = Math.max(i0, 201); i <= i1; i++) {
    const [on, dayP] = rule(i, b, x, st);
    const ron = b[i].o / b[i - 1].c - 1, rin = b[i].c / b[i].o - 1;
    v *= 1 - Math.abs(on - prev) * cost; trades += Math.abs(on - prev) > 0 ? 0.5 : 0;
    v *= 1 + lev * on * ron;
    v *= 1 - Math.abs(dayP - on) * cost; trades += Math.abs(dayP - on) > 0 ? 0.5 : 0;
    v *= 1 + lev * dayP * rin - drag / 252 * (on + dayP) / 2;
    prev = dayP; days++; inv += (on + dayP) / 2;
    peak = Math.max(peak, v); dd = Math.max(dd, 1 - v / peak);
  }
  const yrs = days / 252, cagr = v ** (1 / yrs) - 1;
  return { cagr, dd, calmar: dd ? cagr / dd : 0, inv: inv / days, tpy: trades / yrs, mult: v };
}
const pct = (z) => `${z >= 0 ? '+' : ''}${(z * 100).toFixed(1)}%`;
const PER = [['Design 1999-2012', '1999-03-10', '2012-12-31'], ['Judge 2013-2026', '2013-01-01', '2026-12-31'], ['Recent 2021-2026', '2021-01-01', '2026-12-31']];
if (import.meta.url === `file://${process.argv[1]}`) {
  for (const sym of ['SPY', 'QQQ']) {
    const b = load(sym), x = prep(b);
    console.log(`\n${sym} (cost ${(COST * 100).toFixed(2)}% per buy or sell)    ${PER.map((p) => p[0].padEnd(29)).join('')}`);
    for (const [name, rule] of Object.entries(RULES)) {
      const r = PER.map(([, f, t]) => run(b, x, rule, f, t));
      console.log(`  ${name.padEnd(46)} ${r.map((z) => `${pct(z.cagr).padStart(6)}/yr dd ${(z.dd * 100).toFixed(0).padStart(2)}% c ${z.calmar.toFixed(2).padStart(5)}  `).join('')} in ${(r[1].inv * 100).toFixed(0)}% of time, ${r[1].tpy.toFixed(0)} trades/yr`);
    }
  }
  // 3x funds, simulated from the index (3x daily moves minus ~5%/yr fees and borrowing); checked against real TQQQ.
  const q = load('QQQ'), qx = prep(q), t = load('TQQQ'); const real = t.at(-1).c / t.find((y) => y.d >= '2011-01-03').c;
  const sim = run(q, qx, RULES.Hold, '2011-01-03', '2026-12-31', { lev: 3, drag: 0.05 });
  console.log(`\nCheck: real TQQQ 2011-2026 grew ${real.toFixed(0)}x; simulated 3x Nasdaq grew ${sim.mult.toFixed(0)}x`);
  for (const sym of ['SPY', 'QQQ']) {
    const b = load(sym), x = prep(b);
    console.log(`${sym} 3x fund:`);
    for (const name of ['Hold', 'Hold above 200-day avg', 'Grok thirds (50/150/200)']) {
      const r = PER.map(([, f, tt]) => run(b, x, RULES[name], f, tt, { lev: 3, drag: 0.05 }));
      console.log(`  ${name.padEnd(46)} ${r.map((z) => `${pct(z.cagr).padStart(6)}/yr dd ${(z.dd * 100).toFixed(0).padStart(2)}% c ${z.calmar.toFixed(2).padStart(5)}  `).join('')}`);
    }
  }
}
