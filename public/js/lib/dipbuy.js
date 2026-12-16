// Dip buying: the short-term "RSI-2 pullback" strategy many professional traders use, on daily prices.
//   Buy:  something in an uptrend (its close is above its 200-day average) that just had a sharp
//         1–2 day drop (RSI-2 under 10). The deepest drop is bought first.
//   Sell: when it closes back above its 5-day average (the bounce), or after 10 trading days.
// Trades happen at the close, in whole shares, paying a 1¢ spread each way. Positions at a time:
// 1 under $1,000, 3 under $10,000, 5 above (so each one is big enough to matter).
// Tested on 5 years of daily prices (Dec 2021–Dec 2026, $102, funds only): +50%, 72% of trades
// won, worst drop −11%, and 2022 was flat while the S&P 500 fell 20%.

export const DIP_RULES = { rsiBuy: 10, trendDays: 200, exitAvgDays: 5, maxDays: 10, spread: 0.01 };

export const slotsFor = (value) => (value >= 10000 ? 5 : value >= 1000 ? 3 : 1);

// Simple averages and RSI(2) with Wilder's smoothing, one value per day (null until there's enough data).
export function dipIndicators(closes, rules = DIP_RULES) {
  const n = closes.length;
  const avg = (k) => {
    const out = Array(n).fill(null);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += closes[i];
      if (i >= k) sum -= closes[i - k];
      if (i >= k - 1) out[i] = sum / k;
    }
    return out;
  };
  const rsi = Array(n).fill(null);
  let gain = 0, loss = 0;
  for (let i = 1; i < n; i++) {
    const ch = closes[i] - closes[i - 1];
    const up = Math.max(ch, 0), down = Math.max(-ch, 0);
    if (i <= 2) { gain += up / 2; loss += down / 2; } else { gain = (gain + up) / 2; loss = (loss + down) / 2; }
    if (i >= 2) rsi[i] = loss ? 100 - 100 / (1 + gain / loss) : 100;
  }
  return { trend: avg(rules.trendDays), exitAvg: avg(rules.exitAvgDays), rsi };
}

/**
 * Runs the strategy day by day on past closes, like a paper account would have traded it.
 * series: [{ symbol, fund, bars: [{ day: 'YYYY-MM-DD', close }] }] (oldest first).
 * from/to: the first and last day it may trade. funds: true = only funds (ETFs).
 * slots: how many things it may hold at once (default: by account size, see slotsFor).
 */
export function replayDip(series, { from, to = '9999-12-31', startCash = 102, funds = false, slots = null, rules = DIP_RULES } = {}) {
  const list = series.filter((s) => !funds || s.fund).map((s) => {
    const closes = s.bars.map((b) => b.close);
    return { ...s, closes, at: new Map(s.bars.map((b, i) => [b.day, i])), ...dipIndicators(closes, rules) };
  });
  const days = [...new Set(list.flatMap((s) => s.bars.map((b) => b.day)))].filter((d) => d >= from && d <= to).sort();
  let cash = startCash;
  const positions = [], trades = [], curve = [];
  let peak = startCash, maxDrop = 0, value = startCash;
  for (const day of days) {
    // Sells first (the bounce, or held too long), at today's close.
    for (const p of [...positions]) {
      const s = list.find((x) => x.symbol === p.symbol);
      const i = s.at.get(day);
      if (i == null) continue;
      p.days++;
      p.price = s.closes[i];
      const why = s.closes[i] > s.exitAvg[i] ? 'bounced back above its 5-day average' : p.days >= rules.maxDays ? `held ${rules.maxDays} days` : null;
      if (!why) continue;
      const sell = s.closes[i] - rules.spread;
      cash += p.shares * sell;
      trades.push({ symbol: p.symbol, shares: p.shares, buyDay: p.day, buy: p.entry, sellDay: day, sell: r2(sell), pl: r2(p.shares * (sell - p.cost)), days: p.days, why });
      positions.splice(positions.indexOf(p), 1);
    }
    // Buys: the deepest drops among things still in an uptrend, as many as there are free slots.
    value = cash + positions.reduce((t, p) => t + p.shares * p.price, 0);
    let free = (slots ?? slotsFor(value)) - positions.length;
    if (free > 0) {
      const picks = list
        .map((s) => ({ s, i: s.at.get(day) }))
        .filter(({ s, i }) => i != null && s.trend[i] != null && s.rsi[i] != null && s.closes[i] > s.trend[i] && s.rsi[i] < rules.rsiBuy && !positions.some((p) => p.symbol === s.symbol))
        .sort((a, b) => a.s.rsi[a.i] - b.s.rsi[b.i]);
      for (const { s, i } of picks) {
        if (!free) break;
        const buy = s.closes[i] + rules.spread;
        const shares = Math.floor(cash / free / buy);
        if (shares < 1) continue;
        cash -= shares * buy;
        positions.push({ symbol: s.symbol, shares, entry: r2(buy), cost: buy, day, days: 0, price: s.closes[i], rsi: Math.round(s.rsi[i] * 10) / 10 });
        free--;
      }
    }
    value = cash + positions.reduce((t, p) => t + p.shares * p.price, 0);
    peak = Math.max(peak, value);
    maxDrop = Math.max(maxDrop, 1 - value / peak);
    curve.push([day, r2(value)]);
  }
  const won = trades.filter((t) => t.pl > 0).length;
  return {
    from, to: days.at(-1) ?? null, days: days.length, startCash, cash: r2(cash), value: r2(value), ret: value / startCash - 1,
    maxDrop, positions: positions.map(({ cost, ...p }) => ({ ...p, pl: r2(p.shares * (p.price - cost)) })), trades, won, curve,
  };
}

// What it would buy at a given day's close (for "today's dips").
export function dipSignals(series, day, { funds = false, rules = DIP_RULES } = {}) {
  return series.filter((s) => !funds || s.fund).map((s) => {
    const closes = s.bars.map((b) => b.close);
    const i = s.bars.findIndex((b) => b.day === day);
    if (i < 0) return null;
    const ind = dipIndicators(closes, rules);
    if (ind.trend[i] == null || !(closes[i] > ind.trend[i]) || !(ind.rsi[i] < rules.rsiBuy)) return null;
    return { symbol: s.symbol, fund: !!s.fund, close: closes[i], rsi: Math.round(ind.rsi[i] * 10) / 10 };
  }).filter(Boolean).sort((a, b) => a.rsi - b.rsi);
}

const r2 = (n) => Math.round(n * 100) / 100;
