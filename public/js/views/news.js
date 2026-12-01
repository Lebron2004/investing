import { getNews, esc, pct } from '../api.js';

const MOOD = {
  calm: ['Calm', 'up', 'Normal conditions. The bots trade as usual.'],
  mixed: ['Mixed', 'flat', 'Some worries, nothing alarming. The bots trade as usual.'],
  nervous: ['Nervous', 'flat', 'Risk is elevated. With the market-mood guard on, the bots use half their usual risk.'],
  fearful: ['Fearful', 'down', 'High fear. With the market-mood guard on, the bots sit out new trades today.'],
};
const ago = (t) => { const h = (Date.now() - t) / 3600e3; return h < 1 ? `${Math.max(1, Math.round(h * 60))}m ago` : h < 48 ? `${Math.round(h)}h ago` : `${Math.round(h / 24)}d ago`; };
const tone = (s) => (s >= 0.15 ? 'up' : s <= -0.15 ? 'down' : 'flat');
const toneWord = (s) => (s >= 0.3 ? 'positive' : s >= 0.1 ? 'leans positive' : s <= -0.3 ? 'negative' : s <= -0.1 ? 'leans negative' : 'neutral');
const safeLink = (u) => (/^https?:\/\//.test(u || '') ? u : null);
const headline = (h) => { const u = safeLink(h.link); return `<li><span class="dot-score ${tone(h.score)}" title="score ${h.score}"></span>${u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(h.title)}</a>` : esc(h.title)} <span class="muted small">${esc(h.source || '')} · ${ago(h.t)}</span>${h.risky ? ' <span class="badge down">risk</span>' : ''}</li>`; };

export async function renderNews(app) {
  app.innerHTML = '<div class="loading">Reading the news…</div>';
  const d = await getNews();
  const m = d.mood, [label, cls, effect] = MOOD[m.level] || MOOD.mixed;
  const rows = Object.entries(d.bySymbol);
  const red = rows.filter(([, x]) => x.flags?.length).sort((a, b) => a[1].score - b[1].score).slice(0, 15);
  const good = rows.filter(([, x]) => x.goodFlags?.length && !x.flags?.length).sort((a, b) => b[1].score - a[1].score).slice(0, 12);
  const model = d.model || {};

  app.innerHTML = `
    <section class="page-head">
      <h1>News</h1>
      <p class="lede">What the headlines say right now: the market's mood, the stocks everyone is talking about, and red flags the bots steer around. Read from Yahoo Finance, Google News (Reuters, Bloomberg, Barron's, CNBC, MarketWatch, Motley Fool and more) and MarketWatch, a few times a day.${d.source === 'demo' ? ' <strong class="down">Demo data: simulated headlines.</strong>' : ''}</p>
    </section>
    <section class="card mood-card mood-${m.level}">
      <div class="mood-head"><div><span class="label">Market mood</span><span class="mood-big ${cls}">${label}</span></div>
        ${m.vix != null ? `<div><span class="label">VIX fear gauge</span><span class="mood-big">${m.vix.toFixed(1)}</span></div>` : ''}
        <div><span class="label">Headline tone</span><span class="mood-big ${tone(m.score)}">${toneWord(m.score)}</span></div></div>
      ${m.why?.length ? `<ul class="small">${m.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      <p class="small"><strong>What the bots do:</strong> ${effect}</p>
    </section>
    <div class="grid-2">
      <section class="card">
        <h2>🔥 Trending now</h2>
        <p class="small muted">Stocks in the news far more than usual, or on Yahoo's most-searched list. Busy news means bigger moves, both ways.</p>
        ${d.trending.length ? `<div class="table-wrap"><table class="table compact"><thead><tr><th>Stock</th><th class="num">Headlines today</th><th>Tone</th></tr></thead><tbody>
          ${d.trending.map((t) => `<tr><td><a href="#/stock/${encodeURIComponent(t.symbol)}"><strong>${esc(t.symbol)}</strong></a>${t.yahoo ? ' <span class="badge flat" title="On Yahoo Finance\'s trending list">Yahoo trending</span>' : ''}</td><td class="num">${t.n}${t.buzz != null ? ` <span class="sub">${t.buzz}× normal</span>` : ''}</td><td class="${tone(t.score)}">${toneWord(t.score)}</td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted">Nothing stands out right now.</p>'}
        ${d.yahooTrending?.length ? `<p class="small muted">Yahoo's trending list (all stocks): ${d.yahooTrending.slice(0, 15).map((s) => `<a href="#/stock/${encodeURIComponent(s)}">${esc(s)}</a>`).join(', ')}</p>` : ''}
      </section>
      <section class="card">
        <h2>🚩 Red flags <span class="muted small">the news guard skips these</span></h2>
        ${red.length ? `<ul class="flag-list">${red.map(([sym, x]) => `<li><a href="#/stock/${encodeURIComponent(sym)}"><strong>${esc(sym)}</strong></a> <span class="down small">${x.flags.map(esc).join(', ')}</span>${x.top?.[0] ? `<div class="small muted">${esc(x.top.find((h) => h.risky)?.title || x.top[0].title)}</div>` : ''}</li>`).join('')}</ul>` : '<p class="muted">No risky headlines on the stocks StockWise tracks right now.</p>'}
        ${good.length ? `<h3>✅ Good news</h3><ul class="flag-list">${good.map(([sym, x]) => `<li><a href="#/stock/${encodeURIComponent(sym)}"><strong>${esc(sym)}</strong></a> <span class="up small">${x.goodFlags.map(esc).join(', ')}</span></li>`).join('')}</ul>` : ''}
      </section>
    </div>
    <section class="card">
      <h2>Market headlines</h2>
      <ul class="news-list">${(d.market || []).map(headline).join('') || '<li class="muted">No market headlines right now.</li>'}</ul>
    </section>
    <section class="card">
      <h2>🧠 The news AI</h2>
      <p>Every headline is scored with a finance word list ("beats", "upgrade", "raises guidance" vs "misses", "downgrade", "lawsuit", "offering"). StockWise also saves every headline it reads, then checks how each stock did against the S&amp;P 500 the next day. A learning model trains on that and only switches on once it beats a coin flip on headlines it never saw.</p>
      <p class="small"><strong>Status:</strong> ${model.status === 'active' ? `<span class="up">active</span>: it predicted next-day direction better than chance on ${model.tested} unseen headlines (AUC ${model.auc}).`
        : model.status === 'collecting' ? `collecting: ${model.saved?.toLocaleString('en-US') ?? 0} labeled headlines over ${model.days ?? 0} trading days saved so far. It needs ${model.needed?.toLocaleString('en-US')} headlines over at least 40 trading days before it trains, so it learns about news, not about which companies had a good week. Until then the word list does the scoring.`
          : `trained but not good enough yet (AUC ${model.auc} on ${model.tested} unseen headlines; it needs 0.55), so it stays off. It retrains every update.`}</p>
      <p class="small muted">Honest note: news is mostly priced in within minutes, and headline tone predicts direction only weakly. Its real value here is avoiding trouble: skipping stocks with lawsuits, downgrades, offerings or earnings surprises coming.</p>
    </section>`;
}

// The "News" box on a stock's page.
export async function newsBox(el, symbol) {
  try {
    const d = await getNews();
    const x = d.bySymbol?.[symbol];
    if (!el.isConnected || !x?.n) { el.remove(); return; }
    el.innerHTML = `<section class="card">
      <div class="card-head"><h2>News <span class="muted small">last 2 days · ${x.n} headlines · tone <span class="${tone(x.score)}">${toneWord(x.score)}</span></span></h2><a class="small" href="#/news">All news →</a></div>
      ${x.flags?.length ? `<p class="down small"><strong>🚩 ${x.flags.map(esc).join(', ')}.</strong> AutoPilot's news guard skips this stock while that's fresh.</p>` : ''}
      ${x.goodFlags?.length ? `<p class="up small"><strong>✅ ${x.goodFlags.map(esc).join(', ')}.</strong></p>` : ''}
      <ul class="news-list">${x.top.map(headline).join('')}</ul>
    </section>`;
  } catch { el.remove(); }
}
