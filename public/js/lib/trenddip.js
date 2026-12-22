// Trend-and-dip paper test: the one rule that held up on years it was never designed on, when about
// 90 trading rules were tested in Dec 2026 (see research/README.md). Every day trade lost money after
// costs; this one doesn't day trade:
//   • Hold an index fund while it closes above its 200-day average.
//   • Below the average, hold it only for one day right after a weak close (the day closed in the
//     bottom 20% of its high–low range): such days tend to bounce.
// The signal comes from the big fund (SPY, QQQ); trades use a cheap fund that tracks the same index
// (SPYM, QQQM), in whole shares at the close. Pure functions: used by the site build, the page and tests.

export const TREND_DIP = { avg: 200, weak: 0.2, cost: 0.0002 };

// Where the close sits in the day's range: 0 = at the low, 1 = at the high.
export const closePlace = (b) => (b.high > b.low ? (b.close - b.low) / (b.high - b.low) : 0.5);

// What the rule wants after bar i closes. null until there are 200 days of prices.
export function trendDipSignal(bars, i, { avg = TREND_DIP.avg, weak = TREND_DIP.weak } = {}) {
  if (!bars[i] || i < avg - 1) return null;
  let s = 0;
  for (let k = i - avg + 1; k <= i; k++) s += bars[k].close;
  const average = s / avg, b = bars[i], place = closePlace(b), above = b.close > average;
  return { day: b.day, hold: above || place < weak, above, average, place, why: whyText(above, place < weak) };
}

const whyText = (above, weakClose) => (above ? 'above its 200-day average' : weakClose ? 'below its 200-day average, but it closed weak: hold for a day' : 'below its 200-day average');

/**
 * The same rule a few minutes before the close, from the live price (the bot's practice mode).
 * today: { price, high, low } so far today; past: { sum199 } (the last 199 closes added up, so
 * today's price completes the 200-day average) or, from an older website, { avg200 }.
 */
export function trendDipNow({ price, high, low } = {}, { sum199, avg200 } = {}, { avg = TREND_DIP.avg, weak = TREND_DIP.weak } = {}) {
  const average = sum199 > 0 ? (sum199 + price) / avg : avg200;
  if (!(price > 0) || !(average > 0)) return null;
  const place = closePlace({ high: Math.max(high || price, price), low: Math.min(low || price, price), close: price });
  const above = price > average;
  return { hold: above || place < weak, above, average, place, why: whyText(above, place < weak) };
}

/**
 * Replays the rule from `from` (decisions at each close on or after it) with whole shares.
 * signal: [{ day, high, low, close }] of the big fund; trade: [{ day, close }] of the fund that's traded.
 * Returns the paper account, its trades and what simply holding the traded fund did over the same days.
 */
export function replayTrendDip(signal, trade, { from, startCash, avg = TREND_DIP.avg, weak = TREND_DIP.weak, cost = TREND_DIP.cost } = {}) {
  const price = new Map(trade.map((b) => [b.day, b.close]));
  let cash = startCash, shares = 0, entry = 0, buyDay = null, peak = startCash, maxDrop = 0, first = null, last = null, sig = null;
  const trades = [];
  for (let i = 0; i < signal.length; i++) {
    const day = signal[i].day, px = price.get(day);
    if (day < from || !(px > 0)) continue;
    sig = trendDipSignal(signal, i, { avg, weak });
    if (!sig) continue;
    first ??= { day, px };
    if (sig.hold && !shares) {
      const n = Math.floor(cash / (px * (1 + cost)));
      if (n > 0) { shares = n; entry = px * (1 + cost); cash -= n * entry; buyDay = day; }
    } else if (!sig.hold && shares) {
      const exit = px * (1 - cost), pl = shares * (exit - entry);
      cash += shares * exit;
      trades.push({ buyDay, sellDay: day, shares, entry: r2(entry), exit: r2(exit), pl: r2(pl), why: sig.why });
      shares = 0;
    }
    const value = cash + shares * px;
    peak = Math.max(peak, value); maxDrop = Math.max(maxDrop, 1 - value / peak);
    last = { day, px, value };
  }
  const value = last ? last.value : startCash;
  return {
    startCash, value: r2(value), ret: value / startCash - 1, cash: r2(cash), maxDrop,
    position: shares ? { shares, entry: r2(entry), day: buyDay, price: last.px, pl: r2(shares * (last.px - entry)) } : null,
    trades, won: trades.filter((t) => t.pl > 0).length,
    hold: first && last ? { from: first.day, ret: last.px / first.px - 1 } : null,
    lastDay: last?.day ?? null, signal: sig,
  };
}

const r2 = (n) => Math.round(n * 100) / 100;
