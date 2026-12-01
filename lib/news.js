// News for the build: headlines for every tracked stock (Yahoo Finance + Google News, which covers
// Reuters, Bloomberg, Barron's, CNBC, MarketWatch, Motley Fool and many more), top market
// headlines, and Yahoo's trending tickers. Every headline is also saved in .cache/news so the
// news model can learn from how stocks actually moved after their headlines.

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const UA = 'Mozilla/5.0 (StockWise educational app; github.com/Lebron2004/investing)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, { retries = 0 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (res.ok) return res.text();
    // "Too many requests": wait and try again (5s, then 15s).
    if (res.status === 429 && attempt < retries) { await sleep(attempt ? 15000 : 5000); continue; }
    throw new Error(`${res.status} from ${new URL(url).host}`);
  }
}

// Google News limits how fast one computer can ask, so its requests go one at a time, spaced out.
let googleChain = Promise.resolve();
function googleGet(url) {
  const p = googleChain.then(async () => { const text = await get(url, { retries: 2 }); await sleep(800); return text; });
  googleChain = p.catch(() => sleep(800));
  return p;
}

const decode = (s) => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();

// RSS → [{ title, t, source, link }]. Google News titles end in " - Source"; that's split off.
export function parseRss(xml, { defaultSource = null } = {}) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const g = (t) => { const m = it.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return m ? decode(m[1]) : ''; };
    let title = g('title'), source = g('source') || defaultSource;
    const dash = title.lastIndexOf(' - ');
    if (g('source') && dash > 0 && title.slice(dash + 3) === source) title = title.slice(0, dash);
    const t = Date.parse(g('pubDate'));
    return { title, t, source: source || '', link: g('link') };
  }).filter((x) => x.title && Number.isFinite(x.t));
}

// English headlines only (Google News mixes in other languages).
const latinShare = (t) => (t.match(/[A-Za-z0-9\s.,'"$%&:;!?()\-\u2018-\u201f]/g) || []).length / Math.max(1, t.length);

const norm = (t) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
export function dedupe(items) {
  const seen = new Set();
  return items.filter((x) => { const k = norm(x.title).slice(0, 80); if (!k || seen.has(k) || latinShare(x.title) < 0.9) return false; seen.add(k); return true; }).sort((a, b) => b.t - a.t);
}

// Company name for a news search: "Apple" not "Apple Inc." (fewer misses).
const searchName = (name) => name.replace(/\b(Inc|Corp|Corporation|Co|Company|Holdings|Group|plc|Ltd)\b\.?/gi, '').replace(/[.,']/g, '').trim();

/**
 * stocks: [{ symbol, name }]. Returns { bySymbol: { SYM: headlines }, market: headlines, trending: [SYM], errors }.
 */
export async function fetchNews(stocks, { log = () => {} } = {}) {
  const errors = [];
  const bySymbol = {};
  const queue = [...stocks];
  let done = 0, googleFailed = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const s = queue.shift();
      const items = [];
      try { items.push(...parseRss(await get(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(s.symbol)}&region=US&lang=en-US`), { defaultSource: 'Yahoo Finance' })); } catch (e) { if (errors.length < 20) errors.push(`${s.symbol} Yahoo: ${e.message}`); }
      try {
        const q = encodeURIComponent(`"${searchName(s.name)}" stock when:2d`);
        items.push(...parseRss(await googleGet(`https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`)));
      } catch (e) { googleFailed++; if (errors.length < 20) errors.push(`${s.symbol} Google News: ${e.message}`); }
      bySymbol[s.symbol] = dedupe(items).slice(0, 120);
      done++;
      await sleep(250); // be polite to the feeds
    }
  }));
  const market = [];
  for (const url of ['https://feeds.content.dowjones.io/public/rss/mw_topstories', 'https://news.google.com/rss/search?q=%22Wall+Street%22+OR+%22S%26P+500%22+OR+%22Dow+Jones%22+stocks+when:1d&hl=en-US&gl=US&ceid=US:en']) {
    try { market.push(...parseRss(await (url.includes('google') ? googleGet(url) : get(url)), { defaultSource: url.includes('dowjones') ? 'MarketWatch' : null })); } catch (e) { errors.push(`market news: ${e.message}`); }
  }
  let trending = [];
  try {
    const j = JSON.parse(await get('https://query1.finance.yahoo.com/v1/finance/trending/US?count=25'));
    trending = (j?.finance?.result?.[0]?.quotes || []).map((q) => q.symbol).filter((s) => /^[A-Z.]{1,6}$/.test(s));
  } catch (e) { errors.push(`trending: ${e.message}`); }
  log(`News: headlines for ${done} stocks (Google News missed ${googleFailed}; Yahoo still covered those), ${market.length} market headlines, ${trending.length} trending tickers`);
  return { bySymbol, market: dedupe(market).slice(0, 60), trending, errors };
}

// Saves headlines so the model can learn from them later (kept for `days`).
export async function archiveNews(file, bySymbol, { days = 180 } = {}) {
  let arc = {};
  try { arc = JSON.parse(await readFile(file, 'utf8')); } catch { /* first run */ }
  const cutoff = Date.now() - days * 864e5;
  arc._since ??= {}; // when StockWise started saving each stock's headlines (for "normal" news volume)
  for (const [sym, items] of Object.entries(bySymbol)) {
    arc._since[sym] ??= Date.now();
    const merged = dedupe([...(arc[sym] || []).map(([t, title]) => ({ t, title })), ...items.map(({ t, title }) => ({ t, title }))]);
    arc[sym] = merged.filter((x) => x.t >= cutoff).map((x) => [x.t, x.title]);
  }
  await mkdir(file.replace(/\/[^/]+$/, ''), { recursive: true });
  await writeFile(file, JSON.stringify(arc));
  return arc;
}
