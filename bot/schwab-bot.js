#!/usr/bin/env node
// StockWise AutoPilot for Schwab. Runs on your own computer (or a small cloud server) and trades
// your Schwab account by your AutoPilot rules. Setup guide: bot/README.md
//
//   node bot/schwab-bot.js setup      one time: your Schwab app key/secret and phone notifications
//   node bot/schwab-bot.js login      log in to Schwab (needed once a week, Schwab's rule; Start AutoPilot asks when it's due)
//   node bot/schwab-bot.js check      test the connection (add --test-order to test placing an order)
//   node bot/schwab-bot.js run        start the bot (dry run until you switch to live)
//   node bot/schwab-bot.js run --today   trade today only, then stop after the close (what the
//                                     "Start AutoPilot" double-click file does)
//   node bot/schwab-bot.js golive     switch from dry run to real orders
//   node bot/schwab-bot.js dryrun     switch back to dry run
//   node bot/schwab-bot.js daytrade   strategy: day trading by day, trend-and-dip decides the overnight SPYM (the default)
//   node bot/schwab-bot.js trenddip   strategy: trend-and-dip only, holds SPYM for days or weeks (no day trading)
//   node bot/schwab-bot.js status     what the bot did today
//   node bot/schwab-bot.js stop       stop for today (day trading: sells what it bought; trend-and-dip: keeps its SPYM)

import { readFile, writeFile, appendFile, mkdir, rm, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { Schwab, LoginNeeded, NetworkError } from './schwab.js';
import { createRunner, dipText, trendText, practiceText, connectionNote } from './runner.js';
import { createTrendRunner, trendStatus } from './trend-runner.js';
import { normalizeRules, DEFAULT_RULES, fmtMin } from '../public/js/lib/autopilot.js';
import { nyClock } from '../public/js/lib/daytrade.js';

const dir = fileURLToPath(new URL('./', import.meta.url));
const F = {
  config: `${dir}config.json`, tokens: `${dir}.tokens.json`, rules: `${dir}rules.json`,
  stop: `${dir}STOP`, logs: `${dir}logs/`, state: (mode) => `${dir}state-${mode}.json`,
};
const readJson = async (f, d = null) => { try { return JSON.parse(await readFile(f, 'utf8')); } catch { return d; } };
const exists = (f) => access(f).then(() => true, () => false);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mask = (n) => `••••${String(n).slice(-4)}`;

async function ask(q) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(q)).trim(); } finally { rl.close(); }
}

async function config() {
  const c = await readJson(F.config);
  if (!c) { console.log('No bot/config.json yet. Run: node bot/schwab-bot.js setup'); process.exit(1); }
  return { mode: 'dry-run', callbackUrl: 'https://127.0.0.1', siteUrl: 'https://lebron2004.github.io/investing', ...c, strategy: c.strategy === 'trenddip' ? 'trenddip' : 'daytrade' };
}
// The default since Dec 31, 2026 (the user's choice): day trading during the day, and at 3:55pm the
// trend-and-dip rule decides with real money whether the spare cash goes into SPYM overnight (sold after
// the next open). `trenddip` holds SPYM for days or weeks instead, with no day trading (Dec 30, 2026).
const TREND_TEXT = 'Strategy: trend-and-dip only. Once a day at 3:55pm (12:55pm on a half day) it checks the S&P 500 against its 200-day average and buys or sells whole shares of SPYM, an S&P 500 fund, with the cash the account owns (never borrowed money). Shares are held overnight and for weeks. Day trading is off (node bot/schwab-bot.js daytrade turns it back on).';
const client = (c) => new Schwab({ appKey: c.appKey, appSecret: c.appSecret, callbackUrl: c.callbackUrl, tokenFile: F.tokens });

// One line on what the bot is doing (for the 30-minute updates).
function statusLine(s, hiccups) {
  const parts = [];
  for (const p of s.positions) parts.push(`holding ${p.shares} ${p.symbol} at $${p.entry} (stop $${p.stop}, target $${p.target})`);
  const waiting = Object.values(s.watch).filter((w) => w.status === 'waiting' && w.orDone && !s.positions.some((p) => p.symbol === w.symbol));
  // The first minutes after the open set each pick's range; no trades can happen before that.
  const orEnd = 570 + s.rules.orMinutes;
  const warming = Object.values(s.watch).filter((w) => w.status === 'waiting' && !w.orDone);
  if (s.halted) parts.push(`no new trades: ${s.halted}`);
  else if (warming.length && nyClock().minutes < orEnd) parts.push(`watching ${warming.map((w) => w.symbol).join(', ')}. The first ${s.rules.orMinutes} minutes set today's price range, so trades can start at ${fmtMin(orEnd)}`);
  else if (s.rules.pdt && s.pdtUsed >= 3) parts.push('no new trades: day-trade limit (3 in 5 business days) reached');
  else if (nyClock().minutes >= s.rules.lastEntryMin) parts.push(`no new trades after ${fmtMin(s.rules.lastEntryMin)} (too close to the close)`);
  else if (waiting.length) parts.push(`waiting for a breakout: ${waiting.map((w) => `${w.symbol} above $${(w.orHigh * 1.001 + 0.005).toFixed(2)} (now $${w.last ?? '?'})`).join(', ')}`);
  else if (!s.positions.length) parts.push('nothing left to watch today');
  const pl = s.realized ? ` · today ${s.realized >= 0 ? '+' : '−'}$${Math.abs(s.realized).toFixed(2)}` : '';
  return `Still running: ${parts.join('; ')}${pl}${hiccups ? ` · ${hiccups} connection hiccup${hiccups === 1 ? '' : 's'} (retried)` : ''}.`;
}

async function rules() {
  const r = await readJson(F.rules);
  // No rules file: let the bot decide (all available cash, automatic protections).
  if (!r) return normalizeRules({ ...DEFAULT_RULES, autoSize: true, autoLearn: true });
  return normalizeRules({ ...DEFAULT_RULES, ...(r?.rules ?? r ?? {}) });
}

const sizingText = (r) => (r.autoSize
  ? 'The bot decides: it uses all the cash available in the account, with about 2% at risk per trade, a stop-loss on every buy, no limit on trades a day (up to 3 at once), and a stop for the day after about a 4% loss. At 3:55pm the trend-and-dip rule decides whether the spare cash goes into SPYM overnight (sold after the next open).'
  : `Your rules: budget $${r.budget}, ${(r.riskPct * 100).toFixed(1)}% risk per trade, $${r.maxDailyLoss} daily loss limit, ${r.maxTrades} trades a day.`);

async function accountHash(api, c) {
  const list = await api.accounts();
  if (!list?.length) throw new Error('Schwab returned no accounts for this login.');
  const pick = c.accountNumber ? list.find((a) => String(a.accountNumber).endsWith(String(c.accountNumber).slice(-4))) : list[0];
  if (!pick) throw new Error(`Account ending ${String(c.accountNumber).slice(-4)} wasn't found. You have: ${list.map((a) => mask(a.accountNumber)).join(', ')}`);
  return { hash: pick.hashValue, number: pick.accountNumber, all: list };
}

function notifier(c) {
  return async (text) => {
    if (!c.ntfyTopic) return;
    try { await fetch(`https://ntfy.sh/${encodeURIComponent(c.ntfyTopic)}`, { method: 'POST', body: text, headers: { Title: 'StockWise AutoPilot' } }); } catch { /* offline */ }
  };
}

async function logger(text) {
  const line = `${new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })}  ${text}`;
  console.log(line);
  try { await mkdir(F.logs, { recursive: true }); await appendFile(`${F.logs}${nyClock().day}.log`, `${line}\n`); } catch { /* ignore */ }
}

// --- commands ---------------------------------------------------------------------------
async function setup() {
  console.log(`
StockWise AutoPilot for Schwab: one-time setup
================================================
You need a Schwab developer app first (see bot/README.md). On developer.schwab.com → Dashboard → your app,
use the copy icons next to "Client ID" and "Client Secret". Its Callback URL must be exactly: https://127.0.0.1
Your keys stay on this computer (bot/config.json). Never paste them anywhere else.
`);
  const old = (await readJson(F.config)) || {};
  const appKey = ((await ask(`Client ID (Schwab's "App Key")${old.appKey ? ' (Enter to keep)' : ''}: `)) || old.appKey || '').trim();
  const appSecret = ((await ask(`Client Secret${old.appSecret ? ' (Enter to keep)' : ''}: `)) || old.appSecret || '').trim();
  if (!appKey || !appSecret) { console.log('Both the Client ID and the Client Secret are needed. Run setup again.'); process.exit(1); }
  console.log('\nPhone notifications (optional, free): install the "ntfy" app, subscribe to a topic name that only you know,\ne.g. stockwise-jash-83kd2, and type the same name here. Leave blank to skip.');
  const ntfyTopic = (await ask(`ntfy topic${old.ntfyTopic ? ` (Enter to keep "${old.ntfyTopic}")` : ''}: `)) || old.ntfyTopic || '';
  const accountNumber = (await ask('Last 4 digits of the Schwab account to trade (Enter = your first account): ')) || old.accountNumber || '';
  await writeFile(F.config, JSON.stringify({ ...old, appKey, appSecret, ntfyTopic, accountNumber, mode: old.mode || 'dry-run' }, null, 2), { mode: 0o600 });
  console.log('\nSaved bot/config.json (keep it private, it is never uploaded to GitHub).');

  console.log(`
How should the bot size its trades?
  1) Let the bot decide (recommended). It uses all the cash in your account, and keeps automatic
     protections that grow with the account: about 2% of it at risk per trade, a stop-loss on every
     buy, done for the day after about a 4% loss, and everything sold by 3:55pm. Nothing to set.
  2) Use the rules I set on the AutoPilot page (download them as bot/rules.json).`);
  const choice = (await ask('Choose 1 or 2 [1]: ')) || '1';
  if (choice.trim() !== '2') {
    const replace = !(await exists(F.rules)) || /^y/i.test(await ask('Replace your existing bot/rules.json? [y/N]: '));
    if (replace) {
      await writeFile(F.rules, JSON.stringify({ savedFrom: 'setup: let the bot decide', rules: { ...DEFAULT_RULES, autoSize: true, autoLearn: true } }, null, 2));
      console.log('Saved bot/rules.json: the bot decides, using the cash in your account.');
    }
  }
  console.log(`
Next steps:
  1. node bot/schwab-bot.js login                 (log in to Schwab, once a week)
  2. node bot/schwab-bot.js check --test-order    (makes sure everything works)
  3. Each morning: double-click "Start AutoPilot" in the bot folder (or: node bot/schwab-bot.js run --today)`);
}

async function login(args = []) {
  const c = await config();
  const api = client(c);
  // --if-needed [days] (what the Start AutoPilot files use): only ask when the weekly login is gone or
  // runs out within that many days (default 1), so it never expires in the middle of a trading day.
  const ifNeeded = args.indexOf('--if-needed');
  if (ifNeeded >= 0) {
    const within = Math.min(6.5, Math.max(0.1, Number(args[ifNeeded + 1]) || 1));
    await api.loadTokens();
    const left = api.daysLeft();
    if (left >= within) { console.log(`Schwab login: OK (${left.toFixed(1)} days left).`); return; }
    console.log(left > 0 ? `\nYour weekly Schwab login runs out in ${left >= 1 ? `${left.toFixed(1)} days` : `${(left * 24).toFixed(0)} hours`}. Log in again now so it lasts (takes a minute):` : '\nTime for your weekly Schwab login (Schwab requires it every 7 days):');
  }
  console.log(`
1. Open this link and log in with your normal Schwab username and password:

   ${api.loginUrl()}

2. Approve access for your account.
3. Your browser then goes to a page that won't load (https://127.0.0.1/?code=...). That's expected.
   Copy the WHOLE address from the address bar and paste it below within 30 seconds.
`);
  const url = await ask('Paste the address here: ');
  await api.finishLogin(url);
  console.log(`\n✓ Logged in. Good for ${api.daysLeft().toFixed(1)} days. Next: node bot/schwab-bot.js check`);
}

async function check(args) {
  const c = await config();
  const api = client(c);
  await api.loadTokens();
  console.log(`Login: ${api.daysLeft() > 0 ? `OK, ${api.daysLeft().toFixed(1)} days left before you need to log in again` : 'EXPIRED. Run login first.'}`);
  if (api.daysLeft() <= 0) return;
  const { hash, number, all } = await accountHash(api, c);
  console.log(`Accounts: ${all.map((a) => mask(a.accountNumber)).join(', ')} → trading ${mask(number)}`);
  const a = await api.account(hash);
  const b = a?.currentBalances || {};
  console.log(`Account type: ${a?.type} · cash available to trade: $${(b.cashAvailableForTrading ?? b.availableFunds ?? 0).toFixed(2)}${a?.roundTrips != null ? ` · day trades (5 days): ${a.roundTrips}` : ''}`);
  const q = await api.quotes(['SPY']);
  console.log(`Market data: SPY $${q.SPY?.c ?? '?'}`);
  const hours = await api.marketHours(nyClock().day);
  console.log(`Market open today: ${hours.open}${hours.open && hours.closeMin && hours.closeMin < 960 ? ` (half day: closes at ${Math.floor(hours.closeMin / 60) - 12}:${String(hours.closeMin % 60).padStart(2, '0')}pm)` : ''}`);
  const r = await rules();
  if (c.strategy === 'trenddip') console.log(TREND_TEXT);
  console.log(`${c.strategy === 'trenddip' ? 'Day-trading sizing (not used now)' : 'Sizing'}: ${sizingText(r)}`);
  console.log(`Markets: ${r.allow.length ? `only ${r.allow.join(', ')}` : r.sectors ? r.sectors.join(', ') : 'all sectors'} · loss guards: news ${r.newsGuard ? 'on' : 'off'}, earnings ${r.earningsGuard ? 'on' : 'off'}, market mood ${r.moodGuard ? 'on' : 'off'}`);
  console.log(`Mode: ${c.mode === 'live' ? 'LIVE (real orders)' : 'dry run (no real orders)'}`);
  if (args.includes('--fractional')) await fractionalCheck(api, hash);
  if (args.includes('--test-order')) {
    const sym = 'F';
    const last = (await api.quotes([sym]))[sym]?.c;
    const price = Math.max(1, Math.round(last * 0.5 * 100) / 100);
    if ((await ask(`\nThis places a REAL order: buy 1 ${sym} at $${price} (half the price, so it won't fill), then cancels it. Type yes: `)) !== 'yes') return;
    const id = await api.placeOrder(hash, { orderType: 'LIMIT', session: 'NORMAL', duration: 'DAY', orderStrategyType: 'SINGLE', price, orderLegCollection: [{ instruction: 'BUY', quantity: 1, instrument: { symbol: sym, assetType: 'EQUITY' } }] });
    await sleep(2000);
    console.log(`Order ${id}: ${(await api.getOrder(hash, id)).status}`);
    await api.cancelOrder(hash, id);
    await sleep(1500);
    console.log(`After cancel: ${(await api.getOrder(hash, id)).status}. ✓ Placing and cancelling orders works.`);
  }
}

// Would Schwab take a fractional-share order from the bot? Only a preview: nothing is bought.
async function fractionalCheck(api, hash) {
  const sym = 'MSFT';
  const last = (await api.quotes([sym]))[sym]?.c;
  const qty = 0.01;
  console.log(`\nAsking Schwab to PREVIEW (not place) a buy of ${qty} share of ${sym} (about $${last ? (last * qty).toFixed(2) : '?'})…`);
  for (const [label, order] of [
    ['market order', { orderType: 'MARKET', session: 'NORMAL', duration: 'DAY', orderStrategyType: 'SINGLE', orderLegCollection: [{ instruction: 'BUY', quantity: qty, instrument: { symbol: sym, assetType: 'EQUITY' } }] }],
    ['limit order', { orderType: 'LIMIT', session: 'NORMAL', duration: 'DAY', orderStrategyType: 'SINGLE', price: last ? Math.round(last * 0.5 * 100) / 100 : 1, orderLegCollection: [{ instruction: 'BUY', quantity: qty, instrument: { symbol: sym, assetType: 'EQUITY' } }] }],
  ]) {
    try {
      const res = await api.previewOrder(hash, order);
      const v = res?.orderValidationResult || {};
      const msgs = (k) => (v[k] || []).map((x) => x.message || x.activityMessage || x.validationRuleName || JSON.stringify(x));
      const qtyBack = res?.orderStrategy?.quantity ?? res?.orderStrategy?.orderLegs?.[0]?.quantity ?? res?.orderStrategy?.orderLegCollection?.[0]?.quantity;
      console.log(`  Fractional ${label}: ${msgs('rejects').length ? `REJECTED: ${msgs('rejects').join(' | ')}` : `no rejection${qtyBack != null ? ` (Schwab read the quantity as ${qtyBack})` : ''}`}`);
      for (const k of ['warns', 'reviews', 'alerts', 'accepts']) if (msgs(k).length) console.log(`    ${k}: ${msgs(k).join(' | ')}`);
    } catch (err) {
      console.log(`  Fractional ${label}: REJECTED: ${err.message}`);
    }
  }
  console.log('Nothing was bought. Send a screenshot of these lines.');
}

async function setStrategy(strategy) {
  const c = await config();
  await writeFile(F.config, JSON.stringify({ ...c, strategy }, null, 2), { mode: 0o600 });
  console.log(strategy === 'trenddip' ? `${TREND_TEXT}\nRestart the bot for it to take effect.`
    : 'Strategy is now: day trading the AI\'s picks during the day (stop-loss on every trade, everything sold by the close unless a winner is kept overnight), then at 3:55pm the trend-and-dip rule decides whether the spare cash goes into SPYM overnight (sold after the next open). SPYM the trend-only strategy bought is sold after the next open too. Restart the bot for it to take effect.');
}

async function setMode(mode) {
  const c = await config();
  if (mode === 'live') {
    console.log(`
Switching to LIVE trading: the bot will place REAL orders in your Schwab account.
  • It only trades by your rules in bot/rules.json (check them with: node bot/schwab-bot.js check)
  • ${c.strategy === 'trenddip' ? 'Trend-and-dip: whole shares of SPYM bought or sold at 3:55pm, held for days or weeks. Stocks can fall: you can lose money.' : 'Every buy has a stop-loss at Schwab. Day trading is risky: you can lose money.'}
  • Stop it any time: Ctrl+C, the STOP file, or your ntfy "-stop" topic (see README).
`);
    if ((await ask('Type LIVE to confirm: ')) !== 'LIVE') return console.log('Not changed.');
  }
  await writeFile(F.config, JSON.stringify({ ...c, mode }, null, 2), { mode: 0o600 });
  console.log(`Mode is now: ${mode === 'live' ? 'LIVE' : 'dry run'}. Restart the bot for it to take effect.`);
}

async function status() {
  const c = await config();
  const st = await readJson(F.state(c.mode), {});
  if (c.strategy === 'trenddip') {
    console.log(`${c.mode === 'live' ? '' : '[dry run] '}${trendStatus(st)}`);
    for (const d of st.trend?.days?.slice(-5) || []) console.log(`  ${d.day}: SPY $${d.price} vs 200-day average $${d.avg} → ${d.hold ? 'hold' : 'cash'} (SPYM $${d.fund}${d.value ? `, account $${d.value.toFixed(2)}` : ''})`);
    for (const x of st.trend?.trades?.slice(-5) || []) console.log(`  sold ${x.shares} SPYM on ${x.sellDay} (bought ${x.buyDay} at $${x.entry}, sold at $${x.exit}): ${x.pl >= 0 ? '+' : '−'}$${Math.abs(x.pl).toFixed(2)}`);
    console.log(practiceText(st, ['Nasdaq-100']));
    for (const d of st.practiceNq?.days?.slice(-5) || []) console.log(`  Nasdaq-100 ${d.day}: QQQ $${d.price} vs 200-day average $${d.avg} → ${d.hold ? 'hold' : 'cash'} · pretend account $${d.value.toFixed(2)}`);
    return;
  }
  const s = st.today;
  if (st.park) console.log(`Parked overnight (${st.park.day}): ${st.park.legs.filter((l) => !l.done).map((l) => `${l.shares} ${l.symbol}`).join(', ') || 'being sold'}`);
  if (st.parkStats) console.log(`Overnight parking so far: ${st.parkStats.nights} night(s), ${st.parkStats.pl >= 0 ? '+' : '−'}$${Math.abs(st.parkStats.pl).toFixed(2)}`);
  if (st.parkOff) console.log(`Overnight parking is off: ${st.parkOff.why}`);
  console.log(practiceText(st, ['Nasdaq-100']));
  for (const d of st.practiceNq?.days?.slice(-5) || []) console.log(`  Nasdaq-100 ${d.day}: QQQ $${d.price ?? d.spy} vs 200-day average $${d.avg} → ${d.hold ? 'hold' : 'cash'} · pretend account $${d.value.toFixed(2)}`);
  if (!s) return console.log('No trading day recorded yet.');
  console.log(`${s.day} (${c.mode}): ${s.trades} trade(s), realized ${s.realized >= 0 ? '+' : '−'}$${Math.abs(s.realized).toFixed(2)}${s.halted ? ` · ${s.halted}` : ''}`);
  for (const p of s.positions) console.log(`  holding ${p.shares} ${p.symbol} @ $${p.entry} · stop $${p.stop} · target $${p.target}`);
  for (const l of s.log.slice(-15)) console.log(`  ${fmtMin(l.m).padStart(7)}  ${l.text}`);
}

async function stopNow() {
  const c = await config();
  await writeFile(F.stop, `stop requested ${new Date().toISOString()}\n`);
  console.log(c.strategy === 'trenddip'
    ? 'Created bot/STOP. The running bot makes no more trades today (within 15 seconds). It keeps the SPYM it holds: to sell it, sell SPYM in the Schwab app.\nDelete bot/STOP (or just restart tomorrow, it is cleared each morning) to let it trade again.'
    : 'Created bot/STOP. The running bot will sell what it holds and stop for today within 15 seconds.\nDelete bot/STOP (or just restart tomorrow, it is cleared each morning) to let it trade again.');
}

async function run(args = []) {
  const todayOnly = args.includes('--today');
  const c = await config();
  const api = client(c);
  await api.loadTokens();
  const notify = notifier(c);
  const live = c.mode === 'live';
  const { hash, number } = await accountHash(api, c);
  const stateFile = F.state(c.mode);
  const state = await readJson(stateFile, {});
  const save = (s) => writeFile(stateFile, JSON.stringify(s)).catch(() => {});
  const botRules = await rules();
  const trend = c.strategy === 'trenddip';
  const getSiteData = async () => {
    const r = await fetch(`${c.siteUrl}/data/daytrade.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  const runner = trend
    ? createTrendRunner({ api, accountHash: hash, mode: c.mode, state, save, getSiteData, notify, log: logger })
    : createRunner({
      api, accountHash: hash, rules: botRules, mode: c.mode, state, save, getSiteData,
      getLearned: async () => {
        const r = await fetch(`${c.siteUrl}/data/learned.json?t=${Date.now()}`, { cache: 'no-store' });
        return r.ok ? r.json() : null;
      },
      notify, log: logger,
    });
  await logger(`AutoPilot started in ${live ? 'LIVE mode (real orders)' : 'DRY-RUN mode (no real orders)'} on account ${mask(number)}. Press Ctrl+C to stop (${trend ? 'it keeps the SPYM it holds' : 'it sells what it holds first'}).`);
  await logger(trend ? TREND_TEXT : sizingText(botRules));
  const startClock = nyClock();
  if (todayOnly && !startClock.weekend && startClock.minutes < 570) await logger(trend ? 'Nothing to do until the 3:55pm check (12:55pm on a half day). Leave this window open and the Mac awake until then.' : `Waiting for the market to open at 9:30am New York time (${570 - startClock.minutes} minutes). Leave this window open.`);
  if (!todayOnly) await logger(`All-week mode: ${trend ? 'it checks at 3:55pm New York time every market day' : 'it trades 9:30am–4pm New York time every market day'} and waits overnight and on weekends. Leave this window open, the Mac plugged in and the lid open. Schwab login: ${api.daysLeft() > 0 ? `${api.daysLeft().toFixed(1)} days left` : 'expired'}.`);
  notify(`AutoPilot started (${live ? 'LIVE' : 'dry run'}).`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    await logger(trend ? 'Stopping…' : 'Stopping: closing anything the bot holds…');
    await runner.stopAll('You stopped the bot.').catch((e) => logger(`⚠ ${e.message}`));
    await notify('AutoPilot stopped.');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown); // the window was closed: still try to sell what the bot holds
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {}); // no window to print to

  let lastDay = null, loginWarned = null, ntfySince = Math.floor(Date.now() / 1000);
  let hiccups = 0, lastBeat = 0; // 0: show what it's doing right after starting
  const net = {}; // how long Schwab has been out of reach (see connectionNote)
  for (;;) {
    const clock = nyClock();
    if (clock.day !== lastDay) {
      lastDay = clock.day;
      await rm(F.stop, { force: true }); // a new day clears yesterday's stop request
      try { // the dip-buy paper test's latest results (paper only; nothing is traded)
        const r = await fetch(`${c.siteUrl}/data/dipbuy.json?t=${Date.now()}`, { cache: 'no-store' });
        await logger(dipText(r.ok ? await r.json() : null));
      } catch { /* offline: skip it today */ }
      try { // the trend-and-dip paper test (paper only; nothing is traded)
        const r = await fetch(`${c.siteUrl}/data/trenddip.json?t=${Date.now()}`, { cache: 'no-store' });
        await logger(trendText(r.ok ? await r.json() : null));
      } catch { /* offline: skip it today */ }
      if (trend) { await logger(`${live ? '' : '[dry run] '}${trendStatus(runner.state)}`); await logger(practiceText(runner.state, ['Nasdaq-100'])); }
      else await logger(practiceText(runner.state, ['Nasdaq-100'])); // the Nasdaq-100 trend-and-dip practice (paper only)
      const left = api.daysLeft();
      if (left > 0 && left < 1.5) { await logger(todayOnly ? `Heads-up: the weekly Schwab login runs out in ${(left * 24).toFixed(0)} hours. Nothing to do today: the next Start AutoPilot asks you to log in first (about a minute).` : `⚠ Schwab login expires in ${(left * 24).toFixed(0)} hours. Run: node bot/schwab-bot.js login`); if (!todayOnly) notify(`Log in to Schwab again soon (expires in ${(left * 24).toFixed(0)}h): node bot/schwab-bot.js login`); }
    }
    // Kill switches: the STOP file, or any message to your "<topic>-stop" ntfy topic.
    let stopReason = (await exists(F.stop)) ? 'Stopped by the STOP file.' : null;
    if (!stopReason && c.ntfyTopic && clock.open) {
      try {
        const r = await fetch(`https://ntfy.sh/${encodeURIComponent(`${c.ntfyTopic}-stop`)}/json?poll=1&since=${ntfySince}`);
        if (r.ok && (await r.text()).includes('"event":"message"')) stopReason = 'Stopped from your phone (ntfy).';
        ntfySince = Math.floor(Date.now() / 1000);
      } catch { /* offline */ }
    }
    const td = trend ? (runner.state.trendDay?.day === clock.day ? runner.state.trendDay : null) : runner.state.today;
    if (stopReason && td && !td.stopped && !td.done) {
      await logger(stopReason);
      await runner.stopAll(stopReason);
      notify(`${stopReason} ${trend ? 'No more trades today; the SPYM it holds stays.' : 'Anything the bot held was sold.'} It starts fresh tomorrow.`);
    }
    try {
      await runner.tick();
      const back = connectionNote(net, null, Date.now());
      if (back) await logger(back);
    } catch (err) {
      if (err instanceof LoginNeeded) {
        if (loginWarned !== clock.day) { loginWarned = clock.day; await logger(`⚠ ${err.message}`); notify(`⚠ ${err.message}`); }
        await sleep(5 * 60e3);
        await api.loadTokens(); // pick up a login done in another window
        continue;
      }
      hiccups++;
      // A dropped or slow connection: quiet unless it lasts (the count shows in the half-hourly line).
      if (err instanceof NetworkError && !/may or may not have been placed/.test(err.message)) {
        const note = connectionNote(net, err, Date.now());
        if (note) { await logger(note); notify(note); }
      } else if (hiccups === 1 || hiccups % 20 === 0) await logger(`⚠ ${err.message}${hiccups > 1 ? ` (${hiccups} so far; it keeps retrying every 15 seconds)` : ''}`);
    }
    // Every 30 minutes while the market is open: a short "still running" update.
    if (clock.open && Date.now() - lastBeat >= 30 * 60e3) {
      lastBeat = Date.now();
      const s = runner.state.today;
      if (trend) { if (runner.state.trendDay?.day === clock.day && !runner.state.trendDay.done) await logger(runner.statusLine(hiccups)); }
      else if (s && !s.done) await logger(statusLine(s, hiccups));
      hiccups = 0;
    }
    // "Today only": stop once today's session is over (or there isn't one).
    if (todayOnly && trend) {
      const done = runner.finished();
      if (done) { await logger(done); process.exit(0); }
    } else if (todayOnly) {
      const now = nyClock();
      const done = now.weekend ? 'The market is closed today (weekend).'
        : runner.state.closedDay === now.day ? 'The market is closed today (holiday).'
          : now.minutes >= (runner.closeOf?.(now.day) ?? 960) + 2 && (!runner.state.today || runner.state.today.day !== now.day || runner.state.today.done)
            ? (runner.state.today?.day === now.day ? 'The market has closed. Done for today.' : 'The market already closed for today. Start it again tomorrow morning.') : null;
      if (done) {
        const sum = runner.state.account?.days?.at(-1);
        const carry = runner.state.account?.carry || [];
        const parked = (runner.state.park?.legs || []).filter((l) => !l.done).map((l) => l.symbol);
        await logger(`${done}${sum?.day === now.day ? ` Today: ${sum.trades} trade${sum.trades === 1 ? '' : 's'}, ${sum.pl >= 0 ? '+' : '−'}$${Math.abs(sum.pl).toFixed(2)}.` : ''}${carry.length ? ` Holding overnight: ${carry.map((p) => `${p.shares} ${p.symbol} (stop $${p.stop}, target $${p.target}, kept at Schwab)`).join(', ')}. Start the bot tomorrow morning so it can sell it by 3:55pm.` : ''}${parked.length ? ` Spare cash parked overnight in ${parked.join(', ')}: start the bot tomorrow morning and it sells them right after 9:30am.` : ''}`);
        process.exit(0);
      }
    }
    await sleep(clock.open ? 15e3 : 60e3);
  }
}

const [cmd = 'help', ...args] = process.argv.slice(2);
const commands = { setup, login: () => login(args), check: () => check(args), run: () => run(args), golive: () => setMode('live'), dryrun: () => setMode('dry-run'), trenddip: () => setStrategy('trenddip'), daytrade: () => setStrategy('daytrade'), status, stop: stopNow };
if (!commands[cmd]) {
  console.log((await readFile(fileURLToPath(import.meta.url), 'utf8')).split('\n').slice(1, 17).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
} else {
  try { await commands[cmd](); } catch (err) { console.error(`\n✗ ${err.message}`); process.exit(1); }
}
