// AutoPilot: a rules-bound day-trading bot that trades a PAPER account. Pure functions over plain,
// JSON-serializable objects, so the same code runs live in the browser (public/js/bot.js),
// replays past days (Test / Train on the AutoPilot page) and runs in the tests.
//
// How it trades (one setup, long only):
//   1. Before the open it builds a short watchlist: the stocks your rules allow, ranked by the
//      day-trade AI's "big move today" probability (the model that tested better than a coin flip).
//   2. It waits for the opening range (first 15 / 30 / 60 minutes) to finish.
//   3. It buys when price breaks above the opening-range high, only if the S&P 500 is up on the day
//      (optional) and it isn't chasing (no more than 0.5% past the trigger).
//   4. Every buy gets a stop-loss under the opening range and a profit target (2× the risk by
//      default). The stop moves to break-even once the trade is up 1× its risk.
//   5. Before the close it sells everything, except a winner it may keep for one night (holdWinners):
//      its stop and target stay in place, and it's sold by the next day's close at the latest.
// Hard limits it can never break: budget, risk per trade, daily loss limit, trades per day,
// open positions, allowed markets/symbols, trading hours and (optionally) the pattern-day-trader rule.

import { TIP, passesTips, tipNames } from './playbook.js';
import { RISK_BITS } from './newsscore.js';

const r2 = (n) => Math.round(n * 100) / 100;
export const OPEN_MIN = 570;   // 9:30 New York
export const CLOSE_MIN = 960;  // 4:00 New York
export const SLIPPAGE = 0.0005; // 0.05% worse price on market-style fills (entries, stops, closes)

export const DEFAULT_RULES = {
  startCash: 100,      // paper account size
  budget: 100,         // most money it may put into trades today
  cashAccount: true,   // each dollar can only be used once a day (unsettled cash, like a cash account)
  riskPct: 0.02,       // most it may lose on one trade, as a share of today's budget
  maxDailyLoss: 5,     // stop trading for the day after losing this many dollars
  maxTrades: 2,        // buys per day
  maxOpen: 1,          // positions at the same time
  pdt: false,          // optional: at most 3 day trades in 5 business days (the old pattern-day-trader rule;
                       // Schwab no longer applies it, so it's off unless you turn it on)
  fractional: false,
  sectors: null,       // null = every sector; otherwise a list of sector names (and/or 'ETF')
  allow: [],           // if not empty: ONLY these symbols
  block: [],           // never these symbols
  minPrice: 1,
  maxPrice: 0,         // 0 = no limit
  minDollarVol: 50e6,  // skip thinly traded stocks
  watch: 6,            // how many stocks it watches each day
  orMinutes: 30,       // opening range length
  lastEntryMin: 900,   // no new buys after 3:00pm
  flatMin: 955,        // sell everything at 3:55pm
  targetR: 2,          // profit target as a multiple of the risk
  breakevenR: 1,       // move the stop to break-even at this multiple (0 = never)
  marketFilter: true,  // only buy while SPY is above its opening price
  maxChase: 0.005,     // don't buy more than 0.5% above the trigger
  tips: [],            // big-investor playbook filters (see playbook.js)
  autoSize: false,     // "let the bot decide": size from all the cash in the account (see sizeForAccount)
  newsGuard: true,     // skip stocks with risky news in the last 2 days (lawsuits, downgrades, guidance cuts…)
  earningsGuard: true, // skip stocks that report earnings today or tomorrow
  moodGuard: true,     // trade half size when the market is nervous, sit out when it's fearful
  holdWinners: true,   // keep a trade that's in profit at 3:55pm overnight (one night at most), stop and
                       // target still in place. Tested on 60 past days: it added more than it cost in gaps.
  parkOvernight: true, // Schwab bot, margin accounts only: after 3:55pm, put spare cash in an S&P 500 fund
                       // and sell it at the next open (see bot/runner.js).
  autoLearn: false,    // each morning, use the settings and tips that tested best on recent unseen days
};

const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const symList = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((s) => String(s).trim().toUpperCase()).filter((s) => /^[A-Z][A-Z0-9.-]{0,9}$/.test(s));

// Cleans user input into a safe rule set (every number clamped to a sensible range).
export function normalizeRules(input = {}) {
  const d = DEFAULT_RULES, x = { ...d, ...input };
  const r = {
    startCash: num(x.startCash, d.startCash, 10, 1e7),
    budget: num(x.budget, d.budget, 10, 1e7),
    cashAccount: !!x.cashAccount,
    riskPct: num(x.riskPct, d.riskPct, 0.001, 0.1),
    maxDailyLoss: num(x.maxDailyLoss, d.maxDailyLoss, 0.5, 1e6),
    maxTrades: Math.round(num(x.maxTrades, d.maxTrades, 1, 20)),
    maxOpen: Math.round(num(x.maxOpen, d.maxOpen, 1, 5)),
    pdt: !!x.pdt,
    fractional: !!x.fractional,
    sectors: Array.isArray(x.sectors) && x.sectors.length ? [...x.sectors] : null,
    allow: symList(x.allow),
    block: symList(x.block),
    minPrice: num(x.minPrice, d.minPrice, 0, 1e5),
    maxPrice: num(x.maxPrice, d.maxPrice, 0, 1e5),
    minDollarVol: num(x.minDollarVol, d.minDollarVol, 0, 1e12),
    watch: Math.round(num(x.watch, d.watch, 1, 12)),
    orMinutes: [15, 30, 60].includes(Number(x.orMinutes)) ? Number(x.orMinutes) : d.orMinutes,
    lastEntryMin: Math.round(num(x.lastEntryMin, d.lastEntryMin, OPEN_MIN + 15, 945)),
    flatMin: Math.round(num(x.flatMin, d.flatMin, OPEN_MIN + 30, 958)),
    targetR: num(x.targetR, d.targetR, 0.5, 10),
    breakevenR: num(x.breakevenR, d.breakevenR, 0, 10),
    marketFilter: !!x.marketFilter,
    maxChase: num(x.maxChase, d.maxChase, 0, 0.05),
    tips: [...new Set((Array.isArray(x.tips) ? x.tips : []).filter((k) => TIP[k]))],
    autoLearn: !!x.autoLearn,
    autoSize: !!x.autoSize,
    newsGuard: x.newsGuard !== false,
    earningsGuard: x.earningsGuard !== false,
    moodGuard: x.moodGuard !== false,
    holdWinners: x.holdWinners !== false,
    parkOvernight: x.parkOvernight !== false,
  };
  r.budget = Math.min(r.budget, r.startCash);
  return r;
}

// Plain-English problems with a rule set (shown on the page; the bot still runs with the safe version).
export function ruleWarnings(r) {
  const w = [];
  if (r.maxDailyLoss < r.budget * r.riskPct) w.push(`Your daily loss limit ($${r.maxDailyLoss}) is smaller than one trade's risk ($${r2(r.budget * r.riskPct)}), so trades will be sized down to fit it.`);
  if (r.maxDailyLoss > r.budget * 0.1) w.push(`A daily loss limit above 10% of the budget ($${r2(r.budget * 0.1)}) is aggressive for day trading.`);
  if (r.riskPct > 0.03) w.push('Risking more than 3% per trade can wipe out an account quickly in a losing streak.');
  if (r.lastEntryMin >= r.flatMin) w.push('The last-buy time is after the sell-everything time, so it can\'t buy at all.');
  if (OPEN_MIN + r.orMinutes >= r.lastEntryMin) w.push('The opening range ends after the last-buy time, so it can\'t buy at all.');
  if (r.allow.length && r.allow.every((s) => r.block.includes(s))) w.push('Every allowed symbol is also blocked.');
  return w;
}

// Auto-learn: apply the settings the site's daily Train run found (data/learned.json), but only if
// they also beat the defaults on unseen days. Money limits are never changed. Your own tips stay on.
export function applyLearned(rules, learned) {
  if (!rules.autoLearn) return { rules, note: null };
  if (!learned?.settings) return { rules, note: 'Auto-learn: no learned settings available yet, so your own settings are used.' };
  if (!learned.heldUp) return { rules, note: 'Auto-learn: the latest training didn\'t find anything that held up on unseen days, so your own settings are used today.' };
  const x = learned.settings;
  const next = normalizeRules({ ...rules, orMinutes: x.orMinutes, targetR: x.targetR, breakevenR: x.breakevenR, marketFilter: x.marketFilter, tips: [...new Set([...(rules.tips || []), ...(x.tips || [])])] });
  return { rules: { ...next, budget: rules.budget }, note: `Auto-learn: using today's learned settings (${x.orMinutes}-min range, target ${x.targetR}×, break-even ${x.breakevenR ? 'on' : 'off'}, ${x.marketFilter ? 'S&P filter' : 'any market'}${x.tips?.length ? `, tips: ${tipNames(x.tips).join(', ')}` : ''}).` };
}

// Today's money rules. Normally: your budget (capped by the cash you have). With autoSize ("let the
// bot decide"), it uses all the cash in the account, and the protections scale with it: about 2% of
// the account at risk per trade and done for the day after about a 4% loss. No daily trade limit
// (Dec 28 2026, the user's choice): it takes every setup it finds, up to 3 at once. On the Jan 2024 –
// Sep 2026 replay every limit lost money, and the limit was rarely what held it back (it finds about
// one setup a day); with no limit, 3 at once lost least overall ($200: −36% vs −40% one at a time;
// $1,000: −43% vs −48%), though one at a time did better for $200 in the later half.
// Day-trading limits are left to the broker (it rejects what isn't allowed).
// Money still in shares kept from an earlier day, at what they cost. It comes back when they're sold
// (by today's close), so in a margin account it counts toward today's budget; while they're held, the
// open position already uses that part of the budget, so nothing extra can be spent. (In a cash
// account the sale's money only settles tomorrow, so it isn't counted there.)
export function heldCost(account) {
  return r2((account?.carry || []).reduce((t, p) => t + (p.shares > 0 && p.entry > 0 ? p.shares * p.entry : 0), 0));
}

export function sizeForAccount(rules, cash) {
  const c = Math.max(0, Number(cash) || 0);
  if (!rules.autoSize) return { ...rules, budget: Math.min(rules.budget, c) };
  return {
    ...rules,
    budget: r2(c),
    riskPct: 0.02,
    maxDailyLoss: Math.max(1, r2(c * 0.04)),
    maxTrades: 20, // the most the engine allows: in practice no limit
    maxOpen: 3,
    pdt: false, // the broker enforces whatever day-trading rules apply; a rejected order is reported
  };
}

// --- Pattern-day-trader rule ---------------------------------------------------------------
export function businessDaysBack(day, n) {
  const out = [];
  const d = new Date(`${day}T12:00:00Z`);
  while (out.length < n) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out;
}
// Day trades (buy and sell the same stock the same day) in the 5 business days ending on `day`.
export function dayTradesInWindow(account, day) {
  const win = new Set(businessDaysBack(day, 5));
  return (account.dayTrades || []).filter((d) => win.has(d)).length;
}

// --- Account -------------------------------------------------------------------------------
export function newBotAccount(rules) {
  return { startCash: rules.startCash, cash: rules.startCash, created: Date.now(), days: [], trades: [], dayTrades: [] };
}

// Saved state from older versions of the site can miss newer fields (e.g. `tips`). Every load goes
// through here, so an update never breaks a saved bot. Anything unusable is reset, not trusted.
export function restoreBotState(raw) {
  const rules = normalizeRules(raw?.rules || DEFAULT_RULES);
  if (!raw?.account || typeof raw.account !== 'object') {
    return { enabled: false, rules, account: newBotAccount(rules), today: null, status: null, lastTick: null };
  }
  const acc = raw.account;
  const arr = (v) => (Array.isArray(v) ? v : []);
  const startCash = Number(acc.startCash) > 0 ? Number(acc.startCash) : rules.startCash;
  const account = { ...newBotAccount({ startCash }), ...acc, startCash, cash: Number.isFinite(acc.cash) ? acc.cash : startCash, days: arr(acc.days), trades: arr(acc.trades), dayTrades: arr(acc.dayTrades), carry: arr(acc.carry).filter((p) => p && typeof p.symbol === 'string' && p.shares > 0) };
  let today = raw.today;
  const usable = today && typeof today === 'object' && typeof today.day === 'string' && today.watch && typeof today.watch === 'object'
    && Array.isArray(today.positions) && Array.isArray(today.log);
  if (!usable) today = null;
  else {
    // Keep the day's budget (it can be above the starting cash after profits); fill in everything else.
    const dayRules = normalizeRules({ ...today.rules, startCash: 1e7 });
    today = { spy: { open: null, last: null }, fills: [], spent: 0, trades: 0, realized: 0, halted: null, done: false, pdtUsed: 0, ...today, rules: { ...dayRules, startCash } };
  }
  return { ...raw, enabled: !!raw.enabled, rules: { ...rules, startCash }, account, today };
}

// --- Watchlist ------------------------------------------------------------------------------
/**
 * records: [{ symbol, sector, prevClose, atr, pBig, dollarVol }] for the coming session.
 * Returns { watch: [records], counts: { reason: n } } with the reasons stocks were left out.
 */
export function pickWatchlist(records, rules, account) {
  const counts = {};
  const out = (why) => { counts[why] = (counts[why] || 0) + 1; return false; };
  const cash = Math.min(rules.budget, account ? (account.cash ?? rules.budget) + (rules.cashAccount ? 0 : heldCost(account)) : rules.budget);
  const riskBudget = rules.budget * rules.riskPct;
  const allow = new Set(rules.allow), block = new Set(rules.block);
  const newsSkips = []; // stocks the loss guards kept out, and why (shown in the bot's log)
  const ok = records.filter((r) => {
    if (!(r.prevClose > 0) || !(r.atr > 0)) return out('no data');
    if (block.has(r.symbol)) return out('blocked by you');
    if (allow.size && !allow.has(r.symbol)) return out('not on your allowed list');
    if (!allow.size && rules.sectors && !rules.sectors.includes(r.sector)) return out('sector not allowed');
    if (r.prevClose < rules.minPrice || (rules.maxPrice > 0 && r.prevClose > rules.maxPrice)) return out('outside your price range');
    if ((r.dollarVol ?? Infinity) < rules.minDollarVol) return out('not traded enough');
    const atrPct = r.atr / r.prevClose;
    if (atrPct < 0.008 || atrPct > 0.12) return out('too quiet or too wild');
    if (!rules.fractional && r.prevClose > cash) return out('one share costs more than the budget');
    if (!rules.fractional && riskBudget < 0.4 * r.atr) return out('too volatile for your risk per trade');
    if (!passesTips(r.flags, rules.tips)) return out('doesn\'t pass your big-investor playbook');
    if (rules.earningsGuard && r.earningsIn != null && r.earningsIn >= 0 && r.earningsIn <= 1) { newsSkips.push({ symbol: r.symbol, why: 'reports earnings today or tomorrow' }); return out('earnings today or tomorrow'); }
    if (rules.newsGuard && r.news && ((r.news.r & RISK_BITS) || r.news.s <= -0.35)) {
      newsSkips.push({ symbol: r.symbol, why: r.news.f?.length ? r.news.f.join(', ') : 'mostly negative headlines' });
      return out('bad news in the last 2 days');
    }
    return true;
  });
  ok.sort((a, b) => (b.pBig ?? 0) - (a.pBig ?? 0));
  return { watch: ok.slice(0, rules.watch), counts, eligible: ok.length, newsSkips };
}

// --- One trading day --------------------------------------------------------------------------
// broker: true when a real broker executes the orders (bot/schwab-bot.js). Then the broker's own
// stop-loss and target orders close trades, and the runner reports fills back with the broker* functions.
export function newDay(day, watchRecs, rules, account, { broker = false, mood = null, guarded = [] } = {}) {
  const s = {
    day, rules, startCash: account.cash, broker, mood: mood?.level ?? null,
    watch: {}, spy: { open: null, last: null },
    positions: [], spent: 0, trades: 0, realized: 0, halted: null, done: false,
    log: [], fills: [],
    pdtUsed: dayTradesInWindow(account, day),
  };
  for (const r of watchRecs) s.watch[r.symbol] = watchEntry(r);
  // Positions kept overnight come back first thing: they're managed (and sold by the close) today.
  for (const pos of account?.carry || []) {
    s.positions.push(pos);
    s.watch[pos.symbol] = { ...watchEntry({ symbol: pos.symbol, prevClose: null, atr: pos.risk / 0.4 }), orHigh: pos.orHigh, orLow: pos.orLow, orDone: true, status: 'in', held: pos.fromDay };
    log(s, OPEN_MIN - 30, pos.symbol, 'info', `Still holding ${pos.shares} ${pos.symbol} from ${pos.fromDay} (bought at ${money(pos.entry)}). Stop ${money(pos.stop)}, target ${money(pos.target)}. It's sold by ${fmtMin(rules.flatMin)} today at the latest.`);
  }
  if (account) account.carry = [];
  const who = tipNames(rules.tips);
  log(s, OPEN_MIN - 30, null, 'info', watchRecs.length
    ? `Watching ${watchRecs.map((r) => r.symbol).join(', ')} (the AI's most likely big movers that fit your rules${who.length ? ` and ${[...new Set(who)].join(', ')}'s rules` : ''}).`
    : 'No stock fits your rules today, so the bot will sit out.');
  if (guarded.length) log(s, OPEN_MIN - 30, null, 'skip', `Loss guards kept out: ${guarded.slice(0, 6).map((g) => `${g.symbol} (${g.why})`).join('; ')}${guarded.length > 6 ? ` and ${guarded.length - 6} more` : ''}.`);
  if (rules.moodGuard && s.mood === 'fearful') log(s, OPEN_MIN - 30, null, 'halt', `The market mood is fearful${mood.why?.length ? `: ${mood.why.join(' ')}` : ''} Your market-mood guard keeps the bot out today.`);
  else if (rules.moodGuard && s.mood === 'nervous') log(s, OPEN_MIN - 30, null, 'info', `The market mood is nervous${mood.why?.length ? `: ${mood.why.join(' ')}` : ''} Trades today use half the usual risk.`);
  return s;
}

const watchEntry = (r) => ({ symbol: r.symbol, sector: r.sector, prevClose: r.prevClose, atr: r.atr, pBig: r.pBig ?? null, open: null, orHigh: null, orLow: null, orDone: false, orEstimated: false, last: null, status: 'waiting', note: null });

// Replace the watchlist mid-day (e.g. the rules changed) without losing today's trades.
export function rebuildWatch(s, watchRecs) {
  const keep = new Set(s.positions.map((p) => p.symbol));
  const next = {};
  for (const r of watchRecs) next[r.symbol] = s.watch[r.symbol] || watchEntry(r);
  for (const sym of keep) next[sym] = s.watch[sym];
  s.watch = next;
  log(s, null, null, 'info', `Rules changed. Now watching ${Object.keys(next).join(', ') || 'nothing'}.`);
}

function log(s, m, symbol, kind, text) {
  s.log.push({ m, symbol, kind, text });
  if (s.log.length > 300) s.log.splice(0, s.log.length - 300);
}

export const fmtMin = (m) => {
  if (m == null) return '';
  const h = Math.floor(m / 60), mm = String(Math.floor(m % 60)).padStart(2, '0');
  return `${((h + 11) % 12) + 1}:${mm}${h < 12 ? 'am' : 'pm'}`;
};

export function setMarket(s, { open, last }) {
  if (open > 0 && s.spy.open == null) s.spy.open = open;
  if (last > 0) s.spy.last = last;
}

// Sets the opening range directly (live mode: from the quote's day high/low, or the site's snapshot).
export function setOpeningRange(s, symbol, high, low, { estimated = false, open = null } = {}) {
  const w = s.watch[symbol];
  if (!w || w.orDone || !(high > 0) || !(low > 0)) return;
  w.orHigh = high; w.orLow = low; w.orDone = true; w.orEstimated = estimated;
  if (open > 0 && w.open == null) w.open = open;
  log(s, orEnd(s), symbol, 'info', `Opening range${estimated ? ' (estimated: the bot started late, so it uses the day\'s high and low so far)' : ''}: ${money(low)}–${money(high)}. It buys only if price breaks above ${money(triggerOf(w))}.`);
}

const orEnd = (s) => OPEN_MIN + s.rules.orMinutes;
export const triggerOf = (w) => r2(w.orHigh * 1.001 + 0.005);
const openCost = (s) => s.positions.reduce((a, p) => a + p.shares * p.entry, 0);

/**
 * Feeds one price bar for one symbol. bar = { m, o, h, l, c } where m = minutes since midnight
 * New York (start of the bar). Live mode passes a "bar" per quote with o = h = l = c = price.
 * account is updated when positions close. Returns the state.
 */
export function step(s, symbol, bar, account) {
  if (s.done) return s;
  if (symbol === 'SPY') {
    setMarket(s, { open: bar.o, last: bar.c });
    if (!(symbol in s.watch)) return s;
  }
  const w = s.watch[symbol];
  if (!w) return s;
  const { rules } = s;
  if (w.open == null) w.open = bar.o;
  w.last = bar.c;
  const barEnd = bar.m + 5;

  // Opening range
  if (!w.orDone) {
    if (bar.m < orEnd(s)) {
      w.orHigh = Math.max(w.orHigh ?? -Infinity, bar.h);
      w.orLow = Math.min(w.orLow ?? Infinity, bar.l);
      if (barEnd < orEnd(s)) return s;
      w.orDone = true;
      log(s, orEnd(s), symbol, 'info', `Opening range set: ${money(w.orLow)}–${money(w.orHigh)}. It buys only if price breaks above ${money(triggerOf(w))}.`);
      return s;
    }
    if (w.orHigh == null) { // first price arrived after the range ended (bot started late)
      setOpeningRange(s, symbol, bar.h, bar.l, { estimated: true });
      return s;
    }
    w.orDone = true;
  }

  // Manage an open position
  const pos = s.positions.find((p) => p.symbol === symbol);
  if (pos) {
    if (pos.fromDay || bar.m >= pos.entryM + (bar.h === bar.l ? 0 : 5)) manage(s, pos, bar, account);
    return s;
  }
  if (bar.m >= rules.flatMin) return s;

  // Look for an entry
  if (w.status !== 'waiting') return s;
  const trigger = triggerOf(w);
  if (bar.h < trigger) return s;
  if (rules.tips?.includes('noGap') && w.open > 0 && w.prevClose > 0 && Math.abs(w.open / w.prevClose - 1) > 0.04) {
    skip(s, w, bar.m, `it opened ${((w.open / w.prevClose - 1) * 100).toFixed(1)}% away from yesterday's close (your skip-big-gaps rule)`);
    return s;
  }
  const block = entryBlock(s, bar.m);
  if (block) { skip(s, w, bar.m, block); return s; }
  const fillRaw = Math.max(trigger, bar.o);
  if (fillRaw > trigger * (1 + rules.maxChase)) { skip(s, w, bar.m, `Price jumped past the ${money(trigger)} trigger to ${money(fillRaw)}. Not chasing.`, 'missed'); return s; }
  enter(s, w, bar.m, r2(fillRaw * (1 + SLIPPAGE)), account);
  return s;
}

function entryBlock(s, m) {
  const { rules } = s;
  if (s.halted) return s.halted;
  if (m < orEnd(s)) return 'The opening range isn\'t finished yet.';
  if (m >= rules.lastEntryMin) return `It's past your last-buy time (${fmtMin(rules.lastEntryMin)}).`;
  if (s.trades >= rules.maxTrades) return `Already made ${s.trades} of your ${rules.maxTrades} trades for today.`;
  if (s.positions.length >= rules.maxOpen) return `Already holding ${s.positions.length} position${s.positions.length > 1 ? 's' : ''} (your limit).`;
  if (rules.pdt && s.pdtUsed >= 3) return 'Pattern-day-trader rule: 3 day trades in the last 5 business days already.';
  if (rules.marketFilter && s.spy.open && s.spy.last && s.spy.last < s.spy.open) return 'The S&P 500 is down on the day (your market filter).';
  if (rules.moodGuard && s.mood === 'fearful') return 'The market mood is fearful today (your market-mood guard).';
  return null;
}

function skip(s, w, m, why, status = 'skipped') {
  // Temporary blocks (market down, position limit) keep the stock on watch; log each reason once.
  const temporary = /market filter|position|opening range/.test(why);
  if (w.note !== why) log(s, m, w.symbol, 'skip', `${w.symbol} broke out, but no buy: ${why}`);
  w.note = why;
  if (!temporary) w.status = status;
}

// Stop, target and share count for a buy at `fill`, within every money limit.
function sizeEntry(s, w, fill, account) {
  const { rules } = s;
  const risk = Math.min(0.4 * w.atr, Math.max(0.15 * w.atr, fill - w.orLow));
  // What the trades already open could still lose counts too, so several at once can't add up to
  // more than the day's loss limit if they all hit their stops.
  const openRisk = s.positions.reduce((a, p) => a + Math.max(0, p.entry - p.stop) * p.shares, 0);
  const lossRoom = rules.maxDailyLoss + Math.min(0, s.realized) - openRisk;
  const riskDollars = Math.min(rules.budget * rules.riskPct * (rules.moodGuard && s.mood === 'nervous' ? 0.5 : 1), lossRoom);
  const room = Math.min(rules.cashAccount ? rules.budget - s.spent : rules.budget - openCost(s), account.cash);
  const round = rules.fractional ? (x) => Math.floor(x * 1000) / 1000 : Math.floor;
  const shares = Math.max(0, round(Math.min(riskDollars / risk, room / fill)));
  return { risk, stop: r2(fill - risk), target: r2(fill + rules.targetR * risk), shares, riskDollars, room };
}

// What the bot plans to do if this stock breaks out (for "copy this setup to my broker").
export function previewEntry(s, symbol, account) {
  const w = s.watch[symbol];
  if (!w?.orDone || w.status !== 'waiting') return null;
  const trigger = triggerOf(w);
  const z = sizeEntry(s, w, trigger, account);
  return z.shares > 0 ? { trigger, stop: z.stop, target: z.target, shares: z.shares } : null;
}

function enter(s, w, m, fill, account) {
  const { rules } = s;
  const { risk, stop, target, shares, riskDollars, room } = sizeEntry(s, w, fill, account);
  if (!(shares > 0) || (rules.fractional && shares * fill < 1)) {
    skip(s, w, m, room < fill && !rules.fractional ? `not enough budget left for one share (${money(Math.max(0, room))} left)`
      : riskDollars <= 0 && s.positions.length ? 'the trades already open could lose the rest of today\'s loss limit if they hit their stops'
        : `one share would risk more than your limit (${money(Math.max(0, riskDollars))})`);
    return;
  }
  const cost = r2(shares * fill);
  account.cash = r2(account.cash - cost);
  s.spent = r2(s.spent + cost);
  s.trades++;
  const pos = { symbol: w.symbol, shares, entry: fill, entryM: m, stop, initialStop: stop, risk: r2(risk), target, orHigh: w.orHigh, orLow: w.orLow };
  s.positions.push(pos);
  w.status = 'in';
  w.note = null;
  s.fills.push({ m, symbol: w.symbol, side: 'buy', shares, price: fill });
  log(s, m, w.symbol, 'buy', `BUY ${shares} ${w.symbol} at ${money(fill)} (broke above ${money(w.orHigh)}). Stop ${money(stop)}, target ${money(target)}. Risking ${money(shares * (fill - stop))}.`);
}

function manage(s, pos, bar, account) {
  const { rules } = s;
  if (s.broker) { // the broker's orders handle the stop, target and end-of-day sale
    if (pos.filled) moveToBreakeven(s, pos, bar);
    return;
  }
  if (bar.l <= pos.stop) {
    const px = Math.min(pos.stop, bar.o) * (1 - SLIPPAGE);
    return exit(s, pos, bar.m, px, pos.stop >= pos.entry ? 'break-even stop' : 'stop-loss', account);
  }
  if (bar.h >= pos.target) return exit(s, pos, bar.m, Math.max(pos.target, bar.o), 'profit target', account);
  if (bar.m + (bar.h === bar.l ? 0 : 5) >= rules.flatMin && !pos.overnight) {
    if (keepsOvernight(s, pos, bar.c)) return holdOvernight(s, pos, bar.m, bar.c);
    return exit(s, pos, bar.m, bar.c * (1 - SLIPPAGE), endOfDayWhy(pos), account);
  }
  moveToBreakeven(s, pos, bar);
}

// Overnight: only a trade that's in profit near the close, and only for one night.
export function keepsOvernight(s, pos, price) {
  return !!s.rules.holdWinners && !pos.fromDay && (!s.broker || pos.filled) && price > pos.entry;
}
export const endOfDayWhy = (pos) => (pos.fromDay ? `end of day (held overnight from ${pos.fromDay})` : 'end of day');

// Marks a winner to be kept overnight (endDay carries it to the next day). The runner calls this
// after the stop and target are safely in place at the broker.
export function holdOvernight(s, pos, m, price) {
  pos.overnight = true;
  log(s, m, pos.symbol, 'info', `Keeping ${pos.shares} ${pos.symbol} overnight: it's up ${money((price - pos.entry) * pos.shares)}. Stop ${money(pos.stop)} and target ${money(pos.target)} stay in place, and it's sold by ${fmtMin(s.rules.flatMin)} tomorrow at the latest.`);
}

function moveToBreakeven(s, pos, bar) {
  const { rules } = s;
  if (rules.breakevenR > 0 && pos.stop < pos.entry && bar.h >= pos.entry + rules.breakevenR * pos.risk) {
    pos.stop = pos.entry;
    log(s, bar.m, pos.symbol, 'info', `${pos.symbol} is up ${rules.breakevenR}× its risk: stop moved to break-even (${money(pos.entry)}). This trade can't lose much now.`);
  }
}

// --- Real-broker mode: the runner reports what actually happened -----------------------------
// The buy filled at the broker (possibly at a slightly different price than the bot assumed).
export function brokerFilled(s, symbol, price, account, shares = null) {
  const pos = s.positions.find((p) => p.symbol === symbol);
  if (!pos || pos.filled) return;
  const qty = shares > 0 ? shares : pos.shares;
  const diff = r2(qty * price - pos.shares * pos.entry);
  account.cash = r2(account.cash - diff);
  s.spent = r2(s.spent + diff);
  pos.entry = r2(price);
  pos.shares = qty;
  pos.filled = true;
  log(s, null, symbol, 'info', `Broker filled the buy: ${qty} ${symbol} at ${money(price)}.`);
}

// The buy never filled (price ran away, or the broker rejected it): undo it.
export function brokerCancelled(s, symbol, m, why, account) {
  const pos = s.positions.find((p) => p.symbol === symbol);
  if (!pos || pos.filled) return;
  const cost = r2(pos.shares * pos.entry);
  account.cash = r2(account.cash + cost);
  s.spent = r2(s.spent - cost);
  s.trades--;
  s.positions = s.positions.filter((p) => p !== pos);
  s.fills = s.fills.filter((f) => !(f.symbol === symbol && f.side === 'buy' && f.m === pos.entryM));
  const w = s.watch[symbol];
  if (w) { w.status = 'missed'; w.note = why; }
  log(s, m, symbol, 'skip', `${symbol} buy didn't happen: ${why}`);
}

// The position was sold at the broker (stop, target, end of day, or by hand).
export function brokerExit(s, symbol, m, price, why, account) {
  const pos = s.positions.find((p) => p.symbol === symbol);
  if (pos) exit(s, pos, m, price, why, account);
}

function exit(s, pos, m, rawPx, why, account) {
  const px = r2(rawPx);
  const pl = r2((px - pos.entry) * pos.shares);
  account.cash = r2(account.cash + px * pos.shares);
  s.realized = r2(s.realized + pl);
  s.positions = s.positions.filter((p) => p !== pos);
  const w = s.watch[pos.symbol];
  if (w) w.status = 'done';
  const R = r2(pl / (pos.shares * (pos.entry - pos.initialStop)));
  const trade = { day: s.day, symbol: pos.symbol, shares: pos.shares, entry: pos.entry, exit: px, entryM: pos.entryM, exitM: m, stop: pos.initialStop, target: pos.target, pl, R, why, ...(pos.fromDay ? { boughtOn: pos.fromDay } : {}) };
  s.fills.push({ m, symbol: pos.symbol, side: 'sell', shares: pos.shares, price: px });
  account.trades.push(trade);
  if (account.trades.length > 2000) account.trades.splice(0, account.trades.length - 2000);
  if (!pos.fromDay) { // bought and sold the same day
    account.dayTrades = [...(account.dayTrades || []), s.day].slice(-50);
    s.pdtUsed++;
  }
  log(s, m, pos.symbol, pl >= 0 ? 'win' : 'loss', `SELL ${pos.shares} ${pos.symbol} at ${money(px)} (${why}): ${pl >= 0 ? '+' : '−'}${money(Math.abs(pl))} (${R >= 0 ? '+' : ''}${R}R).`);
  if (!s.halted && s.realized <= -s.rules.maxDailyLoss + 0.005) {
    s.halted = `Daily loss limit reached (${money(-s.realized)} lost today). Done for the day.`;
    log(s, m, null, 'halt', s.halted);
  }
}

// Stop trading for today (user pressed the button). Open positions are sold at `prices[sym]`.
export function haltDay(s, m, why, prices = {}, account) {
  for (const pos of [...s.positions]) {
    const px = prices[pos.symbol] ?? s.watch[pos.symbol]?.last ?? pos.entry;
    exit(s, pos, m, px * (1 - SLIPPAGE), why, account);
  }
  if (!s.halted) { s.halted = why; log(s, m, null, 'halt', why); }
}

// No new trades today; open positions are left to their (broker) stop and target.
export function blockEntries(s, m, why) {
  if (s.halted) return;
  s.halted = why;
  log(s, m, null, 'halt', why);
}

// Closes the day: sells anything still open at its last price and records the day's result.
export function endDay(s, account, { m = CLOSE_MIN, note = 'market close' } = {}) {
  if (s.done) return null;
  const kept = s.positions.filter((p) => p.overnight);
  for (const pos of s.positions.filter((p) => !p.overnight)) exit(s, pos, m, (s.watch[pos.symbol]?.last ?? pos.entry) * (1 - SLIPPAGE), note, account);
  // Winners kept overnight move to the account; tomorrow's newDay picks them up.
  account.carry = [...(account.carry || []), ...kept.map((p) => ({ ...p, overnight: false, fromDay: p.fromDay || s.day }))];
  s.held = kept.map((p) => ({ symbol: p.symbol, shares: p.shares, entry: p.entry, stop: p.stop, target: p.target }));
  s.positions = [];
  s.done = true;
  const trades = account.trades.filter((t) => t.day === s.day);
  const summary = { day: s.day, pl: s.realized, trades: trades.length, wins: trades.filter((t) => t.pl > 0).length, endCash: account.cash, halted: s.halted && !/^You /.test(s.halted) ? s.halted : null, ...(kept.length ? { holding: s.held } : {}) };
  account.days = [...(account.days || []).filter((d) => d.day !== s.day), summary].slice(-400);
  return summary;
}

// --- Replay: run the bot over past days ----------------------------------------------------------
/**
 * days: [{ day, records: [...pickWatchlist records], bars: { SYM: [[m,o,h,l,c], ...] }, spy: [[m,o,h,l,c], ...] }]
 * Bars must include every symbol the watchlist could pick (callers load them on demand).
 */
export function replay(rulesIn, days, { account = null } = {}) {
  const rules = normalizeRules(rulesIn);
  const acct = account || newBotAccount(rules);
  const dayStates = [];
  for (const d of days) {
    // Like a real account: today's budget can't be more than the cash you have (in a margin account,
    // plus shares kept from yesterday, which are sold today).
    const dayRules = sizeForAccount(rules, acct.cash + (rules.cashAccount ? 0 : heldCost(acct)));
    const { watch } = pickWatchlist(d.records, dayRules, acct);
    const s = newDay(d.day, watch, dayRules, acct);
    const streams = [['SPY', d.spy || []], ...Object.keys(s.watch).map((sym) => [sym, d.bars[sym] || []])];
    const minutes = [...new Set(streams.flatMap(([, b]) => b.map((x) => x[0])))].sort((a, b) => a - b);
    const idx = Object.fromEntries(streams.map(([sym, b]) => [sym, new Map(b.map((x) => [x[0], x]))]));
    for (const m of minutes) {
      for (const [sym] of streams) {
        const x = idx[sym].get(m);
        if (x) step(s, sym, { m: x[0], o: x[1], h: x[2], l: x[3], c: x[4] }, acct);
      }
    }
    endDay(s, acct);
    dayStates.push(s);
  }
  // Still holding something after the last day: count it at its last price, so results are complete.
  const last = dayStates.at(-1);
  for (const pos of acct.carry || []) exit(last, pos, CLOSE_MIN, (last.watch[pos.symbol]?.last ?? pos.entry) * (1 - SLIPPAGE), 'end of test (was held overnight)', acct);
  if (last) acct.carry = [];
  return { account: acct, dayStates, stats: botStats(acct, rules) };
}

export function botStats(account, rules) {
  const trades = account.trades, days = account.days || [];
  const wins = trades.filter((t) => t.pl > 0), losses = trades.filter((t) => t.pl <= 0);
  const gross = (xs) => xs.reduce((a, t) => a + t.pl, 0);
  let peak = account.startCash, eq = account.startCash, maxDD = 0;
  for (const d of days) { eq = d.endCash; peak = Math.max(peak, eq); maxDD = Math.max(maxDD, peak - eq); }
  const pl = r2(account.cash - account.startCash);
  return {
    days: days.length,
    daysTraded: days.filter((d) => d.trades > 0).length,
    trades: trades.length,
    winRate: trades.length ? wins.length / trades.length : null,
    pl,
    ret: pl / account.startCash,
    avgR: trades.length ? r2(trades.reduce((a, t) => a + t.R, 0) / trades.length) : null,
    totalR: r2(trades.reduce((a, t) => a + t.R, 0)),
    profitFactor: losses.length && gross(losses) < 0 ? r2(gross(wins) / -gross(losses)) : wins.length ? Infinity : null,
    maxDrawdown: r2(maxDD),
    bestDay: days.length ? Math.max(...days.map((d) => d.pl)) : null,
    worstDay: days.length ? Math.min(...days.map((d) => d.pl)) : null,
    haltedDays: days.filter((d) => d.halted).length,
    rules,
  };
}

// --- Train: find better settings on older days, then check them on newer, unseen days ----------
export const TUNE_GRID = {
  orMinutes: [15, 30, 60],
  targetR: [1.5, 2, 3],
  breakevenR: [0, 1],
  marketFilter: [true, false],
};

const TIPS_FOR_TUNE = ['above200', 'trend', 'leader', 'market', 'nearHigh', 'nr7', 'funds', 'insider', 'congress', 'noGap'];

export function tune(rulesIn, days, { minTrades = 6 } = {}) {
  const base = normalizeRules(rulesIn);
  const half = Math.floor(days.length / 2);
  const trainDays = days.slice(0, half), testDays = days.slice(half);
  // Score in R (risk units) so the result doesn't depend on the account size.
  const score = (rules, ds) => {
    const { stats } = replay(rules, ds);
    return { totalR: stats.totalR, trades: stats.trades, winRate: stats.winRate };
  };
  // 1. Entry/exit settings, with no playbook filters.
  const combos = [];
  for (const orMinutes of TUNE_GRID.orMinutes) for (const targetR of TUNE_GRID.targetR)
    for (const breakevenR of TUNE_GRID.breakevenR) for (const marketFilter of TUNE_GRID.marketFilter)
      combos.push({ orMinutes, targetR, breakevenR, marketFilter });
  const results = combos.map((c) => ({ settings: { ...c, tips: [] }, train: score({ ...base, ...c, tips: [] }, trainDays) }));
  const usable = results.filter((x) => x.train.trades >= minTrades);
  const pool = usable.length ? usable : results;
  pool.sort((a, b) => b.train.totalR - a.train.totalR);
  const best = pool[0];

  // 2. Each big-investor tip on top of those settings. A tip is kept only if it improved the
  //    training days by at least 1R and still left enough trades. The newer days aren't looked at here.
  const plain = { ...base, ...best.settings, tips: [] };
  const tips = TIPS_FOR_TUNE.map((key) => {
    const train = score({ ...plain, tips: [key] }, trainDays);
    return { key, train, keep: train.trades >= minTrades && train.totalR >= best.train.totalR + 1 };
  });
  const learned = tips.filter((t) => t.keep).map((t) => t.key);
  if (learned.length) {
    const together = score({ ...plain, tips: learned }, trainDays);
    if (together.trades >= minTrades && together.totalR >= best.train.totalR + 1) best.train = together;
    else learned.length = 0;
  }
  best.settings = { ...best.settings, tips: learned };
  // Unseen-day results: reported for every tip, but never used to pick.
  for (const t of tips) t.test = score({ ...plain, tips: [t.key] }, testDays);
  const plainTest = score(plain, testDays);

  const current = { orMinutes: base.orMinutes, targetR: base.targetR, breakevenR: base.breakevenR, marketFilter: base.marketFilter, tips: base.tips };
  best.test = score({ ...base, ...best.settings }, testDays);
  const currentScores = { train: score(base, trainDays), test: score(base, testDays) };
  return {
    trainDays: trainDays.map((d) => d.day), testDays: testDays.map((d) => d.day),
    tried: combos.length + tips.length,
    best, current: { settings: current, ...currentScores },
    leaderboard: pool.slice(0, 5),
    tips, baseline: { train: score(plain, trainDays), test: plainTest },
    heldUp: best.test.totalR > currentScores.test.totalR && best.test.totalR > 0,
  };
}

function money(n) {
  return n == null || Number.isNaN(n) ? '—' : `$${Number(n).toFixed(2)}`;
}
