// Site stats for the Stats page (#/stats). fetchVisits runs when the site is built (GitHub Actions)
// and asks GoatCounter's API; visitTotals runs in the browser.
// GoatCounter only does the counting; the page is StockWise's own. Needs a read-only GoatCounter API
// key in the GOATCOUNTER_TOKEN secret (GitHub Actions); the key never leaves the build.

export const TRACK_START = '2026-12-22'; // the day the visit counter went live
const LIST = 10;                          // rows per breakdown

const hourIso = (t) => new Date(Math.floor(t / 3600e3) * 3600e3).toISOString().replace(/\.\d{3}Z$/, 'Z');
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

// GoatCounter allows 4 requests a second: ask one at a time with a short pause.
async function api(base, token, path, fetchFn, sleep) {
  const r = await fetchFn(`${base}/api/v0/${path}`, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
  await sleep(300);
  if (!r.ok) {
    let why = '';
    try { const j = await r.json(); why = j.error || Object.values(j.errors || {}).flat().join(', '); } catch { /* not JSON */ }
    throw new Error(`GoatCounter ${r.status} on ${path.split('?')[0]}${r.status === 401 ? ' (wrong or missing API key)' : r.status === 403 ? ' (the key needs the "Read statistics" permission)' : ''}${why ? `: ${why}` : ''}`);
  }
  return r.json();
}

// "/investing/#/autopilot" → "#/autopilot" (the page's address within the site).
const route = (path) => (path.includes('#') ? `#${path.split('#')[1]}` : path);
const rows = (list, name = (x) => x.name) => (list || [])
  .filter((x) => x && x.count > 0)
  .map((x) => ({ name: String(name(x) || '').slice(0, 80), visits: x.count }))
  .sort((a, b) => b.visits - a.visits)
  .slice(0, LIST);

export async function fetchVisits({ code, token, now = Date.now(), fetchFn = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const base = `https://${code}.goatcounter.com`;
  const start = Math.max(Date.parse(`${TRACK_START}T00:00:00Z`), now - 365 * 864e5);
  const range = `start=${hourIso(start)}&end=${hourIso(now + 3600e3)}`;
  const get = (path) => api(base, token, path, fetchFn, sleep);

  const total = await get(`stats/total?${range}`);
  const hits = await get(`stats/hits?limit=25&${range}`);
  const breakdown = {};
  for (const page of ['toprefs', 'sizes', 'systems', 'locations']) breakdown[page] = (await get(`stats/${page}?limit=${LIST}&${range}`)).stats;

  // Visits per day, with days that had none filled in, from the start up to today.
  const byDay = new Map((total.stats || []).map((s) => [s.day, s.daily || 0]));
  const days = [];
  for (let t = Date.parse(`${dayOf(start)}T00:00:00Z`); dayOf(t) <= dayOf(now); t += 864e5) days.push({ day: dayOf(t), visits: byDay.get(dayOf(t)) || 0 });

  return {
    updated: new Date(now).toISOString(),
    start: dayOf(start),
    total: days.reduce((t, x) => t + x.visits, 0),
    days,
    pages: (hits.hits || []).filter((h) => !h.event && h.count > 0).sort((a, b) => b.count - a.count).slice(0, LIST)
      .map((h) => ({ name: String(h.title || route(h.path)).slice(0, 80), path: route(h.path), visits: h.count })),
    referrers: rows(breakdown.toprefs, (x) => x.name || 'Direct (typed in, a bookmark or an app)'),
    devices: rows(breakdown.sizes),
    systems: rows(breakdown.systems),
    countries: rows(breakdown.locations, (x) => x.name || 'Unknown'),
  };
}

// The numbers the page's top tiles show, from the daily list.
export function visitTotals(d, today = d?.days?.at(-1)?.day) {
  const days = d?.days || [];
  const upTo = days.filter((x) => x.day <= today);
  const last = (n) => upTo.slice(-n).reduce((t, x) => t + x.visits, 0);
  const best = upTo.reduce((b, x) => (x.visits > (b?.visits ?? 0) ? x : b), null);
  return { today: last(1), week: last(7), month: last(30), all: d?.total ?? last(upTo.length), best };
}
