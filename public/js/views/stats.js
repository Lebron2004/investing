// Site stats (#/stats): how many people visit StockWise and what they use. Numbers come from
// StockWise's own tracker when it's set up (live), otherwise from GoatCounter via the site build
// (see js/analytics.js and js/lib/visits.js). Not in the menu.
import { getVisits, esc } from '../api.js';
import { fromTracker, visitTotals } from '../lib/visits.js';
import { GOATCOUNTER, TRACKER, trackerGet } from '../analytics.js';

const n = (x) => Number(x || 0).toLocaleString('en-US');
const fmtDay = (d, year = false) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
const fmtTime = (iso) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const CHART_DAYS = 60;
const LIVE_MS = 30e3;
const localDay = () => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
let regions = null;
const country = (code) => {
  if (!/^[A-Z]{2}$/.test(code)) return code;
  try { regions ||= new Intl.DisplayNames(['en'], { type: 'region' }); return regions.of(code) || code; } catch { return code; }
};

async function load() {
  if (TRACKER) {
    const t = await trackerGet('/stats?days=90');
    if (t?.days) return fromTracker(t);
  }
  const g = await getVisits();
  return g ? { ...g, source: 'goatcounter', trackerDown: Boolean(TRACKER) } : null;
}

export async function renderStats(app) {
  app.innerHTML = `
    <section class="page-head">
      <h1>Site stats</h1>
      <p class="lede" id="st-lede">How many people visit StockWise and which parts they use. Visits are counted anonymously, with no cookies.</p>
    </section>
    <div id="st-body"><div class="loading">Loading…</div></div>`;
  const body = app.querySelector('#st-body');
  const d = await load();
  if (!d) { body.innerHTML = setupCard(); return; }
  const own = d.source === 'tracker';
  app.querySelector('#st-lede').textContent = own
    ? 'How many people visit StockWise and which parts they use, counted by StockWise\'s own tracker: anonymously, with no cookies. Live: this page keeps itself up to date.'
    : 'How many people visit StockWise and which parts they use. Visits are counted anonymously, with no cookies. The numbers update with the site: about every 15 minutes while the market is open, and every few hours at other times.';

  const t = visitTotals(d);
  const lastDay = d.days.at(-1)?.day; // "today" where the site owner is, when the numbers were made
  const todayLabel = lastDay === localDay() ? 'Today' : fmtDay(lastDay);
  const unit = own ? ['person', 'people'] : ['visit', 'visits'];
  const views = (x) => (own ? `${n(x)} page view${x === 1 ? '' : 's'}` : '');
  const viewsIn = (k) => d.days.slice(-k).reduce((s, x) => s + (x.views || 0), 0);
  body.innerHTML = `
    ${d.stale ? `<p class="notice warn">GoatCounter couldn't be reached on the last update, so these numbers are from ${esc(fmtTime(d.updated))}.</p>` : ''}
    ${d.trackerDown ? '<p class="notice warn">StockWise\'s own tracker couldn\'t be reached just now, so these are GoatCounter\'s numbers.</p>' : ''}
    <section class="card">
      <div class="metrics st-tiles">
        ${own ? `<div class="metric st-online"><span class="label"><span class="st-dot" aria-hidden="true"></span>On the site now</span><span class="value st-big" id="st-online">${n(d.online)}</span><span class="sub">opened a page in the last 5 minutes</span></div>` : ''}
        ${tile(own ? `People ${todayLabel.toLowerCase() === 'today' ? 'today' : `on ${todayLabel}`}` : todayLabel, t.today, views(viewsIn(1)), 'st-today')}
        ${tile('Last 7 days', t.week, views(viewsIn(7)))}
        ${tile('Last 30 days', t.month, views(viewsIn(30)))}
        ${tile('All time', t.all, `since ${fmtDay(d.since || d.start, true)}`)}
      </div>
      <p class="small muted">${t.best ? `Busiest day: ${esc(fmtDay(t.best.day))}, with ${n(t.best.visits)} ${t.best.visits === 1 ? unit[0] : unit[1]}. ` : ''}${own
        ? 'A person counts once a day, however many pages they open. Someone who comes back on another day counts again.'
        : 'A visit counts once per person per page each time they come, so these are page visits, not people.'}</p>
    </section>
    <section class="card">
      <div class="card-head"><h2>${own ? 'People per day' : 'Visits per day'} <span class="muted small">last ${Math.min(CHART_DAYS, d.days.length) === 1 ? 'day' : `${Math.min(CHART_DAYS, d.days.length)} days`}</span></h2></div>
      <div class="st-chart" id="st-chart"></div>
      <details class="st-table"><summary class="small">Show as a table</summary>
        <div class="table-wrap"><table class="table compact"><thead><tr><th>Day</th><th class="num">${own ? 'People' : 'Visits'}</th>${own ? '<th class="num">Page views</th>' : ''}</tr></thead>
        <tbody>${[...d.days].reverse().map((x) => `<tr><td>${esc(fmtDay(x.day, true))}</td><td class="num">${n(x.visits)}</td>${own ? `<td class="num">${n(x.views)}</td>` : ''}</tr>`).join('')}</tbody></table></div>
      </details>
    </section>
    <div class="st-grid">
      ${breakdown('Most-used pages', own ? 'Which parts of StockWise people open (people, and page views)' : 'Which parts of StockWise people open', d.pages,
        (r) => (/^#\/[\w/-]*$/.test(r.path || '') ? `<a href="${r.path}">${esc(r.name)}</a>` : esc(r.name)), (r) => (own ? `${n(r.views)} view${r.views === 1 ? '' : 's'}` : ''))}
      ${breakdown('Where visitors come from', 'The site or app that sent them', d.referrers)}
      ${breakdown('Screen size', 'Phone, tablet or computer', d.devices)}
      ${breakdown('Countries', '', d.countries, (r) => esc(country(r.name)))}
      ${breakdown('Systems', 'iPhone, Android, Mac, Windows…', d.systems)}
      ${own ? breakdown('Browsers', 'Including in-app browsers like Instagram\'s', d.browsers) : ''}
    </div>
    <p class="small muted">${own ? 'Live numbers' : 'Updated'} <span id="st-when">${esc(fmtTime(d.updated))}</span>. Counting started ${esc(fmtDay(d.since || d.start, true))}.${own ? '' : ' Visits from people whose ad blocker blocks counters aren\'t included.'}</p>`;

  const chart = body.querySelector('#st-chart');
  const days = d.days.slice(-CHART_DAYS);
  const draw = () => drawChart(chart, days, unit, own);
  draw();
  let w = chart.clientWidth;
  const onResize = () => { if (chart.clientWidth !== w) { w = chart.clientWidth; draw(); } };
  window.addEventListener('resize', onResize);

  // Live: refresh "on the site now" and today's numbers every 30 seconds while this page is open.
  let timer = null;
  if (own) {
    timer = setInterval(async () => {
      if (document.hidden) return;
      const live = await trackerGet('/live');
      if (!live) return;
      const on = body.querySelector('#st-online'), td = body.querySelector('#st-today');
      if (on) on.textContent = n(live.online);
      if (td && live.today === lastDay) {
        td.querySelector('.value').textContent = n(live.todayTotals.people);
        td.querySelector('.sub').textContent = views(live.todayTotals.views);
      }
      const when = body.querySelector('#st-when');
      if (when) when.textContent = fmtTime(live.updated);
    }, LIVE_MS);
  }
  return () => { window.removeEventListener('resize', onResize); clearInterval(timer); };
}

const tile = (label, value, sub = '', id = '') => `<div class="metric"${id ? ` id="${id}"` : ''}><span class="label">${esc(label)}</span><span class="value st-big">${n(value)}</span>${sub || id ? `<span class="sub">${esc(sub)}</span>` : ''}</div>`;

function breakdown(title, note, list, name = (r) => esc(r.name), extra = () => '') {
  const rows = list || [];
  const max = Math.max(1, ...rows.map((r) => r.visits));
  return `<section class="card">
    <div class="card-head"><h2>${title}</h2>${note ? `<span class="muted small">${note}</span>` : ''}</div>
    ${rows.length ? `<table class="table compact st-break"><tbody>${rows.map((r) => `
      <tr><td><div class="st-name">${name(r)}${extra(r) ? ` <span class="muted small">${esc(extra(r))}</span>` : ''}</div><div class="st-meter"><span style="width:${Math.max(2, Math.round((r.visits / max) * 100))}%"></span></div></td><td class="num">${n(r.visits)}</td></tr>`).join('')}
    </tbody></table>` : '<p class="muted small">Nothing yet.</p>'}
  </section>`;
}

// A round "top" for the axis (1, 2, 5, 10, 20, 50…) at or above the busiest day.
function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(Math.max(1, v)));
  return [1, 2, 5, 10].map((k) => k * p).find((x) => x >= v);
}

// Column chart: one bar per day, 4px rounded tops, hairline grid, a tooltip on hover or focus.
function drawChart(el, days, unit = ['visit', 'visits'], withViews = false) {
  const W = Math.max(280, el.clientWidth || 600), H = 220, L = 34, R = 6, T = 10, B = 26;
  const top = niceMax(Math.max(...days.map((x) => x.visits), 1));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const slot = (W - L - R) / Math.max(1, days.length);
  const bw = Math.max(2, Math.min(24, slot - 2));
  const bar = (x, v) => {
    if (!(v > 0)) return '';
    const yt = y(v), h = H - B - yt, r = Math.min(4, h, bw / 2);
    return `<path class="st-col" d="M${x},${H - B}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + bw - r}Q${x + bw},${yt} ${x + bw},${yt + r}V${H - B}Z"/>`;
  };
  const ticks = [0, top / 2, top].filter((v, i, a) => Number.isInteger(v) && a.indexOf(v) === i);
  const labels = [0, Math.floor((days.length - 1) / 2), days.length - 1].filter((v, i, a) => a.indexOf(v) === i);
  el.innerHTML = `
    <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${unit[1][0].toUpperCase()}${unit[1].slice(1)} per day, ${esc(fmtDay(days[0].day))} to ${esc(fmtDay(days.at(-1).day))}">
      ${ticks.map((v) => `<line class="st-grid-line" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="st-axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${n(v)}</text>`).join('')}
      ${days.map((x, i) => bar(L + i * slot + (slot - bw) / 2, x.visits)).join('')}
      ${labels.map((i) => `<text class="st-axis" x="${L + i * slot + slot / 2}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle'}">${esc(fmtDay(days[i].day))}</text>`).join('')}
      ${days.map((x, i) => `<rect class="st-hit" data-i="${i}" tabindex="0" x="${L + i * slot}" y="${T}" width="${slot}" height="${H - T - B}"/>`).join('')}
    </svg>
    <div class="st-tip" hidden><strong></strong><span></span></div>`;
  const tip = el.querySelector('.st-tip');
  const show = (rect) => {
    const x = days[Number(rect.dataset.i)];
    tip.querySelector('strong').textContent = `${n(x.visits)} ${x.visits === 1 ? unit[0] : unit[1]}`;
    tip.querySelector('span').textContent = withViews ? `${fmtDay(x.day, true)} · ${n(x.views)} page view${x.views === 1 ? '' : 's'}` : fmtDay(x.day, true);
    tip.hidden = false;
    // Above the bar when there's room; otherwise beside it, so it never covers the bar.
    const cx = Number(rect.getAttribute('x')) + slot / 2, yt = y(x.visits), th = tip.offsetHeight + 6;
    if (yt - th >= 0) {
      tip.style.transform = 'translateX(-50%)';
      tip.style.left = `${Math.min(Math.max(cx, 60), W - 60)}px`;
      tip.style.top = `${yt - th}px`;
    } else {
      const right = cx < W / 2;
      tip.style.transform = right ? 'none' : 'translateX(-100%)';
      tip.style.left = `${right ? cx + bw / 2 + 6 : cx - bw / 2 - 6}px`;
      tip.style.top = `${yt}px`;
    }
    el.querySelectorAll('.st-hit.on').forEach((r) => r.classList.remove('on'));
    rect.classList.add('on');
  };
  const hide = () => { tip.hidden = true; el.querySelectorAll('.st-hit.on').forEach((r) => r.classList.remove('on')); };
  el.querySelectorAll('.st-hit').forEach((r) => {
    r.addEventListener('pointerenter', () => show(r));
    r.addEventListener('focus', () => show(r));
    r.addEventListener('blur', hide);
  });
  el.querySelector('svg').addEventListener('pointerleave', hide);
}

function setupCard() {
  return `<section class="card">
    <h2>Stats aren't switched on yet</h2>
    <p>The visit counter is ${GOATCOUNTER ? 'already counting' : 'not set up'}. To show the numbers here, the site needs a read-only key from GoatCounter (a one-time step for the site owner):</p>
    <ol>
      <li>In GoatCounter${GOATCOUNTER ? ` (<code>${esc(GOATCOUNTER)}.goatcounter.com</code>)` : ''}, click your account name at the top, then <strong>API</strong> → <strong>New API key</strong>. Tick only <strong>Read statistics</strong>, save, and copy the key.</li>
      <li>On GitHub, open this site's repository → <strong>Settings</strong> → <strong>Secrets and variables</strong> → <strong>Actions</strong> → <strong>New repository secret</strong>. Name it <code>GOATCOUNTER_TOKEN</code> and paste the key.</li>
      <li>The numbers appear after the site's next update (or run <strong>Deploy site</strong> in the Actions tab).</li>
    </ol>
    <p class="small muted">On your own computer (<code>npm start</code>) this page stays empty: the numbers are only built for the published site.</p>
  </section>`;
}
