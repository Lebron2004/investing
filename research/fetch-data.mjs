// Downloads the price data the research scripts use into research/.data (not committed):
//   hourly/  2 years of hourly bars (Yahoo's hourly limit) + 6 years of daily bars, for the bot's 150 stocks
//   m5/      the last 60 days of 5-minute bars (Yahoo's 5-minute limit)
//   max/     full daily history (dividend-adjusted) for the stocks, SPY, QQQ, IWM, cheap and 3x funds, VIX
// Run from the repo folder:  NODE_USE_ENV_PROXY=1 node research/fetch-data.mjs [--fresh]
// Files already there are kept unless --fresh is given.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { UNIVERSE } from '../public/js/lib/universe.js';
import { nyDayMinute, fetchIntradayDays } from '../lib/replay-data.js';

const fresh = process.argv.includes('--fresh');
const dir = (d) => new URL(`./.data/${d}/`, import.meta.url);
for (const d of ['hourly', 'm5', 'max']) await mkdir(dir(d), { recursive: true });
const STOCKS = [...new Set([...UNIVERSE.map((u) => u.symbol), 'SPY'])];
const EXTRA = ['QQQ', 'IWM', 'SPYM', 'QQQM', 'SSO', 'QLD', 'TQQQ', 'UPRO', 'SH', '^VIX'];

async function chart(sym, qs) {
  for (let k = 0; k < 4; k++) {
    try {
      const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?${qs}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000) });
      if (res.ok) return (await res.json()).chart.result[0];
      if (res.status === 404) return null;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 1500 * (k + 1)));
  }
  return null;
}
const have = async (f) => !fresh && (await readFile(f).then(() => true, () => false));
async function each(list, job, label) {
  const q = [...list], bad = []; let ok = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (q.length) { const s = q.shift(); try { if (await job(s)) ok++; else bad.push(s); } catch { bad.push(s); } } }));
  console.log(`${label}: ${ok}/${list.length}${bad.length ? `, failed: ${bad.join(', ')}` : ''}`);
}

await each(STOCKS, async (sym) => {
  const f = new URL(`${sym}.json`, dir('hourly'));
  if (await have(f)) return true;
  const [h, d] = [await chart(sym, 'range=730d&interval=1h&includePrePost=false'), await chart(sym, 'range=6y&interval=1d&includePrePost=false')];
  if (!h?.timestamp || !d?.timestamp) return false;
  const hq = h.indicators.quote[0], dq = d.indicators.quote[0], hours = {};
  h.timestamp.forEach((t, i) => {
    const v = [hq.open[i], hq.high[i], hq.low[i], hq.close[i]];
    if (v.some((x) => x == null)) return;
    const { day, m } = nyDayMinute(t * 1000);
    if (m >= 570 && m < 960) (hours[day] ??= []).push([m, ...v.map((x) => Math.round(x * 1e4) / 1e4)]);
  });
  const candles = d.timestamp.map((t, i) => ({ t: t * 1000, open: dq.open[i], high: dq.high[i], low: dq.low[i], close: dq.close[i], volume: dq.volume[i] })).filter((c) => c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0);
  await writeFile(f, JSON.stringify({ symbol: sym, hours, candles }));
  return true;
}, 'hourly + 6-year daily');

await each(STOCKS, async (sym) => {
  const f = new URL(`${sym}.json`, dir('m5'));
  if (await have(f)) return true;
  let d = {};
  for (let k = 0; k < 3 && !Object.keys(d).length; k++) d = await fetchIntradayDays(sym);
  if (!Object.keys(d).length) return false;
  await writeFile(f, JSON.stringify(d));
  return true;
}, '5-minute (60 days)');

await each([...STOCKS, ...EXTRA], async (sym) => {
  const f = new URL(`${sym.replace('^', '_')}.json`, dir('max'));
  if (await have(f)) return true;
  const r = await chart(sym, `period1=0&period2=${Math.floor(Date.now() / 1000)}&interval=1d&events=div,split`);
  if (!r?.timestamp) return false;
  const q = r.indicators.quote[0], adj = r.indicators.adjclose?.[0]?.adjclose || q.close, bars = [];
  r.timestamp.forEach((t, i) => {
    const [o, h, l, c, a, v] = [q.open[i], q.high[i], q.low[i], q.close[i], adj[i], q.volume[i]];
    if (!(o > 0 && h > 0 && l > 0 && c > 0 && a > 0)) return;
    const k = a / c; // dividend adjustment
    bars.push({ d: new Date(t * 1000).toISOString().slice(0, 10), o: o * k, h: h * k, l: l * k, c: a, v: v || 0, raw: c });
  });
  await writeFile(f, JSON.stringify(bars));
  return true;
}, 'full daily history');
