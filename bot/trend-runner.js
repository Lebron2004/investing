// The Schwab bot's trend-and-dip strategy (real money from Dec 30, 2026, the user's choice after every
// day-trading version lost money on years it was never tuned on; see research/README.md). Day trading
// is still in bot/runner.js: `node bot/schwab-bot.js daytrade` switches back.
//
// Once a day, 5 minutes before the close (3:55pm, 12:55pm on a half day), it checks the S&P 500
// against its 200-day average and whether the day is closing weak: the same rule as the website's
// paper test (public/js/lib/trenddip.js). Then:
//   hold → buys whole shares of SPYM (a cheap S&P 500 fund) with the cash the account owns
//   cash → sells the SPYM shares the bot bought
// On most days there's nothing to do. Shares are held overnight and for weeks, so stopping the bot
// (Ctrl+C, the STOP file, closing the window) never sells them. It never uses borrowed money, and it
// only ever sells shares it bought itself.
//
// mode 'dry-run': real Schwab prices, a pretend account (nothing is sent). mode 'live': real orders.

import { nyClock } from '../public/js/lib/daytrade.js';
import { fmtMin, OPEN_MIN } from '../public/js/lib/autopilot.js';
import { nyDayMinute } from '../lib/replay-data.js';
import { trendDipNow } from '../public/js/lib/trenddip.js';
import { marketBuy, marketSell, fillPrice, isDone, LoginNeeded, NetworkError } from './schwab.js';
import { EARLY_CLOSE, PRACTICE, heldIn, practiceRunner, forecastsCurrent } from './runner.js';

export const TREND = { name: 'S&P 500', signal: 'SPY', fund: 'SPYM' };
// The Nasdaq-100 version keeps practising with pretend money (one QQQM share costs more than the
// account had when this started).
const NQ_PRACTICE = PRACTICE.filter((t) => t.name === 'Nasdaq-100');
const r2 = (n) => Math.round(n * 100) / 100;
const money = (x) => `${x >= 0 ? '+' : '−'}$${Math.abs(x).toFixed(2)}`;
const shortDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// Cash the account owns (never borrowed money): Schwab's cash available to trade, but no more than
// the account's value minus the stocks in it. null if Schwab didn't say.
export function ownedCash(a) {
  const b = a?.currentBalances || {};
  const avail = b.cashAvailableForTrading ?? b.availableFunds ?? b.cashBalance;
  if (avail == null) return null;
  if (b.liquidationValue == null) return a?.type === 'CASH' ? avail : null; // a cash account can't borrow
  const owned = b.liquidationValue - (a.positions || []).reduce((t, x) => t + (x.longQuantity > 0 ? Math.max(0, x.marketValue ?? 0) : 0), 0);
  return Math.max(0, Math.min(avail, owned));
}

export function createTrendRunner({ api, accountHash, mode = 'dry-run', state, save, getSiteData, notify = () => {}, log = () => {}, now = () => Date.now() }) {
  const live = mode === 'live';
  const st = state;
  const say = (text, { push = false } = {}) => { log(text); if (push) notify(text); };
  const pre = live ? '' : '[dry run] ';
  const practiceTrend = practiceRunner({ api, st, say, now });
  // The bot's own position. trades: finished round trips; days: one line per 3:55pm check.
  st.trend ??= { start: null, shares: 0, cost: 0, buyDay: null, trades: [], days: [], pending: null, cash: null };
  const t = st.trend;
  const fresh = (q) => q && q.c > 0 && now() - q.t * 1000 < 10 * 60e3;
  const holdingText = (px) => (t.shares
    ? `holding ${t.shares} ${TREND.fund} (bought ${shortDay(t.buyDay)} at $${t.cost.toFixed(2)}${px > 0 ? `, now $${px.toFixed(2)}: ${money((px - t.cost) * t.shares)}` : ''})`
    : 'in cash');

  async function tick() {
    const clock = nyClock(new Date(now()));
    // Holiday or half day? Asked once a day, as the session starts.
    if (clock.open && st.closedDay !== clock.day && !(await openToday(clock))) return save(st);
    if (t.pending) await checkPending(clock);
    const closeMin = closeOf(clock.day);
    let d = st.trendDay?.day === clock.day ? st.trendDay : null;
    if (!clock.open || clock.minutes >= closeMin) {
      if (d && !d.done && clock.minutes >= closeMin && !t.pending) {
        d.done = true;
        say(`Day done. Trend-and-dip: ${d.did || 'no check today'}. Now ${holdingText(d.fund)}.${d.value > 0 ? ` Account $${d.value.toFixed(2)}.` : ''} ${practiceText()}`, { push: true });
      }
      return save(st);
    }
    if (st.closedDay === clock.day) return;
    if (!d) {
      await startDay(clock);
      d = st.trendDay?.day === clock.day ? st.trendDay : null;
      if (!d) return save(st);
    }
    if (d.stopped || d.done) return;
    const m = clock.minutes;
    // Every 30 minutes before the check: where the S&P 500 is now, for the "still running" line.
    if (m < closeMin - 5 && now() - (d.peekAt || 0) >= 30 * 60e3) { d.peekAt = now(); await peek(clock, d); }
    if (m >= closeMin - 5) {
      if (!d.decided && !t.pending) await decide(clock, d, m >= closeMin - 1);
      for (const p of NQ_PRACTICE) if (st[p.dayKey] !== clock.day) await practiceTrend(p, clock, d, m >= closeMin - 1);
    }
    save(st);
  }

  async function openToday(clock) {
    if (st.openDay === clock.day) return true;
    const hours = api.marketHours ? await api.marketHours(clock.day).catch(() => null) : null;
    if (!(hours ? hours.open : await api.marketOpenToday(clock.day).catch(() => true))) {
      st.closedDay = clock.day;
      say(`Market holiday today (${clock.day}). Sleeping.`);
      return false;
    }
    st.openDay = clock.day;
    const cm = hours?.closeMin >= OPEN_MIN + 120 && hours.closeMin <= 960 ? hours.closeMin : EARLY_CLOSE[clock.day] ?? 960;
    st.hours = { day: clock.day, closeMin: cm };
    if (cm < 960) say(`Half day: the market closes at ${fmtMin(cm)} today, so the trend check is at ${fmtMin(cm - 5)}.`, { push: true });
    return true;
  }
  function closeOf(day) {
    return st.hours?.day === day ? st.hours.closeMin : EARLY_CLOSE[day] ?? 960;
  }

  async function startDay(clock) {
    if (!(await openToday(clock))) return;
    let data;
    try { data = await getSiteData(); } catch (err) {
      if (st.siteWarned !== clock.day) { st.siteWarned = clock.day; say(`Couldn't load the S&P 500's 200-day average from the website (${err.message}). Will keep trying.`); }
      return;
    }
    const spy = data.market?.spy || {}, qqq = data.market?.qqq || {};
    const d = st.trendDay = {
      day: clock.day, decided: false, done: false,
      trend: { sum199: spy.sum199 ?? null, avg200: spy.avg200 ?? null }, // today's price completes the average
      trendNq: { sum199: qqq.sum199 ?? null, avg200: qqq.avg200 ?? null }, // for the Nasdaq-100 practice
    };
    t.start ??= clock.day;
    let cash = null;
    if (live) {
      const a = await api.account(accountHash);
      cash = ownedCash(a);
      const held = heldIn(a, TREND.fund);
      // Shares sold outside the bot (in the Schwab app): it only counts what's still there.
      if (t.shares > held) {
        say(`Schwab shows ${held} ${TREND.fund}, fewer than the ${t.shares} the bot bought (sold in the Schwab app?). It now counts ${held}.`, { push: true });
        t.shares = held;
        if (!held) Object.assign(t, { cost: 0, buyDay: null });
      }
      // Anything left from the day-trading strategy is yours to keep or sell: this one never touches it.
      const left = [...(st.account?.carry || []).map((p) => `${p.shares} ${p.symbol}`), ...(st.park?.legs || []).filter((l) => !l.done).map((l) => `${l.shares} ${l.symbol} (parked overnight)`)];
      if (left.length && st.leftWarned !== clock.day) {
        st.leftWarned = clock.day;
        say(`Left from day trading: ${left.join(', ')}. The trend-and-dip strategy doesn't sell these: sell them in the Schwab app if you don't want them.`, { push: true });
      }
    } else {
      // Dry run: a pretend account that starts with the cash really in the account.
      if (t.cash == null) {
        const a = await api.account(accountHash).catch(() => null);
        t.cash = r2(ownedCash(a) ?? 100);
      }
      cash = t.cash;
    }
    const vs = spy.prevClose > 0 && spy.avg200 > 0
      ? ` At the last close the S&P 500 was ${spy.prevClose > spy.avg200 ? 'above' : 'below'} its 200-day average (SPY $${spy.prevClose.toFixed(2)} vs $${spy.avg200.toFixed(2)}).` : '';
    const stale = forecastsCurrent(data.updated, now()) ? '' : ' (Heads-up: the website hasn\'t updated since before the last close, so the 200-day average it uses is a day old.)';
    say(`${pre}Good morning. Trend-and-dip: ${holdingText()}${cash != null ? `, $${cash.toFixed(2)} cash` : ''}.${vs} At ${fmtMin(closeOf(clock.day) - 5)} it checks again and buys or sells ${TREND.fund} if the rule says so. Leave this window open until then.${stale}`, { push: true });
  }

  // What the rule would say if the check were now (only for the status line; never trades).
  async function peek(clock, d) {
    try {
      const idx = (await api.quotes([TREND.signal]))[TREND.signal];
      if (!fresh(idx) || !(d.trend.sum199 > 0 || d.trend.avg200 > 0)) return;
      let high = idx.h, low = idx.l;
      const bars = (await api.fiveMinuteBars(TREND.signal, { start: now() - 864e5, end: now() })).filter((b) => { const x = nyDayMinute(b.t); return x.day === clock.day && x.m >= OPEN_MIN; });
      if (bars.length) { high = Math.max(...bars.map((b) => b.high)); low = Math.min(...bars.map((b) => b.low)); }
      const sig = trendDipNow({ price: idx.c, high, low }, d.trend);
      d.peek = { price: idx.c, avg: r2(sig.average), place: Math.round(sig.place * 100) / 100, above: sig.above, hold: sig.hold };
    } catch (err) { if (err instanceof LoginNeeded) throw err; /* only a status line: skip it */ }
  }

  // 5 minutes before the close: what does the rule say, and is a trade needed?
  async function decide(clock, d, lastTry) {
    const m = clock.minutes;
    let q = {};
    try { q = await api.quotes([TREND.signal, TREND.fund]); } catch (err) { if (err instanceof LoginNeeded) throw err; }
    const idx = q[TREND.signal], fund = q[TREND.fund];
    if (!fresh(idx) || !fresh(fund) || !(d.trend.sum199 > 0 || d.trend.avg200 > 0)) {
      if (!lastTry) return; // try again on the next round, until a minute before the close
      d.decided = true;
      d.did = 'skipped (no prices)';
      say(`⚠ Trend-and-dip: no ${!fresh(idx) || !fresh(fund) ? 'up-to-date prices from Schwab' : '200-day average from the website'} by ${fmtMin(m)}, so no trade today. ${t.shares ? `Still holding ${t.shares} ${TREND.fund}.` : 'Staying in cash.'}`, { push: true });
      return;
    }
    // Today's high and low in regular hours (Schwab's quote can include early trading).
    let high = idx.h, low = idx.l;
    try {
      const bars = (await api.fiveMinuteBars(TREND.signal, { start: now() - 864e5, end: now() })).filter((b) => { const x = nyDayMinute(b.t); return x.day === clock.day && x.m >= OPEN_MIN; });
      if (bars.length) { high = Math.max(...bars.map((b) => b.high)); low = Math.min(...bars.map((b) => b.low)); }
    } catch (err) { if (err instanceof LoginNeeded) throw err; }
    const sig = trendDipNow({ price: idx.c, high, low }, d.trend);
    const px = fund.c;
    let held = t.shares, cash;
    if (live) {
      const a = await api.account(accountHash);
      held = heldIn(a, TREND.fund);
      if (t.shares > held) { t.shares = held; if (!held) Object.assign(t, { cost: 0, buyDay: null }); }
      cash = ownedCash(a);
      d.value = r2(a?.currentBalances?.liquidationValue ?? 0);
    } else {
      cash = t.cash;
      d.value = r2(t.cash + t.shares * px);
    }
    d.decided = true; // from here on, never a second order today
    d.fund = px;
    const vs = `SPY $${idx.c.toFixed(2)}, 200-day average $${sig.average.toFixed(2)}`;
    const why = sig.above ? `the S&P 500 is above its 200-day average (${vs})`
      : sig.hold ? `the S&P 500 is below its 200-day average (${vs}) but closing weak (${Math.round(sig.place * 100)}% up its range today), which tends to bounce`
        : `the S&P 500 is below its 200-day average (${vs})`;
    t.days = [...t.days.filter((x) => x.day !== clock.day), { day: clock.day, price: idx.c, avg: r2(sig.average), place: Math.round(sig.place * 100) / 100, hold: sig.hold, fund: px, value: d.value }].slice(-120);
    if (sig.hold) {
      // Room for the price to tick up before a market order fills (live), so it never needs to borrow.
      const spare = cash == null ? null : live ? cash * 0.99 - 0.5 : cash;
      const n = spare == null ? 0 : Math.floor(spare / px);
      if (n >= 1) return send(d, 'BUY', n, px, held, why);
      d.did = t.shares ? `kept holding ${t.shares} ${TREND.fund}` : 'stayed in cash';
      say(`${pre}Trend-and-dip: ${t.shares ? `keep holding ${t.shares} ${TREND.fund}` : cash == null ? `would buy ${TREND.fund}, but Schwab didn't say how much cash the account owns, so no trade today`
        : `would buy ${TREND.fund}, but $${Math.max(0, cash).toFixed(2)} doesn't cover one share ($${px.toFixed(2)})`}: ${why}.`);
    } else if (t.shares > 0) {
      return send(d, 'SELL', Math.min(t.shares, held), px, held, why);
    } else {
      d.did = 'stayed in cash';
      say(`${pre}Trend-and-dip: stay in cash: ${why}.`);
    }
  }

  async function send(d, side, shares, px, held, why) {
    const p = t.pending = { side, shares, price: px, day: d.day, before: held, sentAt: now() };
    const what = `${side} ${shares} ${TREND.fund} at market (about $${px.toFixed(2)}, $${(shares * px).toFixed(2)})`;
    d.did = `${side === 'BUY' ? 'bought' : 'sold'} ${shares} ${TREND.fund}`;
    if (!live) {
      say(`[dry run] Trend-and-dip: would ${what}: ${why}.`);
      t.pending = null;
      return applyFill(p, shares, px);
    }
    try {
      p.id = await api.placeOrder(accountHash, side === 'BUY' ? marketBuy({ symbol: TREND.fund, shares }) : marketSell({ symbol: TREND.fund, shares }));
    } catch (err) {
      if (err instanceof LoginNeeded) { t.pending = null; d.decided = false; d.did = null; throw err; } // nothing was sent
      if (err instanceof NetworkError) {
        p.uncertain = true; // it may or may not have gone through: the account's shares will tell
        say(`⚠ Trend-and-dip: ${err.message} The bot checks the account's ${TREND.fund} shares instead of sending it again.`, { push: true });
        return;
      }
      t.pending = null;
      d.did = `tried to ${side.toLowerCase()} ${shares} ${TREND.fund}, but Schwab turned it down`;
      say(`⚠ Trend-and-dip: Schwab turned down the order to ${what} (${err.message.replace(/^Schwab \S+ \S+ failed \(\d+\): /, '')}). Nothing changed. It checks again tomorrow.`, { push: true });
      return;
    }
    say(`Trend-and-dip: sent to Schwab: ${what} (order ${p.id}): ${why}.`, { push: true });
  }

  // Confirms a sent order. Market orders for SPYM fill within seconds; anything still waiting after
  // the close is cancelled, and whatever part filled is counted.
  async function checkPending(clock) {
    const p = t.pending;
    const late = clock.day !== p.day || clock.minutes >= closeOf(p.day) + 5;
    if (p.id) {
      let o = await api.getOrder(accountHash, p.id);
      if (!isDone(o?.status) && late) { try { await api.cancelOrder(accountHash, p.id); } catch { /* filled meanwhile */ } o = await api.getOrder(accountHash, p.id); }
      if (!isDone(o?.status) && !late) return;
      t.pending = null;
      const qty = o?.filledQuantity || 0;
      if (qty < p.shares) say(`⚠ Trend-and-dip: Schwab ${String(o?.status || 'ended').toLowerCase()} the order to ${p.side.toLowerCase()} ${p.shares} ${TREND.fund}${o?.statusDescription ? ` (${o.statusDescription})` : ''}: ${qty ? `only ${qty} went through` : 'nothing went through'}.`, { push: true });
      return applyFill(p, qty, fillPrice(o) ?? p.price);
    }
    // The order may or may not have reached Schwab: the account's shares say whether it did.
    const a = await api.account(accountHash);
    const held = heldIn(a, TREND.fund);
    const moved = Math.min(p.shares, Math.max(0, p.side === 'BUY' ? held - p.before : p.before - held));
    if (moved > 0 || late) {
      t.pending = null;
      if (!moved) say(`Trend-and-dip: the order to ${p.side.toLowerCase()} ${p.shares} ${TREND.fund} didn't go through (the account's shares didn't change). It checks again tomorrow.`, { push: true });
      return applyFill(p, moved, p.price);
    }
  }

  function applyFill(p, qty, price) {
    const d = st.trendDay?.day === p.day ? st.trendDay : null;
    if (d) d.did = qty > 0 ? `${p.side === 'BUY' ? 'bought' : 'sold'} ${qty} ${TREND.fund}` : `tried to ${p.side.toLowerCase()} ${p.shares} ${TREND.fund}, but nothing went through`;
    if (!(qty > 0)) return;
    price = r2(price);
    if (p.side === 'BUY') {
      t.cost = r2((t.cost * t.shares + price * qty) / (t.shares + qty));
      t.shares += qty;
      t.buyDay ??= p.day;
      if (!live) t.cash = r2(t.cash - qty * price);
      say(`${pre}Bought ${qty} ${TREND.fund} at $${price.toFixed(2)}. Now holding ${t.shares}. They stay overnight; the bot checks again at tomorrow's 3:55pm.`, { push: true });
    } else {
      const pl = r2((price - t.cost) * qty);
      t.trades = [...t.trades, { buyDay: t.buyDay, sellDay: p.day, shares: qty, entry: t.cost, exit: price, pl }].slice(-100);
      t.shares -= qty;
      if (!t.shares) Object.assign(t, { cost: 0, buyDay: null });
      if (!live) t.cash = r2(t.cash + qty * price);
      say(`${pre}Sold ${qty} ${TREND.fund} at $${price.toFixed(2)}: ${money(pl)}. ${t.shares ? `Still holding ${t.shares}.` : 'Now in cash until the rule says buy again.'}`, { push: true });
    }
  }

  // Ctrl+C, the STOP file or your phone: no more trades today. The shares stay (holding is the
  // strategy); an order still waiting is cancelled.
  async function stopAll(why = 'You stopped the bot.') {
    const d = st.trendDay;
    if (d?.day === nyClock(new Date(now())).day) { d.stopped = true; if (!d.decided) d.did = 'stopped before today\'s check'; }
    const p = t.pending;
    if (p?.id && live) {
      try {
        await api.cancelOrder(accountHash, p.id).catch(() => {});
        const o = await api.getOrder(accountHash, p.id);
        if (isDone(o?.status)) { t.pending = null; applyFill(p, o.filledQuantity || 0, fillPrice(o) ?? p.price); }
      } catch (err) { say(`⚠ Couldn't cancel the waiting ${TREND.fund} order: ${err.message}. Check the Schwab app.`, { push: true }); }
    }
    say(`${why} ${t.shares ? `Still holding ${t.shares} ${TREND.fund}: stopping never sells it (trend-and-dip holds for days or weeks). To sell it now, sell ${TREND.fund} in the Schwab app.` : 'The bot holds nothing.'}`);
    save(st);
  }

  // For the 30-minute "still running" line.
  function statusLine(hiccups) {
    const d = st.trendDay;
    const day = nyClock(new Date(now())).day;
    const at = fmtMin(closeOf(day) - 5);
    const next = d?.day === day && d.decided ? `today's check is done (${d.did})` : `the trend check is at ${at}`;
    let right = '';
    const p = d?.day === day && !d.decided ? d.peek : null;
    if (p) {
      const where = p.above ? 'above its 200-day average' : p.hold ? `below its 200-day average but near today's low (${Math.round(p.place * 100)}% up its range)` : `below its 200-day average (${Math.round(p.place * 100)}% up today's range)`;
      const would = p.hold ? (t.shares ? `keeps holding ${TREND.fund}` : `buys ${TREND.fund}`) : (t.shares ? `sells its ${TREND.fund}` : 'stays in cash');
      right = `. Right now the S&P 500 is $${p.price.toFixed(2)}, ${where} ($${p.avg.toFixed(2)}): if it's like that at ${at}, the bot ${would}`;
    }
    return `Still running: trend-and-dip ${holdingText()}${right}; ${next}${hiccups ? ` · ${hiccups} connection hiccup${hiccups === 1 ? '' : 's'} (retried)` : ''}.`;
  }

  // "Today only": the reason to stop, once today's session is over (or there isn't one).
  function finished() {
    const c = nyClock(new Date(now()));
    if (c.weekend) return 'The market is closed today (weekend).';
    if (st.closedDay === c.day) return 'The market is closed today (holiday).';
    const close = closeOf(c.day);
    const d = st.trendDay?.day === c.day ? st.trendDay : null;
    if (c.minutes < close + 2 || (d && !d.done && c.minutes < close + 15) || (t.pending && c.minutes < close + 15)) return null;
    return d ? `The market has closed. Done for today. Trend-and-dip: ${holdingText(d.fund)}. Start the bot again on the next market day, any time before 3:55pm.`
      : st.siteWarned === c.day ? 'The market has closed. No trend check today: the website\'s 200-day average never loaded. It tries again on the next market day.'
        : 'The market already closed for today. Start it again on the next market day, any time before 3:55pm.';
  }

  function practiceText() {
    const p = st.practiceNq;
    if (!p) return 'Nasdaq-100 practice: starts at today\'s check (a pretend $1,000 in QQQM, paper only).';
    const value = p.days.at(-1)?.value ?? p.startCash;
    const ret = value / p.startCash - 1;
    return `Nasdaq-100 practice (pretend $${p.startCash.toFixed(0)} since ${p.start}): $${value.toFixed(2)} (${ret >= 0 ? '+' : '−'}${Math.abs(ret * 100).toFixed(1)}%), ${p.shares ? `holding ${p.shares} QQQM` : 'in cash'}. Paper only.`;
  }

  return { kind: 'trend', tick, stopAll, statusLine, finished, state: st, live, closeOf };
}

// One line about the real trend-and-dip account, for `status` and the morning.
export function trendStatus(st) {
  const t = st?.trend;
  if (!t?.start) return 'Trend-and-dip: no check yet. The first one is at 3:55pm on the next market day the bot runs.';
  const won = t.trades.filter((x) => x.pl > 0).length, pl = r2(t.trades.reduce((a, x) => a + x.pl, 0));
  const last = t.days.at(-1);
  return `Trend-and-dip (since ${t.start}): ${t.shares ? `holding ${t.shares} ${TREND.fund} bought at $${t.cost.toFixed(2)}` : 'in cash'}${t.trades.length ? `; ${t.trades.length} sale${t.trades.length === 1 ? '' : 's'}, ${won} won, ${money(pl)} in all` : ''}${last ? `; last check ${last.day}: SPY $${last.price} vs 200-day average $${last.avg} → ${last.hold ? 'hold' : 'cash'}` : ''}.`;
}
