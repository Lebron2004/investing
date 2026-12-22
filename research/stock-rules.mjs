// Batch 2: pick-the-best-candidates rules across many symbols (daily bars). Same overnight/daytime split.
import { readFileSync } from 'node:fs';
import { UNIVERSE } from '../public/js/lib/universe.js';
const load = (s) => JSON.parse(readFileSync(new URL(`./.data/max/${s}.json`, import.meta.url)));
const sma = (a, n, i) => { if (i < n - 1) return null; let s = 0; for (let k = i - n + 1; k <= i; k++) s += a[k]; return s / n; };
function prep(b) {
  const n = b.length, c = b.map((x) => x.c), x = { b, c, idx: new Map(b.map((y, i) => [y.d, i])), s5: [], s200: [], rsi2: [], ibs: [], atrp: [], ret1: [] };
  let tr = 0;
  for (let i = 0; i < n; i++) {
    x.s5[i] = sma(c, 5, i); x.s200[i] = sma(c, 200, i);
    x.ibs[i] = b[i].h > b[i].l ? (b[i].c - b[i].l) / (b[i].h - b[i].l) : 0.5;
    const t = i ? Math.max(b[i].h, c[i - 1]) - Math.min(b[i].l, c[i - 1]) : b[i].h - b[i].l;
    tr = i < 14 ? (tr * i + t) / (i + 1) : (tr * 13 + t) / 14; x.atrp[i] = tr / c[i];
    x.ret1[i] = i ? c[i] / c[i - 1] - 1 : 0;
  }
  let g = 0, l = 0; for (let i = 1; i < n; i++) { const d = c[i] - c[i - 1]; g = (g + Math.max(d, 0)) / 2; l = (l + Math.max(-d, 0)) / 2; x.rsi2[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
  return x;
}
const STOCKS = UNIVERSE.filter((u) => u.sector !== 'ETF').map((u) => u.symbol);
const ETFS = ['SPY', 'QQQ', 'IWM', 'XLK', 'XLC', 'XLY', 'XLP', 'XLF', 'XLV', 'XLI', 'XLE', 'XLU', 'XLRE', 'XLB'];
const DATA = Object.fromEntries([...new Set([...STOCKS, ...ETFS])].map((s) => [s, prep(load(s))]));
const DATES = load('SPY').map((y) => y.d);
const up = (x, j) => x.s200[j] != null && x.c[j] > x.s200[j];
const top = (arr, k, key) => arr.sort((a, b) => key(a) - key(b)).slice(0, k);
// Rules get (symbols, day t, state, k) and return { on: {sym: w}, day: {sym: w} }. j = yesterday's bar index.
const RULES = {
  'Equal-weight hold (benchmark)': (syms, t) => { const live = syms.filter((s) => DATA[s].idx.has(DATES[t]) && DATA[s].idx.get(DATES[t]) > 200); const w = 1 / live.length; const o = Object.fromEntries(live.map((s) => [s, w])); return { on: o, day: o }; },
  'Weak close (lowest IBS<0.2, above 200d): hold 1 day': (syms, t, st, k) => { const c = cands(syms, t, (x, j) => x.ibs[j] < 0.2 && up(x, j)); const p = top(c, k, ([s, x, j]) => x.ibs[j]); return both(p, k); },
  'Weak close, any trend': (syms, t, st, k) => { const c = cands(syms, t, (x, j) => x.ibs[j] < 0.2); return both(top(c, k, ([s, x, j]) => x.ibs[j]), k); },
  'RSI-2 dip (<5, above 200d), sell > 5-day avg': (syms, t, st, k) => {
    st.h ||= new Set();
    for (const s of [...st.h]) { const x = DATA[s], j = x.idx.get(DATES[t - 1]); if (j == null || x.c[j] > x.s5[j]) st.h.delete(s); }
    const c = top(cands(syms, t, (x, j) => x.rsi2[j] < 5 && up(x, j)).filter(([s]) => !st.h.has(s)), k, ([s, x, j]) => x.rsi2[j]);
    for (const [s] of c) if (st.h.size < k) st.h.add(s);
    const o = Object.fromEntries([...st.h].map((s) => [s, 1 / k])); return { on: o, day: o };
  },
  'Day trade: buy yesterday\'s worst (above 200d) at open': (syms, t, st, k) => ({ on: {}, day: w(top(cands(syms, t, (x, j) => up(x, j)), k, ([s, x, j]) => x.ret1[j] / x.atrp[j]), k) }),
  'Day trade: buy yesterday\'s best at open': (syms, t, st, k) => ({ on: {}, day: w(top(cands(syms, t, () => true), k, ([s, x, j]) => -x.ret1[j] / x.atrp[j]), k) }),
  'Day trade: buy biggest gap down (>2%) at open': (syms, t, st, k) => ({ on: {}, day: w(top(cands(syms, t, (x, j) => x.b[j + 1].o / x.c[j] - 1 < -0.02), k, ([s, x, j]) => x.b[j + 1].o / x.c[j]), k) }),
  'Day trade: buy biggest gap up (>2%) at open': (syms, t, st, k) => ({ on: {}, day: w(top(cands(syms, t, (x, j) => x.b[j + 1].o / x.c[j] - 1 > 0.02), k, ([s, x, j]) => -x.b[j + 1].o / x.c[j]), k) }),
  'Overnight: buy the day\'s worst at close, sell at open': (syms, t, st, k) => ({ on: w(top(cands(syms, t, () => true), k, ([s, x, j]) => x.ret1[j] / x.atrp[j]), k), day: {} }),
};
function cands(syms, t, ok) { const out = []; for (const s of syms) { const x = DATA[s], j = x.idx.get(DATES[t - 1]); if (j == null || j < 201 || x.idx.get(DATES[t]) !== j + 1) continue; if (ok(x, j)) out.push([s, x, j]); } return out; }
const w = (p, k) => Object.fromEntries(p.map(([s]) => [s, 1 / k]));
const both = (p, k) => { const o = w(p, k); return { on: o, day: o }; };
function run(syms, rule, from, to, k, cost) {
  let v = 1, peak = 1, dd = 0, prev = {}, days = 0, inv = 0, trades = 0, rets = []; const st = {};
  for (let t = DATES.findIndex((d) => d >= from); t < DATES.length && DATES[t] <= to; t++) {
    const { on, day } = rule(syms, t, st, k);
    const turn = (a, b) => { let s = 0; for (const z of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = Math.abs((a[z] || 0) - (b[z] || 0)); s += d; if (d && !(a[z] || 0)) trades++; } return s; };
    const r = (wts, f) => Object.entries(wts).reduce((a, [s, q]) => { const x = DATA[s], i = x.idx.get(DATES[t]); return a + q * f(x.b, i); }, 0);
    const v0 = v;
    v *= 1 - turn(prev, on) * cost; v *= 1 + r(on, (b, i) => b[i].o / b[i - 1].c - 1);
    v *= 1 - turn(on, day) * cost; v *= 1 + r(day, (b, i) => b[i].c / b[i].o - 1);
    prev = day; days++; inv += (Object.values(on).reduce((a, b) => a + b, 0) + Object.values(day).reduce((a, b) => a + b, 0)) / 2;
    rets.push(v / v0 - 1); peak = Math.max(peak, v); dd = Math.max(dd, 1 - v / peak);
  }
  const yrs = days / 252, cagr = v ** (1 / yrs) - 1, m = rets.reduce((a, b) => a + b, 0) / rets.length, sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / rets.length);
  return { cagr, dd, calmar: dd ? cagr / dd : 0, inv: inv / days, tpy: trades / yrs, t: m / (sd / Math.sqrt(rets.length)) };
}
const pct = (z) => `${z >= 0 ? '+' : ''}${(z * 100).toFixed(1)}%`;
const PER = [['Design 2010-2017', '2010-01-01', '2017-12-31'], ['Judge 2018-2026', '2018-01-01', '2026-12-31'], ['Recent 2021-2026', '2021-01-01', '2026-12-31']];
for (const [label, syms, cost, ks] of [['133 STOCKS', STOCKS, 0.0005, [1, 3]], ['14 INDEX AND SECTOR FUNDS', ETFS, 0.0003, [1, 3]]]) {
  console.log(`\n${label} (cost ${(cost * 100).toFixed(2)}% per buy or sell)   ${PER.map((p) => p[0].padEnd(30)).join('')}`);
  for (const [name, rule] of Object.entries(RULES)) for (const k of name.startsWith('Equal') ? [1] : ks) {
    const r = PER.map(([, f, t]) => run(syms, rule, f, t, k, name.startsWith('Equal') ? 0 : cost));
    console.log(`  ${(name + (name.startsWith('Equal') ? '' : ` [${k}]`)).padEnd(58)} ${r.map((z) => `${pct(z.cagr).padStart(7)}/yr dd ${(z.dd * 100).toFixed(0).padStart(2)}% c ${z.calmar.toFixed(2).padStart(5)} `).join(' ')} | judge: in ${(r[1].inv * 100).toFixed(0)}%, ${r[1].tpy.toFixed(0)} buys/yr, t=${r[1].t.toFixed(1)}`);
  }
}
