import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCryptoRules, replayCrypto, trainCrypto, newCryptoAccount, prepare, stepBar, checkBreaker, equity, restoreCryptoState } from '../public/js/lib/cryptobot.js';

const H = 6 * 3600e3;
const bars = (closes) => closes.map((c, i) => ({ t: Date.UTC(2026, 0, 1) + i * H, open: c, high: c * 1.005, low: c * 0.995, close: c, volume: 1 }));
// Flat, then a strong uptrend, then a crash.
const series = [...Array(250).fill(100), ...Array.from({ length: 150 }, (_, i) => 100 + i), ...Array.from({ length: 100 }, (_, i) => 250 - i * 2)];

test('turtle breakout catches the trend and the stop / exit gets it out', () => {
  const r = replayCrypto({ strategy: 'turtle', trendFilter: false, coins: ['BTC'], startCash: 1000, budget: 1000, timeframe: '6h' }, { BTC: bars(series) });
  assert.ok(r.account.trades.length >= 1);
  const first = r.account.trades[0];
  assert.ok(first.exit > first.entry, 'rode the uptrend');
  assert.ok(r.stats.pl > 0);
  assert.ok(r.stats.fees > 0, 'fees are charged');
  assert.equal(r.account.positions.length, 0, 'closed at the end of the test');
});

test('risk per trade sizes the position and fees count toward it', () => {
  const rules = normalizeCryptoRules({ strategy: 'turtle', trendFilter: false, coins: ['BTC'], startCash: 1000, budget: 1000, riskPct: 0.02, fee: 0.006 });
  const a = newCryptoAccount(rules);
  const p = prepare(bars(series), rules);
  for (let i = 0; i < 300 && !a.positions.length; i++) stepBar(a, rules, 'BTC', p, i);
  const pos = a.positions[0];
  const loss = pos.qty * (pos.entry - pos.stop) + pos.qty * pos.entry * rules.fee * 2;
  assert.ok(loss <= 20.01, `risk ${loss}`);
});

test('limits: max positions, daily loss and the drawdown circuit breaker', () => {
  const rules = normalizeCryptoRules({ coins: ['BTC', 'ETH'], maxPositions: 1, maxDrawdownPct: 0.1, startCash: 100, budget: 100 });
  const a = newCryptoAccount(rules);
  a.positions.push({ coin: 'BTC', qty: 1, entry: 100, entryT: 0, stop: 50, cost: 100, fees: 0 });
  a.cash = 0;
  checkBreaker(a, rules, { BTC: 85 }, 1);
  assert.match(a.halted, /Circuit breaker/);
  assert.equal(equity(a, { BTC: 85 }), 85);
  assert.equal(normalizeCryptoRules({ coins: ['BTC', 'FAKE'] }).coins.join(), 'BTC');
  assert.equal(normalizeCryptoRules({ coins: ['PEPE', 'BTC', 'FAKE'] }).coins.join(), 'PEPE,BTC', 'meme coins can be picked too');
  assert.equal(normalizeCryptoRules({ startCash: 50, budget: 500 }).budget, 50);
});

test('train picks on the older part and reports the newer part', () => {
  const t = trainCrypto({ coins: ['BTC'] }, { BTC: bars([...series, ...series.map((x) => x * 1.1)]) });
  assert.ok(t.best.settings.strategy);
  assert.equal(typeof t.best.test.ret, 'number');
  assert.equal(typeof t.best.test.holdRet, 'number');
});

test('crypto state saved by an older version is repaired', () => {
  const st = restoreCryptoState({ enabled: true, rules: { coins: ['BTC', 'NOPE'], strategy: 'old-one' }, account: { startCash: 100, cash: 90, positions: [{ coin: 'BTC', qty: 0.001, entry: 60000, stop: 55000, cost: 60, fees: 0 }, null] } });
  assert.deepEqual(st.rules.coins, ['BTC']);
  assert.equal(st.rules.strategy, 'turtle');
  assert.equal(st.account.positions.length, 1);
  assert.deepEqual(st.account.log, []);
  assert.deepEqual(st.account.lastBar, {});
  assert.equal(st.account.peak, 100);
  assert.equal(restoreCryptoState(undefined).account.cash, 100);
});

test('meme-coin paper test: nothing before the start, then three bots from the same candles, open coins shown as holdings', async () => {
  const { memeTest, MEME_TEST } = await import('../public/js/lib/cryptobot.js');
  const SIX = 6 * 3600e3, DAY = 864e5;
  // 280 candles of slow slide before the start, then a strong climb after it.
  const from = Date.parse(`${MEME_TEST.start}T00:00:00Z`);
  const path = (step, after = 120) => Array.from({ length: 280 + after }, (_, i) => {
    const c = i < 280 ? 100 - i * 0.05 : 86 + (i - 280) * 1.5;
    return { t: from + (i - 280) * step, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1 };
  });
  const hist = { '6h': { PEPE: path(SIX) }, '1d': { PEPE: path(DAY) } };
  const early = memeTest({ '6h': { PEPE: path(SIX, 0) }, '1d': { PEPE: path(DAY, 0) } });
  assert.equal(early.lastT, null, 'no candles since the start yet');
  assert.ok(early.bots.every((b) => b.value === MEME_TEST.startCash && b.tradeCount === 0));
  const end6 = from + 119 * SIX;
  const r = memeTest(hist);
  assert.deepEqual(r.bots.map((b) => b.key), ['line', 'dip', 'breakout']);
  assert.ok(r.lastT >= end6 - SIX);
  assert.equal(typeof r.hold, 'number', 'holding the coins over the same time is the yardstick');
  const line = r.bots.find((b) => b.key === 'line');
  assert.ok(line.tradeCount + line.holding.length >= 1, 'following the line buys the climb');
  assert.ok(line.holding.every((h) => h.coin === 'PEPE' && h.now > 0));
  assert.ok(r.bots.every((b) => b.trades.every((t) => t.why !== 'end of test')), 'open coins are holdings, not trades');
  assert.deepEqual(memeTest(hist), r, 'same candles, same answer');
});
