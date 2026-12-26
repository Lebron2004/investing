// Round 2 (Dec 26 2026): can the trend-and-dip rule avoid its losing whipsaws?
//   1. Volatility (VIX) filters: step aside while fear spikes, or buy weak closes only when fear is high.
//   2. A buffer band around the 200-day average, or a few closes in a row, before it switches.
// Contest method: each setting is chosen on the design years only (by yearly return / worst drop),
// then judged on 2013–2026, which it has never seen. Close-to-close, 0.02% per switch (0.05% checked).
import { readFileSync } from 'node:fs';
const load = (s) => JSON.parse(readFileSync(new URL(`./.data/max/${s}.json`, import.meta.url)));
const pct = (z) => `${z >= 0 ? '+' : ''}${(z * 100).toFixed(1)}%`;
const vix = load('_VIX'), vixBy = new Map(vix.map((b) => [b.d, b.c]));

function run(b, from, to, o = {}) {
  const { th = 0.2, avg = 200, cost = 0.0002, band = 0, confirm = 1, dipVix = 0, exitVix = Infinity, spike = Infinity } = o;
  const c = b.map((y) => y.c);
  let v = 1, pk = 1, dd = 0, pos = 0, days = 0, inv = 0, sw = 0, sum = 0, trend = false, up = 0, down = 0, vx = 20;
  const v10 = []; const yr = {};
  for (let i = 0; i < b.length; i++) {
    sum += c[i]; if (i >= avg) sum -= c[i - avg];
    vx = vixBy.get(b[i].d) ?? vx; v10.push(vx);
    if (i < avg) continue;
    const j = i - 1; // decide at yesterday's close, earn today's close-to-close move
    if (j < avg - 1) continue;
    const a = (sum - c[i] + (i >= avg ? c[i - avg] : 0)) / avg; // the 200-day average at close j
    up = c[j] > a ? up + 1 : 0; down = c[j] < a ? down + 1 : 0;
    if (!trend && c[j] > a * (1 + band) && up >= confirm) trend = true;
    else if (trend && c[j] < a * (1 - band) && down >= confirm) trend = false;
    const vj = v10[j], vAvg = v10.slice(Math.max(0, j - 9), j + 1).reduce((t, x) => t + x, 0) / Math.min(10, j + 1);
    const scared = vj >= exitVix || vj / vAvg >= spike;
    const ibs = b[j].h > b[j].l ? (b[j].c - b[j].l) / (b[j].h - b[j].l) : 0.5;
    const want = (trend && !scared) || (ibs < th && vj >= dipVix) ? 1 : 0;
    const d = b[i].d;
    if (d < from || d > to) { pos = want; continue; }
    let r = want * (c[i] / c[j] - 1); if (want !== pos) { r -= cost; sw++; } pos = want;
    v *= 1 + r; days++; inv += want; yr[d.slice(0, 4)] = (yr[d.slice(0, 4)] ?? 1) * (1 + r);
    pk = Math.max(pk, v); dd = Math.max(dd, 1 - v / pk);
  }
  const cagr = v ** (252 / days) - 1;
  return { cagr, dd, calmar: cagr / dd, mult: v, inv: inv / days, swYr: sw / (days / 252), yr };
}
function hold(b, from, to) {
  const s = b.filter((y) => y.d >= from && y.d <= to); let pk = 0, dd = 0, prev = b[b.indexOf(s[0]) - 1].c; const yr = {};
  for (const y of s) { pk = Math.max(pk, y.c); dd = Math.max(dd, 1 - y.c / pk); yr[y.d.slice(0, 4)] = (yr[y.d.slice(0, 4)] ?? 1) * (y.c / prev); prev = y.c; }
  const m = s.at(-1).c / b[b.indexOf(s[0]) - 1].c, cagr = m ** (252 / s.length) - 1;
  return { cagr, dd, calmar: cagr / dd, mult: m, yr };
}

const FAMILIES = {
  'Base rule (trend and dip)': [['as is', {}]],
  'Step aside when VIX is high': [25, 30, 35, 40].map((x) => [`VIX ≥ ${x}`, { exitVix: x }]),
  'Step aside when VIX jumps over its 10-day average': [1.2, 1.3, 1.5].map((x) => [`VIX ×${x}`, { spike: x }]),
  'Weak closes only when VIX is high': [15, 20, 25, 30].map((x) => [`VIX ≥ ${x}`, { dipVix: x }]),
  'Buffer band around the average': [0.005, 0.01, 0.02, 0.03].map((x) => [`±${(x * 100).toFixed(1)}%`, { band: x }]),
  'Closes in a row before switching': [2, 3, 5].map((x) => [`${x} closes`, { confirm: x }]),
};
const row = (r) => `${pct(r.cagr).padStart(6)}/yr, worst ${(r.dd * 100).toFixed(0).padStart(2)}%, score ${r.calmar.toFixed(2)}`;
const out = {};
for (const [sym, design] of [['QQQ', ['1999-03-11', '2012-12-31']], ['SPY', ['1994-01-01', '2012-12-31']]]) {
  const b = load(sym), judge = ['2013-01-01', '2026-12-31'];
  const h = [hold(b, ...design), hold(b, ...judge)];
  const base = [run(b, ...design), run(b, ...judge)];
  console.log(`\n${sym}  design ${design[0].slice(0, 4)}–2012 | judged 2013–2026 (never seen) | 2024–2026 | 2026`);
  console.log(`  ${'Just holding'.padEnd(46)} ${row(h[0])} | ${row(h[1])} | ${pct(hold(b, '2024-01-01', '2026-12-31').cagr)}/yr | ${pct(hold(b, '2026-01-01', '2026-12-31').mult - 1)}`);
  out[sym] = {};
  for (const [fam, list] of Object.entries(FAMILIES)) {
    console.log(`  ${fam}`);
    let best = null;
    for (const [lab, o] of list) {
      const d = run(b, ...design, o), j = run(b, ...judge, o), recent = run(b, '2024-01-01', '2026-12-31', o), y26 = run(b, '2026-01-01', '2026-12-31', o);
      if (!best || d.calmar > best.d.calmar) best = { lab, o, d, j };
      console.log(`    ${lab.padEnd(44)} ${row(d)} | ${row(j)} | ${pct(recent.cagr)}/yr | ${pct(y26.mult - 1)} | in ${(j.inv * 100).toFixed(0)}%, ${j.swYr.toFixed(0)} switches/yr`);
    }
    if (list.length > 1) {
      const ys = Object.keys(best.j.yr), better = ys.filter((y) => best.j.yr[y] > base[1].yr[y] + 0.005).length, worse = ys.filter((y) => best.j.yr[y] < base[1].yr[y] - 0.005).length;
      const dear = run(b, ...judge, { ...best.o, cost: 0.0005 });
      console.log(`    → picked on design years: ${best.lab}. Judged: ${pct(best.j.cagr)}/yr worst ${(best.j.dd * 100).toFixed(0)}% vs base ${pct(base[1].cagr)}/yr worst ${(base[1].dd * 100).toFixed(0)}%; better than base in ${better} of ${ys.length} years, worse in ${worse}; at 0.05% cost ${pct(dear.cagr)}/yr`);
      out[sym][fam] = { pick: best.lab, design: best.d.calmar, judged: { cagr: best.j.cagr, dd: best.j.dd }, base: { cagr: base[1].cagr, dd: base[1].dd }, better, worse };
    }
  }
}
console.log(`\n${JSON.stringify(out)}`);
