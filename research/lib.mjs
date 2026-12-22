// Shared pieces: data loading, walk-forward AI picks, hourly -> path bars, replay helpers and scores.
import { readFileSync, readdirSync } from 'node:fs';
import { UNIVERSE } from '../public/js/lib/universe.js';
import { samplesFor, standardize, trainLogistic } from '../public/js/lib/daymodel.js';
import { morningRecords } from '../lib/replay-data.js';
import { replay, DEFAULT_RULES } from '../public/js/lib/autopilot.js';

const dir = new URL('./.data/hourly/', import.meta.url), dir5 = new URL('./.data/m5/', import.meta.url);
export const DATA = Object.fromEntries(readdirSync(dir).map((f) => { const j = JSON.parse(readFileSync(new URL(f, dir))); return [j.symbol, j]; }));
export const M5 = Object.fromEntries(readdirSync(dir5).map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(new URL(f, dir5)))]));
export const SECTOR = Object.fromEntries(UNIVERSE.map((u) => [u.symbol, u.sector]));
const bench = DATA.SPY.candles;
export const SESSIONS = Object.keys(DATA.SPY.hours).sort().filter((d) => DATA.SPY.hours[d].length >= 6);
const members = UNIVERSE.filter((u) => DATA[u.symbol]).map((u) => ({ ...u, candles: DATA[u.symbol].candles }));

// --- The AI's picks, walk-forward: each month uses a model trained only on the 2 years that ended
// 40 sessions before the month (the site's model also holds out its newest 40 days).
const allDays = bench.map((c) => new Date(c.t).toISOString().slice(0, 10));
const rows = members.flatMap((s) => samplesFor(s.candles, bench));
const months = [...new Set(SESSIONS.map((d) => d.slice(0, 7)))];
export const RECORDS = {};
for (const mo of months) {
  const days = SESSIONS.filter((d) => d.startsWith(mo));
  const k = allDays.findIndex((d) => d >= days[0]);
  const cut = allDays[k - 40], from = allDays[Math.max(0, k - 40 - 504)];
  const train = rows.filter((r) => r.day >= from && r.day < cut);
  const norm = standardize(train.map((r) => r.x));
  const big = trainLogistic(train.map((r) => r.x), train.map((r) => r.big), norm);
  const recs = morningRecords(members, bench, { big, mean: norm.mean, std: norm.std }, days);
  for (const d of days) RECORDS[d] = recs[d].map(([symbol, prevClose, atr, pBig, dollarVol, flags]) => ({ symbol, sector: SECTOR[symbol], prevClose, atr, pBig, dollarVol, flags }));
}

// --- Hourly bar -> 3 path pieces: open -> low -> high -> close on an up hour, open -> high -> low ->
// close on a down hour. The bot's code checks each piece in order, so a breakout that reverses inside
// the hour still hits its stop. The 3:30pm bar's last piece is stamped 3:55pm (the bot's sell time).
export function pieces(hours) {
  const out = [];
  for (const [m, o, h, l, c] of hours) {
    const p = c >= o ? [o, l, h, c] : [o, h, l, c];
    const at = m === 930 ? [930, 940, 955] : [m, m + 20, m + 40];
    for (let i = 0; i < 3; i++) out.push([at[i], p[i], Math.max(p[i], p[i + 1]), Math.min(p[i], p[i + 1]), p[i + 1]]);
  }
  return out;
}
const memo = new Map();
const barsFor = (sym, day, kind) => {
  const key = `${kind}|${sym}|${day}`;
  if (!memo.has(key)) memo.set(key, kind === 'm5' ? M5[sym]?.[day] : DATA[sym]?.hours[day] ? pieces(DATA[sym].hours[day]) : undefined);
  return memo.get(key);
};
export function daysFor(list, kind = 'hour') {
  return list.filter((d) => RECORDS[d]?.length).map((day) => ({
    day, records: RECORDS[day], spy: barsFor('SPY', day, kind) || [],
    bars: new Proxy({}, { get: (_, sym) => (typeof sym === 'string' ? barsFor(sym, day, kind) : undefined) }),
  }));
}

// The live bot's settings: "let the bot decide" sizing, margin account, whole shares, auto-learn off here.
export const LIVE = { ...DEFAULT_RULES, autoSize: true, cashAccount: false, fractional: false, orMinutes: 60 };

// Scores like the contest: growth, yearly return, worst drop (on cash + shares held overnight at cost).
export function score(res, from, to) {
  const { account, stats } = res;
  let peak = account.startCash, dd = 0;
  for (const d of account.days) { const eq = d.endCash + (d.holding || []).reduce((t, p) => t + p.shares * p.entry, 0); peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak); }
  const yrs = (Date.parse(to) - Date.parse(from)) / (365.25 * 864e5) || 1e-9;
  const end = account.cash, cagr = (end / account.startCash) ** (1 / yrs) - 1;
  const R = account.trades.map((t) => t.R), mean = R.length ? R.reduce((a, b) => a + b, 0) / R.length : 0;
  const sd = R.length > 1 ? Math.sqrt(R.reduce((a, x) => a + (x - mean) ** 2, 0) / (R.length - 1)) : 0;
  return { end, ret: end / account.startCash - 1, cagr, dd, calmar: dd > 0 ? cagr / dd : 0, trades: stats.trades, win: stats.winRate, totalR: stats.totalR, avgR: mean, t: sd ? mean / (sd / Math.sqrt(R.length)) : 0, pf: stats.profitFactor };
}
export const run = (rules, list, kind) => replay(rules, daysFor(list, kind));
export function spyHold(from, to) {
  const c = bench.filter((x) => { const d = new Date(x.t).toISOString().slice(0, 10); return d >= from && d <= to; });
  let peak = 0, dd = 0; for (const x of c) { peak = Math.max(peak, x.close); dd = Math.max(dd, 1 - x.close / peak); }
  const yrs = (c.at(-1).t - c[0].t) / (365.25 * 864e5);
  return { ret: c.at(-1).close / c[0].open - 1, cagr: (c.at(-1).close / c[0].open) ** (1 / yrs) - 1, dd };
}
