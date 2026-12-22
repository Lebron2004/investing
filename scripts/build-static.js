// Builds the GitHub Pages version of the site into ./dist.
// GitHub Pages can't run server.js, so this script downloads price history for every
// symbol ahead of time and saves it as JSON files the browser reads directly.
//
//   node scripts/build-static.js          real data (Yahoo → Stooq → demo fallback)
//   DATA_SOURCE=demo node scripts/...     simulated data, for testing offline
//
// Symbols = the built-in universe + anything listed in symbols.txt.

import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { UNIVERSE } from '../public/js/lib/universe.js';
import { fetchHistory, fetchYahooIntraday, fundamentalsFor, dataFileName, SYMBOL_RE } from '../lib/market-data.js';
import { trainDayModels } from '../public/js/lib/daymodel.js';
import { nyClock, intradaySnapshot, buildDeskData } from '../public/js/lib/daytrade.js';
import { summarize } from '../public/js/lib/scan.js';
import { fetchIntradayDays, demoIntradayDays, mergeDays, morningRecords } from '../lib/replay-data.js';
import { smartMoney } from '../lib/sec.js';
import { learnSettings } from '../lib/learn.js';
import { congressTrades, tradedTickers, demoCongress } from '../lib/congress.js';
import { buyOutcomes, scorecards, clusterBuys } from '../public/js/lib/copytrade.js';
import { fetchNews, archiveNews } from '../lib/news.js';
import { summarizeNews, marketMood, trainNewsModel, scoreHeadline } from '../public/js/lib/newsscore.js';
import { replayDip, dipSignals } from '../public/js/lib/dipbuy.js';
import { replayTrendDip } from '../public/js/lib/trenddip.js';
import { MEME_TEST, memeTest } from '../public/js/lib/cryptobot.js';
import { history as coinHistory } from '../public/js/cryptodata.js';
import { GOATCOUNTER } from '../public/js/analytics.js';
import { fetchVisits } from '../public/js/lib/visits.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = `${root}dist/`;
const demoOnly = process.env.DATA_SOURCE === 'demo';

async function extraSymbols() {
  try {
    const text = await readFile(`${root}symbols.txt`, 'utf8');
    return text.split(/\r?\n/)
      .map((l) => l.replace(/#.*/, '').trim().toUpperCase())
      .filter(Boolean)
      .filter((s) => {
        if (SYMBOL_RE.test(s)) return true;
        console.warn(`::warning::symbols.txt: skipping invalid symbol "${s}"`);
        return false;
      });
  } catch {
    return [];
  }
}

// Congress trades (House STOCK Act reports). The stocks members trade most get their prices
// downloaded too, so the Copy Trades page can simulate copying them.
const congressStarted = Date.now();
let congress = demoOnly ? null : await congressTrades({ cacheDir: `${root}.cache/congress`, maxPdfs: 250, log: (m) => console.log(m) });
if (congress) {
  console.log(`Congress: ${congress.trades.length} stock trades by ${congress.members.length} House members (${congress.pending} reports left to read next run), ${((Date.now() - congressStarted) / 1000).toFixed(1)}s`);
  for (const e of congress.errors.slice(0, 5)) console.warn(`::warning::Congress: ${e}`);
}
const congressSymbols = congress ? tradedTickers(congress, 80).filter((s) => SYMBOL_RE.test(s)) : [];

const symbols = [...new Set([...UNIVERSE.map((u) => u.symbol), ...(await extraSymbols()), ...congressSymbols])];

await rm(out, { recursive: true, force: true });
await cp(`${root}public/`, out, { recursive: true });
await mkdir(`${out}data/history`, { recursive: true });
await writeFile(`${out}.nojekyll`, '');
const BUILD = process.env.GITHUB_SHA?.slice(0, 10) || Date.now().toString(36);
await stampVersion(BUILD);

// Browsers (and GitHub Pages' 10-minute cache) can keep old copies of the scripts after a deploy,
// which shows up as "Page not found" for brand-new pages. Adding ?v=<build> to every script and
// stylesheet URL makes each deploy load fresh files.
async function stampVersion(v) {
  const files = (await readdir(`${out}js`, { recursive: true })).filter((f) => f.endsWith('.js'));
  for (const f of files) {
    const path = `${out}js/${f}`;
    const src = await readFile(path, 'utf8');
    await writeFile(path, src.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"?]+\.js)\2/g, `$1$2$3?v=${v}$2`));
  }
  const html = await readFile(`${out}index.html`, 'utf8');
  await writeFile(`${out}index.html`, html.replace('href="styles.css"', `href="styles.css?v=${v}"`).replace('src="js/app.js"', `src="js/app.js?v=${v}"`));
}

// `build` lets open pages notice a new version of the code and reload themselves (see app.js).
const manifest = { updated: new Date().toISOString(), build: BUILD, symbols: [] };
const scan = [];
const inUniverse = new Set(UNIVERSE.map((u) => u.symbol));
const counts = { live: 0, demo: 0, missing: 0, fundamentals: 0 };

// Fundamentals barely change during a day, so they're cached between runs (GitHub Actions cache)
// and re-downloaded about once a day. If Yahoo fails, a cached copy up to a week old is used.
const FUND_CACHE = `${root}.cache/fundamentals.json`;
let fundCache = {};
try { fundCache = JSON.parse(await readFile(FUND_CACHE, 'utf8')); } catch { /* first run */ }
const age = (f) => (f?.fetched ? Date.now() - Date.parse(f.fetched) : Infinity);
async function fundamentals(symbol, data) {
  const cached = fundCache[symbol];
  if (!demoOnly && cached && age(cached) < 20 * 3600e3) return cached;
  const f = await fundamentalsFor(symbol, data, { demoOnly });
  if (f?.source === 'yahoo') { fundCache[symbol] = f; return f; }
  return cached && age(cached) < 7 * 864e5 ? cached : f;
}
const loaded = new Map();
const queue = [...symbols];

async function worker() {
  while (queue.length) {
    const symbol = queue.shift();
    try {
      const data = await fetchHistory(symbol, { demoOnly, log: () => {} });
      data.fundamentals = await fundamentals(symbol, data);
      await writeFile(`${out}data/history/${dataFileName(symbol)}`, JSON.stringify(data));
      manifest.symbols.push({ symbol, name: data.name, source: data.source });
      loaded.set(symbol, data);
      data.source === 'demo' ? counts.demo++ : counts.live++;
      if (data.fundamentals?.source === 'yahoo') counts.fundamentals++;
      console.log(`${symbol.padEnd(8)} ${data.source.padEnd(6)} ${data.candles.length} days${data.fundamentals ? `  fundamentals: ${data.fundamentals.source}` : ''}`);
    } catch (err) {
      counts.missing++;
      console.warn(`::warning::${symbol}: ${err.message}`);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));

// Demo builds get simulated Congress trades (clearly marked) so the page can be tried offline.
if (demoOnly) congress = demoCongress([...loaded.keys()].filter((s) => inUniverse.has(s)), (s) => loaded.get(s)?.candles);
// Track records: how each member's buys did after they were reported, and "cluster buys" where
// several members bought the same stock. Computed here because every price is already loaded.
if (congress?.trades?.length) {
  const candlesOf = (sym) => loaded.get(sym)?.candles;
  const spy = loaded.get('SPY')?.candles;
  const outcomes = buyOutcomes(congress.trades, candlesOf, spy);
  const cards = scorecards(outcomes);
  for (const m of congress.members) m.score = cards[m.name] ?? null;
  const clusters = clusterBuys(congress.trades);
  const clusterOut = buyOutcomes(clusters.map((c) => ({ member: '(cluster)', ticker: c.ticker, filed: c.filed, txDate: c.txFirst, type: 'buy' })), candlesOf, spy);
  congress.clusters = clusters.slice(0, 60).map((c) => {
    const o = clusterOut.find((x) => x.ticker === c.ticker && x.filed === c.filed);
    return { ...c, ret30: o?.ret30 ?? null, ex30: o?.ex30 ?? null, ret90: o?.ret90 ?? null, ex90: o?.ex90 ?? null };
  });
  congress.clusterScore = scorecards(clusterOut.map((o) => ({ ...o, member: 'clusters' }))).clusters ?? null;
  congress.allScore = scorecards(outcomes.map((o) => ({ ...o, member: 'all' }))).all ?? null;
  console.log(`Congress track records: ${outcomes.length} buys scored, ${clusters.length} cluster buys`);
}
await writeFile(`${out}data/congress.json`, JSON.stringify(congress));

// Summaries need the S&P 500 (SPY) for relative strength, so they're built after every download.
const benchmark = loaded.get('SPY')?.candles;
for (const [symbol, data] of loaded) {
  if (!inUniverse.has(symbol)) continue;
  try { scan.push(summarize(data, { benchmark })); } catch (err) { console.warn(`::warning::${symbol}: ${err.message}`); }
}

// Smart money: famous funds' 13F holdings and insider purchases from SEC EDGAR (cached in .cache/sec).
let smart = null;
{
  const started = Date.now();
  if (demoOnly) {
    smart = { updated: manifest.updated, funds: [], insiders: {}, holdings: {}, insiderBuys: {}, bySymbol: {}, errors: ['Demo mode: SEC data not downloaded.'] };
  } else {
    smart = await smartMoney({ symbols: UNIVERSE.filter((u) => u.sector !== 'ETF').map((u) => u.symbol), cacheDir: `${root}.cache/sec`, log: (m) => console.log(m) });
  }
  // Congress purchases feed the AutoPilot "Congress has been buying" tip (by filing date: no peeking).
  smart.congressBuys = {};
  for (const t of congress?.trades || []) if (t.type === 'buy') (smart.congressBuys[t.ticker] ??= []).push(t.filed);
  const inUni = (obj) => Object.fromEntries(Object.entries(obj).filter(([k]) => inUniverse.has(k)));
  await writeFile(`${out}data/smartmoney.json`, JSON.stringify({ ...smart, holdings: inUni(smart.holdings), insiderBuys: inUni(smart.insiderBuys), congressBuys: inUni(smart.congressBuys) }));
  console.log(`Smart money: ${smart.funds.length} funds, insider buying in ${Object.keys(smart.insiders).length} stocks, ${((Date.now() - started) / 1000).toFixed(1)}s`);
  for (const e of smart.errors.slice(0, 8)) console.warn(`::warning::SEC: ${e}`);
}

// News: headlines for every stock, market mood, trending stocks, and a model that learns from saved
// headlines how the stock did next. Summaries feed the bots' loss guards (see autopilot.js).
const newsStarted = Date.now();
const newsOut = await buildNews();
console.log(`News: mood ${newsOut.mood.level}, ${Object.keys(newsOut.bySymbol).length} stocks, model ${newsOut.model.status} in ${((Date.now() - newsStarted) / 1000).toFixed(1)}s`);
await writeFile(`${out}data/news.json`, JSON.stringify(newsOut));

async function buildNews() {
  const stocks = UNIVERSE.filter((u) => u.sector !== 'ETF' && loaded.has(u.symbol));
  const spy = loaded.get('SPY')?.candles;
  const spyChange = spy?.length > 1 ? spy.at(-1).close / spy.at(-2).close - 1 : null;
  let vix = null;
  if (!demoOnly) { try { vix = (await fetchHistory('^VIX', { log: () => {} })).candles.at(-1).close; } catch { /* optional */ } }
  let raw;
  if (demoOnly) {
    raw = { bySymbol: Object.fromEntries(stocks.map((u, i) => [u.symbol, demoHeadlines(u, i)])), market: demoHeadlines({ symbol: 'SPY', name: 'The stock market' }, 3), trending: stocks.slice(0, 6).map((u) => u.symbol), errors: ['Demo mode: simulated headlines.'] };
  } else {
    raw = await fetchNews(stocks, { log: (m) => console.log(m) });
    for (const e of raw.errors.slice(0, 5)) console.warn(`::warning::News: ${e}`);
  }
  // Learning: label every saved headline by how its stock did vs the S&P 500 on the next session.
  const archive = demoOnly ? {} : await archiveNews(`${root}.cache/news/archive.json`, raw.bySymbol);
  const samples = newsSamples(archive, (sym) => loaded.get(sym)?.candles, spy);
  // Company names and tickers aren't allowed to drive the model (it would just learn who had a good week).
  const ignore = new Set(stocks.flatMap((u) => [u.symbol.toLowerCase(), ...tokensOf(u.name)]));
  const nm = trainNewsModel(samples, { ignore });
  const activeModel = nm?.active ? nm : null;
  const bySymbol = {};
  for (const u of stocks) bySymbol[u.symbol] = summarizeNews(raw.bySymbol[u.symbol] || [], { model: activeModel, names: nameWords(u.name, u.symbol) });
  // Buzz: headlines in the last 24 hours vs this stock's normal day (from saved headlines, once
  // there are 5+ days of them). Yahoo's most-searched list counts as trending too.
  const yahooTrending = new Set(raw.trending);
  const now = Date.now();
  for (const [sym, x] of Object.entries(bySymbol)) {
    const items = raw.bySymbol[sym] || [];
    const today = items.filter((h) => now - h.t < 864e5).length;
    // "Normal" only counts days StockWise has actually been saving this stock's news.
    const since = archive._since?.[sym] ?? now;
    const span = Math.min(14, (now - since) / 864e5 - 1);
    const past = (archive[sym] || []).filter(([t]) => t >= since && now - t >= 864e5 && now - t < 15 * 864e5);
    const normal = span >= 5 ? past.length / span : null;
    x.today = today;
    x.buzz = normal ? Math.round((today / Math.max(1, normal)) * 10) / 10 : null;
    x.trending = yahooTrending.has(sym) || (x.buzz != null && x.buzz >= 2 && today >= 5);
  }
  const marketNow = raw.market.filter((h) => Date.now() - h.t < 36 * 3600e3);
  return {
    updated: manifest.updated, source: demoOnly ? 'demo' : 'live',
    mood: marketMood(marketNow.slice(0, 40), { vix, spyChange }),
    market: marketNow.slice(0, 20).map((h) => ({ ...h, score: scoreHeadline(h.title).score })),
    trending: Object.entries(bySymbol).filter(([, x]) => x.trending).sort((a, b) => (b[1].buzz ?? 0) - (a[1].buzz ?? 0) || b[1].today - a[1].today).slice(0, 15).map(([symbol, x]) => ({ symbol, n: x.today, buzz: x.buzz, score: x.score, yahoo: yahooTrending.has(symbol) })),
    yahooTrending: raw.trending,
    bySymbol,
    model: nm ? { status: nm.active ? 'active' : 'not good enough yet', auc: Math.round(nm.auc * 1000) / 1000, trained: nm.trained, tested: nm.tested } : { status: 'collecting', saved: samples.length, days: new Set(samples.map((x) => x.day)).size, needed: 3000 },
    errors: raw.errors.slice(0, 5),
  };
}

// [{ title, up }] oldest first: did the stock beat SPY on the first session after the headline?
function newsSamples(archive, candlesOf, spy) {
  if (!spy) return [];
  const spyDays = spy.map((c) => new Date(c.t).toISOString().slice(0, 10));
  const out = [];
  for (const [sym, rows] of Object.entries(archive)) {
    if (!Array.isArray(rows)) continue; // skip bookkeeping like _since
    const c = candlesOf(sym);
    if (!c) continue;
    const days = new Map(c.map((x, i) => [new Date(x.t).toISOString().slice(0, 10), i]));
    for (const [t, title] of rows) {
      // First session that opens after the headline (9:30am New York ≈ 14:30 UTC).
      const k = spyDays.findIndex((d) => Date.parse(`${d}T14:30:00Z`) > t);
      if (k < 1) continue;
      const i = days.get(spyDays[k]);
      if (i == null || i < 1) continue;
      const excess = (c[i].close / c[i - 1].close) - (spy[k].close / spy[k - 1].close);
      out.push({ t, title, day: spyDays[k], up: excess > 0 ? 1 : 0 });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

function tokensOf(name) { return name.toLowerCase().match(/[a-z][a-z'-]+/g) || []; }
// Words that identify the company in a headline: the ticker and the name ("Apple", "Bank of America",
// "Costco" for "Costco Wholesale"). Common words ("Southern", "Capital", "Target") only count as
// part of the full name, so "Norfolk Southern" or "price target" don't match.
function nameWords(name, symbol) {
  const COMMON = new Set(['Southern', 'Capital', 'General', 'American', 'United', 'Public', 'First', 'National', 'International', 'Global', 'Home', 'Bank', 'Target', 'Union', 'Consolidated', 'Duke', 'Dominion', 'Booking', 'Progressive', 'Delta', 'Advanced', 'Applied', 'Texas', 'Eli', 'Charles', 'Marathon', 'Linde', 'Walt', 'Philip', 'Johnson', 'Procter', 'Thermo', 'Lam', 'Micron', 'Oracle', 'Visa', 'Intel', 'Ford']);
  const base = name.replace(/\b(Inc|Corp|Corporation|Co|Company|Holdings|Group|plc|Ltd|Technologies|Platforms|Wholesale|Industries)\b\.?/gi, '').replace(/[,]/g, '').replace(/\s+/g, ' ').trim();
  const first = base.split(' ')[0];
  const out = [symbol, name.replace(/[,]/g, '')];
  if (!COMMON.has(base)) out.push(base);
  if (first.length >= 4 && first !== base && !COMMON.has(first)) out.push(first);
  if (COMMON.has(base)) out.push(`${base} Corp`, `${base} Co`, `${base} Inc`, `${base} stock`, `${base} shares`, `${base}'s`);
  // A handful of very common one-word names still identify the company when standing alone.
  if (['Micron', 'Oracle', 'Visa', 'Intel', 'Ford', 'Linde'].includes(base)) out.push(base);
  return [...new Set(out.filter(Boolean))];
}

function demoHeadlines(u, i) {
  const now = Date.now();
  const lines = [`${u.name} shares rally after strong quarterly results`, `${u.name} faces new lawsuit over product claims`, `Analysts upgrade ${u.name} on growth outlook`, `${u.name} stock slips as sector cools`];
  return [0, 1, 2].map((k) => ({ title: lines[(i + k) % lines.length], t: now - (k * 7 + i % 5) * 3600e3, source: 'Demo News', link: '' }));
}

// Day Trade Desk: train the AI on every stock's history, then score the next session.
let model = null;
const clock = nyClock();
{
  const started = Date.now();
  const stocks = UNIVERSE.filter((u) => u.sector !== 'ETF' && loaded.has(u.symbol));
  const etfs = UNIVERSE.filter((u) => u.sector === 'ETF' && loaded.has(u.symbol));
  model = benchmark ? trainDayModels(stocks.map((u) => ({ symbol: u.symbol, candles: loaded.get(u.symbol).candles })), benchmark) : null;
  const intraday = new Map();
  if (clock.open && !demoOnly) {
    const q = [...stocks.map((u) => u.symbol), ...etfs.map((u) => u.symbol), 'SPY', 'QQQ'];
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (q.length) {
        const sym = q.shift();
        const bars = await fetchYahooIntraday(sym);
        const c = loaded.get(sym)?.candles;
        const avgVol = c ? c.slice(-21, -1).reduce((a, x) => a + (x.volume || 0), 0) / 20 : null;
        if (bars.length) intraday.set(sym, intradaySnapshot(bars, avgVol));
      }
    }));
  }
  const desk = buildDeskData(stocks.map((u) => ({ ...u, candles: loaded.get(u.symbol).candles, intraday: intraday.get(u.symbol) || null })), benchmark, model, clock, smart);
  // For the loss guards: recent news (score, risk flags, count) and days until the next earnings report.
  for (const r of desk) {
    const n = newsOut.bySymbol[r.symbol];
    if (n) r.news = { s: n.score, r: n.risk, n: n.n, f: n.flags };
    const next = loaded.get(r.symbol)?.fundamentals?.nextEarnings;
    if (next) r.earningsIn = Math.round((next - Date.now()) / 864e5);
  }
  const marketRec = (sym) => {
    const c = loaded.get(sym)?.candles;
    if (!c) return null;
    const lastDay = new Date(c.at(-1).t).toISOString().slice(0, 10);
    const done = clock.open && lastDay === clock.day ? c.slice(0, -1) : c; // finished days only
    const prev = done.at(-1);
    // The 200-day average of the closes (the bot parks cash overnight only while SPY is above it).
    const avg200 = done.length >= 200 ? Math.round(done.slice(-200).reduce((t, x) => t + x.close, 0) / 200 * 100) / 100 : null;
    // The last 199 closes added up: with today's price they make today's 200-day average (the bot's
    // trend-and-dip practice works it out a few minutes before the close).
    const sum199 = done.length >= 199 ? Math.round(done.slice(-199).reduce((t, x) => t + x.close, 0) * 100) / 100 : null;
    return { symbol: sym, prevClose: prev.close, avg200, sum199, intraday: clock.open ? intraday.get(sym) || null : null };
  };
  const { w: _w, b: _b, ...bigInfo } = model?.big || {};
  const { w: _w2, b: _b2, ...upInfo } = model?.up || {};
  await writeFile(`${out}data/daytrade.json`, JSON.stringify({
    updated: manifest.updated,
    clock,
    model: model ? { trainedAt: model.trainedAt, samples: model.samples, testSamples: model.testSamples, testFrom: model.testFrom, features: model.features, big: bigInfo, up: upInfo } : null,
    market: { spy: marketRec('SPY'), qqq: marketRec('QQQ'), mood: newsOut.mood },
    stocks: desk,
    // Sector ETFs aren't Desk picks, but AutoPilot may trade them if you allow ETFs.
    etfs: buildDeskData(etfs.map((u) => ({ ...u, candles: loaded.get(u.symbol).candles, intraday: intraday.get(u.symbol) || null })), benchmark, model, clock, smart),
    source: demoOnly ? 'demo' : 'live',
  }));
  console.log(`Day Trade Desk: ${desk.length} stocks scored, ${intraday.size} with intraday data, model ${model ? `AUC ${model.big.metrics.auc.toFixed(3)} (big) / ${model.up.metrics.auc.toFixed(3)} (up)` : 'not trained'} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

// Dip-buy paper test: replays the RSI-2 dip-buying rules (public/js/lib/dipbuy.js) on real closing
// prices from the day the paper test started, with pretend money. Every rebuild gets the same answer
// for past days, so a missed or late build loses nothing. A day counts once its close is final.
{
  const DIP_START = '2026-12-16', DIP_CASH = 102;
  // A second pretend account: $1,000 in funds + stocks, always 3 at a time (the version to use once
  // the real account grows to about $1,000).
  const BIG = { startCash: 1000, slots: 3 };
  const dayOf = (c) => new Date(c.t).toISOString().slice(0, 10);
  const final = (c) => dayOf(c) < clock.day || clock.weekend || clock.minutes >= 975;
  const series = UNIVERSE.filter((u) => loaded.has(u.symbol)).map((u) => ({
    symbol: u.symbol, fund: u.sector === 'ETF', bars: loaded.get(u.symbol).candles.filter(final).map((c) => ({ day: dayOf(c), close: c.close })),
  }));
  const spy = series.find((x) => x.symbol === 'SPY')?.bars || [];
  const lastDay = spy.at(-1)?.day ?? null;
  const yearAgo = lastDay ? new Date(Date.parse(`${lastDay}T12:00:00Z`) - 365 * 864e5).toISOString().slice(0, 10) : null;
  const spyFrom = spy.find((b) => b.day >= DIP_START);
  const summary = (r) => ({ ret: r.ret, value: r.value, trades: r.trades.length, won: r.won, maxDrop: r.maxDrop });
  const keep = (r) => ({ ...r, trades: r.trades.slice(-100) });
  await writeFile(`${out}data/dipbuy.json`, JSON.stringify({
    updated: manifest.updated, source: demoOnly ? 'demo' : 'live', start: DIP_START, startCash: DIP_CASH, lastDay,
    funds: keep(replayDip(series, { from: DIP_START, startCash: DIP_CASH, funds: true })),
    all: keep(replayDip(series, { from: DIP_START, startCash: DIP_CASH })),
    big: keep(replayDip(series, { from: DIP_START, ...BIG })),
    spy: spyFrom && lastDay >= DIP_START ? { from: spyFrom.day, ret: spy.at(-1).close / spyFrom.close - 1 } : null,
    lastYear: yearAgo ? { from: yearAgo, funds: summary(replayDip(series, { from: yearAgo, startCash: DIP_CASH, funds: true })), all: summary(replayDip(series, { from: yearAgo, startCash: DIP_CASH })), big: summary(replayDip(series, { from: yearAgo, ...BIG })) } : null,
    signals: lastDay ? { funds: dipSignals(series, lastDay, { funds: true }).slice(0, 5), all: dipSignals(series, lastDay).slice(0, 5) } : null,
  }));
  console.log(`Dip-buy paper test: through ${lastDay}, pretend $${DIP_CASH} and $${BIG.startCash} accounts → see data/dipbuy.json`);
}

// Trend-and-dip paper test (public/js/lib/trenddip.js): the rule that held up on unseen years in the
// Dec 2026 research (research/README.md). Signals from SPY / QQQ, whole shares of the cheap funds
// SPYM / QQQM at the close, from TREND_START. Like the dip-buy test, past days always come out the same.
{
  const TREND_START = '2026-12-22';
  const dayOf = (c) => new Date(c.t).toISOString().slice(0, 10);
  const final = (c) => dayOf(c) < clock.day || clock.weekend || clock.minutes >= 975;
  const barsOf = async (sym) => {
    const candles = loaded.get(sym)?.candles ?? (await fetchHistory(sym, { demoOnly, log: () => {} })).candles;
    return candles.filter(final).map((c) => ({ day: dayOf(c), high: c.high, low: c.low, close: c.close }));
  };
  try {
    const [spy, qqq, spym, qqqm] = await Promise.all(['SPY', 'QQQ', 'SPYM', 'QQQM'].map(barsOf));
    const lastDay = spy.at(-1)?.day ?? null;
    const yearAgo = lastDay ? new Date(Date.parse(`${lastDay}T12:00:00Z`) - 365 * 864e5).toISOString().slice(0, 10) : null;
    const acct = (fund, sig, tr, startCash, from) => ({ fund, ...replayTrendDip(sig, tr, { from, startCash }) });
    const past = (r) => ({ fund: r.fund, ret: r.ret, trades: r.trades.length, won: r.won, maxDrop: r.maxDrop, hold: r.hold });
    const sp = acct('SPYM', spy, spym, 202, TREND_START), nq = acct('QQQM', qqq, qqqm, 1000, TREND_START);
    await writeFile(`${out}data/trenddip.json`, JSON.stringify({
      updated: manifest.updated, source: demoOnly ? 'demo' : 'live', start: TREND_START, lastDay,
      sp: { ...sp, trades: sp.trades.slice(-50) }, nq: { ...nq, trades: nq.trades.slice(-50) },
      lastYear: yearAgo ? { from: yearAgo, sp: past(acct('SPYM', spy, spym, 10000, yearAgo)), nq: past(acct('QQQM', qqq, qqqm, 10000, yearAgo)) } : null,
    }));
    console.log(`Trend-and-dip paper test: through ${lastDay}, SPYM $${sp.value} (${sp.position ? 'holding' : 'cash'}), QQQM $${nq.value} (${nq.position ? 'holding' : 'cash'}) → data/trenddip.json`);
  } catch (err) {
    console.log(`Trend-and-dip paper test skipped this time: ${err.message}`);
  }
}

// Meme-coin paper test: three crypto-bot strategies with $102 of pretend money each, on real
// Coinbase candles since MEME_TEST.start (see public/js/lib/cryptobot.js). Finished candles only.
if (!demoOnly) {
  const started = Date.now();
  try {
    const hist = { '6h': {}, '1d': {} }, failed = [];
    for (const coin of MEME_TEST.coins) {
      for (const [tf, sec, count] of [['6h', 21600, 500], ['1d', 86400, 450]]) {
        try { hist[tf][coin] = (await coinHistory(coin, sec, count)).filter((b) => b.t + sec * 1000 <= Date.now()); } catch { failed.push(`${coin} ${tf}`); }
      }
    }
    const result = memeTest(hist);
    await writeFile(`${out}data/memecoins.json`, JSON.stringify({ updated: new Date().toISOString(), failed, ...result }));
    console.log(`Meme-coin paper test: ${result.bots.map((b) => `${b.name} $${b.value.toFixed(2)}`).join(', ')}${failed.length ? ` (no prices for ${failed.join(', ')})` : ''} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (err) {
    console.log(`Meme-coin paper test skipped this time: ${err.message}`);
  }
}

// Site stats (#/stats): visit numbers from GoatCounter's API, when the GOATCOUNTER_TOKEN secret
// (a read-only GoatCounter API key) is set. If GoatCounter can't be reached, the last numbers stay up.
if (!demoOnly && GOATCOUNTER && process.env.GOATCOUNTER_TOKEN) {
  const cacheFile = `${root}.cache/visits.json`;
  try {
    const v = await fetchVisits({ code: GOATCOUNTER, token: process.env.GOATCOUNTER_TOKEN });
    await writeFile(`${out}data/visits.json`, JSON.stringify(v));
    await mkdir(`${root}.cache`, { recursive: true });
    await writeFile(cacheFile, JSON.stringify(v));
    console.log(`Site stats: ${v.total} visits since ${v.start} (GoatCounter's own count: ${v.counted}, time zone ${v.timeZone}), top page ${v.pages[0]?.name ?? 'none yet'}`);
  } catch (err) {
    try {
      const last = JSON.parse(await readFile(cacheFile, 'utf8'));
      await writeFile(`${out}data/visits.json`, JSON.stringify({ ...last, stale: true }));
    } catch { /* no earlier numbers */ }
    console.log(`::warning::Site stats not updated this time: ${err.message}`);
  }
}

// AutoPilot replay data: 5-minute bars for recent sessions (kept in .cache between runs so the
// history grows past Yahoo's 60-day limit) plus what the bot knew each morning.
{
  const started = Date.now();
  const members = UNIVERSE.filter((u) => loaded.has(u.symbol));
  const syms = [...new Set([...members.map((u) => u.symbol), 'SPY'])].filter((s) => loaded.has(s));
  await mkdir(`${out}data/intraday`, { recursive: true });
  await mkdir(`${root}.cache/intraday`, { recursive: true });
  const unfinished = !clock.weekend && clock.minutes < 960 ? clock.day : null;
  const bars = new Map();
  const q = [...syms];
  let fetched = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (q.length) {
      const sym = q.shift();
      const cacheFile = `${root}.cache/intraday/${dataFileName(sym)}`;
      let cached = {};
      if (!demoOnly) { try { cached = JSON.parse(await readFile(cacheFile, 'utf8')); } catch { /* first run */ } }
      const fresh = demoOnly ? demoIntradayDays(sym, loaded.get(sym).candles) : await fetchIntradayDays(sym);
      if (Object.keys(fresh).length) fetched++;
      const merged = mergeDays(cached, fresh, { today: unfinished });
      if (!demoOnly) await writeFile(cacheFile, JSON.stringify(merged));
      bars.set(sym, merged);
    }
  }));
  const days = Object.keys(bars.get('SPY') || {}).sort().slice(-60);
  const records = morningRecords(members.map((u) => ({ ...u, candles: loaded.get(u.symbol).candles })), benchmark, model, days, smart);
  for (const sym of syms) {
    const all = bars.get(sym) || {};
    const keep = Object.fromEntries(days.filter((d) => all[d]).map((d) => [d, all[d]]));
    await writeFile(`${out}data/intraday/${dataFileName(sym)}`, JSON.stringify({ symbol: sym, days: keep }));
  }
  await writeFile(`${out}data/replay.json`, JSON.stringify({
    updated: manifest.updated,
    testFrom: model?.testFrom ?? null,
    days,
    sectors: Object.fromEntries(members.map((u) => [u.symbol, u.sector])),
    records,
    spy: Object.fromEntries(days.map((d) => [d, bars.get('SPY')?.[d] || []])),
    source: demoOnly ? 'demo' : 'live',
  }));

  // Auto-learn: every build re-runs Train on the newest days the AI never trained on, and publishes
  // the settings and big-investor tips that held up. AutoPilot can use them each morning (opt-in).
  const learnStart = Date.now();
  const learned = learnSettings({
    days, records, testFrom: model?.testFrom, source: demoOnly ? 'demo' : 'live', updated: manifest.updated,
    sectorOf: Object.fromEntries(members.map((u) => [u.symbol, u.sector])),
    barsOf: (sym, day) => bars.get(sym)?.[day],
  });
  if (learned) {
    await writeFile(`${out}data/learned.json`, JSON.stringify(learned));
    console.log(`Auto-learn: best ${JSON.stringify(learned.settings)} → unseen days ${learned.best.test.totalR}R (defaults ${learned.defaults.test.totalR}R), held up: ${learned.heldUp} [${((Date.now() - learnStart) / 1000).toFixed(1)}s]`);
  }
  console.log(`AutoPilot replay: ${days.length} past sessions, ${fetched}/${syms.length} symbols with fresh 5-minute data in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (!demoOnly && !fetched) console.warn('::warning::No 5-minute data could be downloaded, so AutoPilot\'s Test/Train uses whatever was cached.');
}

manifest.symbols.sort((a, b) => a.symbol.localeCompare(b.symbol));
if (!demoOnly) {
  await mkdir(`${root}.cache`, { recursive: true });
  await writeFile(FUND_CACHE, JSON.stringify(fundCache));
}
await writeFile(`${out}data/manifest.json`, JSON.stringify(manifest));
await writeFile(`${out}data/scan.json`, JSON.stringify({ updated: manifest.updated, results: scan }));

console.log(`\nBuilt ./dist: ${counts.live} live, ${counts.demo} demo, ${counts.missing} not found, ${counts.fundamentals} with live fundamentals.`);
if (!demoOnly && counts.live > 0 && counts.fundamentals === 0) {
  console.warn('::warning::No company fundamentals could be downloaded. Long-term scores fall back to price trend only.');
}
if (!demoOnly && counts.demo > 0) {
  console.warn(`::warning::${counts.demo} symbols used simulated demo data because no price source could be reached. The site shows a warning on those pages.`);
}
