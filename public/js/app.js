// Hash router + global search box.
import { searchSymbols, staticSite, esc, checkForNewData, useDataVersion, lastUpdated, liveStatus, settings, publishedBuild } from './api.js';
import { renderWatchlist } from './views/watchlist.js';
import { renderAnalyze } from './views/analyze.js';
import { renderIdeas } from './views/ideas.js';
import { renderPlanner } from './views/planner.js';
import { renderSizer } from './views/sizer.js';
import { renderPortfolio } from './views/portfolio.js';
import { renderTrade } from './views/trade.js';
import { renderPractice } from './views/practice.js';
import { renderClass } from './views/classroom.js';
import { renderTools } from './views/tools.js';
import { renderDesk } from './views/desk.js';
import { renderOrderHelper } from './views/orders.js';
import { renderAutopilot } from './views/autopilot.js';
import { renderInvestors } from './views/investors.js';
import { renderCopy } from './views/copy.js';
import { renderCrypto } from './views/crypto.js';
import { renderNews } from './views/news.js';
import { renderStats } from './views/stats.js';
import { initCrypto } from './cryptorunner.js';
import { initBot } from './bot.js';
import { registerServiceWorker } from './install.js';
import { GOATCOUNTER, TRACKER, countPage, visitorTotal } from './analytics.js';
import { renderAcademy, renderLesson } from './views/academy.js';

const app = document.getElementById('app');
let cleanup = null;
let dirty = false;      // the user has typed into the current page
let lastRender = Date.now();
let pendingVersion = null;
let navId = 0;          // only the most recent navigation may write to the page
const pill = document.getElementById('live-pill');

const routes = [
  [/^\/?$/, 'watchlist', () => renderWatchlist(app)],
  [/^\/stock\/([A-Za-z0-9.^=-]+)$/, 'watchlist', (m) => renderAnalyze(app, m[1].toUpperCase())],
  [/^\/portfolio$/, 'portfolio', () => renderPortfolio(app)],
  [/^\/ideas$/, 'ideas', () => renderIdeas(app)],
  [/^\/planner$/, 'planner', () => renderPlanner(app)],
  [/^\/sizer$/, 'sizer', (m, q) => renderSizer(app, q)],
  [/^\/trade\/([\w.-]+)$/, 'sizer', (m) => renderTrade(app, decodeURIComponent(m[1]))],
  [/^\/practice$/, 'practice', (m, q) => renderPractice(app, q)],
  [/^\/desk$/, 'desk', (m, q) => renderDesk(app, q)],
  [/^\/order$/, 'tools', (m, q) => renderOrderHelper(app, q)],
  [/^\/autopilot$/, 'autopilot', () => renderAutopilot(app)],
  [/^\/investors$/, 'ideas', () => renderInvestors(app)],
  [/^\/copy$/, 'ideas', () => renderCopy(app)],
  [/^\/crypto$/, 'autopilot', () => renderCrypto(app)],
  [/^\/news$/, 'news', () => renderNews(app)],
  [/^\/stats$/, 'stats', () => renderStats(app)],
  [/^\/tools$/, 'tools', (m, q) => renderTools(app, q)],
  [/^\/class$/, 'academy', (m, q) => renderClass(app, q)],
  [/^\/academy$/, 'academy', () => renderAcademy(app)],
  [/^\/academy\/([\w-]+)$/, 'academy', (m) => renderLesson(app, m[1])],
];

// refresh = true re-renders the same page with fresh prices, keeping the scroll position.
async function route(refresh = false) {
  const [path, query = ''] = location.hash.slice(1).split('?');
  if (typeof cleanup === 'function') cleanup();
  cleanup = null;
  const scrollY = window.scrollY;
  const myNav = ++navId;
  if (!refresh) dirty = false;
  lastRender = Date.now();
  hidePill();
  for (const [re, nav, fn] of routes) {
    const m = (path || '/').match(re);
    if (!m) continue;
    document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === nav));
    if (!refresh) app.innerHTML = '<div class="loading">Loading…</div>';
    try {
      const done = await fn(m, new URLSearchParams(query));
      if (myNav === navId) cleanup = done;
      else if (typeof done === 'function') done(); // the user already moved on: tidy up the old page
    } catch (err) {
      // A page that finished loading after you navigated away must not overwrite the new page.
      if (myNav === navId) showError(err, path);
    }
    if (myNav !== navId) return;
    window.scrollTo(0, refresh ? scrollY : 0);
    showStatus();
    if (!refresh && path !== '/stats') countPage(pageTitle(path)); // checking the stats isn't a visit
    return;
  }
  app.innerHTML = '<div class="card"><h2>Page not found</h2><p><a href="#/">Go home</a></p></div>';
}

// A readable name for the visit counter's dashboard: the page's heading (stock pages are grouped).
function pageTitle(path) {
  if (!path || path === '/') return 'Home';
  if (/^\/stock\//.test(path)) return 'Stock page';
  const h1 = app.querySelector('h1');
  return (h1?.childNodes[0]?.textContent || h1?.textContent || document.title).trim() || document.title;
}

// What each page saves in the browser, so a broken page can offer to reset just its own data.
const PAGE_DATA = {
  '/autopilot': { keys: ['autopilot'], what: 'AutoPilot rules and its paper account' },
  '/crypto': { keys: ['cryptoBot'], what: 'Crypto AutoPilot rules and its paper account' },
  '/copy': { keys: ['copyPrefs', 'copyFollow'], what: 'Copy Trades choices and your followed copy portfolio' },
  '/desk': { keys: ['desk'], what: 'Day Trade Desk budget settings' },
  '/order': { keys: ['orderHelper'], what: 'Order Helper form' },
  '/practice': { keys: ['paper'], what: 'Practice account and its trades' },
};

function showError(err, path) {
  console.error(err);
  const data = PAGE_DATA[path || '/'];
  app.innerHTML = `<div class="card">
    <h2>Something went wrong</h2>
    <p>This page hit an error: <code>${esc(err.message)}</code></p>
    <p class="ap-buttons"><button class="btn" type="button" id="err-retry">Try again</button> <a class="btn ghost" href="#/">Back to watchlist</a>
      ${data ? '<button class="btn ghost danger" type="button" id="err-reset">Reset this page\'s saved data</button>' : ''}</p>
    ${data ? `<p class="small muted">If it keeps happening, resetting clears only this page's saved data (${esc(data.what)}). Everything else on the site stays as it is.</p>` : ''}
  </div>`;
  app.querySelector('#err-retry').addEventListener('click', () => route());
  app.querySelector('#err-reset')?.addEventListener('click', () => {
    if (!confirm(`Reset ${data.what}? This can't be undone.`)) return;
    for (const k of data.keys) { try { localStorage.removeItem(`sw:${k}`); } catch { /* storage blocked */ } }
    route();
  });
}

window.addEventListener('hashchange', () => route());
route();

// --- search ---
const form = document.getElementById('search');
const input = document.getElementById('search-input');
const list = document.getElementById('search-results');
let timer;

input.addEventListener('input', () => {
  clearTimeout(timer);
  const q = input.value.trim();
  if (!q) { list.hidden = true; return; }
  timer = setTimeout(async () => {
    const results = await searchSymbols(q).catch(() => []);
    list.innerHTML = results.map((r) => `<li><a href="#/stock/${encodeURIComponent(r.symbol)}"><strong>${esc(r.symbol)}</strong> <span>${esc(r.name)}</span></a></li>`).join('')
      || `<li class="empty">Press Enter to look up “${esc(q.toUpperCase())}”</li>`;
    list.hidden = false;
  }, 200);
});
form.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = input.value.trim().toUpperCase();
  if (!q) return;
  const first = list.querySelector('a');
  location.hash = first && !list.hidden ? first.getAttribute('href') : `#/stock/${encodeURIComponent(q)}`;
  input.value = ''; list.hidden = true;
});
list.addEventListener('click', () => { input.value = ''; list.hidden = true; });
document.addEventListener('click', (e) => { if (!form.contains(e.target)) list.hidden = true; });

// --- Keeping prices fresh ---------------------------------------------------------
// Every minute or two we ask whether newer prices were published (GitHub: every ~15 min during
// market hours; local server: every 2 min; Finnhub live quotes: every 30 s). If you're in the middle
// of typing (an order, a form), we don't yank the page: a "New prices" button appears instead.
app.addEventListener('input', () => { dirty = true; });
const fmtTime = (t) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

function showStatus() {
  if (pendingVersion) return;
  const live = settings().finnhubKey && liveStatus.ok;
  const v = lastUpdated();
  pill.className = `live-pill ${live ? 'live' : ''}`;
  pill.innerHTML = live ? `<span class="dot"></span>Live · ${fmtTime(Date.now())}`
    : v ? `<span class="dot"></span>Prices ${fmtTime(v)}` : '';
  pill.title = live ? 'Real-time prices from Finnhub, refreshed every 30–60 seconds'
    : liveStatus.error ? `Live prices off: ${liveStatus.error}` : 'When prices were last updated. New prices load automatically.';
  pill.hidden = !pill.innerHTML;
  pill.disabled = true;
  const fs = document.getElementById('data-status');
  if (v) fs.textContent = `Prices last updated ${new Date(v).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}. They refresh every ~15 minutes during market hours${settings().finnhubKey ? ', plus live quotes from Finnhub on the pages you open' : ''}.`;
}

function hidePill() { pendingVersion = null; }

function offerRefresh(v) {
  pendingVersion = v || 'live';
  const code = pendingVersion === 'code';
  pill.className = 'live-pill pending';
  pill.innerHTML = `<span class="dot"></span>${code ? 'New version · Reload' : 'New prices · Refresh'}`;
  pill.title = code ? 'A newer version of StockWise was published. Click to load it.' : 'Newer prices are available. Click to update this page.';
  pill.hidden = false;
  pill.disabled = false;
}

pill.addEventListener('click', () => {
  if (!pendingVersion) return;
  if (pendingVersion === 'code') { location.replace(`${location.pathname}?v=${publishedBuild()}&r=${Date.now().toString(36)}${location.hash}`); return; }
  if (pendingVersion !== 'live') useDataVersion(pendingVersion);
  route(true);
});

// Pages that keep themselves up to date (and hold results you'd lose on a re-render).
const SELF_UPDATING = /^#\/(autopilot|crypto)\b/;

// --- New versions of the site ---------------------------------------------------------
// The build stamps its version into every script URL (?v=...) and into data/manifest.json. When a
// newer version is published, an open page reloads itself so it never keeps running old code.
const BUILD = new URL(import.meta.url).searchParams.get('v');
function checkForNewCode() {
  const latest = publishedBuild();
  if (!BUILD || !latest || latest === BUILD) return false;
  let tried = null;
  try { tried = sessionStorage.getItem('sw:reloadedFor'); } catch { /* storage blocked */ }
  const busy = dirty || ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName);
  if (tried === latest || busy) { offerRefresh('code'); return true; } // don't loop, and don't interrupt typing
  try { sessionStorage.setItem('sw:reloadedFor', latest); } catch { /* storage blocked */ }
  // A new query string makes the browser fetch a fresh index.html instead of a cached copy.
  location.replace(`${location.pathname}?v=${latest}${location.hash}`);
  return true;
}
staticSite.then(() => checkForNewCode());

async function tick() {
  const v = await checkForNewData();
  if (checkForNewCode()) return;
  if (SELF_UPDATING.test(location.hash)) return;
  const liveDue = settings().finnhubKey && Date.now() - lastRender > 55000;
  if (v || liveDue) {
    const busy = dirty || ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName);
    if (busy || document.hidden) offerRefresh(v);
    else {
      if (v) useDataVersion(v);
      route(true);
    }
  }
}
setInterval(tick, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
staticSite.then(showStatus);
// Visit counter (footer): anonymous, no cookies. Shown once the site has a tracker or GoatCounter code.
if (TRACKER || GOATCOUNTER) {
  const el = document.getElementById('visitors');
  const note = TRACKER
    ? 'Visits are counted anonymously by StockWise\'s own counter: no cookies, no personal data.'
    : 'Visits are counted anonymously (GoatCounter: no cookies, no personal data).';
  el.textContent = note;
  el.hidden = false;
  visitorTotal().then((n) => { if (n) el.textContent = `👀 ${n} visits to StockWise so far. ${note}`; });
}
registerServiceWorker();
initBot(); // AutoPilot keeps paper trading while any StockWise page is open
initCrypto(); // so does Crypto AutoPilot (24/7)
