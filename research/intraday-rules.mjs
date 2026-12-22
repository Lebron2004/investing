// Batch 3: intraday rules on hourly bars (Jan 2024 - Dec 2026). Price at a time = open of the hourly bar
// starting then; 4:00pm = close of the 3:30pm bar. Every trade opens and closes the same day.
import { readFileSync, readdirSync } from 'node:fs';
import { UNIVERSE } from '../public/js/lib/universe.js';
const dir = new URL('./.data/hourly/', import.meta.url);
const H = Object.fromEntries(readdirSync(dir).map((f) => { const j = JSON.parse(readFileSync(new URL(f, dir))); return [j.symbol, j.hours]; }));
const STOCKS = UNIVERSE.filter((u) => u.sector !== 'ETF').map((u) => u.symbol);
const DAYS = Object.keys(H.SPY).sort().filter((d) => H.SPY[d].length === 7);
const T = { '9:30': 570, '10:30': 630, '11:30': 690, '12:30': 750, '1:30': 810, '2:30': 870, '3:30': 930 };
const px = (sym, day, at) => { const b = H[sym][day]; if (!b) return null; if (at === 'close') return b.find((x) => x[0] === 930)?.[4] ?? null; return b.find((x) => x[0] === T[at])?.[1] ?? null; };
const prevDay = Object.fromEntries(DAYS.map((d, i) => [d, DAYS[i - 1]]));
const pclose = (sym, day) => (prevDay[day] ? px(sym, prevDay[day], 'close') : null);
const vol = {}; // average absolute daily move over the last 20 sessions (a stock's normal move)
for (const s of [...STOCKS, 'SPY', 'QQQ']) { vol[s] = {}; const r = []; for (const d of DAYS) { const a = pclose(s, d), b = px(s, d, 'close'); vol[s][d] = r.length >= 20 ? r.slice(-20).reduce((x, y) => x + y, 0) / 20 : null; if (a && b) r.push(Math.abs(b / a - 1)); } }
// Rule(day) -> [sym, enterAt, exitAt] or null.
const fund = (sym) => ({
  [`${sym}: up from yesterday by 10:30 -> buy 3:30, sell 4:00`]: (d) => { const a = pclose(sym, d), b = px(sym, d, '10:30'); return a && b > a ? [sym, '3:30', 'close'] : null; },
  [`${sym}: up from yesterday by 3:30 -> buy 3:30, sell 4:00`]: (d) => { const a = pclose(sym, d), b = px(sym, d, '3:30'); return a && b > a ? [sym, '3:30', 'close'] : null; },
  [`${sym}: up from yesterday by 10:30 -> buy 10:30, sell 4:00`]: (d) => { const a = pclose(sym, d), b = px(sym, d, '10:30'); return a && b > a ? [sym, '10:30', 'close'] : null; },
  [`${sym}: down from yesterday by 10:30 -> buy 10:30, sell 4:00`]: (d) => { const a = pclose(sym, d), b = px(sym, d, '10:30'); return a && b < a ? [sym, '10:30', 'close'] : null; },
  [`${sym}: every day buy 3:30, sell 4:00`]: () => [sym, '3:30', 'close'],
  [`${sym}: every day buy 9:30, sell 10:30`]: () => [sym, '9:30', '10:30'],
});
const firstHour = (s, d) => { const a = pclose(s, d), b = px(s, d, '10:30'), v = vol[s][d]; return a && b && v ? (b / a - 1) / v : null; };
const pick = (d, key, filt = () => true) => { let best = null, bv = Infinity; for (const s of STOCKS) { const z = firstHour(s, d); if (z == null || !filt(s, d, z)) continue; const k = key(z); if (k < bv) { bv = k; best = s; } } return best; };
const STOCK = {
  'Stocks: biggest first-hour gainer -> buy 10:30, sell 4:00': (d) => { const s = pick(d, (z) => -z); return s && [s, '10:30', 'close']; },
  'Stocks: biggest first-hour loser -> buy 10:30, sell 4:00': (d) => { const s = pick(d, (z) => z); return s && [s, '10:30', 'close']; },
  'Stocks: biggest gainer, only if SPY up too': (d) => { const sp = firstHour('SPY', d); if (!(sp > 0)) return null; const s = pick(d, (z) => -z); return s && [s, '10:30', 'close']; },
  'Stocks: biggest gainer -> buy 3:30, sell 4:00': (d) => { const s = pick(d, (z) => -z); return s && [s, '3:30', 'close']; },
};
function run(rule, from, to, cost) {
  let v = 1, peak = 1, dd = 0, n = 0, wins = 0; const r = [];
  const days = DAYS.filter((d) => d >= from && d <= to);
  for (const d of days) {
    const p = rule(d); if (!p) { r.push(0); continue; }
    const [s, a, b] = p, e = px(s, d, a), x = px(s, d, b); if (!e || !x) { r.push(0); continue; }
    const g = (x * (1 - cost)) / (e * (1 + cost)) - 1; v *= 1 + g; n++; if (g > 0) wins++; r.push(g);
    peak = Math.max(peak, v); dd = Math.max(dd, 1 - v / peak);
  }
  const yrs = days.length / 252, m = r.reduce((a, b) => a + b, 0) / r.length, sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length);
  return { cagr: v ** (1 / yrs) - 1, dd, n, win: n ? wins / n : 0, t: sd ? m / (sd / Math.sqrt(r.length)) : 0, gross: 0 };
}
const pct = (z) => `${z >= 0 ? '+' : ''}${(z * 100).toFixed(1)}%`;
const half = Math.floor(DAYS.length / 2);
const PER = [['Design', DAYS[1], DAYS[half - 1]], ['Judge', DAYS[half], DAYS.at(-1)]];
console.log(`Design ${PER[0][1]} to ${PER[0][2]}, judge ${PER[1][1]} to ${PER[1][2]}`);
for (const [label, rules, cost] of [['FUNDS (0.02% per buy or sell)', { ...fund('SPY'), ...fund('QQQ') }, 0.0002], ['STOCKS (0.05% per buy or sell)', STOCK, 0.0005]]) {
  console.log(`\n${label}`);
  for (const [name, rule] of Object.entries(rules)) {
    const r = PER.map(([, f, t]) => run(rule, f, t, cost)), z = run(rule, PER[0][1], PER[1][2], 0);
    console.log(`  ${name.padEnd(58)} ${r.map((q, i) => `${PER[i][0]} ${pct(q.cagr).padStart(7)}/yr dd ${(q.dd * 100).toFixed(0).padStart(2)}% win ${(q.win * 100).toFixed(0)}% t=${q.t.toFixed(1).padStart(4)}`).join('  |  ')}  | no costs: ${pct(z.cagr)}/yr`);
  }
}
