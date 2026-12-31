import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunner, forecastsCurrent, practiceText, connectionNote } from '../bot/runner.js';
import { bracketOrder, exitOco, flattenOrder, fillPrice, Schwab, NetworkError } from '../bot/schwab.js';

// A pretend Schwab that behaves like the real order API: nested orders get ids, children wait
// for the parent, cancelling one leg of an OCO cancels the other.
class FakeSchwab {
  constructor() { this.orders = new Map(); this.sent = []; this.seq = 1000; this.q = {}; this.cash = 100; this.held = {}; this.calls = []; }
  #assign(o, parentStatus) {
    o.orderId = this.seq++;
    o.status = parentStatus;
    if (o.orderLegCollection) o.quantity = o.orderLegCollection[0].quantity;
    this.orders.set(String(o.orderId), o);
    for (const c of o.childOrderStrategies || []) { c.parent = o; this.#assign(c, o.orderStrategyType === 'TRIGGER' ? 'AWAITING_PARENT_ORDER' : parentStatus); }
  }
  async placeOrder(_h, order) {
    const o = structuredClone(order);
    this.sent.push(structuredClone(order));
    this.#assign(o, o.orderType === 'MARKET' ? 'WORKING' : 'WORKING');
    return String(o.orderId);
  }
  async getOrder(_h, id) { const o = this.orders.get(String(id)); return strip(o); }
  async cancelOrder(_h, id) {
    const o = this.orders.get(String(id));
    if (!o || ['FILLED', 'CANCELED'].includes(o.status)) throw new Error('not cancelable');
    const kill = (x) => { if (!['FILLED'].includes(x.status)) x.status = 'CANCELED'; for (const c of x.childOrderStrategies || []) kill(c); };
    kill(o.parent?.orderStrategyType === 'OCO' ? o.parent : o);
    if (o.parent?.orderStrategyType === 'OCO') o.parent.status = 'CANCELED';
  }
  fill(id, price, qty = null) {
    const o = this.orders.get(String(id));
    const n = qty ?? o.quantity;
    o.filledQuantity = n;
    o.status = n === o.quantity ? 'FILLED' : 'WORKING';
    o.orderActivityCollection = [{ executionLegs: [{ price, quantity: n }] }];
    const sym = o.orderLegCollection[0].instrument.symbol;
    const sign = o.orderLegCollection[0].instruction === 'BUY' ? 1 : -1;
    this.held[sym] = (this.held[sym] || 0) + sign * n;
    this.cash -= sign * n * price;
    if (o.status === 'FILLED') for (const c of o.childOrderStrategies || []) activate(c);
    if (o.parent?.orderStrategyType === 'OCO') for (const sib of o.parent.childOrderStrategies) if (sib !== o) sib.status = 'CANCELED';
  }
  find(pred) { return [...this.orders.values()].find(pred); }
  async quotes(syms) { this.calls.push('quotes'); return Object.fromEntries(syms.filter((s) => this.q[s]).map((s) => [s, { ...this.q[s], t: Math.floor(this.time / 1000) }])); }
  async fiveMinuteBars() { return [0, 5, 10, 15, 20, 25].map((k) => ({ t: Date.parse('2026-10-27T13:30:00Z') + k * 60e3, open: 20, high: 20.2, low: 19.8, close: 20 })); }
  async account() { return { type: 'CASH', currentBalances: { cashAvailableForTrading: this.cash }, positions: Object.entries(this.held).filter(([, n]) => n > 0).map(([symbol, longQuantity]) => ({ instrument: { symbol }, longQuantity })) }; }
  async marketOpenToday() { return true; }
}
const activate = (o) => { o.status = 'WORKING'; for (const c of o.childOrderStrategies || []) activate(c); };
const strip = (o) => o && JSON.parse(JSON.stringify(o, (k, v) => (k === 'parent' ? undefined : v)));

const site = { updated: '2026-10-27T12:00:00Z', stocks: [{ symbol: 'ABC', sector: 'Technology', prevClose: 20, atr: 0.8, pBig: 0.6, dollarVol: 1e9 }], etfs: [] };
const et = (hhmm, date = '2026-10-27') => Date.parse(`${date}T${String(Number(hhmm.slice(0, 2)) + 4).padStart(2, '0')}:${hhmm.slice(3)}:00Z`); // EDT

function setup(mode = 'live', rules = {}, { siteData = site } = {}) {
  const api = new FakeSchwab();
  let time = et('09:35');
  const clock = { set: (t, date) => { time = et(t, date); api.time = time; } };
  clock.set('09:35');
  const state = {};
  const msgs = [], logs = [];
  const runner = createRunner({
    api, accountHash: 'H', mode, state, save: () => {}, getSiteData: async () => siteData, notify: (t) => msgs.push(t), log: (t) => logs.push(t),
    rules: { startCash: 100, budget: 100, riskPct: 0.02, maxDailyLoss: 5, marketFilter: true, ...rules }, now: () => time,
  });
  api.q = { ABC: { c: 20, o: 19.9, h: 20.2, l: 19.8 }, SPY: { c: 500, o: 499, h: 501, l: 498 } };
  return { api, clock, runner, state, msgs, logs };
}
const at = async (ctx, t, quote, date) => { ctx.clock.set(t, date); if (quote) Object.assign(ctx.api.q.ABC, quote); await ctx.runner.tick(); };

test('bracket order JSON matches Schwab\'s 1st-Triggers-OCO format', () => {
  const o = bracketOrder({ symbol: 'SOFI', shares: 6, limit: 15.36, stop: 14.9, target: 16.2 });
  assert.equal(o.orderStrategyType, 'TRIGGER');
  assert.equal(o.orderType, 'LIMIT');
  assert.equal(o.price, 15.36);
  assert.equal(o.orderLegCollection[0].instruction, 'BUY');
  const oco = o.childOrderStrategies[0];
  assert.equal(oco.orderStrategyType, 'OCO');
  assert.deepEqual(oco.childOrderStrategies.map((c) => [c.orderType, c.stopPrice ?? c.price, c.orderLegCollection[0].instruction]), [['LIMIT', 16.2, 'SELL'], ['STOP', 14.9, 'SELL']]);
  assert.throws(() => bracketOrder({ symbol: 'X', shares: 1, limit: 10, stop: 11, target: 12 }));
  assert.equal(exitOco({ symbol: 'X', shares: 1, stop: 9, target: 11 }).childOrderStrategies.length, 2);
  const legs = flattenOrder({ ...o, orderId: 1, childOrderStrategies: [{ ...oco, childOrderStrategies: oco.childOrderStrategies.map((c, i) => ({ ...c, orderId: 2 + i, status: 'WORKING' })) }] });
  assert.equal(legs.length, 3);
  assert.equal(fillPrice({ orderActivityCollection: [{ executionLegs: [{ price: 10, quantity: 1 }, { price: 11, quantity: 3 }] }] }), 10.75);
});

test('login link and weekly expiry', () => {
  const s = new Schwab({ appKey: 'KEY', appSecret: 'S', callbackUrl: 'https://127.0.0.1', tokenFile: '/dev/null' });
  assert.match(s.loginUrl(), /client_id=KEY&redirect_uri=https%3A%2F%2F127\.0\.0\.1/);
  s.tokens = { loggedInAt: Date.now() - 6 * 864e5 };
  assert.ok(s.daysLeft() > 0.9 && s.daysLeft() < 1.1);
});

test('live: breakout → bracket sent → filled → stop to break-even → target', async () => {
  const ctx = setup();
  await at(ctx, '09:35');
  assert.deepEqual(Object.keys(ctx.state.today.watch), ['ABC']);
  await at(ctx, '10:01', { c: 20.1 });
  assert.equal(ctx.state.today.watch.ABC.orHigh, 20.2, 'opening range from Schwab 5-minute bars');
  assert.equal(ctx.api.sent.length, 0);
  await at(ctx, '10:02', { c: 20.25 });
  assert.equal(ctx.api.sent.length, 1);
  const sent = ctx.api.sent[0];
  assert.equal(sent.orderStrategyType, 'TRIGGER');
  assert.ok(sent.price <= 20.34 && sent.orderLegCollection[0].quantity * sent.price <= 100);
  const pos = ctx.state.today.positions[0];
  ctx.api.fill(pos.orderId, 20.26);
  await at(ctx, '10:03', { c: 20.3 });
  assert.ok(pos.filled && pos.entry === 20.26 && pos.stopOrderId && pos.targetOrderId);
  // Up 1R → stop moves to break-even: old stop/target cancelled, new pair sent
  const oldStop = pos.stopOrderId;
  await at(ctx, '10:20', { c: 20.26 + pos.risk + 0.02 });
  assert.equal(ctx.api.sent.length, 2);
  assert.equal(ctx.api.sent[1].orderStrategyType, 'OCO');
  assert.equal(ctx.api.sent[1].childOrderStrategies[1].stopPrice, 20.26);
  assert.equal(ctx.api.orders.get(oldStop).status, 'CANCELED');
  assert.notEqual(pos.stopOrderId, oldStop);
  ctx.api.fill(pos.targetOrderId, pos.target);
  await at(ctx, '10:40', { c: pos.target });
  assert.equal(ctx.state.today.positions.length, 0);
  const t = ctx.state.account.trades[0];
  assert.equal(t.why, 'profit target');
  assert.ok(t.pl > 0);
  assert.ok(ctx.msgs.some((m) => /Bought/.test(m)) && ctx.msgs.some((m) => /profit target/.test(m)));
});

test('live: a buy that does not fill in 90 seconds is cancelled, not chased', async () => {
  const ctx = setup();
  await at(ctx, '09:35');
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.25 });
  const id = ctx.state.today.positions[0].orderId;
  await at(ctx, '10:04', { c: 20.6 });
  assert.equal(ctx.api.orders.get(id).status, 'CANCELED');
  assert.equal(ctx.state.today.positions.length, 0);
  assert.equal(ctx.state.today.watch.ABC.status, 'missed');
  assert.equal(ctx.state.today.trades, 0);
});

test('live: sells at market before the close and never sells more than it bought', async () => {
  const ctx = setup('live', { holdWinners: false });
  await at(ctx, '09:35');
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.25 });
  const pos = ctx.state.today.positions[0];
  ctx.api.fill(pos.orderId, 20.25);
  ctx.api.held.ABC += 50; // shares you owned before: the bot must not touch them
  await at(ctx, '10:03', { c: 20.3 });
  await at(ctx, '15:55', { c: 20.3 });
  const sell = ctx.api.sent.at(-1);
  assert.equal(sell.orderType, 'MARKET');
  assert.equal(sell.orderLegCollection[0].quantity, pos.shares);
  assert.equal(ctx.api.orders.get(pos.stopOrderId).status, 'CANCELED');
  ctx.api.fill(pos.flattenOrderId, 20.3);
  await at(ctx, '15:56', { c: 20.3 });
  assert.match(ctx.state.account.trades[0].why, /end of day/);
  assert.equal(ctx.api.held.ABC, 50);
});

test('live: the kill switch cancels and sells', async () => {
  const ctx = setup();
  await at(ctx, '09:35');
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.25 });
  const pos = ctx.state.today.positions[0];
  ctx.api.fill(pos.orderId, 20.25);
  await at(ctx, '10:03', { c: 20.3 });
  await ctx.runner.stopAll('You stopped the bot.');
  assert.equal(ctx.api.sent.at(-1).orderType, 'MARKET');
  assert.ok(ctx.state.today.halted);
  await at(ctx, '10:30', { c: 21 });
  assert.equal(ctx.api.sent.filter((o) => o.orderStrategyType === 'TRIGGER').length, 1, 'no new buys after stopping');
});

test('dry run never sends orders but still trades on paper', async () => {
  const ctx = setup('dry-run');
  await at(ctx, '09:35');
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.25 });
  await at(ctx, '10:03', { c: 20.3 });
  await at(ctx, '10:30', { c: 19.0 });
  assert.equal(ctx.api.sent.length, 0);
  assert.equal(ctx.state.account.trades.length, 1);
  assert.equal(ctx.state.account.trades[0].why, 'stop-loss');
});

test('client refreshes the 30-minute token and reads the order number Schwab returns', async () => {
  const { mkdtemp, writeFile, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const tokenFile = `${await mkdtemp(`${tmpdir()}/sw-`)}/t.json`;
  await writeFile(tokenFile, JSON.stringify({ access_token: 'old', refresh_token: 'R', expiresAt: 0, loggedInAt: Date.now() - 864e5 }));
  const seen = [];
  const fakeFetch = async (url, opts) => {
    seen.push([opts.method, url.replace('https://api.schwabapi.com', ''), opts.headers.Authorization]);
    if (url.endsWith('/v1/oauth/token')) {
      assert.match(opts.body, /grant_type=refresh_token&refresh_token=R/);
      return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'R', expires_in: 1800 }), { status: 200 });
    }
    if (opts.method === 'POST') return new Response('', { status: 201, headers: { location: 'https://api.schwabapi.com/trader/v1/accounts/H/orders/987654' } });
    return new Response(JSON.stringify({ SPY: { quote: { lastPrice: 500, openPrice: 499, highPrice: 501, lowPrice: 498, closePrice: 497, tradeTime: Date.now() } } }), { status: 200 });
  };
  const api = new Schwab({ appKey: 'K', appSecret: 'S', tokenFile, fetchImpl: fakeFetch });
  const id = await api.placeOrder('H', bracketOrder({ symbol: 'F', shares: 1, limit: 10, stop: 9.5, target: 11 }));
  assert.equal(id, '987654');
  assert.equal(seen[1][2], 'Bearer new');
  assert.equal(JSON.parse(await readFile(tokenFile, 'utf8')).access_token, 'new');
  assert.equal((await api.quotes(['SPY'])).SPY.c, 500);
});

test('let the bot decide: live uses all Schwab cash; dry run practices with the real amount', async () => {
  const live = setup('live', { autoSize: true, budget: 100 });
  live.api.cash = 2500;
  await at(live, '09:35');
  assert.equal(live.state.today.rules.budget, 2500);
  assert.equal(live.state.today.rules.maxDailyLoss, 100);
  assert.equal(live.state.today.rules.maxOpen, 3, 'up to 3 at once');
  assert.equal(live.state.today.rules.maxTrades, 20, 'no daily trade limit in practice');
  assert.ok(live.msgs.some((m) => /all available cash/.test(m)));

  const dry = setup('dry-run', { autoSize: true });
  dry.api.cash = 812.4;
  await at(dry, '09:35');
  assert.equal(dry.state.account.startCash, 812.4, 'paper account starts with the real cash');
  assert.equal(dry.state.today.rules.budget, 812.4);
  assert.equal(dry.api.sent.length, 0);
});

test('login accepts the redirect address however it was copied', async () => {
  const { codeFrom } = await import('../bot/schwab.js');
  const code = 'C0.b2F1dGgyLmJkYy5zY2h3YWIuY29t.e-4TLeE80BXDo5EPsu5cATKYQHn5Ot7yjEo9QAWCQpo@';
  for (const pasted of [
    'https://127.0.0.1/?code=C0.b2F1dGgyLmJkYy5zY2h3YWIuY29t.e-4TLeE80BXDo5EPsu5cATKYQHn5Ot7yjEo9QAWCQpo%40&session=abc',
    '127.0.0.1/?code=C0.b2F1dGgyLmJkYy5zY2h3YWIuY29t.e-4TLeE80BXDo5EPsu5cATKYQHn5Ot7yjEo9QAWCQpo%40&session=abc',
    '  "https://127.0.0.1/?code=C0.b2F1dGgyLmJkYy5zY2h3YWIuY29t.e-4TLeE80BXDo5EPsu5cATKYQHn5Ot7yjEo9QAWCQpo%40"  ',
    'C0.b2F1dGgyLmJkYy5zY2h3YWIuY29t.e-4TLeE80BXDo5EPsu5cATKYQHn5Ot7yjEo9QAWCQpo%40',
  ]) assert.equal(codeFrom(pasted), code, pasted);
  assert.equal(codeFrom('https://127.0.0.1/'), null);
  assert.equal(codeFrom(''), null);
});

test('network hiccups: reading is retried, placing an order is never retried blindly', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const tokenFile = `${await mkdtemp(`${tmpdir()}/sw-`)}/t.json`;
  await writeFile(tokenFile, JSON.stringify({ access_token: 'A', refresh_token: 'R', expiresAt: Date.now() + 3600e3, loggedInAt: Date.now() }));
  let calls = 0;
  const flaky = async (url, opts) => {
    calls++;
    if (calls === 1 || opts.method === 'POST') throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return new Response(JSON.stringify({ SPY: { quote: { lastPrice: 500, tradeTime: Date.now() } } }), { status: 200 });
  };
  const api = new Schwab({ appKey: 'K', appSecret: 'S', tokenFile, fetchImpl: flaky });
  const q = await api.quotes(['SPY']);
  assert.equal(q.SPY.c, 500, 'recovered after one retry');
  calls = 0;
  await assert.rejects(api.placeOrder('H', bracketOrder({ symbol: 'F', shares: 1, limit: 10, stop: 9.5, target: 11 })), /placing an order.*check thinkorswim/);
  assert.equal(calls, 1, 'an order is sent at most once');
});

test('margin account: past day trades no longer block the bot, and sale money is reusable', async () => {
  const margin = async () => ({ type: 'MARGIN', roundTrips: 12, currentBalances: { cashAvailableForTrading: 102, liquidationValue: 102 }, positions: [] });
  const ctx = setup('live', { autoSize: true });
  ctx.api.account = margin;
  await at(ctx, '09:35');
  assert.equal(ctx.state.today.rules.pdt, false);
  assert.equal(ctx.state.today.rules.cashAccount, false, 'margin: money from a sale can be used again');
  assert.ok(!ctx.msgs.some((m) => /day trades in the last 5/.test(m)));
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.25 });
  assert.equal(ctx.api.sent.length, 1, 'it buys');

  // Only if you turn the old limit on yourself does Schwab's count stop it.
  const strict = setup('live', { pdt: true });
  strict.api.account = margin;
  await at(strict, '09:35');
  assert.ok(strict.msgs.some((m) => /limit is on, and Schwab shows 12 day trades/.test(m)));
  await at(strict, '10:01', { c: 20.1 });
  await at(strict, '10:02', { c: 20.25 });
  assert.equal(strict.api.sent.length, 0);
});

test('restarting mid-day starts the day fresh if nothing was traded yet', async () => {
  const ctx = setup('live', { autoSize: true });
  await at(ctx, '09:35');
  ctx.state.today.rules.pdt = true; // a day saved by an older version
  ctx.state.today.pdtUsed = 12;
  const again = createRunner({
    api: ctx.api, accountHash: 'H', mode: 'live', state: ctx.state, save: () => {}, getSiteData: async () => site, log: () => {},
    rules: { startCash: 100, budget: 100, autoSize: true, marketFilter: true }, now: () => et('10:01'),
  });
  assert.equal(again.state.today, null, 'old day dropped');
  ctx.clock.set('10:01');
  await again.tick();
  assert.equal(again.state.today.rules.pdt, false, 'current rules apply');
  // But a day with a trade in it is kept.
  again.state.today.trades = 1;
  const third = createRunner({ api: ctx.api, accountHash: 'H', mode: 'live', state: again.state, save: () => {}, getSiteData: async () => site, rules: { autoSize: true }, now: () => et('10:05') });
  assert.equal(third.state.today.trades, 1);
});

test('warns once if Schwab sends delayed prices', async () => {
  const ctx = setup('live');
  const orig = ctx.api.quotes.bind(ctx.api);
  ctx.api.quotes = async (syms) => Object.fromEntries(Object.entries(await orig(syms)).map(([k, q]) => [k, { ...q, realtime: false }]));
  await at(ctx, '09:35');
  await at(ctx, '09:40');
  await at(ctx, '09:45');
  assert.equal(ctx.msgs.filter((m) => /DELAYED prices/.test(m)).length, 1);
});

test('if the exact opening range is unavailable, the bot says why (once)', async () => {
  const ctx = setup('live');
  ctx.api.fiveMinuteBars = async () => { throw new Error('Schwab GET /marketdata/v1/pricehistory failed (400): bad request'); };
  await at(ctx, '09:35');
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.1 });
  assert.ok(ctx.state.today.watch.ABC.orEstimated);
  const why = ctx.logs.filter((t) => /Couldn't get the exact opening range for ABC \(Schwab GET .*400/.test(t));
  assert.equal(why.length, 1, 'explained once');
});

test('the Schwab bot always buys whole shares', async () => {
  const ctx = setup('live', { fractional: true });
  await at(ctx, '09:35');
  assert.equal(ctx.state.today.rules.fractional, false);
  assert.ok(ctx.logs.some((t) => /always buys whole shares/.test(t)));
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.25 });
  const qty = ctx.api.sent[0].orderLegCollection[0].quantity;
  assert.ok(Number.isInteger(qty) && qty > 0, `qty ${qty}`);
});

test('forecasts count as current when built after the last close (weekends included)', () => {
  const mon11am = Date.parse('2026-12-14T16:04:00Z'); // Monday 11:04am New York
  assert.equal(forecastsCurrent('2026-12-12T11:54:00Z', mon11am), true, 'Saturday build has Friday\'s close');
  assert.equal(forecastsCurrent('2026-12-11T21:30:00Z', mon11am), true, 'Friday 4:30pm build');
  assert.equal(forecastsCurrent('2026-12-11T19:00:00Z', mon11am), false, 'Friday 2pm build is before the close');
  const tue9am = Date.parse('2026-12-15T14:00:00Z');
  assert.equal(forecastsCurrent('2026-12-15T06:10:00Z', tue9am), true, 'overnight build has Monday\'s close');
  assert.equal(forecastsCurrent('2026-12-12T11:54:00Z', tue9am), false, 'missed Monday\'s close');
  assert.equal(forecastsCurrent('2026-12-14T21:05:00Z', Date.parse('2026-12-14T21:30:00Z')), true, 'after today\'s close');
  assert.equal(forecastsCurrent('2026-12-14T15:00:00Z', Date.parse('2026-12-14T21:30:00Z')), false);
  assert.equal(forecastsCurrent('garbage', mon11am), false);
});

// Buys ABC at 20.25 on Tuesday 2026-10-27 (live), returns the position.
async function boughtABC(ctx) {
  await at(ctx, '09:35');
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.25 });
  const pos = ctx.state.today.positions[0];
  ctx.api.fill(pos.orderId, 20.25);
  await at(ctx, '10:03', { c: 20.3 });
  return pos;
}

test('live: a loser near the close is sold, even with overnight holds on', async () => {
  const ctx = setup();
  const pos = await boughtABC(ctx);
  await at(ctx, '15:55', { c: 20.2 });
  assert.equal(ctx.api.sent.at(-1).orderType, 'MARKET');
  ctx.api.fill(pos.flattenOrderId, 20.2);
  await at(ctx, '15:56', { c: 20.2 });
  assert.equal(ctx.state.account.trades[0].why, 'end of day');
});

test('live: a winner is kept overnight with good-till-cancelled exits, then sold by the next close', async () => {
  const ctx = setup();
  const pos = await boughtABC(ctx);
  const dayStop = pos.stopOrderId;
  await at(ctx, '15:55', { c: 20.4 });
  assert.equal(ctx.api.orders.get(dayStop).status, 'CANCELED', 'the day-only stop is replaced');
  const oco = ctx.api.sent.at(-1);
  assert.equal(oco.orderStrategyType, 'OCO');
  assert.deepEqual(oco.childOrderStrategies.map((c) => c.duration), ['GOOD_TILL_CANCEL', 'GOOD_TILL_CANCEL']);
  assert.deepEqual(oco.childOrderStrategies.map((c) => c.orderLegCollection[0].quantity), [pos.shares, pos.shares]);
  assert.ok(!ctx.api.sent.some((o) => o.orderType === 'MARKET'), 'not sold');
  assert.ok(ctx.logs.some((l) => /Keeping \d+ ABC overnight/.test(l)));
  await at(ctx, '16:01', { c: 20.4 });
  assert.equal(ctx.state.account.carry.length, 1);
  assert.ok(ctx.logs.some((l) => /Day done: 0 trades.*Holding overnight: \d+ ABC/.test(l)));

  // Wednesday: it's picked back up, watched against the same Schwab orders, and sold at 3:55pm.
  await at(ctx, '09:35', { c: 20.45 }, '2026-10-28');
  assert.equal(ctx.state.today.day, '2026-10-28');
  assert.equal(ctx.state.today.positions[0].symbol, 'ABC');
  assert.ok(ctx.logs.some((l) => /Still holding \d+ ABC from 2026-10-27/.test(l)));
  const sentBefore = ctx.api.sent.length;
  await at(ctx, '11:00', { c: 20.5 }, '2026-10-28');
  assert.equal(ctx.api.sent.length, sentBefore, 'no new orders while it waits');
  await at(ctx, '15:55', { c: 20.6 }, '2026-10-28');
  const sell = ctx.api.sent.at(-1);
  assert.equal(sell.orderType, 'MARKET', 'never kept a second night');
  ctx.api.fill(ctx.state.today.positions[0].flattenOrderId, 20.6);
  await at(ctx, '15:56', { c: 20.6 }, '2026-10-28');
  const t = ctx.state.account.trades[0];
  assert.equal(t.boughtOn, '2026-10-27');
  assert.match(t.why, /held overnight from 2026-10-27/);
  assert.ok(t.pl > 0);
});

test('live: a kept position whose stop filled at the open is recorded from Schwab', async () => {
  const ctx = setup();
  await boughtABC(ctx);
  await at(ctx, '15:55', { c: 20.4 });
  await at(ctx, '16:01', { c: 20.4 });
  const held = ctx.state.account.carry[0];
  ctx.api.fill(held.stopOrderId, 19.7); // gapped down through the stop at Wednesday's open
  await at(ctx, '09:35', { c: 19.7 }, '2026-10-28');
  const t = ctx.state.account.trades[0];
  assert.equal(t.why, 'stop-loss');
  assert.equal(t.exit, 19.7);
  assert.equal(ctx.state.today.positions.length, 0);
});

test('let the bot decide: in a margin account, shares kept from yesterday count toward today\'s budget', async () => {
  const asType = (ctx, type) => { const real = ctx.api.account.bind(ctx.api); ctx.api.account = async () => ({ ...(await real()), type }); };
  const keptOvernight = async (type) => {
    const ctx = setup('live', { autoSize: true });
    asType(ctx, type);
    const pos = await boughtABC(ctx);
    await at(ctx, '15:55', { c: 20.4 });
    await at(ctx, '16:01', { c: 20.4 });
    assert.equal(ctx.state.account.carry.length, 1);
    return { ctx, cost: pos.shares * pos.entry, cash: ctx.api.cash };
  };

  // Margin: the money in the kept shares comes back when they're sold, so it's part of the day.
  const m = await keptOvernight('MARGIN');
  await at(m.ctx, '09:35', { c: 20.45 }, '2026-10-28');
  assert.equal(m.ctx.state.today.rules.budget, Math.round((m.cash + m.cost) * 100) / 100);
  assert.ok(m.ctx.msgs.some((t) => t.includes(`plus $${m.cost.toFixed(2)} in the shares above once they're sold`)));
  // While they're held, the open position already uses that part, so nothing extra can be spent.
  assert.ok(m.ctx.state.today.rules.budget - m.cost <= m.ctx.api.cash + 0.01);

  // Cash account: that sale's money settles tomorrow, so today's budget is the cash alone.
  const c = await keptOvernight('CASH');
  await at(c.ctx, '09:35', { c: 20.45 }, '2026-10-28');
  assert.equal(c.ctx.state.today.rules.budget, Math.round(c.cash * 100) / 100);

  // A stop that sold them before the open: the money is already in Schwab's cash; never counted twice.
  const g = await keptOvernight('MARGIN');
  g.ctx.api.fill(g.ctx.state.account.carry[0].stopOrderId, 19.7);
  await at(g.ctx, '09:35', { c: 19.7 }, '2026-10-28');
  assert.equal(g.ctx.state.today.rules.budget, Math.round(g.ctx.api.cash * 100) / 100);
});

test('live: never places exits for shares that were sold outside the bot', async () => {
  const ctx = setup();
  const pos = await boughtABC(ctx);
  await at(ctx, '15:55', { c: 20.4 });
  await at(ctx, '16:01', { c: 20.4 });
  // You sold it yourself in thinkorswim overnight-hours and cancelled its orders.
  const held = ctx.state.account.carry[0];
  await ctx.api.cancelOrder('H', held.stopOrderId);
  ctx.api.held.ABC = 0;
  const sentBefore = ctx.api.sent.length;
  await at(ctx, '09:35', { c: 20.4 }, '2026-10-28');
  assert.equal(ctx.api.sent.length, sentBefore, 'no sell orders for shares it no longer owns');
  assert.equal(ctx.state.account.trades[0].why, 'sold outside the bot');
  assert.equal(pos.symbol, 'ABC');
});

test('the overnight exits are good-till-cancelled only when asked', () => {
  assert.deepEqual(exitOco({ symbol: 'X', shares: 1, stop: 9, target: 11 }).childOrderStrategies.map((c) => c.duration), ['DAY', 'DAY']);
  assert.deepEqual(exitOco({ symbol: 'X', shares: 1, stop: 9, target: 11, gtc: true }).childOrderStrategies.map((c) => c.duration), ['GOOD_TILL_CANCEL', 'GOOD_TILL_CANCEL']);
});

test('live: a lost connection right after placing the overnight stop never leads to a sale', async () => {
  const ctx = setup();
  const pos = await boughtABC(ctx);
  const realGet = ctx.api.getOrder.bind(ctx.api);
  let failNext = false;
  const realPlace = ctx.api.placeOrder.bind(ctx.api);
  ctx.api.placeOrder = async (h, o) => { const id = await realPlace(h, o); if (o.orderStrategyType === 'OCO') failNext = true; return id; };
  ctx.api.getOrder = async (h, id) => { if (failNext) { failNext = false; throw new Error('fetch failed'); } return realGet(h, id); };
  await at(ctx, '15:55', { c: 20.4 });
  assert.ok(!ctx.api.sent.some((o) => o.orderType === 'MARKET'), 'kept, not sold');
  assert.equal(pos.overnight, true);
  assert.equal(pos.stopOrderId, null, 'leg ids unknown for now');
  await at(ctx, '16:01', { c: 20.4 });
  // Next day at the close: it finds the legs, cancels them, then sells.
  await at(ctx, '09:35', { c: 20.45 }, '2026-10-28');
  await at(ctx, '15:55', { c: 20.5 }, '2026-10-28');
  const gtc = [...ctx.api.orders.values()].filter((o) => o.duration === 'GOOD_TILL_CANCEL');
  assert.ok(gtc.length === 2 && gtc.every((o) => o.status === 'CANCELED'), 'overnight stop and target cancelled before selling');
  assert.equal(ctx.api.sent.at(-1).orderType, 'MARKET');
});

test('restarting on a morning a held stock already sold keeps that day\'s result', async () => {
  const ctx = setup();
  await boughtABC(ctx);
  await at(ctx, '15:55', { c: 20.4 });
  await at(ctx, '16:01', { c: 20.4 });
  ctx.api.fill(ctx.state.account.carry[0].stopOrderId, 19.7);
  await at(ctx, '09:35', { c: 19.7 }, '2026-10-28');
  const realized = ctx.state.today.realized;
  assert.ok(realized < 0);
  const again = createRunner({ api: ctx.api, accountHash: 'H', mode: 'live', state: ctx.state, save: () => {}, getSiteData: async () => site, rules: { startCash: 100 }, now: () => ctx.api.time });
  assert.equal(again.state.today?.realized, realized, 'the day (and its loss) is kept');
});

// --- Overnight parking (margin accounts) ---
const FUND = 81; // SPYM, an S&P 500 fund
function margin(ctx) {
  const { api } = ctx;
  api.q.SPYM = { c: FUND, o: FUND, h: FUND, l: FUND };
  const value = (s, n) => n * (api.q[s]?.c ?? 20);
  api.account = async () => ({
    type: 'MARGIN',
    currentBalances: { cashAvailableForTrading: api.cash, liquidationValue: api.cash + Object.entries(api.held).reduce((t, [s, n]) => t + (n > 0 ? value(s, n) : 0), 0) },
    positions: Object.entries(api.held).filter(([, n]) => n > 1e-9).map(([symbol, longQuantity]) => ({ instrument: { symbol }, longQuantity, marketValue: value(symbol, longQuantity) })),
  });
  return ctx;
}
const parkBuys = (api) => [...api.orders.values()].filter((o) => o.orderType === 'MARKET' && o.orderLegCollection[0].instruction === 'BUY');
const marketSells = (api) => [...api.orders.values()].filter((o) => o.orderType === 'MARKET' && o.orderLegCollection[0].instruction === 'SELL');

test('trend-and-dip decides the parking: above the average or a weak close parks, otherwise cash', async () => {
  site.market = { spy: { symbol: 'SPY', prevClose: 500, avg200: 520, sum199: 199 * 520 } };
  const spyAt = (ctx, q) => { ctx.api.q.SPY = q; ctx.api.fiveMinuteBars = async (sym) => (sym === 'SPY' ? [{ t: et('09:30'), open: q.o, high: q.h, low: q.l, close: q.c }] : []); };
  try {
    // Below its 200-day average, mid-range (67% up): cash.
    const ctx = margin(setup());
    ctx.api.cash = 200;
    await at(ctx, '09:35');
    spyAt(ctx, { c: 500, o: 499, h: 501, l: 498 });
    await at(ctx, '15:56');
    assert.equal(parkBuys(ctx.api).length, 0, 'SPY $500 is below its ~$520 average and not weak: no parking');
    assert.ok(ctx.logs.some((m) => /^Trend-and-dip says cash tonight: the S&P 500 is below its 200-day average \(SPY \$500\.00, 200-day average \$519\.90\) and not closing weak \(67% up its range\)\. Not parking\./.test(m)));
    // Below it but closing near the day's low (10% up): parks for the bounce, even on a fearful day.
    const dip = margin(setup());
    dip.api.cash = 200;
    await at(dip, '09:35');
    dip.state.today.mood = 'fearful';
    spyAt(dip, { c: 491, o: 505, h: 506, l: 490 });
    dip.api.cash = 200;
    await at(dip, '15:56');
    assert.equal(parkBuys(dip.api).length, 1, 'weak close: parks');
    assert.ok(dip.msgs.some((m) => /^Trend-and-dip says hold tonight: the S&P 500 is below its 200-day average .* but closing weak \(6% up its range\), which tends to bounce\. Parking spare cash overnight: 2 shares of SPYM/.test(m)));
    // Back above its average: parks.
    site.market.spy.sum199 = 199 * 480;
    const up = margin(setup());
    up.api.cash = 200;
    await at(up, '09:35');
    spyAt(up, { c: 500, o: 499, h: 501, l: 498 });
    await at(up, '15:56');
    assert.equal(parkBuys(up.api).length, 1, 'above its average: parks');
    assert.ok(up.msgs.some((m) => /^Trend-and-dip says hold tonight: the S&P 500 is above its 200-day average/.test(m)));
  } finally { delete site.market; }
});

test('SPYM bought by the hold-only strategy is sold after the open like a night\'s parking', async () => {
  const ctx = margin(setup());
  ctx.api.held.SPYM = 2;
  ctx.api.cash = 30;
  const state = { trend: { start: '2026-10-23', shares: 2, cost: 80, buyDay: '2026-10-23', trades: [], days: [{ day: '2026-10-26' }], pending: null } };
  const { createRunner: make } = await import('../bot/runner.js');
  const r = make({ api: ctx.api, accountHash: 'H', mode: 'live', state, save: () => {}, getSiteData: async () => site, log: (t) => ctx.logs.push(t), rules: { startCash: 100, budget: 100 }, now: () => et('09:31') });
  assert.equal(state.trend.shares, 0);
  assert.deepEqual(state.park.legs.map((l) => [l.symbol, l.shares, l.price]), [['SPYM', 2, 80]]);
  ctx.clock.set('09:31');
  await r.tick();
  const sells = marketSells(ctx.api);
  assert.equal(sells.length, 1);
  assert.equal(sells[0].quantity, 2);
});

test('live, margin: spare cash buys whole shares of an S&P 500 fund after the close, sold after the next open, before trading', async () => {
  const ctx = margin(setup());
  ctx.api.held.SPYM = 2; // shares you owned before: never sold by the parking
  ctx.api.cash = 200;
  await at(ctx, '09:35');
  await at(ctx, '15:55');
  assert.equal(parkBuys(ctx.api).length, 0, 'not before the close-out');
  await at(ctx, '15:56');
  const buys = parkBuys(ctx.api);
  assert.equal(buys.length, 1);
  assert.equal(buys[0].orderLegCollection[0].instrument.symbol, 'SPYM');
  assert.equal(buys[0].quantity, 2, 'whole shares, only what the spare cash covers');
  assert.ok(ctx.msgs.some((m) => /Parking spare cash overnight: 2 shares of SPYM, an S&P 500 fund \(about \$162\.00\)/.test(m)));
  ctx.api.fill(buys[0].orderId, FUND);
  await at(ctx, '15:57');
  assert.equal(parkBuys(ctx.api).length, 1, 'parks once');
  await at(ctx, '16:01');
  assert.ok(ctx.msgs.some((m) => /Day done: 0 trades.*Parked overnight: SPYM/.test(m)));

  // Next morning, 1% higher: sold first; the day starts once the cash is back.
  ctx.api.q.SPYM = { c: FUND * 1.01, o: FUND * 1.01, h: FUND * 1.01, l: FUND * 1.01 };
  await at(ctx, '09:30', null, '2026-10-28');
  const sells = marketSells(ctx.api);
  assert.equal(sells.length, 1);
  assert.equal(sells[0].quantity, 2, 'only the parked shares');
  assert.equal(ctx.state.today, null, 'trading waits for the sale');
  ctx.api.fill(sells[0].orderId, FUND * 1.01);
  await at(ctx, '09:31', null, '2026-10-28');
  assert.equal(ctx.state.park, null);
  assert.equal(ctx.state.today.day, '2026-10-28');
  assert.equal(ctx.api.held.SPYM, 2, 'your own shares are still there');
  assert.equal(ctx.state.parkStats.nights, 1);
  assert.equal(ctx.state.parkStats.pl, 1.62);
  assert.ok(ctx.msgs.some((m) => /Sold last night's parked shares \(SPYM\): \+\$1\.62\. All 1 night parked so far: \+\$1\.62/.test(m)));
});

test('parking: only cash the account owns, never with a cash account or less than one share', async () => {
  const cash = setup(); // a CASH account: money from the morning sale wouldn't be settled for trading
  cash.api.q.SPYM = { c: FUND, o: FUND, h: FUND, l: FUND };
  await at(cash, '09:35');
  await at(cash, '15:56');
  assert.equal(parkBuys(cash.api).length, 0);

  // A winner held overnight: only the cash left beside it counts.
  const ctx = margin(setup());
  await boughtABC(ctx);
  await at(ctx, '15:55', { c: 20.4 });
  await at(ctx, '15:56', { c: 20.4 });
  assert.ok(ctx.api.cash < FUND && parkBuys(ctx.api).length === 0, `$${ctx.api.cash.toFixed(2)} left: no share fits, nothing borrowed`);

  const more = margin(setup());
  more.api.cash = 200;
  await boughtABC(more);
  await at(more, '15:55', { c: 20.4 });
  await at(more, '15:56', { c: 20.4 });
  const buys = parkBuys(more.api);
  assert.equal(buys.length, 1);
  assert.ok(buys[0].quantity * FUND <= more.api.cash, 'only the cash beside the held stock');
});

test('parking: if Schwab turns the buy down, nothing is bought and parking turns off', async () => {
  const ctx = margin(setup());
  ctx.state.parkOff = { day: '2026-10-20', why: 'an older partial-share refusal' }; // from before: doesn't block the fund
  const place = ctx.api.placeOrder.bind(ctx.api);
  let tries = 0;
  ctx.api.placeOrder = async (h, o) => {
    if (o.orderType === 'MARKET' && o.orderLegCollection[0].instruction === 'BUY') { tries++; throw new Error('Schwab POST /trader/v1/accounts/…/orders failed (400): Not allowed'); }
    return place(h, o);
  };
  await at(ctx, '09:35');
  await at(ctx, '15:56');
  assert.equal(tries, 1);
  assert.deepEqual([ctx.state.parkOff.symbol, ctx.state.parkOff.why], ['SPYM', 'Not allowed']);
  assert.ok(ctx.msgs.some((m) => /turned down the SPYM buy \(Not allowed\).*parking is now off/.test(m)));
  assert.equal(ctx.state.park, null);
  await at(ctx, '09:35', null, '2026-10-28');
  await at(ctx, '15:56', null, '2026-10-28');
  assert.equal(tries, 1, 'not tried again');
});

test('parking: a buy still waiting in the morning is cancelled; stopping the bot sells parked shares', async () => {
  const ctx = margin(setup());
  await at(ctx, '09:35');
  await at(ctx, '15:56');
  const [buy] = parkBuys(ctx.api);
  await at(ctx, '09:30', null, '2026-10-28');
  assert.equal(ctx.api.orders.get(String(buy.orderId)).status, 'CANCELED', 'never filled: cancelled, nothing to sell');
  assert.equal(marketSells(ctx.api).length, 0);
  assert.equal(ctx.state.park, null);
  assert.equal(ctx.state.today.day, '2026-10-28', 'trading starts');

  const stop = margin(setup());
  await at(stop, '09:35');
  await at(stop, '15:56');
  stop.api.fill(parkBuys(stop.api)[0].orderId, FUND);
  await stop.runner.stopAll('You stopped the bot.');
  assert.equal(marketSells(stop.api).length, 1, 'the kill switch sells it too');
});

test('parking: last night\'s part-shares (older version) are still sold in the morning', async () => {
  const ctx = margin(setup());
  ctx.api.q.MSFT = { c: 400, o: 400, h: 400, l: 400 };
  ctx.api.held.MSFT = 0.05;
  ctx.state.park = { day: '2026-10-27', legs: [{ symbol: 'MSFT', price: 400, shares: 0.05, before: 0, filled: true, buyId: 'X' }] };
  await at(ctx, '09:30', null, '2026-10-28');
  const [sell] = marketSells(ctx.api);
  assert.equal(sell.quantity, 0.05);
});

test('dry run: shows what parking would do without sending orders', async () => {
  const ctx = margin(setup('dry-run'));
  await at(ctx, '09:35');
  await at(ctx, '15:56');
  assert.equal(ctx.api.sent.length, 0);
  assert.ok(ctx.logs.some((l) => /\[dry run\] Would park spare cash overnight: 1 share of SPYM/.test(l)));
  await at(ctx, '09:30', null, '2026-10-28');
  assert.equal(ctx.state.park, null);
  assert.ok(ctx.logs.some((l) => /\[dry run\] Sold last night's parked shares/.test(l)));
});

test('error messages never show the account code', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ message: 'nope' }), { status: 400 });
  const s = new Schwab({ appKey: 'K', appSecret: 'S', tokenFile: '/dev/null', fetchImpl });
  s.tokens = { refresh_token: 'r', access_token: 'a', expiresAt: Date.now() + 3600e3, loggedInAt: Date.now() };
  await assert.rejects(s.previewOrder('42F80B4F2E3A6ACBF0D363039215173D41E683E4E392B', {}), (e) => /accounts\/…\/previewOrder failed \(400\): nope/.test(e.message) && !/42F80B/.test(e.message));
});

test('market hours: Schwab\'s half-day closing time', async () => {
  const s = new Schwab({ appKey: 'K', appSecret: 'S', callbackUrl: 'https://127.0.0.1', tokenFile: '/dev/null' });
  s.request = async () => ({ json: { equity: { EQ: { isOpen: true, sessionHours: { regularMarket: [{ start: '2026-12-24T09:30:00-05:00', end: '2026-12-24T13:00:00-05:00' }] } } } } });
  assert.deepEqual(await s.marketHours('2026-12-24'), { open: true, closeMin: 780 });
  s.request = async () => ({ json: { equity: { equity: { isOpen: false } } } });
  assert.deepEqual(await s.marketHours('2026-12-25'), { open: false, closeMin: null });
});

test('half day: no new buys in the last hour, day trades sold 5 minutes before the 1pm close', async () => {
  const ctx = setup();
  ctx.api.marketHours = async () => ({ open: true, closeMin: 780 });
  await at(ctx, '09:35');
  assert.equal(ctx.state.today.rules.flatMin, 775);
  assert.equal(ctx.state.today.rules.lastEntryMin, 720);
  assert.ok(ctx.logs.some((l) => /Half day: the market closes at 1:00pm/.test(l)));
  assert.ok(!ctx.logs.some((l) => /practice/.test(l)));
  await at(ctx, '10:01', { c: 20.1 });
  await at(ctx, '10:02', { c: 20.25 });
  const pos = ctx.state.today.positions[0];
  ctx.api.fill(pos.orderId, 20.26);
  await at(ctx, '10:03', { c: 20.3 });
  await at(ctx, '12:54', { c: 20.2 });
  assert.ok(!pos.flattenOrderId);
  await at(ctx, '12:55', { c: 20.2 });
  assert.ok(pos.flattenOrderId, 'sold at 12:55, not 3:55');
  ctx.api.fill(pos.flattenOrderId, 20.2);
  await at(ctx, '12:56', { c: 20.2 });
  assert.ok(!ctx.logs.some((l) => /practice/.test(l)), 'missing price: tries again quietly');
  await at(ctx, '12:59', { c: 20.2 });
  await at(ctx, '13:01', { c: 20.2 });
  assert.ok(ctx.state.today.done, 'the day ends at the 1pm close');
  assert.equal(ctx.logs.filter((l) => l.startsWith('[practice] Nasdaq-100 trend-and-dip: no up-to-date prices')).length, 1, 'no fund price: retried, then skipped once');
  assert.ok(!ctx.logs.some((l) => l.startsWith('[practice] S&P 500')), 'the S&P 500 version is real now: no practice');
  assert.ok(ctx.logs.some((l) => /^Day done/.test(l)));
  // Without Schwab's answer, the known half days still count.
  assert.equal(ctx.runner.closeOf('2026-12-24'), 780);
  assert.equal(ctx.runner.closeOf('2026-12-23'), 960);
});

test('trend-and-dip practice: works out the rule at 3:55pm, keeps a pretend account, sends no orders', async () => {
  const siteData = { ...site, market: { spy: { symbol: 'SPY', prevClose: 495, avg200: 480, sum199: 199 * 480 }, qqq: { symbol: 'QQQ', prevClose: 400, avg200: 420, sum199: 199 * 420 } } };
  const ctx = setup('live', {}, { siteData });
  const bars = ctx.api.fiveMinuteBars.bind(ctx.api);
  let spyBars = [], qqqBars = [];
  ctx.api.fiveMinuteBars = async (sym, w) => (sym === 'SPY' ? spyBars : sym === 'QQQ' ? qqqBars : bars(sym, w));
  const day = async (date, spy, qqq = { c: 400, o: 401, h: 405, l: 395 }) => {
    ctx.api.q.SPY = spy; ctx.api.q.SPYM = { c: 30, o: 30, h: 30, l: 30 };
    ctx.api.q.QQQ = qqq; ctx.api.q.QQQM = { c: 280, o: 280, h: 280, l: 280 };
    spyBars = [{ t: Date.parse(`${date}T13:30:00Z`), open: spy.c, high: spy.h, low: spy.l, close: spy.c }];
    qqqBars = [{ t: Date.parse(`${date}T13:30:00Z`), open: qqq.c, high: qqq.h, low: qqq.l, close: qqq.c }];
    await at(ctx, '09:35', null, date);
    await at(ctx, '15:55', null, date);
  };
  // The S&P 500 version is real now (it decides the overnight parking): only the Nasdaq-100 one practises.
  // Nasdaq-100 below its average and mid-range → the pretend $1,000 stays in cash.
  await day('2026-10-27', { c: 500, o: 499, h: 501, l: 498 });
  assert.equal(ctx.state.practice, undefined);
  assert.ok(!ctx.logs.some((l) => /^\[practice\] S&P 500/.test(l)));
  assert.deepEqual([ctx.state.practiceNq.startCash, ctx.state.practiceNq.shares], [1000, 0]);
  assert.ok(ctx.logs.some((l) => /^\[practice\] Nasdaq-100 trend-and-dip would stay in cash: the Nasdaq-100 is below its 200-day average \(QQQ \$400\.00/.test(l)));
  // The Nasdaq-100 closes back above its average → 3 QQQM ($840 of the pretend $1,000).
  await day('2026-10-28', { c: 470, o: 479, h: 480, l: 469 }, { c: 430, o: 425, h: 431, l: 424 });
  assert.equal(ctx.state.practiceNq.shares, 3);
  assert.ok(ctx.logs.some((l) => /^\[practice\] Nasdaq-100 trend-and-dip would BUY 3 QQQM/.test(l)));
  // Below its average and not weak → sell.
  await day('2026-10-29', { c: 470, o: 476, h: 480, l: 465 }, { c: 400, o: 430, h: 433, l: 390 });
  assert.equal(ctx.state.practiceNq.shares, 0);
  assert.equal(ctx.state.practiceNq.trades.length, 1);
  assert.ok(ctx.logs.some((l) => /would SELL 3 QQQM/.test(l)));
  assert.equal(ctx.api.sent.length, 0, 'paper only: no orders');
  await at(ctx, '15:56', null, '2026-10-29');
  assert.equal(ctx.state.practiceNq.days.length, 3, 'once a day');
  await at(ctx, '16:01', null, '2026-10-29');
  assert.ok(ctx.logs.some((l) => /^Day done.*Trend-and-dip practice: Nasdaq-100 \(since 2026-10-27\) pretend \$\d+\.\d\d .*on \$1000\.00\), in cash, 1 trade, 0 won\. Paper only/.test(l)));
  assert.match(practiceText(null), /at 3:55pm/);
  assert.match(practiceText({}, ['Nasdaq-100']), /Nasdaq-100: starts at today's 3:55pm check/);
});

test('connection trouble: quiet for a one-off timeout, said once it lasts 2 minutes, then every 10', () => {
  const net = {}, err = new NetworkError('Couldn\'t reach Schwab (timed out) while getting prices. Will try again.');
  const t0 = Date.parse('2026-12-28T17:56:53Z');
  assert.equal(connectionNote(net, err, t0), null);
  assert.equal(connectionNote(net, null, t0 + 15e3), null, 'back on the next round: nothing to say');
  assert.equal(connectionNote(net, err, t0 + 60e3), null);
  assert.equal(connectionNote(net, err, t0 + 150e3), null, 'a new outage starts its own clock');
  assert.match(connectionNote(net, err, t0 + 181e3), /out of reach for 2 minutes \(timed out\).*stop-loss and target at Schwab/);
  assert.equal(connectionNote(net, err, t0 + 5 * 60e3), null);
  assert.equal(connectionNote(net, err, t0 + 12 * 60e3), null, 'not again within 10 minutes');
  assert.match(connectionNote(net, err, t0 + 13.1 * 60e3), /out of reach for 12 minutes/);
  assert.equal(connectionNote(net, null, t0 + 14 * 60e3), 'Connection to Schwab is back.');
  assert.equal(connectionNote(net, null, t0 + 15 * 60e3), null);
});

test('no daily limit, up to 3 at once: two breakouts both trade, and together never spend more than the cash', async () => {
  const two = { ...site, stocks: [
    { symbol: 'ABC', sector: 'Technology', prevClose: 20, atr: 2, pBig: 0.6, dollarVol: 1e9 },
    { symbol: 'XYZ', sector: 'Health Care', prevClose: 20, atr: 2, pBig: 0.55, dollarVol: 1e9 },
  ] };
  const ctx = setup('live', { autoSize: true }, { siteData: two });
  ctx.api.cash = 1000;
  ctx.api.q.XYZ = { c: 20, o: 19.9, h: 20.2, l: 19.8 };
  await at(ctx, '09:35');
  assert.deepEqual(Object.keys(ctx.state.today.watch).sort(), ['ABC', 'XYZ']);
  assert.equal(ctx.state.today.rules.maxOpen, 3);
  ctx.api.q.XYZ.c = 20.1;
  await at(ctx, '10:01', { c: 20.1 });
  ctx.api.q.XYZ.c = 20.25;
  await at(ctx, '10:02', { c: 20.25 });
  const buys = ctx.api.sent.filter((o) => o.orderStrategyType === 'TRIGGER');
  assert.equal(buys.length, 2, 'both breakouts sent');
  const atLimit = buys.reduce((t, o) => t + o.orderLegCollection[0].quantity * o.price, 0);
  assert.ok(atLimit <= 1000, `both orders at their limit price fit in the cash ($${atLimit.toFixed(2)})`);
  // Together they can't lose more than the day's loss limit if both hit their stops.
  const [a, b] = ctx.state.today.positions;
  assert.ok((a.entry - a.stop) * a.shares + (b.entry - b.stop) * b.shares <= ctx.state.today.rules.maxDailyLoss + 0.01);
  for (const p of ctx.state.today.positions) ctx.api.fill(p.orderId, p.limit);
  await at(ctx, '10:03', { c: 20.3 });
  assert.ok(ctx.state.today.positions.every((p) => p.filled && p.stopOrderId && p.targetOrderId), 'each has its own stop and target at Schwab');
  assert.ok(ctx.api.cash >= -0.01, `never borrowed (cash left $${ctx.api.cash.toFixed(2)})`);
});
