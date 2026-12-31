// The Schwab bot's brain-to-broker loop. The decisions come from AutoPilot's engine
// (public/js/lib/autopilot.js, the same code as the website's paper bot and its Test/Train).
// This file turns those decisions into real Schwab orders and reports what Schwab did back.
//
// Every buy is sent as ONE "1st Triggers OCO" order: a limit buy (never pays more than 0.5% above
// the breakout trigger) plus a stop-loss and a profit target that live at Schwab. So even if this
// computer crashes or loses internet, every position stays protected by a stop at the broker.
//
// mode 'dry-run': real Schwab prices, pretend orders (nothing is sent). Default.
// mode 'live':    real orders in your Schwab account.

import { nyClock } from '../public/js/lib/daytrade.js';
import {
  normalizeRules, newBotAccount, pickWatchlist, fmtMin, newDay, step, endDay, setMarket, setOpeningRange,
  keepsOvernight, holdOvernight, endOfDayWhy,
  blockEntries, applyLearned, sizeForAccount, heldCost, brokerFilled, brokerCancelled, brokerExit, triggerOf, OPEN_MIN,
} from '../public/js/lib/autopilot.js';
import { nyDayMinute } from '../lib/replay-data.js';
import { trendDipNow, TREND_DIP } from '../public/js/lib/trenddip.js';
import { bracketOrder, exitOco, marketSell, marketBuy, flattenOrder, fillPrice, isDone, LoginNeeded, NetworkError } from './schwab.js';

const r2 = (n) => Math.round(n * 100) / 100;
const ENTRY_TIMEOUT_MS = 90e3; // cancel a buy that hasn't filled in 90 seconds (the price ran away)

// Overnight parking (rules.parkOvernight; margin accounts only). After 3:55pm, the trend-and-dip rule
// decides whether the cash the bot isn't using goes into whole shares of an S&P 500 fund (SPYM, about
// $86 a share: a whole share fits a small account). They're sold right after the next open, before
// the day's trading starts, so day trading always has the cash. It never uses borrowed money.
// Since Dec 31, 2026 (the user's choice): day trading during the day, trend-and-dip with real money at
// the end of it. Over the past year the S&P 500 rose more overnight than during the day.
export const PARK_FUND = 'SPYM';
const PARK_WAIT_MIN = 10; // in the morning, wait up to 10 minutes for the sale before trading starts
// Half days (the market closes at 1pm). Schwab's market hours say so each morning; this list is only
// the fallback if that call fails.
export const EARLY_CLOSE = { '2026-11-27': 780, '2026-12-24': 780, '2027-11-26': 780 };
// Trend-and-dip practice, two versions: the fund that gives the signal and the cheap one it would buy.
// The S&P 500 one uses this account's money; the Nasdaq-100 one a pretend $1,000, since one QQQM
// share (about $280) costs more than the account had when it started (Dec 2026).
export const PRACTICE = [
  { name: 'S&P 500', signal: 'SPY', fund: 'SPYM', key: 'practice', dayKey: 'practiceDay', past: (s) => s.trend, cash: (s) => s.rules.budget },
  { name: 'Nasdaq-100', signal: 'QQQ', fund: 'QQQM', key: 'practiceNq', dayKey: 'practiceNqDay', past: (s) => s.trendNq, cash: () => 1000 },
];
// The S&P 500 version trades for real now (it decides the overnight parking); the Nasdaq-100 one
// keeps practising.
const NQ_PRACTICE = PRACTICE.filter((t) => t.name === 'Nasdaq-100');
const clean = (n) => Math.round(n * 1e6) / 1e6;
export const heldIn = (a, symbol) => (a?.positions || []).find((p) => p.instrument?.symbol === symbol)?.longQuantity ?? 0;

const deskRecords = (data) => [...(data.stocks || []), ...(data.etfs || [])]
  .map((r) => ({ symbol: r.symbol, sector: r.sector, prevClose: r.prevClose, atr: r.atr, pBig: r.pBig, dollarVol: r.dollarVol, flags: r.flags, news: r.news, earningsIn: r.earningsIn }));

/**
 * api: a Schwab client (or a fake in tests). accountHash: Schwab's id for the account.
 * state: { account, today } (persisted by the caller via save()). getSiteData(): the website's
 * data/daytrade.json (AI forecasts). notify(text): phone notification. log(text): console/file.
 */
// The AI's forecasts are built from each day's closing prices, so they're current when the website
// was updated after the most recent weekday close (on a Monday morning, Friday's close counts).
export function forecastsCurrent(updated, nowMs) {
  const t = Date.parse(updated);
  if (!Number.isFinite(t)) return false;
  const today = nyClock(new Date(nowMs));
  let d = new Date(`${today.day}T12:00:00Z`);
  if (today.weekend || today.minutes < 960) do { d = new Date(d.getTime() - 864e5); } while ([0, 6].includes(d.getUTCDay()));
  const lastCloseDay = d.toISOString().slice(0, 10);
  const u = nyClock(new Date(t));
  return u.day > lastCloseDay || (u.day === lastCloseDay && u.minutes >= 960);
}

export function createRunner({ api, accountHash, rules: rulesIn, mode = 'dry-run', state, save, getSiteData, getLearned = async () => null, notify = () => {}, log = () => {}, now = () => Date.now() }) {
  const live = mode === 'live';
  const rules = normalizeRules(rulesIn);
  state.account ??= newBotAccount(rules);
  // Restarted during the day (e.g. after an update): if the bot hasn't traded yet today, start the
  // day fresh so the current rules and code apply. If it already traded, keep the day as it is.
  {
    const t0 = nyClock(new Date(now()));
    const d = state.today;
    if (d?.day === t0.day && !d.done && !d.positions?.length && !d.trades && !d.fills?.length) state.today = null;
  }
  const st = state;
  const say = (text, { push = false } = {}) => { log(text); if (push) notify(text); };
  const practiceTrend = practiceRunner({ api, st, say, now });
  // SPYM bought by the hold-only trend-and-dip strategy (bot/trend-runner.js) is treated like a night's
  // parking: sold after the next open so day trading has the cash, then the 3:55pm check decides again.
  if (st.trend?.shares > 0 && !st.park) {
    st.park = { day: st.trend.days?.at(-1)?.day ?? st.trend.buyDay ?? 'earlier', legs: [{ symbol: PARK_FUND, price: st.trend.cost, shares: st.trend.shares, before: 0, filled: true }] };
    Object.assign(st.trend, { shares: 0, cost: 0, buyDay: null });
  }

  async function tick() {
    const clock = nyClock(new Date(now()));
    if (st.today && st.today.day !== clock.day) {
      if (st.today.positions.some((p) => p.filled && !p.overnight)) say(`⚠ ${st.today.day} ended with open positions in the bot's records. Check thinkorswim.`, { push: true });
      endDay(st.today, st.account, { note: 'closed at the last price the bot saw' });
      st.today = null;
    }
    // Holiday or half day? Asked once a day, as the session starts.
    if (clock.open && st.closedDay !== clock.day && !(await openToday(clock))) return save(st);
    const closeMin = closeOf(clock.day);
    if (!clock.open || clock.minutes >= closeMin) {
      if (st.today && !st.today.done && clock.minutes >= closeMin) {
        const sum = endDay(st.today, st.account, { m: closeMin });
        if (sum) say(`Day done: ${sum.trades} trade${sum.trades === 1 ? '' : 's'}, ${sum.pl >= 0 ? '+' : '−'}$${Math.abs(sum.pl).toFixed(2)}.${heldText(sum.holding)}${parkText(st.park, sum.day)} ${practiceText(st, ['Nasdaq-100'])}`, { push: true });
      }
      return save(st);
    }
    if (st.closedDay === clock.day) return;
    if (!st.today) {
      // Last night's parked shares are sold first, so today's budget includes that cash.
      if (st.park && st.park.day !== clock.day) {
        if (!(await openToday(clock))) return save(st);
        await tendPark(clock);
        if (st.park && clock.minutes < OPEN_MIN + PARK_WAIT_MIN) return save(st);
      }
      await startDay(clock);
      if (!st.today) return save(st);
    }
    const s = st.today;
    if (s.done) return;

    const m = clock.minutes;
    const syms = Object.keys(s.watch);
    const quotes = await api.quotes([...syms, 'SPY']);
    // Schwab marks each quote real-time or delayed. Trading on delayed prices would be a mistake,
    // so say so once a day.
    const delayed = Object.entries(quotes).filter(([, q]) => q.realtime === false).map(([sym]) => sym);
    if (delayed.length && s.delayedWarned !== true) {
      s.delayedWarned = true;
      say(`⚠ Schwab is sending DELAYED prices for ${delayed.join(', ')}. Breakouts and stops would be judged late. In the Schwab app or thinkorswim, check that your market-data agreements are accepted (and real-time quotes are on), then restart the bot.`, { push: true });
    }
    const fresh = (q) => q && q.c > 0 && now() - q.t * 1000 < 10 * 60e3;
    if (fresh(quotes.SPY)) setMarket(s, { open: quotes.SPY.o, last: quotes.SPY.c });
    const orEnd = OPEN_MIN + s.rules.orMinutes;
    for (const sym of syms) {
      const q = quotes[sym];
      if (!fresh(q)) continue;
      const w = s.watch[sym];
      if (w.open == null && q.o > 0) w.open = q.o;
      if (!w.orDone) {
        if (m < orEnd) { w.last = q.c; continue; }
        await exactOpeningRange(s, sym, orEnd, q);
      }
      step(s, sym, { m, o: q.c, h: q.c, l: q.c, c: q.c }, st.account);
    }

    // Turn the engine's decisions into orders, and Schwab's fills back into the engine.
    for (const pos of [...s.positions]) {
      try {
        if (!pos.orderId) await placeEntry(s, pos, quotes[pos.symbol]);
        else if (!pos.filled) await checkEntry(s, pos, m);
        else await checkExits(s, pos, m, quotes[pos.symbol]);
        const still = s.positions.includes(pos);
        if (still && pos.filled && !pos.flattenOrderId) {
          if (m >= s.rules.flatMin) {
            if (!pos.overnight) {
              const price = fresh(quotes[pos.symbol]) ? quotes[pos.symbol].c : null;
              if (price != null && keepsOvernight(s, pos, price)) await keepOvernight(s, pos, m, quotes[pos.symbol]);
              else await flatten(s, pos, m, endOfDayWhy(pos), quotes[pos.symbol]);
            }
          } else if (pos.stop !== pos.sentStop) await replaceExits(s, pos, m, quotes[pos.symbol]);
        }
      } catch (err) {
        if (err instanceof LoginNeeded) throw err;
        // A dropped connection while only checking an order: just try again next round.
        if (err instanceof NetworkError && !/placing an order/.test(err.message)) { say(`⚠ ${pos.symbol}: ${err.message}`); continue; }
        say(`⚠ ${pos.symbol}: ${err.message}`, { push: true });
        blockEntries(s, m, `Stopped new trades after a problem talking to Schwab: ${err.message}`);
      }
    }
    if (st.park) await tendPark(clock);
    // Nasdaq-100 trend-and-dip practice, 5 minutes before the close (paper only: it never sends an
    // order). The S&P 500 version is real now: it decides tonight's parking below.
    if (m >= closeMin - 5) for (const t of NQ_PRACTICE) if (st[t.dayKey] !== clock.day) await practiceTrend(t, clock, s, m >= closeMin - 1);
    // After the close-out, trend-and-dip decides whether the spare cash goes into SPYM overnight (once a
    // day, only with nothing else to do). No market-mood check here: the rule buys weak closes on
    // purpose, and VIX filters didn't improve it (research/README.md, round 2).
    if (m > s.rules.flatMin && m <= closeMin - 2 && !s.parkTried && !st.park && st.parkOff?.symbol !== PARK_FUND && s.rules.parkOvernight && !s.rules.cashAccount
      && !s.stopped && s.positions.every((p) => p.overnight)) {
      s.parkTried = true;
      try { await parkCash(s); } catch (err) {
        if (err instanceof LoginNeeded) throw err;
        say(`⚠ Couldn't park the spare cash tonight: ${err.message}`, { push: true });
      }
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
    if (cm < 960) say(`Half day: the market closes at ${fmtMin(cm)} today. Day trades are sold by ${fmtMin(cm - 5)} at the latest, with no new buys after ${fmtMin(cm - 60)}.`, { push: true });
    return true;
  }
  // Today's closing time in New York minutes (960 = 4pm, 780 on a half day).
  function closeOf(day) {
    return st.hours?.day === day ? st.hours.closeMin : EARLY_CLOSE[day] ?? 960;
  }

  async function startDay(clock) {
    if (!(await openToday(clock))) return;
    let data;
    try { data = await getSiteData(); } catch (err) {
      say(`Couldn't load the AI's forecasts from the website (${err.message}). Will retry.`);
      return;
    }
    const recs = deskRecords(data);
    const learned = rules.autoLearn ? await getLearned().catch(() => null) : null;
    const { rules: learnedRules, note } = applyLearned(rules, learned);
    if (note) say(note);
    let dayRules = { ...learnedRules };
    let pdtUsed = null, held = 0;
    if (live) {
      const a = await api.account(accountHash);
      const b = a?.currentBalances || {};
      const cash = b.cashAvailableForTrading ?? b.availableFunds ?? b.cashBalance ?? 0;
      st.account.cash = r2(cash);
      // Shares kept from an earlier day count too (they're sold today), but only those Schwab still
      // shows: if a stop already sold them, that money is in the cash above.
      // Margin accounts only: in a cash account that money settles tomorrow.
      if (a?.type === 'MARGIN' || (a?.type !== 'CASH' && !dayRules.cashAccount)) held = heldCost({ carry: (st.account.carry || []).map((p) => ({ ...p, shares: Math.min(p.shares, heldIn(a, p.symbol)) })) });
      dayRules = sizeForAccount(dayRules, cash + held);
      // Cash accounts: money from a sale settles the next business day, so each dollar is used once
      // a day. Margin accounts can reuse it right away (the bot still never borrows: it only uses
      // the cash Schwab shows as available to trade).
      if (a?.type === 'CASH') dayRules.cashAccount = true;
      if (a?.type === 'MARGIN') dayRules.cashAccount = false;
      // Only if you turned the old 3-in-5-days limit on yourself: count Schwab's day trades too.
      if (dayRules.pdt) {
        pdtUsed = a?.roundTrips ?? null;
        if (pdtUsed >= 3) say(`Your 3-day-trades-in-5-days limit is on, and Schwab shows ${pdtUsed} day trades in the last 5 business days, so the bot won't open new trades today. Turn the limit off in your rules if your broker doesn't require it.`, { push: true });
      }
      if (cash < 1) say(`Schwab shows $${cash.toFixed(2)} available to trade, so the bot will sit out today.`, { push: true });
    } else {
      const a = await api.account(accountHash).catch(() => null);
      // Dry run with "let the bot decide": practice with the same amount that's really in the account.
      if (rules.autoSize && !st.account.days?.length && !st.account.trades?.length) {
        const b = a?.currentBalances || {};
        const cash = b.cashAvailableForTrading ?? b.availableFunds ?? b.cashBalance;
        if (cash > 0) st.account = newBotAccount({ startCash: r2(cash) });
      }
      if (a?.type === 'MARGIN' || (a?.type !== 'CASH' && !dayRules.cashAccount)) held = heldCost(st.account);
      dayRules = sizeForAccount(dayRules, st.account.cash + held);
      // Practice the way the real account works (cash or margin).
      if (a?.type === 'CASH') dayRules.cashAccount = true;
      if (a?.type === 'MARGIN') dayRules.cashAccount = false;
    }
    // Whole shares only: Schwab's fractional shares can't carry a stop-loss or bracket order.
    if (dayRules.fractional) say('Your rules allow fractional shares, but the Schwab bot always buys whole shares (Schwab can\'t attach a stop-loss to a partial share).');
    dayRules.fractional = false;
    // Half day: sell by 5 minutes before the early close, and no new buys in the last hour.
    const closeMin = closeOf(clock.day);
    if (closeMin < 960) {
      dayRules.flatMin = Math.min(dayRules.flatMin, closeMin - 5);
      dayRules.lastEntryMin = Math.min(dayRules.lastEntryMin, closeMin - 60);
    }
    const { watch, newsSkips } = pickWatchlist(recs, dayRules, st.account);
    st.today = newDay(clock.day, watch, dayRules, st.account, { broker: true, mood: data.market?.mood, guarded: newsSkips });
    st.today.spyAvg200 = data.market?.spy?.avg200 ?? null; // for tonight's parking (uptrend only)
    // For the trend-and-dip practice: the last 199 closes added up (today's price completes the average).
    st.today.trend = { sum199: data.market?.spy?.sum199 ?? null, avg200: data.market?.spy?.avg200 ?? null };
    st.today.trendNq = { sum199: data.market?.qqq?.sum199 ?? null, avg200: data.market?.qqq?.avg200 ?? null };
    if (data.market?.mood && dayRules.moodGuard && data.market.mood.level !== 'calm') say(`Market mood: ${data.market.mood.level}. ${data.market.mood.level === 'fearful' ? 'Sitting out today.' : data.market.mood.level === 'nervous' ? 'Half-size trades today.' : ''}`);
    if (pdtUsed != null) st.today.pdtUsed = Math.max(st.today.pdtUsed, pdtUsed);
    for (const p of st.today.positions.filter((x) => x.fromDay)) say(`Still holding ${p.shares} ${p.symbol} from ${p.fromDay} (bought at $${p.entry.toFixed(2)}). Stop $${p.stop}, target $${p.target}. It's sold by ${fmtMin(st.today.rules.flatMin)} today at the latest.`);
    say(`${live ? '' : '[dry run] '}Good morning. Budget $${dayRules.budget.toFixed(2)}${dayRules.autoSize ? ` (all available cash${held > 0 ? `: $${(dayRules.budget - held).toFixed(2)} now, plus $${held.toFixed(2)} in the shares above once they're sold` : ''}), up to $${(dayRules.budget * dayRules.riskPct).toFixed(2)} risk per trade, stops for the day after −$${dayRules.maxDailyLoss.toFixed(2)}` : ''}. Watching: ${watch.map((r) => r.symbol).join(', ') || 'nothing fits your rules today'}.${forecastsCurrent(data.updated, now()) ? '' : ' (Heads-up: the website hasn\'t updated since before the last close, so the AI\'s picks use older prices.)'}`, { push: true });
  }

  // The real opening range from Schwab's 5-minute bars (falls back to the day's high/low).
  async function exactOpeningRange(s, sym, orEnd, q) {
    let why;
    try {
      const all = await api.fiveMinuteBars(sym, { start: now() - 864e5, end: now() });
      const bars = all.filter((b) => { const { day, m } = nyDayMinute(b.t); return day === s.day && m >= OPEN_MIN && m < orEnd; });
      if (bars.length >= Math.floor(s.rules.orMinutes / 5) - 1) {
        setOpeningRange(s, sym, Math.max(...bars.map((b) => b.high)), Math.min(...bars.map((b) => b.low)), { open: bars[0].open });
        return;
      }
      const last = all.at(-1) ? nyDayMinute(all.at(-1).t) : null;
      why = `Schwab sent ${all.length} five-minute bars, ${bars.length} of them from today's first ${s.rules.orMinutes} minutes${last ? ` (latest: ${last.day} ${fmtMin(last.m)})` : ''}`;
    } catch (err) {
      why = err.message;
    }
    // Say why once a day, so a recurring problem can be fixed.
    if (!s.orWarned) { s.orWarned = true; say(`Couldn't get the exact opening range for ${sym} (${why}). Using the day's high and low so far instead.`); }
    setOpeningRange(s, sym, q.h, q.l, { estimated: true });
  }

  async function placeEntry(s, pos, q) {
    const w = s.watch[pos.symbol];
    const limit = r2(triggerOf(w) * (1 + s.rules.maxChase));
    const target = pos.target > limit ? pos.target : r2(limit + pos.risk);
    pos.target = target;
    // Last line of defense: never spend more than the budget or the cash Schwab says is available.
    // Other buy orders still waiting can fill up to their limit price, above the price the bot
    // counted, so that extra is held back too (several trades at once must never add up to borrowing).
    const waiting = s.positions.filter((p) => p !== pos && p.orderId && !p.filled && p.limit > p.entry).reduce((a, p) => a + p.shares * (p.limit - p.entry), 0);
    if (pos.shares * limit > s.rules.budget + 0.01 || pos.shares * limit > st.account.cash + pos.shares * pos.entry - waiting + 0.01) {
      brokerCancelled(s, pos.symbol, null, `the order ($${(pos.shares * limit).toFixed(2)}) would go over your budget`, st.account);
      return;
    }
    const order = bracketOrder({ symbol: pos.symbol, shares: pos.shares, limit, stop: pos.stop, target });
    pos.limit = limit;
    pos.sentAt = now();
    pos.sentStop = pos.stop;
    if (!live) {
      pos.orderId = `DRY-${pos.symbol}-${pos.sentAt}`;
      say(`[dry run] Would send: BUY ${pos.shares} ${pos.symbol} limit $${limit} → stop $${pos.stop}, target $${target}`);
      return;
    }
    pos.orderId = await api.placeOrder(accountHash, order);
    say(`Sent to Schwab: BUY ${pos.shares} ${pos.symbol} limit $${limit}, then stop $${pos.stop} / target $${target} (order ${pos.orderId}).`, { push: true });
  }

  async function checkEntry(s, pos, m) {
    if (!live) { // dry run: assume it filled at the price the bot saw
      brokerFilled(s, pos.symbol, pos.entry, st.account);
      return;
    }
    const o = await api.getOrder(accountHash, pos.orderId);
    const legs = flattenOrder(o);
    const buy = legs.find((l) => l.instruction === 'BUY');
    if (buy?.status === 'FILLED' || (buy?.filledQuantity > 0 && now() - pos.sentAt > ENTRY_TIMEOUT_MS)) {
      if (buy.status !== 'FILLED') await safeCancel(pos.orderId);
      const qty = buy.filledQuantity || pos.shares;
      brokerFilled(s, pos.symbol, buy.fillPrice ?? pos.limit, st.account, qty);
      rememberExits(pos, pos.orderId, legs);
      if (qty !== buy.quantity) await replaceExits(s, pos, m, null); // partial fill: protect exactly what we own
      say(`Bought ${qty} ${pos.symbol} at $${(buy.fillPrice ?? pos.limit).toFixed(2)}. Stop $${pos.sentStop}, target $${pos.target} are live at Schwab.`, { push: true });
      return;
    }
    if (buy && isDone(buy.status)) {
      brokerCancelled(s, pos.symbol, m, `Schwab says the order was ${buy.status.toLowerCase()}${o.statusDescription ? ` (${o.statusDescription})` : ''}`, st.account);
      say(`${pos.symbol} buy was ${buy.status.toLowerCase()} by Schwab.`, { push: true });
      return;
    }
    if (now() - pos.sentAt > ENTRY_TIMEOUT_MS) {
      await safeCancel(pos.orderId);
      const after = flattenOrder(await api.getOrder(accountHash, pos.orderId)).find((l) => l.instruction === 'BUY');
      if (after?.filledQuantity > 0) return checkEntry(s, pos, m); // filled while cancelling
      brokerCancelled(s, pos.symbol, m, 'the price moved past the limit before it filled (not chasing)', st.account);
    }
  }

  function rememberExits(pos, parentId, legs) {
    const sells = legs.filter((l) => l.instruction === 'SELL');
    pos.exitParentId = parentId;
    pos.stopOrderId = sells.find((l) => l.type === 'STOP')?.orderId || null;
    pos.targetOrderId = sells.find((l) => l.type === 'LIMIT')?.orderId || null;
  }

  // Did the stop or the target fill at Schwab?
  async function checkExits(s, pos, m, q) {
    if (!live) {
      const c = q?.c;
      if (c == null) return;
      if (pos.flattenOrderId) return brokerExit(s, pos.symbol, m, c, pos.flattenWhy, st.account);
      if (c <= pos.sentStop) return brokerExit(s, pos.symbol, m, c, pos.sentStop >= pos.entry ? 'break-even stop' : 'stop-loss', st.account);
      if (c >= pos.target) return brokerExit(s, pos.symbol, m, pos.target, 'profit target', st.account);
      return;
    }
    if (pos.flattenOrderId) {
      const o = await api.getOrder(accountHash, pos.flattenOrderId);
      if (o.status === 'FILLED') {
        brokerExit(s, pos.symbol, m, fillPrice(o) ?? q?.c ?? pos.entry, pos.flattenWhy, st.account);
        say(`Sold ${pos.shares} ${pos.symbol} at $${(fillPrice(o) ?? 0).toFixed(2)} (${pos.flattenWhy}).`, { push: true });
      } else if (isDone(o.status)) {
        throw new Error(`the sell order for ${pos.symbol} was ${o.status.toLowerCase()}. Sell it in thinkorswim now.`);
      }
      return;
    }
    const legs = flattenOrder(await api.getOrder(accountHash, pos.exitParentId)).filter((l) => l.instruction === 'SELL');
    const filled = legs.find((l) => l.status === 'FILLED');
    if (filled) {
      const why = filled.type === 'STOP' ? (pos.sentStop >= pos.entry ? 'break-even stop' : 'stop-loss') : 'profit target';
      brokerExit(s, pos.symbol, m, filled.fillPrice ?? (filled.type === 'STOP' ? pos.sentStop : pos.target), why, st.account);
      say(`Sold ${pos.symbol} (${why}) at $${(filled.fillPrice ?? 0).toFixed(2)}. Today: ${s.realized >= 0 ? '+' : '−'}$${Math.abs(s.realized).toFixed(2)}.`, { push: true });
      return;
    }
    if (legs.length && legs.every((l) => isDone(l.status))) {
      // Someone cancelled the stop and target (or Schwab did): never leave shares unprotected.
      say(`⚠ ${pos.symbol}'s stop and target were cancelled outside the bot. Re-protecting it.`, { push: true });
      await protect(s, pos, m, q);
    }
  }

  // Swap the stop (e.g. to break-even): cancel the old stop/target pair, then send a new pair.
  async function replaceExits(s, pos, m, q) {
    if (!live) { pos.sentStop = pos.stop; return; }
    await cancelExits(pos);
    const legs = flattenOrder(await api.getOrder(accountHash, pos.exitParentId)).filter((l) => l.instruction === 'SELL');
    const filled = legs.find((l) => l.status === 'FILLED');
    if (filled) return checkExits(s, pos, m, q); // it sold while we were changing it
    await protect(s, pos, m, q);
    say(`${pos.symbol}: stop moved to $${pos.stop} at Schwab.`);
  }

  async function protect(s, pos, m, q) {
    try {
      // Never place sell orders for shares the account no longer holds (sold by hand, for example).
      const held = await heldShares(pos.symbol);
      if (held != null && held < pos.shares) {
        if (!(held > 0)) { brokerExit(s, pos.symbol, m, q?.c ?? pos.entry, 'sold outside the bot', st.account); say(`${pos.symbol} is no longer in the account (sold outside the bot). Moving on.`, { push: true }); return; }
        pos.shares = held;
      }
      const id = await api.placeOrder(accountHash, exitOco({ symbol: pos.symbol, shares: pos.shares, stop: pos.stop, target: pos.target, gtc: !!(pos.overnight || pos.fromDay) }));
      await placedExits(pos, id);
    } catch (err) {
      // Can't protect it: get out instead.
      say(`⚠ Couldn't place a stop for ${pos.symbol} (${err.message}). Selling it to be safe.`, { push: true });
      await flatten(s, pos, m, 'sold for safety (stop could not be placed)', q, { skipCancel: true });
    }
  }

  async function heldShares(symbol) {
    const a = await api.account(accountHash).catch(() => null);
    if (!a) return null;
    return (a.positions || []).find((p) => p.instrument?.symbol === symbol)?.longQuantity ?? 0;
  }

  // Near the close, a winner can stay overnight: swap its day-only stop and target for ones that
  // stay at Schwab until filled or cancelled. If that fails, sell it like any other day.
  async function keepOvernight(s, pos, m, q) {
    if (live) {
      await cancelExits(pos);
      const legs = flattenOrder(await api.getOrder(accountHash, pos.exitParentId)).filter((l) => l.instruction === 'SELL');
      if (legs.some((l) => l.status === 'FILLED')) return checkExits(s, pos, m, q); // it sold meanwhile
      let id;
      try {
        id = await api.placeOrder(accountHash, exitOco({ symbol: pos.symbol, shares: pos.shares, stop: pos.stop, target: pos.target, gtc: true }));
      } catch (err) {
        say(`⚠ Couldn't set up ${pos.symbol}'s overnight stop (${err.message}). Selling it today instead.`, { push: true });
        return flatten(s, pos, m, endOfDayWhy(pos), q, { skipCancel: true });
      }
      await placedExits(pos, id);
    }
    holdOvernight(s, pos, m, q.c);
    say(`${live ? '' : '[dry run] '}Keeping ${pos.shares} ${pos.symbol} overnight: up $${((q.c - pos.entry) * pos.shares).toFixed(2)}. Its stop $${pos.stop} and target $${pos.target} stay at Schwab (good till cancelled). Start the bot tomorrow morning: it sells by ${fmtMin(rules.flatMin)} at the latest.`, { push: true });
  }

  // Records a new stop/target pair. The order is already at Schwab, so a failed lookup of its leg ids
  // must not lead to a sale: cancelExits looks them up again when it needs them.
  async function placedExits(pos, id) {
    pos.exitParentId = id;
    pos.stopOrderId = null;
    pos.targetOrderId = null;
    pos.sentStop = pos.stop;
    try { rememberExits(pos, id, flattenOrder(await api.getOrder(accountHash, id))); } catch { /* looked up again later */ }
  }

  async function cancelExits(pos) {
    if (live && pos.exitParentId && !pos.stopOrderId && !pos.targetOrderId) {
      rememberExits(pos, pos.exitParentId, flattenOrder(await api.getOrder(accountHash, pos.exitParentId)));
    }
    for (const id of [pos.stopOrderId, pos.targetOrderId]) if (id) await safeCancel(id);
  }

  async function safeCancel(id) {
    try { await api.cancelOrder(accountHash, id); } catch { /* already filled or cancelled */ }
  }

  async function flatten(s, pos, m, why, q, { skipCancel = false } = {}) {
    pos.flattenWhy = why;
    if (!live) { pos.flattenOrderId = 'DRY'; return checkExits(s, pos, m, q); }
    if (!skipCancel) {
      await cancelExits(pos);
      const legs = flattenOrder(await api.getOrder(accountHash, pos.exitParentId)).filter((l) => l.instruction === 'SELL');
      if (legs.some((l) => l.status === 'FILLED')) { pos.flattenWhy = null; return checkExits(s, pos, m, q); }
    }
    // Only ever sell shares the bot itself bought.
    const a = await api.account(accountHash);
    const held = (a?.positions || []).find((p) => p.instrument?.symbol === pos.symbol)?.longQuantity ?? 0;
    const qty = Math.min(pos.shares, held);
    if (!(qty > 0)) { brokerExit(s, pos.symbol, m, q?.c ?? pos.entry, `${why} (already sold)`, st.account); return; }
    pos.flattenOrderId = await api.placeOrder(accountHash, marketSell({ symbol: pos.symbol, shares: qty }));
    say(`Selling ${qty} ${pos.symbol} at market (${why}).`);
  }

  // --- Overnight parking -------------------------------------------------------------------
  async function parkCash(s) {
    if (s.positions.some((p) => p.symbol === PARK_FUND)) return; // already held overnight as a trade
    const qs = await api.quotes([PARK_FUND, 'SPY']);
    // The trend-and-dip rule decides (public/js/lib/trenddip.js, the one rule that held up on years it
    // was never tuned on): park while the S&P 500 is above its 200-day average (today's price included),
    // or below it on a weak close (bottom 20% of today's range), which tends to bounce overnight.
    // Earlier tests: parking every night made +12% over 5 years with a worst drop of −24%; uptrend
    // nights only, +20% and −14%. The "Grok" 50/150/200-day mix did worse in every period since 2000.
    const spy = qs.SPY?.c;
    let sig = null;
    if (spy > 0 && (s.trend?.sum199 > 0 || s.trend?.avg200 > 0 || s.spyAvg200 > 0)) {
      // Today's high and low in regular hours (Schwab's quote can include early trading).
      let high = qs.SPY.h, low = qs.SPY.l;
      try {
        const bars = (await api.fiveMinuteBars('SPY', { start: now() - 864e5, end: now() })).filter((b) => { const x = nyDayMinute(b.t); return x.day === s.day && x.m >= OPEN_MIN; });
        if (bars.length) { high = Math.max(...bars.map((b) => b.high)); low = Math.min(...bars.map((b) => b.low)); }
      } catch (err) { if (err instanceof LoginNeeded) throw err; }
      sig = trendDipNow({ price: spy, high, low }, s.trend?.sum199 > 0 || s.trend?.avg200 > 0 ? s.trend : { avg200: s.spyAvg200 });
    }
    const vs = sig ? `SPY $${spy.toFixed(2)}, 200-day average $${sig.average.toFixed(2)}` : '';
    if (sig && !sig.hold) {
      say(`Trend-and-dip says cash tonight: the S&P 500 is below its 200-day average (${vs}) and not closing weak (${Math.round(sig.place * 100)}% up its range). Not parking.`);
      return;
    }
    const why = !sig ? 'no 200-day average to check today' : sig.above ? `the S&P 500 is above its 200-day average (${vs})`
      : `the S&P 500 is below its 200-day average (${vs}) but closing weak (${Math.round(sig.place * 100)}% up its range), which tends to bounce`;
    let spare, a = null;
    if (live) {
      a = await api.account(accountHash);
      const b = a?.currentBalances || {};
      const avail = b.cashAvailableForTrading ?? b.availableFunds ?? b.cashBalance;
      // Cash the account owns = its total value minus the stocks in it (never borrowed money).
      const owned = b.liquidationValue != null
        ? b.liquidationValue - (a.positions || []).reduce((t, x) => t + (x.longQuantity > 0 ? Math.max(0, x.marketValue ?? 0) : 0), 0) : null;
      if (avail == null || owned == null) { say('Not parking cash tonight: Schwab didn\'t say how much cash the account owns.'); return; }
      spare = Math.min(avail, owned);
    } else spare = st.account.cash;
    spare = r2(spare * 0.99 - 0.5); // room for the price to tick up before a market order fills
    const q = qs[PARK_FUND];
    if (!(q?.c > 0)) { log(`Not parking cash tonight: no ${PARK_FUND} price from Schwab.`); return; }
    const shares = Math.floor(spare / q.c);
    if (shares < 1) { log(`Not parking cash tonight: $${Math.max(0, spare).toFixed(2)} spare, and one share of ${PARK_FUND} is $${q.c.toFixed(2)}.`); return; }
    const leg = { symbol: PARK_FUND, price: q.c, shares, before: live ? heldIn(a, PARK_FUND) : 0 };
    st.park = { day: s.day, legs: [leg] };
    const what = `${shares} share${shares === 1 ? '' : 's'} of ${PARK_FUND}, an S&P 500 fund (about $${(shares * q.c).toFixed(2)})`;
    if (!live) {
      leg.filled = true;
      say(`[dry run] Would park spare cash overnight: ${what}. Trend-and-dip says hold: ${why}. Sold after tomorrow's open.`);
      return;
    }
    try {
      leg.buyId = await api.placeOrder(accountHash, marketBuy({ symbol: PARK_FUND, shares }));
    } catch (err) {
      if (err instanceof LoginNeeded) throw err;
      if (!(err instanceof NetworkError)) {
        Object.assign(leg, { done: true, rejected: err.message.replace(/^Schwab \S+ \S+ failed \(\d+\): /, '') });
        return finishPark();
      }
      leg.uncertain = true; // it may or may not have gone through: the morning checks the account
      say(`⚠ Parking ${PARK_FUND}: ${err.message}`, { push: true });
      return;
    }
    say(`Trend-and-dip says hold tonight: ${why}. Parking spare cash overnight: ${what}. It's sold right after tomorrow's open, before trading starts.`, { push: true });
  }

  // Confirms the parking buys, sells last night's shares, and reports when it's all done.
  async function tendPark(clock) {
    try {
      if (st.park.day !== clock.day) await sellParked();
      if (st.park) await checkPark();
    } catch (err) {
      if (err instanceof LoginNeeded) throw err;
      if (st.park && st.park.lastErr !== err.message) { st.park.lastErr = err.message; say(`⚠ Parked shares: ${err.message}`); }
    }
  }

  async function sellParked() {
    const p = st.park;
    if (!live) {
      const open = p.legs.filter((l) => !l.done);
      const q = open.length ? await api.quotes(open.map((l) => l.symbol)) : {};
      for (const l of open) if (q[l.symbol]?.c > 0) Object.assign(l, { sellPrice: q[l.symbol].c, sold: true, done: true });
      return;
    }
    // A buy that never went through by now is cancelled: whatever did fill is sold.
    for (const leg of p.legs.filter((l) => l.buyId && !l.filled && !l.done)) {
      let o = await api.getOrder(accountHash, leg.buyId);
      if (!isDone(o.status)) { await safeCancel(leg.buyId); o = await api.getOrder(accountHash, leg.buyId); }
      noteBuy(leg, o);
    }
    const toSell = p.legs.filter((l) => !l.done && !l.sellId && (l.filled || l.uncertain));
    if (!toSell.length) return;
    const a = await api.account(accountHash);
    for (const leg of toSell) {
      // Only the shares the parking added: never shares you owned before.
      const qty = clean(Math.min(leg.shares, heldIn(a, leg.symbol) - (leg.before || 0)));
      if (!(qty > 0)) { leg.done = true; continue; }
      try {
        leg.sellId = await api.placeOrder(accountHash, marketSell({ symbol: leg.symbol, shares: qty }));
        leg.sellQty = qty;
      } catch (err) {
        if (err instanceof LoginNeeded) throw err;
        leg.done = true;
        if (!(err instanceof NetworkError)) st.parkOff = { day: p.day, symbol: leg.symbol, why: `Schwab wouldn't sell ${leg.symbol}: ${err.message}` };
        say(`⚠ Couldn't sell the parked ${leg.symbol} (${err.message}). Sell ${qty} ${leg.symbol} yourself in the Schwab app${err instanceof NetworkError ? ' if it\'s still there' : ''}.`, { push: true });
      }
    }
  }

  async function checkPark() {
    const p = st.park;
    if (live) {
      for (const leg of p.legs.filter((l) => !l.done)) {
        if (leg.sellId) {
          const o = await api.getOrder(accountHash, leg.sellId);
          if (o.status === 'FILLED') Object.assign(leg, { sold: true, done: true, sellPrice: fillPrice(o) });
          else if (isDone(o.status)) {
            leg.done = true;
            say(`⚠ Schwab ${o.status.toLowerCase()} the sale of the parked ${leg.symbol}${o.statusDescription ? ` (${o.statusDescription})` : ''}. Sell it yourself in the Schwab app.`, { push: true });
          }
        } else if (leg.buyId && !leg.filled) {
          const o = await api.getOrder(accountHash, leg.buyId);
          if (isDone(o.status)) noteBuy(leg, o);
        }
      }
    }
    if (p.legs.every((l) => l.done)) finishPark();
  }

  function noteBuy(leg, o) {
    const qty = o?.filledQuantity || 0;
    if (qty > 0) Object.assign(leg, { filled: true, shares: qty, price: fillPrice(o) ?? leg.price });
    else {
      leg.done = true;
      if (o?.status === 'REJECTED') leg.rejected = o.statusDescription || 'rejected';
    }
  }

  function finishPark() {
    const p = st.park;
    st.park = null;
    const tried = p.legs.filter((l) => l.buyId || l.uncertain || l.rejected);
    if (tried.length && tried.every((l) => l.rejected)) {
      st.parkOff = { day: p.day, symbol: tried[0].symbol, why: tried[0].rejected };
      say(`Schwab turned down the ${tried[0].symbol} buy (${tried[0].rejected}). Nothing was bought, and overnight parking is now off. Day trading isn't affected.`, { push: true });
      return;
    }
    const sold = p.legs.filter((l) => l.sold && l.sellPrice > 0 && l.price > 0);
    if (!sold.length) return;
    const pl = r2(sold.reduce((t, l) => t + (l.sellPrice - l.price) * (l.sellQty ?? l.shares), 0));
    const total = st.parkStats = { nights: (st.parkStats?.nights || 0) + 1, pl: r2((st.parkStats?.pl || 0) + pl) };
    const money = (x) => `${x >= 0 ? '+' : '−'}$${Math.abs(x).toFixed(2)}`;
    say(`${live ? '' : '[dry run] '}Sold last night's parked shares (${sold.map((l) => l.symbol).join(', ')}): ${money(pl)}. All ${total.nights} night${total.nights === 1 ? '' : 's'} parked so far: ${money(total.pl)}.`, { push: true });
  }

  // Kill switch: cancel everything and sell what the bot holds.
  async function stopAll(why = 'You stopped the bot.') {
    if (st.park) {
      if (nyClock(new Date(now())).open) {
        try { await sellParked(); if (st.park) await checkPark(); } catch (err) { say(`⚠ Couldn't sell the parked shares: ${err.message}. Sell them in the Schwab app.`, { push: true }); }
      } else say(`Parked overnight: ${st.park.legs.filter((l) => !l.done).map((l) => l.symbol).join(', ')}. They're sold when the bot next runs after 9:30am (or sell them yourself in the Schwab app).`);
    }
    const s = st.today;
    if (!s || s.done) {
      if (st.account.carry?.length) say(`Still holding overnight: ${st.account.carry.map((p) => `${p.shares} ${p.symbol}`).join(', ')}. The stop and target stay at Schwab. Start the bot in the morning (it sells by the close), or sell it yourself in thinkorswim.`);
      return;
    }
    s.stopped = true;
    const m = nyClock(new Date(now())).minutes;
    const quotes = s.positions.length ? await api.quotes(s.positions.map((p) => p.symbol)).catch(() => ({})) : {};
    for (const pos of [...s.positions]) {
      try {
        if (!pos.filled) {
          if (live && pos.orderId) await safeCancel(pos.orderId);
          if (live && pos.orderId) {
            const buy = flattenOrder(await api.getOrder(accountHash, pos.orderId)).find((l) => l.instruction === 'BUY');
            if (buy?.filledQuantity > 0) { brokerFilled(s, pos.symbol, buy.fillPrice ?? pos.limit, st.account, buy.filledQuantity); rememberExits(pos, pos.orderId, flattenOrder(await api.getOrder(accountHash, pos.orderId))); }
          }
          if (!pos.filled) { brokerCancelled(s, pos.symbol, m, why, st.account); continue; }
        }
        if (!pos.flattenOrderId) await flatten(s, pos, m, why, quotes[pos.symbol]);
      } catch (err) {
        say(`⚠ Couldn't close ${pos.symbol}: ${err.message}. Close it in thinkorswim.`, { push: true });
      }
    }
    blockEntries(s, m, why);
    save(st);
  }

  return { tick, stopAll, state: st, live, closeOf };
}

// Trend-and-dip practice (paper only). 5 minutes before the close it works out what the rule would
// do (the index against its 200-day average, and whether today is closing weak) and keeps a pretend
// account, so the real version can be checked before it ever trades real money. The website's paper
// test does the same from the actual closing prices. t is one of PRACTICE.
export function practiceRunner({ api, st, say, now }) {
  return async function practiceTrend(t, clock, s, lastTry) {
    const fresh = (q) => q && q.c > 0 && now() - q.t * 1000 < 10 * 60e3;
    let q = {};
    try { q = await api.quotes([t.signal, t.fund]); } catch (err) {
      if (err instanceof LoginNeeded) throw err;
    }
    const idx = q[t.signal], fund = q[t.fund], past = t.past(s);
    if (!fresh(idx) || !fresh(fund) || !(past?.sum199 > 0 || past?.avg200 > 0)) {
      if (!lastTry) return; // try again on the next round, until a minute before the close
      st[t.dayKey] = clock.day;
      say(`[practice] ${t.name} trend-and-dip: no ${!fresh(idx) || !fresh(fund) ? 'up-to-date prices' : '200-day average from the website'} today, so the practice skips today.`);
      return;
    }
    // Today's high and low in regular hours (Schwab's quote can include early trading).
    let high = idx.h, low = idx.l;
    try {
      const bars = (await api.fiveMinuteBars(t.signal, { start: now() - 864e5, end: now() })).filter((b) => { const x = nyDayMinute(b.t); return x.day === clock.day && x.m >= OPEN_MIN; });
      if (bars.length) { high = Math.max(...bars.map((b) => b.high)); low = Math.min(...bars.map((b) => b.low)); }
    } catch (err) { if (err instanceof LoginNeeded) throw err; }
    const sig = trendDipNow({ price: idx.c, high, low }, past);
    st[t.dayKey] = clock.day;
    const startCash = r2(t.cash(s));
    const p = (st[t.key] ??= { start: clock.day, startCash, cash: startCash, shares: 0, entry: 0, buyDay: null, trades: [], days: [] });
    const px = fund.c, cost = TREND_DIP.cost;
    let action, did = false;
    if (sig.hold && !p.shares) {
      const n = Math.floor(p.cash / (px * (1 + cost)));
      if (n > 0) {
        Object.assign(p, { shares: n, entry: r2(px * (1 + cost)), buyDay: clock.day });
        p.cash = r2(p.cash - n * p.entry);
        action = `would BUY ${n} ${t.fund} at about $${px.toFixed(2)} ($${(n * px).toFixed(2)})`;
        did = true;
      } else action = `would buy ${t.fund}, but $${p.cash.toFixed(2)} doesn't cover one share ($${px.toFixed(2)})`;
    } else if (!sig.hold && p.shares) {
      const exit = r2(px * (1 - cost)), pl = r2((exit - p.entry) * p.shares);
      p.trades.push({ buyDay: p.buyDay, sellDay: clock.day, shares: p.shares, entry: p.entry, exit, pl });
      p.trades = p.trades.slice(-50);
      action = `would SELL ${p.shares} ${t.fund} at about $${px.toFixed(2)} (${pl >= 0 ? '+' : '−'}$${Math.abs(pl).toFixed(2)})`;
      Object.assign(p, { cash: r2(p.cash + p.shares * exit), shares: 0, entry: 0, buyDay: null });
      did = true;
    } else action = p.shares ? `would keep holding ${p.shares} ${t.fund}` : 'would stay in cash';
    const value = r2(p.cash + p.shares * px);
    p.days = [...p.days.filter((d) => d.day !== clock.day), { day: clock.day, hold: sig.hold, price: idx.c, avg: r2(sig.average), place: Math.round(sig.place * 100) / 100, fund: px, value }].slice(-60);
    const vs = `${t.signal} $${idx.c.toFixed(2)}, 200-day average $${sig.average.toFixed(2)}`;
    const why = sig.above ? `the ${t.name} is above its 200-day average (${vs})`
      : sig.hold ? `the ${t.name} is below its 200-day average (${vs}), but closing weak (${Math.round(sig.place * 100)}% up its range today), which tends to bounce`
        : `the ${t.name} is below its 200-day average (${vs})`;
    say(`[practice] ${t.name} trend-and-dip ${action}: ${why}. Pretend account $${value.toFixed(2)} (started with $${p.startCash.toFixed(2)} on ${p.start}). Paper only: no order sent.`, { push: did });
  }
}

// One line about the dip-buy paper test (the website's data/dipbuy.json), shown when the bot starts.
export function dipText(d) {
  if (!d?.funds || !d.lastDay || d.lastDay < d.start) return 'Dip-buy paper test: the first results come after the next close (the website works them out each evening).';
  const day = (x) => new Date(`${x}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const pc = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`;
  const one = (label, r) => `${label} $${r.value.toFixed(2)} (${pc(r.ret)}, ${r.trades.length} trade${r.trades.length === 1 ? '' : 's'}${r.trades.length ? `, ${r.won} won` : ''}${r.positions.length ? `, holding ${r.positions.map((p) => p.symbol).join(', ')}` : ''})`;
  const big = d.big ? `; pretend $${d.big.startCash.toLocaleString('en-US')} in funds + stocks: ${one('', d.big).trim()}` : '';
  return `Dip-buy paper test (pretend $${d.startCash} since ${day(d.start)}, through ${day(d.lastDay)}'s close): ${one('funds only', d.funds)}; ${one('funds + stocks', d.all)}${big}${d.spy ? `; S&P 500 ${pc(d.spy.ret)}` : ''}. Paper only.`;
}

// One line about the trend-and-dip paper test (the website's data/trenddip.json), shown when the bot starts.
export function trendText(d) {
  if (!d?.sp || !d.lastDay || d.lastDay < d.start) return 'Trend-and-dip paper test: the first results come after the next close (the website works them out each evening).';
  const day = (x) => new Date(`${x}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const pc = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`;
  const one = (r) => `${r.fund} $${r.value.toFixed(2)} (${pc(r.ret)}${r.hold ? ` vs ${pc(r.hold.ret)} just holding` : ''}, ${r.position ? `holding ${r.position.shares} share${r.position.shares === 1 ? '' : 's'}` : 'in cash'}${r.trades.length ? `, ${r.trades.length} trade${r.trades.length === 1 ? '' : 's'}, ${r.won} won` : ''})`;
  return `Trend-and-dip paper test (since ${day(d.start)}, through ${day(d.lastDay)}'s close): pretend $${d.sp.startCash} in ${one(d.sp)}; pretend $${d.nq.startCash.toLocaleString('en-US')} in ${one(d.nq)}. Paper only.`;
}

// One line about the trend-and-dip practice (the bot's own pretend accounts, worked out at 3:55pm).
// st is the bot's saved state (st.practice: S&P 500 version, st.practiceNq: Nasdaq-100 version).
// names: which versions to show (the trend-and-dip strategy trades the S&P 500 one for real, so it
// shows only the Nasdaq-100 practice).
export function practiceText(st, names = null) {
  if (names) {
    const list = PRACTICE.filter((t) => names.includes(t.name));
    const one = (t) => {
      const p = st?.[t.key];
      if (!p) return `${t.name}: starts at today's 3:55pm check (a pretend $${t.cash().toLocaleString('en-US')} in ${t.fund})`;
      const value = p.days.at(-1)?.value ?? p.startCash;
      const ret = value / p.startCash - 1, won = p.trades.filter((x) => x.pl > 0).length;
      return `${t.name} (since ${p.start}) pretend $${value.toFixed(2)} (${ret >= 0 ? '+' : '−'}${Math.abs(ret * 100).toFixed(1)}% on $${p.startCash.toFixed(2)}), ${p.shares ? `holding ${p.shares} ${t.fund}` : 'in cash'}${p.trades.length ? `, ${p.trades.length} trade${p.trades.length === 1 ? '' : 's'}, ${won} won` : ''}`;
    };
    return `Trend-and-dip practice: ${list.map(one).join('; ')}. Paper only: no orders.`;
  }
  if (!st?.practice && !st?.practiceNq) return 'Trend-and-dip practice: at 3:55pm (12:55pm on half days) the bot works out what the rule would do, an S&P 500 version with your money and a Nasdaq-100 version with a pretend $1,000, and keeps pretend accounts. Paper only: no orders.';
  const one = (t) => {
    const p = st[t.key];
    if (!p) return `${t.name}: starts at today's 3:55pm check`;
    const value = p.days.at(-1)?.value ?? p.startCash;
    const ret = value / p.startCash - 1, won = p.trades.filter((x) => x.pl > 0).length;
    return `${t.name} (since ${p.start}) pretend $${value.toFixed(2)} (${ret >= 0 ? '+' : '−'}${Math.abs(ret * 100).toFixed(1)}% on $${p.startCash.toFixed(2)}), ${p.shares ? `holding ${p.shares} ${t.fund}` : 'in cash'}${p.trades.length ? `, ${p.trades.length} trade${p.trades.length === 1 ? '' : 's'}, ${won} won` : ''}`;
  };
  return `Trend-and-dip practice: ${PRACTICE.map(one).join('; ')}. Paper only: no orders.`;
}

function parkText(park, day) {
  if (!park || park.day !== day) return '';
  const legs = park.legs.filter((l) => !l.done);
  return legs.length ? ` Parked overnight: ${legs.map((l) => l.symbol).join(', ')} (sold after tomorrow's open).` : '';
}

// Connection trouble. A one-off timeout fixes itself on the next round (15 seconds later), so it only
// shows as a count in the half-hourly "still running" line. It's said out loud only when Schwab stays
// out of reach for 2 minutes (then every 10 minutes), and once more when the connection is back.
// net is the caller's { since, warned } record; err is null after a round that worked.
export function connectionNote(net, err, nowMs) {
  if (!err) {
    const back = net.warned;
    net.since = null; net.warned = 0;
    return back ? 'Connection to Schwab is back.' : null;
  }
  net.since ??= nowMs;
  const out = nowMs - net.since;
  if (out < 2 * 60e3 || nowMs - (net.warned || 0) < 10 * 60e3) return null;
  net.warned = nowMs;
  const why = /\((.+?)\)/.exec(err.message)?.[1] || 'no answer';
  return `⚠ Schwab has been out of reach for ${Math.round(out / 60e3)} minutes (${why}). Anything the bot holds still has its stop-loss and target at Schwab. Check your internet connection: the bot keeps trying every 15 seconds.`;
}

function heldText(holding) {
  if (!holding?.length) return '';
  return ` Holding overnight: ${holding.map((h) => `${h.shares} ${h.symbol} (stop $${h.stop}, target $${h.target})`).join(', ')}. Start the bot tomorrow morning: it sells by 3:55pm at the latest.`;
}
