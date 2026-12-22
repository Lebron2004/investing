import { getBatch, store, settings, saveSettings, money, pct, toneOf, esc, badge, demoNotice } from '../api.js';
import { RISK_PROFILES } from '../lib/sizing.js';

const DEFAULT_LIST = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'SPY', 'QQQ'];

export const getWatchlist = () => store.get('watchlist', DEFAULT_LIST);
export function toggleWatch(symbol) {
  const list = getWatchlist();
  const next = list.includes(symbol) ? list.filter((s) => s !== symbol) : [...list, symbol];
  store.set('watchlist', next);
  return next.includes(symbol);
}

// First visit: what StockWise does and where to start (hidden after "Got it").
const START = [
  ['#/desk', '⚡', 'Day Trade Desk', 'Today\'s best day-trade picks from StockWise\'s AI, with an entry, stop and share count for your budget.'],
  ['#/autopilot', '🤖', 'AutoPilot', 'A trading bot that follows your rules. It trades fake money, and you can test it on past days.'],
  ['#/copy', '🏛️', 'Copy Congress', 'See the stock trades members of Congress report, and copy them in a practice portfolio.'],
  ['#/ideas', '💡', 'Top Ideas', 'Large US stocks ranked for short-term trades and long-term holds, with the reasons.'],
  ['#/practice', '🎯', 'Practice', 'Buy and sell with a fake-money account before risking anything real.'],
  ['#/academy', '🎓', 'Academy', 'A free course, from "what is a stock?" to your own trading plan.'],
];
const welcomeCard = () => `
    <section class="card welcome" id="welcome">
      <div class="card-head"><h2>New here? Start with one of these</h2><button class="btn ghost" type="button" id="welcome-done">Got it</button></div>
      <p class="muted small">StockWise is a free stock and crypto research site for beginners. No sign-up: your settings stay in your browser, and the bots trade fake money.</p>
      <div class="start-grid">
        ${START.map(([href, icon, name, blurb]) => `<a class="start-tile" href="${href}"><span class="start-icon" aria-hidden="true">${icon}</span><strong>${name}</strong><span class="small muted">${blurb}</span></a>`).join('')}
      </div>
    </section>`;

export async function renderWatchlist(app) {
  const s = settings();
  const list = getWatchlist();
  app.innerHTML = `${store.get('welcomeDone', false) ? '' : welcomeCard()}
    <section class="hero">
      <div>
        <h1>Your market, simplified</h1>
        <p class="lede">Track the stocks you care about. For each one you get a short-term and long-term rating, where to buy, where to sell, and how many shares fit your account.</p>
      </div>
      <form class="card account-card" id="account-form">
        <h3>Your account</h3>
        <label>Money you're investing
          <div class="input-prefix"><span>$</span><input type="number" min="1" step="any" name="account" value="${s.account}" required></div>
        </label>
        <label>Risk style
          <select name="profile">
            ${Object.entries(RISK_PROFILES).map(([k, p]) => `<option value="${k}" ${k === s.profile ? 'selected' : ''}>${p.label} — risk ${(p.riskPerTrade * 100).toFixed(1)}% per trade</option>`).join('')}
          </select>
        </label>
        <label class="check"><input type="checkbox" name="fractional" ${s.fractional ? 'checked' : ''}> My broker allows fractional shares</label>
        <details class="live-setup">
          <summary>⚡ Real-time prices ${s.finnhubKey ? '<span class="badge up">On</span>' : '<span class="muted small">(optional, free)</span>'}</summary>
          <p class="small muted">Prices normally refresh every ~15 minutes. For live prices that update every 30 seconds on the pages you open, get a free API key at <a href="https://finnhub.io/register" target="_blank" rel="noopener">finnhub.io</a> (sign up → Dashboard → copy your API key) and paste it here. It's saved only in this browser.</p>
          <input name="finnhubKey" type="password" autocomplete="off" spellcheck="false" placeholder="Paste Finnhub API key" value="${esc(s.finnhubKey || '')}" aria-label="Finnhub API key">
        </details>
        <p class="hint" id="saved-hint">Used to size every buy and sell plan on the site.</p>
      </form>
    </section>
    <div id="wl-notice"></div>
    <section class="card">
      <div class="card-head">
        <h2>Watchlist</h2>
        <span class="muted">${list.length} symbols · click a row for the full analysis</span>
      </div>
      <div class="table-wrap"><table class="table" id="wl-table">
        <thead><tr><th>Symbol</th><th class="num">Price</th><th class="num">Day</th><th>Short-term</th><th>Long-term</th><th class="num hide-sm">Buy zone</th><th class="num hide-sm">Stop</th><th></th></tr></thead>
        <tbody><tr><td colspan="8" class="loading">Loading prices…</td></tr></tbody>
      </table></div>
      ${list.length ? '' : '<p class="muted">Your watchlist is empty. Use the search bar to find a stock and add it.</p>'}
    </section>`;

  app.querySelector('#welcome-done')?.addEventListener('click', () => { store.set('welcomeDone', true); app.querySelector('#welcome')?.remove(); });
  const form = app.querySelector('#account-form');
  form.addEventListener('change', () => {
    const fd = new FormData(form);
    saveSettings({ account: Number(fd.get('account')) || 10000, profile: fd.get('profile'), fractional: fd.get('fractional') === 'on', finnhubKey: String(fd.get('finnhubKey') || '').trim() });
    const hint = app.querySelector('#saved-hint');
    hint.textContent = 'Saved ✓';
    setTimeout(() => (hint.textContent = 'Used to size every buy and sell plan on the site.'), 1500);
  });

  if (!list.length) { app.querySelector('#wl-table tbody').innerHTML = ''; return; }
  const items = await getBatch(list);
  const bySym = Object.fromEntries(items.map((i) => [i.symbol, i]));
  app.querySelector('#wl-notice').innerHTML = demoNotice(items);
  const tbody = app.querySelector('#wl-table tbody');
  tbody.innerHTML = list.map((sym) => {
    const d = bySym[sym];
    if (!d) return `<tr><td><strong>${esc(sym)}</strong></td><td colspan="6" class="muted">Couldn't load this symbol</td><td><button class="icon-btn" data-remove="${esc(sym)}" aria-label="Remove ${esc(sym)}">✕</button></td></tr>`;
    const a = d.analysis;
    return `<tr class="clickable" data-href="#/stock/${encodeURIComponent(sym)}">
      <td><strong>${esc(sym)}</strong><div class="sub">${esc(d.name)}</div></td>
      <td class="num">${money(a.price)}</td>
      <td class="num ${toneOf(a.changePct)}">${pct(a.changePct, 2, true)}</td>
      <td>${badge(a.shortTerm)} <span class="score-num">${a.shortTerm.score}</span></td>
      <td>${badge(a.longTerm)} <span class="score-num">${a.longTerm.score}</span></td>
      <td class="num hide-sm">${money(a.plan.buyZone[0])} – ${money(a.plan.buyZone[1])}</td>
      <td class="num hide-sm">${money(a.plan.stop)}</td>
      <td><button class="icon-btn" data-remove="${esc(sym)}" aria-label="Remove ${esc(sym)}">✕</button></td>
    </tr>`;
  }).join('');
  tbody.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove]');
    if (rm) { toggleWatch(rm.dataset.remove); renderWatchlist(app); return; }
    const row = e.target.closest('tr[data-href]');
    if (row) location.hash = row.dataset.href;
  });
}
