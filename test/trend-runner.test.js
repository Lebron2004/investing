import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrendRunner, ownedCash, trendStatus } from '../bot/trend-runner.js';
import { NetworkError } from '../bot/schwab.js';

// A pretend Schwab margin account: market orders wait until fill() is called.
class FakeSchwab {
  constructor() { this.orders = new Map(); this.sent = []; this.seq = 1; this.q = {}; this.cash = 203; this.held = {}; this.time = 0; this.closeMin = 960; this.failPlace = null; }
  async placeOrder(_h, order) {
    if (this.failPlace) { const e = this.failPlace; this.failPlace = null; if (e.placeAnyway) this.#add(order); throw e; }
    return this.#add(order);
  }
  #add(order) {
    const o = { ...structuredClone(order), orderId: this.seq++, status: 'WORKING', filledQuantity: 0, quantity: order.orderLegCollection[0].quantity };
    this.orders.set(String(o.orderId), o); this.sent.push(o); return String(o.orderId);
  }
  fill(id, price, qty = null) {
    const o = this.orders.get(String(id)), n = qty ?? o.quantity;
    Object.assign(o, { filledQuantity: n, status: n === o.quantity ? 'FILLED' : 'WORKING', orderActivityCollection: [{ executionLegs: [{ price, quantity: n }] }] });
    const sym = o.orderLegCollection[0].instrument.symbol, sign = o.orderLegCollection[0].instruction === 'BUY' ? 1 : -1;
    this.held[sym] = (this.held[sym] || 0) + sign * n;
    this.cash -= sign * n * price;
  }
  fillLast(price) { this.fill(this.sent.at(-1).orderId, price); }
  async getOrder(_h, id) { return structuredClone(this.orders.get(String(id))); }
  async cancelOrder(_h, id) { const o = this.orders.get(String(id)); if (o.status !== 'FILLED') o.status = 'CANCELED'; }
  async quotes(syms) { return Object.fromEntries(syms.filter((s) => this.q[s]).map((s) => [s, { ...this.q[s], t: Math.floor(this.time / 1000) }])); }
  async fiveMinuteBars(sym) { const q = this.q[sym]; return q ? [{ t: this.time - 60e3, open: q.c, high: q.h, low: q.l, close: q.c }] : []; }
  async account() {
    const px = (s) => this.q[s]?.c ?? 0;
    const positions = Object.entries(this.held).filter(([, n]) => n > 0).map(([symbol, longQuantity]) => ({ instrument: { symbol }, longQuantity, marketValue: longQuantity * px(symbol) }));
    // Schwab's margin "available" can be more than the cash the account owns: the bot must use the smaller.
    return { type: 'MARGIN', currentBalances: { cashAvailableForTrading: this.cash + 300, liquidationValue: this.cash + positions.reduce((a, p) => a + p.marketValue, 0) }, positions };
  }
  async marketHours() { return { open: true, closeMin: this.closeMin }; }
}

const site = (avg = 737.77) => ({ updated: '2026-12-29T22:00:00Z', market: { spy: { symbol: 'SPY', prevClose: 736.27, avg200: avg, sum199: 199 * avg }, qqq: { symbol: 'QQQ', prevClose: 674.72, avg200: 689.36, sum199: 199 * 689.36 } } });
const et = (hhmm, date) => Date.parse(`${date}T${String(Number(hhmm.slice(0, 2)) + 5).padStart(2, '0')}:${hhmm.slice(3)}:00Z`); // EST (winter)

function setup(mode = 'live', { siteData = site() } = {}) {
  const api = new FakeSchwab();
  let time = 0;
  const state = {}, logs = [], msgs = [];
  const runner = createTrendRunner({ api, accountHash: 'H', mode, state, save: () => {}, getSiteData: async () => siteData, notify: (x) => msgs.push(x), log: (x) => logs.push(x), now: () => time });
  const at = async (hhmm, date) => { time = et(hhmm, date); api.time = time; await runner.tick(); };
  const day = (spy, spym = 86.5) => { api.q.SPY = spy; api.q.SPYM = { c: spym, o: spym, h: spym, l: spym }; api.q.QQQ = { c: 680, o: 680, h: 682, l: 678 }; api.q.QQQM = { c: 280, o: 280, h: 280, l: 280 }; };
  return { api, runner, state, logs, msgs, at, day, set: (t) => { time = t; } };
}
const UP = { c: 740, o: 738, h: 741, l: 737 }; // above the average
const DOWN = { c: 735, o: 738, h: 739, l: 730 }; // below it, mid-range
const DOWN_WEAK = { c: 730.5, o: 736, h: 737, l: 730 }; // below it, closing near the low

test('owned cash: never more than the account owns, even when Schwab offers margin', () => {
  assert.equal(ownedCash({ type: 'MARGIN', currentBalances: { cashAvailableForTrading: 500, liquidationValue: 380 }, positions: [{ longQuantity: 2, marketValue: 180 }] }), 200);
  assert.equal(ownedCash({ type: 'CASH', currentBalances: { cashAvailableForTrading: 90 } }), 90);
  assert.equal(ownedCash({ type: 'MARGIN', currentBalances: { cashAvailableForTrading: 90 } }), null, 'no account value: it does not guess');
});

test('live: buys whole SPYM shares at 3:55pm when the S&P 500 is above its average, and nothing before', async () => {
  const c = setup();
  c.day(UP);
  await c.at('09:31', '2026-12-30');
  assert.ok(c.logs.some((l) => /^Good morning\. Trend-and-dip: in cash, \$203\.00 cash\. At the last close the S&P 500 was below its 200-day average \(SPY \$736\.27 vs \$737\.77\)\. At 3:55pm it checks again/.test(l)));
  await c.at('12:00', '2026-12-30');
  await c.at('15:54', '2026-12-30');
  assert.equal(c.api.sent.length, 0, 'nothing before 3:55pm');
  await c.at('15:55', '2026-12-30');
  assert.equal(c.api.sent.length, 1);
  const o = c.api.sent[0];
  assert.deepEqual([o.orderType, o.orderLegCollection[0].instruction, o.orderLegCollection[0].instrument.symbol, o.quantity], ['MARKET', 'BUY', 'SPYM', 2]);
  assert.ok(2 * 86.5 <= 203 * 0.99 - 0.5, 'uses the cash the account owns (not the $300 of margin), with room for the price to move');
  await c.at('15:55', '2026-12-30');
  assert.equal(c.api.sent.length, 1, 'one order a day');
  c.api.fillLast(86.52);
  await c.at('15:56', '2026-12-30');
  assert.deepEqual([c.state.trend.shares, c.state.trend.cost, c.state.trend.buyDay], [2, 86.52, '2026-12-30']);
  assert.ok(c.msgs.some((m) => /^Bought 2 SPYM at \$86\.52\. Now holding 2/.test(m)));
  await c.at('16:00', '2026-12-30');
  assert.ok(c.msgs.some((m) => /^Day done\. Trend-and-dip: bought 2 SPYM\. Now holding 2 SPYM \(bought Dec 30 at \$86\.52/.test(m)));
  assert.equal(c.runner.finished(), null, 'waits a couple of minutes after the close');
  await c.at('16:02', '2026-12-30');
  assert.match(c.runner.finished(), /^The market has closed\. Done for today\. Trend-and-dip: holding 2 SPYM/);
  assert.match(trendStatus(c.state), /holding 2 SPYM bought at \$86\.52; last check 2026-12-30: SPY \$740 vs 200-day average \$\d+\.\d+ → hold/);
});

test('live: keeps holding, adds a share when a deposit arrives, holds through a weak close, then sells only its own shares', async () => {
  const c = setup();
  c.day(UP);
  await c.at('09:31', '2026-12-30'); await c.at('15:55', '2026-12-30'); c.api.fillLast(86.5); await c.at('15:56', '2026-12-30'); await c.at('16:00', '2026-12-30');
  // Next day: still above, and $100 was deposited → one more whole share fits.
  c.api.cash += 100;
  c.api.held.SPYM += 5; // shares you bought yourself: the bot never sells these
  c.api.cash -= 5 * 86.5;
  c.api.cash += 5 * 86.5; // (paid from money outside the bot's view)
  await c.at('09:31', '2026-12-31'); await c.at('15:55', '2026-12-31');
  assert.equal(c.api.sent.length, 2);
  assert.equal(c.api.sent[1].orderLegCollection[0].instruction, 'BUY');
  assert.equal(c.api.sent[1].quantity, 1);
  c.api.fillLast(86.8); await c.at('15:56', '2026-12-31'); await c.at('16:00', '2026-12-31');
  assert.equal(c.state.trend.shares, 3);
  assert.equal(c.state.trend.cost, 86.6, 'average cost of the bot\'s shares');
  // Below the average but closing weak → keep holding for a day.
  c.day(DOWN_WEAK, 86.0);
  await c.at('09:31', '2027-01-04'); await c.at('15:55', '2027-01-04');
  assert.equal(c.api.sent.length, 2);
  assert.ok(c.logs.some((l) => /^Trend-and-dip: keep holding 3 SPYM: .*closing weak/.test(l)));
  await c.at('16:00', '2027-01-04');
  // Below it and not weak → sell the bot's 3 shares, not your 5.
  c.day(DOWN, 86.2);
  await c.at('09:31', '2027-01-05'); await c.at('15:55', '2027-01-05');
  const sell = c.api.sent[2];
  assert.deepEqual([sell.orderType, sell.orderLegCollection[0].instruction, sell.quantity], ['MARKET', 'SELL', 3]);
  c.api.fillLast(86.2); await c.at('15:56', '2027-01-05');
  assert.equal(c.state.trend.shares, 0);
  assert.equal(c.api.held.SPYM, 5, 'your own shares are untouched');
  assert.deepEqual(c.state.trend.trades.at(-1), { buyDay: '2026-12-30', sellDay: '2027-01-05', shares: 3, entry: 86.6, exit: 86.2, pl: -1.2 });
  assert.ok(c.msgs.some((m) => /^Sold 3 SPYM at \$86\.20: −\$1\.20\. Now in cash/.test(m)));
  // In cash and still below → nothing to do.
  await c.at('09:31', '2027-01-06'); await c.at('15:55', '2027-01-06');
  assert.equal(c.api.sent.length, 3);
  assert.ok(c.logs.some((l) => /^Trend-and-dip: stay in cash: the S&P 500 is below its 200-day average/.test(l)));
});

test('live: stopping never sells the shares, and cancels an order still waiting', async () => {
  const c = setup();
  c.day(UP);
  await c.at('09:31', '2026-12-30'); await c.at('15:55', '2026-12-30'); c.api.fillLast(86.5); await c.at('15:56', '2026-12-30');
  await c.runner.stopAll('You stopped the bot.');
  assert.equal(c.api.sent.length, 1, 'no sell order');
  assert.ok(c.logs.some((l) => /Still holding 2 SPYM: stopping never sells it/.test(l)));
  // An order still waiting when you stop is cancelled.
  const c2 = setup();
  c2.day(UP);
  await c2.at('09:31', '2026-12-30'); await c2.at('15:55', '2026-12-30');
  await c2.runner.stopAll('Stopped by the STOP file.');
  assert.equal(c2.api.sent[0].status, 'CANCELED');
  assert.equal(c2.state.trend.pending, null);
  assert.equal(c2.state.trend.shares, 0);
  // Stopped before the check: no order at 3:55pm.
  const c3 = setup();
  c3.day(UP);
  await c3.at('09:31', '2026-12-30');
  await c3.runner.stopAll('Stopped by the STOP file.');
  await c3.at('15:55', '2026-12-30');
  assert.equal(c3.api.sent.length, 0);
  await c3.at('16:00', '2026-12-30');
  assert.ok(c3.msgs.some((m) => /^Day done\. Trend-and-dip: stopped before today's check/.test(m)));
});

test('live: an order that may or may not have gone through is never sent twice', async () => {
  const c = setup();
  c.day(UP);
  await c.at('09:31', '2026-12-30');
  c.api.failPlace = Object.assign(new NetworkError('Couldn\'t reach Schwab (timed out) while placing an order. The order may or may not have been placed: check thinkorswim.'), { placeAnyway: true });
  await c.at('15:55', '2026-12-30');
  assert.ok(c.state.trend.pending?.uncertain);
  c.api.fillLast(86.55); // it did reach Schwab
  await c.at('15:56', '2026-12-30');
  await c.at('15:57', '2026-12-30');
  assert.equal(c.api.sent.length, 1);
  assert.equal(c.state.trend.shares, 2, 'counted from the account\'s shares');
  // Schwab turns an order down: nothing changes, and it tries again the next day.
  const c2 = setup();
  c2.day(UP);
  await c2.at('09:31', '2026-12-30');
  c2.api.failPlace = new Error('Schwab POST /orders failed (400): not enough buying power');
  await c2.at('15:55', '2026-12-30');
  assert.ok(c2.msgs.some((m) => /Schwab turned down the order to BUY 2 SPYM .*\(not enough buying power\)\. Nothing changed/.test(m)));
  await c2.at('15:56', '2026-12-30');
  assert.equal(c2.api.sent.length, 0);
  await c2.at('15:55', '2026-12-31');
  assert.equal(c2.api.sent.length, 1);
});

test('live: shares sold in the Schwab app are noticed, and a half day checks at 12:55pm', async () => {
  const c = setup();
  c.day(UP);
  await c.at('09:31', '2026-12-30'); await c.at('15:55', '2026-12-30'); c.api.fillLast(86.5); await c.at('15:56', '2026-12-30');
  c.api.held.SPYM = 0; c.api.cash += 173; // you sold them yourself
  c.api.closeMin = 780;
  await c.at('09:31', '2026-12-31');
  assert.equal(c.state.trend.shares, 0);
  assert.ok(c.msgs.some((m) => /Schwab shows 0 SPYM, fewer than the 2 the bot bought/.test(m)));
  assert.ok(c.msgs.some((m) => /Half day: the market closes at 1:00pm today, so the trend check is at 12:55pm/.test(m)));
  await c.at('12:54', '2026-12-31');
  assert.equal(c.api.sent.length, 1);
  await c.at('12:55', '2026-12-31');
  assert.equal(c.api.sent.length, 2, 'bought back at 12:55pm');
});

test('no prices or no average: retried until a minute before the close, then skipped once', async () => {
  const c = setup('live', { siteData: { market: {} } });
  c.day(UP);
  await c.at('09:31', '2026-12-30');
  for (const t of ['15:55', '15:56', '15:57', '15:58']) await c.at(t, '2026-12-30');
  assert.equal(c.logs.filter((l) => /no trade today/.test(l)).length, 0);
  await c.at('15:59', '2026-12-30');
  assert.equal(c.msgs.filter((m) => /^⚠ Trend-and-dip: no 200-day average from the website by 3:59pm, so no trade today\. Staying in cash\./.test(m)).length, 1);
  await c.at('15:59', '2026-12-30');
  assert.equal(c.api.sent.length, 0);
});

test('dry run: a pretend account, no orders sent', async () => {
  const c = setup('dry-run');
  c.day(UP);
  await c.at('09:31', '2026-12-30');
  assert.equal(c.state.trend.cash, 203);
  await c.at('15:55', '2026-12-30');
  assert.equal(c.api.sent.length, 0);
  assert.deepEqual([c.state.trend.shares, c.state.trend.cash], [2, 30]);
  assert.ok(c.logs.some((l) => /^\[dry run\] Trend-and-dip: would BUY 2 SPYM at market/.test(l)));
  c.day(DOWN, 87);
  await c.at('15:55', '2026-12-31');
  assert.deepEqual([c.state.trend.shares, c.state.trend.cash], [0, 204]);
  assert.equal(c.api.sent.length, 0);
});

test('the Nasdaq-100 practice keeps running alongside, paper only', async () => {
  const c = setup();
  c.day(UP);
  c.api.q.QQQ = { c: 670, o: 676, h: 677, l: 669 }; // below its average, closing weak → would buy
  await c.at('09:31', '2026-12-30'); await c.at('15:55', '2026-12-30');
  assert.equal(c.state.practiceNq.shares, 3);
  assert.ok(c.api.sent.every((o) => o.orderLegCollection[0].instrument.symbol === 'SPYM'), 'no QQQM orders');
  assert.equal(c.state.practice, undefined, 'the S&P 500 version trades for real now');
  c.api.fillLast(86.5);
  await c.at('16:00', '2026-12-30');
  assert.ok(c.msgs.some((m) => /Nasdaq-100 practice \(pretend \$1000 since 2026-12-30\): \$\d+\.\d\d .*holding 3 QQQM\. Paper only\./.test(m)));
});

test('an order still waiting after the close is cancelled, and the part that filled is counted', async () => {
  const c = setup();
  c.day(UP);
  await c.at('09:31', '2026-12-30'); await c.at('15:55', '2026-12-30');
  c.api.fill(c.api.sent[0].orderId, 86.5, 1); // only 1 of 2 filled
  await c.at('16:00', '2026-12-30');
  assert.equal(c.runner.finished(), null, 'waits for the order');
  assert.ok(!c.msgs.some((m) => /^Day done/.test(m)));
  await c.at('16:05', '2026-12-30');
  assert.equal(c.api.sent[0].status, 'CANCELED');
  assert.equal(c.state.trend.shares, 1);
  assert.ok(c.msgs.some((m) => /only 1 went through/.test(m)));
  await c.at('16:06', '2026-12-30');
  assert.ok(c.msgs.some((m) => /^Day done\. Trend-and-dip: bought 1 SPYM\. Now holding 1 SPYM/.test(m)));
  assert.match(c.runner.finished(), /Done for today/);
});

test('website data a day old: said in the morning; never loaded: said at the close', async () => {
  const c = setup('live', { siteData: { ...site(), updated: '2026-12-28T22:00:00Z' } });
  c.day(UP);
  await c.at('09:31', '2026-12-30');
  assert.ok(c.msgs.some((m) => /Good morning.*the 200-day average it uses is a day old/.test(m)));
  // The website never loads: said once in the morning, and the close says why there was no check.
  const api = new FakeSchwab(), logs = [], state = {};
  let time = 0;
  const r = createTrendRunner({ api, accountHash: 'H', mode: 'live', state, save: () => {}, getSiteData: async () => { throw new Error('HTTP 503'); }, log: (x) => logs.push(x), now: () => time });
  for (const t of ['09:31', '09:32', '15:55', '16:03']) { time = et(t, '2026-12-30'); api.time = time; await r.tick(); }
  assert.equal(logs.filter((l) => /Couldn't load the S&P 500's 200-day average from the website \(HTTP 503\)/.test(l)).length, 1);
  assert.equal(api.sent.length, 0);
  assert.match(r.finished(), /No trend check today: the website's 200-day average never loaded/);
});

test('the 30-minute line says where the S&P 500 is now and what the bot would do at 3:55pm', async () => {
  const c = setup();
  c.day(DOWN_WEAK);
  await c.at('09:31', '2026-12-31');
  assert.match(c.runner.statusLine(0), /^Still running: trend-and-dip in cash\. Right now the S&P 500 is \$730\.50, below its 200-day average but near today's low \(7% up its range\) \(\$737\.\d\d\): if it's like that at 3:55pm, the bot buys SPYM; the trend check is at 3:55pm\.$/);
  c.day(DOWN);
  await c.at('09:45', '2026-12-31');
  assert.match(c.runner.statusLine(0), /near today's low/, 'looked again only every 30 minutes');
  await c.at('10:01', '2026-12-31');
  assert.match(c.runner.statusLine(0), /below its 200-day average \(56% up today's range\) \(\$737\.\d\d\): if it's like that at 3:55pm, the bot stays in cash/);
  c.day(UP);
  await c.at('15:55', '2026-12-31');
  assert.match(c.runner.statusLine(0), /^Still running: trend-and-dip in cash; today's check is done \(bought 2 SPYM\)\.$/, 'after the check: what it did');
  assert.equal(c.api.sent.length, 1, 'looking never trades');
});
