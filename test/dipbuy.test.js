import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dipIndicators, replayDip, dipSignals, slotsFor } from '../public/js/lib/dipbuy.js';
import { dipText } from '../bot/runner.js';

// Trading days from 2026-01-01 (weekdays only), so the 200-day average has room to form.
const days = (n) => { const out = []; let t = Date.parse('2026-01-01T12:00:00Z'); while (out.length < n) { const d = new Date(t); if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10)); t += 864e5; } return out; };
const series = (symbol, closes, fund = true) => { const ds = days(closes.length); return { symbol, fund, bars: closes.map((close, i) => ({ day: ds[i], close })) }; };
// A steady uptrend, then two sharp down days, then a bounce.
const upThenDip = () => { const c = Array.from({ length: 230 }, (_, i) => 50 + i * 0.1); c.push(c.at(-1) * 0.97, c.at(-1) * 0.97 * 0.97, c.at(-1) * 0.97 * 0.97 * 1.04, c.at(-1) * 0.97 * 0.97 * 1.08); return c; };

test('indicators: simple averages and RSI-2', () => {
  const { trend, exitAvg, rsi } = dipIndicators([1, 2, 3, 4, 5, 6], { trendDays: 3, exitAvgDays: 2 });
  assert.deepEqual(trend, [null, null, 2, 3, 4, 5]);
  assert.deepEqual(exitAvg, [null, 1.5, 2.5, 3.5, 4.5, 5.5]);
  assert.equal(rsi[5], 100, 'only up days');
  const down = dipIndicators([10, 9, 8, 7]).rsi;
  assert.equal(down[3], 0, 'only down days');
});

test('buys an uptrend right after a sharp drop, sells on the bounce, whole shares with a 1¢ spread', () => {
  const s = series('XLP', upThenDip());
  const ds = s.bars.map((b) => b.day);
  const r = replayDip([s], { from: ds[200], startCash: 102 });
  assert.equal(r.trades.length, 1);
  const t = r.trades[0];
  assert.equal(t.buyDay, ds[230], 'bought at the close of the first sharp drop');
  assert.equal(t.sellDay, ds[232], 'held through the second drop, sold when it closed back above its 5-day average');
  const buy = s.bars[230].close + 0.01;
  assert.equal(t.shares, Math.floor(102 / buy));
  assert.equal(t.pl, Math.round(t.shares * (s.bars[232].close - 0.01 - buy) * 100) / 100);
  assert.ok(t.pl > 0);
  assert.equal(r.won, 1);
});

test('never buys a downtrend, honours the funds-only filter, and past days never change', () => {
  const falling = series('DOWN', Array.from({ length: 240 }, (_, i) => 100 - i * 0.2 - (i === 235 ? 5 : 0)));
  const ds = falling.bars.map((b) => b.day);
  assert.equal(replayDip([falling], { from: ds[200] }).trades.length, 0, 'below its 200-day average');
  const stock = series('ABC', upThenDip(), false);
  assert.equal(replayDip([stock], { from: ds[200], funds: true }).trades.length, 0);
  assert.equal(replayDip([stock], { from: ds[200] }).trades.length, 1);
  // Adding a later day doesn't rewrite what already happened.
  const short = series('XLP', upThenDip().slice(0, 233));
  const long = series('XLP', upThenDip());
  assert.deepEqual(replayDip([short], { from: ds[200] }).trades, replayDip([long], { from: ds[200] }).trades.slice(0, 1));
});

test('one position under $1,000, more as the account grows; signals list the deepest dips first', () => {
  assert.deepEqual([slotsFor(102), slotsFor(999), slotsFor(1000), slotsFor(25000)], [1, 1, 3, 5]);
  const a = series('AAA', upThenDip()), b = series('BBB', upThenDip().map((x, i) => (i === 230 ? x * 0.99 : x)));
  const day = a.bars[230].day;
  const sig = dipSignals([a, b], day);
  assert.deepEqual(sig.map((x) => x.symbol), ['BBB', 'AAA']);
  const r = replayDip([a, b], { from: a.bars[200].day, startCash: 102 });
  assert.equal(r.trades[0].symbol, 'BBB', 'the deeper dip is bought; one at a time');
  assert.equal(r.trades.length, 1);
  // A fixed number of slots: the $1,000 paper account always splits its cash 3 ways, even below $1,000.
  const three = replayDip([a, b], { from: a.bars[200].day, startCash: 990, slots: 3 });
  assert.deepEqual(three.trades.map((t) => t.symbol).sort(), ['AAA', 'BBB'], 'both dips bought');
  assert.ok(three.trades.every((t) => t.shares * t.buy < 990 / 2), 'neither buy takes the whole account (about a third each)');
  assert.equal(replayDip([a, b], { from: a.bars[200].day, startCash: 990 }).trades.length, 1, 'by account size, $990 holds just one');
});

test('the bot\'s paper-test line', () => {
  assert.match(dipText(null), /first results come after the next close/);
  const acct = (value, trades, positions, startCash = 102) => ({ startCash, value, ret: value / startCash - 1, trades, won: trades.filter((t) => t.pl > 0).length, positions });
  const d = { start: '2026-12-16', lastDay: '2026-12-18', startCash: 102, spy: { ret: 0.004 }, funds: acct(103.5, [{ pl: 1.5 }], [{ symbol: 'XLP' }]), all: acct(101, [], []) };
  assert.equal(dipText(d), 'Dip-buy paper test (pretend $102 since Dec 16, through Dec 18\'s close): funds only $103.50 (+1.5%, 1 trade, 1 won, holding XLP); funds + stocks $101.00 (−1.0%, 0 trades); S&P 500 +0.4%. Paper only: your real money keeps day trading.');
  d.big = acct(1012, [{ pl: 5 }, { pl: -2 }], [{ symbol: 'XLP' }, { symbol: 'AMD' }], 1000);
  assert.equal(dipText(d), 'Dip-buy paper test (pretend $102 since Dec 16, through Dec 18\'s close): funds only $103.50 (+1.5%, 1 trade, 1 won, holding XLP); funds + stocks $101.00 (−1.0%, 0 trades); pretend $1,000 in funds + stocks: $1012.00 (+1.2%, 2 trades, 1 won, holding XLP, AMD); S&P 500 +0.4%. Paper only: your real money keeps day trading.');
});
