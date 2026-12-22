// Site stats for the Stats page (#/stats). fetchVisits runs when the site is built (GitHub Actions)
// and asks GoatCounter's API; visitTotals runs in the browser.
// GoatCounter only does the counting; the page is StockWise's own. Needs a read-only GoatCounter API
// key in the GOATCOUNTER_TOKEN secret (GitHub Actions); the key never leaves the build.

export const TRACK_START = '2026-12-21'; // the day the visit counter went live (site owner's time zone)
const LIST = 10;                          // rows per breakdown

const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// GoatCounter sends the owner's time zone as "US.America/New_York" (country code, then the zone).
export function zoneOf(setting) {
  const zone = String(setting || '').split('.').slice(1).join('.') || String(setting || '');
  try { new Intl.DateTimeFormat('en-CA', { timeZone: zone }); return zone; } catch { return 'UTC'; }
}
const dayIn = (t, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);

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
  const get = (path) => api(base, token, path, fetchFn, sleep);

  // GoatCounter groups visits into days in the owner's time zone (set in GoatCounter). It shifts
  // UTC hours into that zone and trims a day at the edge, so ask for a day extra on each side and
  // keep only the days from the start up to the owner's today.
  const me = await get('me');
  const timeZone = zoneOf(me?.user?.settings?.timezone);
  const today = dayIn(now, timeZone);
  const first = [TRACK_START, addDays(today, -364)].sort().at(-1);
  const range = `start=${addDays(first, -1)}T00:00:00Z&end=${addDays(today, 1)}T23:00:00Z`;

  const total = await get(`stats/total?${range}`);
  const hits = await get(`stats/hits?limit=25&${range}`);
  const breakdown = {};
  for (const page of ['toprefs', 'sizes', 'systems', 'locations']) breakdown[page] = (await get(`stats/${page}?limit=${LIST}&${range}`)).stats;

  // Visits per day, with days that had none filled in, from the start up to today.
  const byDay = new Map((total.stats || []).map((s) => [s.day, s.daily || 0]));
  const days = [];
  for (let day = first; day <= today; day = addDays(day, 1)) days.push({ day, visits: byDay.get(day) || 0 });

  return {
    updated: new Date(now).toISOString(),
    timeZone,
    counted: total.total ?? null, // GoatCounter's own count for the whole range (a cross-check)
    start: first,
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

// The tracker's /stats reply (StockWise's own counter) in the same shape as above, plus what only
// the tracker knows: people on the site now, page views next to people, and browsers.
// "visits" here = people per day (a person counts once a day).
export function fromTracker(t) {
  const list = (rows) => (rows || []).filter((r) => r.people > 0).map((r) => ({ name: String(r.name), visits: r.people }));
  return {
    source: 'tracker',
    updated: t.updated,
    timeZone: t.timeZone,
    start: t.start,
    since: t.total?.since || t.start,
    total: t.total?.people || 0,
    totalViews: t.total?.views || 0,
    online: t.online || 0,
    days: (t.days || []).map((x) => ({ day: x.day, visits: x.people || 0, views: x.views || 0 })),
    pages: (t.pages || []).map((p) => ({ name: String(p.title || route(p.path)).slice(0, 80), path: route(p.path), visits: p.people, views: p.views })),
    referrers: list(t.referrers),
    devices: list(t.devices),
    browsers: list(t.browsers),
    systems: list(t.systems),
    countries: list(t.countries), // two-letter codes; the page shows the names
  };
}
