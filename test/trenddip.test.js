import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trendDipNow, closePlace, trendDipSignal, replayTrendDip } from '../public/js/lib/trenddip.js';
import { trendText } from '../bot/runner.js';

// Weekday trading days from 2026-01-01.
const days = (n) => { const out = []; let t = Date.parse('2026-01-01T12:00:00Z'); while (out.length < n) { const d = new Date(t); if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10)); t += 864e5; } return out; };
// Bars with a chosen close place in the day's range (0 = closed at the low, 1 = at the high).
const bars = (closes, places = []) => { const ds = days(closes.length); return closes.map((close, i) => { const p = places[i] ?? 0.5, range = close * 0.02; const low = close - p * range; return { day: ds[i], high: low + range, low, close }; }); };

test('close place: 0 at the low, 1 at the high, 0.5 with no range', () => {
  assert.equal(closePlace({ high: 10, low: 8, close: 8 }), 0);
  assert.equal(closePlace({ high: 10, low: 8, close: 10 }), 1);
  assert.equal(closePlace({ high: 9, low: 9, close: 9 }), 0.5);
});

test('signal: hold above the 200-day average; below it, only after a weak close', () => {
  const up = bars(Array.from({ length: 210 }, (_, i) => 100 + i));
  assert.equal(trendDipSignal(up, 198), null, 'needs 200 days');
  const s = trendDipSignal(up, 209);
  assert.equal(s.hold, true); assert.equal(s.above, true);
  const down = Array.from({ length: 210 }, (_, i) => 300 - i);
  const strong = bars(down), weak = bars(down, { 209: 0.1 });
  assert.equal(trendDipSignal(strong, 209).hold, false, 'below the average, normal close: cash');
  const w = trendDipSignal(weak, 209);
  assert.equal(w.hold, true, 'below the average, weak close: hold for a day');
  assert.equal(w.above, false);
  assert.match(w.why, /closed weak/);
});

test('replay: whole shares at the close, buys on a weak close below the average, sells the next normal close', () => {
  // Falling prices (below the average), a weak close on day 205, a bounce on day 206.
  const closes = Array.from({ length: 210 }, (_, i) => 300 - i);
  closes[206] = closes[205] * 1.03;
  const sig = bars(closes, { 205: 0.05 });
  const trade = sig.map((b) => ({ day: b.day, close: b.close / 10 })); // a cheaper fund on the same index
  const r = replayTrendDip(sig, trade, { from: sig[200].day, startCash: 202, cost: 0 });
  assert.equal(r.trades.length, 1);
  const t = r.trades[0];
  assert.equal(t.buyDay, sig[205].day);
  assert.equal(t.sellDay, sig[206].day);
  assert.equal(t.shares, Math.floor(202 / trade[205].close));
  assert.ok(t.pl > 0);
  assert.equal(r.won, 1);
  assert.equal(r.position, null, 'in cash again after the bounce');
  assert.equal(r.value, Math.round((202 + t.pl) * 100) / 100);
});

test('replay: holds through an uptrend, compares with holding, never buys a share it can\'t afford', () => {
  const sig = bars(Array.from({ length: 230 }, (_, i) => 100 + i * 0.5));
  const trade = sig.map((b) => ({ day: b.day, close: b.close * 2 }));
  const r = replayTrendDip(sig, trade, { from: sig[210].day, startCash: 1000, cost: 0 });
  assert.equal(r.trades.length, 0, 'never sold: the price stayed above its average');
  assert.ok(r.position && r.position.day === sig[210].day);
  assert.equal(r.position.shares, Math.floor(1000 / trade[210].close));
  assert.ok(Math.abs(r.hold.ret - (trade.at(-1).close / trade[210].close - 1)) < 1e-12);
  const poor = replayTrendDip(sig, trade, { from: sig[210].day, startCash: 100, cost: 0 });
  assert.equal(poor.position, null, 'one share costs more than the cash');
  assert.equal(poor.value, 100);
  const early = replayTrendDip(sig, trade, { from: sig[0].day, startCash: 1000, cost: 0 });
  assert.equal(early.position.day, sig[199].day, 'waits for 200 days of prices');
});

test('bot line: says what each paper account did, and waits for the first close', () => {
  assert.match(trendText(null), /first results/);
  const acct = { startCash: 202, value: 205.5, ret: 0.0173, trades: [{ pl: 3.5 }], won: 1, position: { shares: 2, day: '2026-12-22' }, hold: { ret: 0.01 }, signal: { hold: true, why: 'above its 200-day average' } };
  const line = trendText({ start: '2026-12-22', lastDay: '2026-12-23', sp: { fund: 'SPYM', ...acct }, nq: { fund: 'QQQM', ...acct, startCash: 1000, value: 990, ret: -0.01, position: null, signal: { hold: false, why: 'below its 200-day average: in cash' } } });
  assert.match(line, /SPYM \$205\.50 \(\+1\.7%/);
  assert.match(line, /holding 2 shares/);
  assert.match(line, /QQQM \$990\.00 \(−1\.0%/);
  assert.match(line, /in cash/);
  assert.match(line, /Paper only/);
});

test('trend-and-dip now: the live price completes the 200-day average', () => {
  const past = { sum199: 199 * 100 };
  const up = trendDipNow({ price: 110, high: 111, low: 108 }, past);
  assert.ok(up.hold && up.above);
  assert.equal(Math.round(up.average * 100) / 100, 100.05);
  const weak = trendDipNow({ price: 90, high: 95, low: 89.5 }, past);
  assert.ok(weak.hold && !weak.above && weak.place < 0.2);
  assert.equal(trendDipNow({ price: 90, high: 95, low: 85 }, past).hold, false);
  assert.equal(trendDipNow({ price: 99, high: 100, low: 98 }, { avg200: 98 }).above, true, 'older website: yesterday\'s average');
  assert.equal(trendDipNow({ price: 99 }, {}), null);
});
