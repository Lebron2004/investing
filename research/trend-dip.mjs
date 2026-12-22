import { readFileSync } from 'node:fs';
const load = (s) => JSON.parse(readFileSync(new URL(`./.data/max/${s}.json`, import.meta.url)));
const pct = (z) => `${z >= 0 ? '+' : ''}${(z * 100).toFixed(1)}%`;
// In (close to close) when yesterday's close was above the 200-day average, or yesterday closed weak (IBS < th).
function run(b, from, to, { th = 0.2, cost = 0.0002, avg = 200 } = {}) {
  const c = b.map((y) => y.c); let v = 1, pk = 1, dd = 0, pos = 0, days = 0, inv = 0, sw = 0; const yr = {};
  for (let i = avg + 1; i < b.length; i++) {
    const d = b[i].d; const j = i - 1; let s = 0; for (let k = j - avg + 1; k <= j; k++) s += c[k];
    const ibs = b[j].h > b[j].l ? (b[j].c - b[j].l) / (b[j].h - b[j].l) : 0.5;
    const want = c[j] > s / avg || ibs < th ? 1 : 0;
    if (d < from || d > to) { pos = want; continue; }
    let r = want * (c[i] / c[j] - 1); if (want !== pos) { r -= cost; sw++; } pos = want;
    v *= 1 + r; days++; inv += want; yr[d.slice(0, 4)] = (yr[d.slice(0, 4)] ?? 1) * (1 + r); pk = Math.max(pk, v); dd = Math.max(dd, 1 - v / pk);
  }
  return { cagr: v ** (252 / days) - 1, dd, mult: v, inv: inv / days, spy: sw / (days / 252), yr };
}
const hold = (b, from, to) => { const s = b.filter((y) => y.d >= from && y.d <= to); let pk = 0, dd = 0; const yr = {}; let prev = b[b.indexOf(s[0]) - 1].c; for (const y of s) { pk = Math.max(pk, y.c); dd = Math.max(dd, 1 - y.c / pk); yr[y.d.slice(0, 4)] = (yr[y.d.slice(0, 4)] ?? 1) * (y.c / prev); prev = y.c; } return { cagr: (s.at(-1).c / b[b.indexOf(s[0]) - 1].c) ** (252 / s.length) - 1, dd, mult: s.at(-1).c / b[b.indexOf(s[0]) - 1].c, yr }; };
for (const sym of ['QQQ', 'SPY']) {
  const b = load(sym); console.log(`\n${sym}: "hold above the 200-day, buy weak closes below it" vs just holding`);
  for (const [lab, f, t] of [['1999-2012', '1999-03-11', '2012-12-31'], ['2013-2026', '2013-01-01', '2026-12-31'], ['2021-2026', '2021-01-01', '2026-12-31'], ['2024-2026', '2024-01-25', '2026-12-21']]) {
    const r = run(b, f, t), h = hold(b, f, t);
    console.log(`  ${lab}: rule ${pct(r.cagr).padStart(6)}/yr worst ${(r.dd * 100).toFixed(0)}%, $10k -> $${Math.round(10000 * r.mult).toLocaleString()} | hold ${pct(h.cagr).padStart(6)}/yr worst ${(h.dd * 100).toFixed(0)}%, $10k -> $${Math.round(10000 * h.mult).toLocaleString()} | in ${(r.inv * 100).toFixed(0)}%, ${r.spy.toFixed(0)} switches/yr`);
  }
  const r = run(b, '1999-03-11', '2026-12-31'), h = hold(b, '1999-03-11', '2026-12-31');
  const ys = Object.keys(r.yr); const beat = ys.filter((y) => r.yr[y] >= h.yr[y] - 0.005).length, worse = ys.filter((y) => r.yr[y] < h.yr[y] - 0.05);
  console.log(`  Year by year: within 0.5% of holding or better in ${beat} of ${ys.length} years; >5% behind in ${worse.length}: ${worse.map((y) => `${y} (${pct(r.yr[y] - 1)} vs ${pct(h.yr[y] - 1)})`).join(', ')}`);
  console.log(`  Neighbours 2013-2026: ${[[0.1, 200], [0.3, 200], [0.2, 150], [0.2, 250]].map(([th, avg]) => `IBS<${th}/${avg}d ${pct(run(b, '2013-01-01', '2026-12-31', { th, avg }).cagr)}`).join(', ')}; at 0.05% cost ${pct(run(b, '2013-01-01', '2026-12-31', { cost: 0.0005 }).cagr)}/yr`);
}
