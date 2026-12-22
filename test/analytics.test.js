import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GOATCOUNTER, pagePath, visitorTotal, countPage } from '../public/js/analytics.js';

test('visit counter: each page is counted by its route, stock pages grouped', () => {
  const at = (hash) => pagePath({ pathname: '/investing/', hash });
  assert.equal(at(''), '/investing/#/');
  assert.equal(at('#/'), '/investing/#/');
  assert.equal(at('#/autopilot'), '/investing/#/autopilot');
  assert.equal(at('#/desk?compact=1'), '/investing/#/desk', 'settings in the address are left out');
  assert.equal(at('#/stock/AAPL'), '/investing/#/stock');
  assert.equal(at('#/academy/what-is-a-stock'), '/investing/#/academy/what-is-a-stock');
});

test('visit counter: the footer total only shows a real count', async () => {
  const reply = (status, body) => async (url) => {
    assert.equal(url, 'https://mysite.goatcounter.com/counter/TOTAL.json');
    return { ok: status === 200, status, json: async () => body };
  };
  assert.equal(await visitorTotal({ code: 'mysite', fetchFn: reply(200, { count: '1,234', count_unique: '1,234' }) }), '1,234');
  assert.equal(await visitorTotal({ code: 'mysite', fetchFn: reply(200, { count: '0' }) }), null, 'no visits yet: hidden');
  assert.equal(await visitorTotal({ code: 'mysite', fetchFn: reply(404, {}) }), null, 'counter not turned on yet');
  assert.equal(await visitorTotal({ code: 'mysite', fetchFn: reply(200, { count: '<b>9</b>' }) }), null, 'never shows anything but a number');
  assert.equal(await visitorTotal({ code: 'mysite', fetchFn: async () => { throw new Error('blocked'); } }), null, 'ad blocker');
  assert.equal(await visitorTotal({ code: '', fetchFn: () => assert.fail('no request without a code') }), null);
});

test('visit counter: off until the site has a GoatCounter code', async () => {
  if (GOATCOUNTER) return; // set: counted for real in the browser
  await countPage(); // must not touch the page or the network
});

import { fetchVisits, visitTotals, zoneOf } from '../public/js/lib/visits.js';

// A pretend GoatCounter API that answers like the real one (see its api.json).
function fakeGoatCounter(overrides = {}) {
  const asked = [];
  const replies = {
    me: { user: { settings: { timezone: 'US.America/New_York' } }, token: { name: 'stats' } },
    'stats/total': { total: 57, total_events: 2, total_utc: 57, stats: [
      { day: '2026-12-20', daily: 0, hourly: [] }, { day: '2026-12-22', daily: 20, hourly: [] },
      { day: '2026-12-24', daily: 37, hourly: [] }, { day: '2026-12-26', daily: 0, hourly: [] },
    ] },
    'stats/hits': { more: false, total: 57, hits: [
      { path: '/investing/#/autopilot', title: 'AutoPilot', count: 21, event: false },
      { path: '/investing/#/', title: 'Home', count: 30, event: false },
      { path: 'signup-click', title: 'signup', count: 2, event: true },
      { path: '/investing/#/desk', title: '', count: 4, event: false },
    ] },
    'stats/toprefs': { stats: [{ name: '', count: 40 }, { name: 'reddit.com', count: 12 }, { name: 'google.com', count: 0 }] },
    'stats/sizes': { stats: [{ name: 'Phones', count: 33 }, { name: 'Computer monitors', count: 24 }] },
    'stats/systems': { stats: [{ name: 'iOS', count: 30 }] },
    'stats/locations': { stats: [{ name: 'United States', count: 50 }, { name: '', count: 7 }] },
    ...overrides,
  };
  const fetchFn = async (url, opts) => {
    asked.push({ url, auth: opts?.headers?.Authorization });
    const key = url.split('/api/v0/')[1].split('?')[0];
    const body = replies[key];
    if (typeof body === 'number') return { ok: false, status: body, json: async () => ({ error: 'nope' }) };
    return { ok: true, status: 200, json: async () => body };
  };
  return { asked, fetchFn };
}

test('site stats: built from GoatCounter\'s API with a read-only key', async () => {
  const gc = fakeGoatCounter();
  const now = Date.parse('2026-12-25T15:20:00Z');
  const v = await fetchVisits({ code: 'stockwise-app', token: 'KEY', now, fetchFn: gc.fetchFn, sleep: async () => {} });
  assert.ok(gc.asked.every((a) => a.auth === 'Bearer KEY' && a.url.startsWith('https://stockwise-app.goatcounter.com/api/v0/')));
  assert.match(gc.asked[1].url, /stats\/total\?start=2026-12-20T00:00:00Z&end=2026-12-26T23:00:00Z/, 'a day extra on each side for the time-zone shift');
  assert.equal(v.timeZone, 'America/New_York');
  assert.equal(v.total, 57, 'all time = the days added up (matches the chart)');
  assert.deepEqual(v.days, [
    { day: '2026-12-21', visits: 0 }, { day: '2026-12-22', visits: 20 }, { day: '2026-12-23', visits: 0 }, { day: '2026-12-24', visits: 37 }, { day: '2026-12-25', visits: 0 },
  ], 'from the day counting started to today, gaps filled, extra days dropped');
  assert.deepEqual(v.pages, [
    { name: 'Home', path: '#/', visits: 30 }, { name: 'AutoPilot', path: '#/autopilot', visits: 21 }, { name: '#/desk', path: '#/desk', visits: 4 },
  ], 'busiest first; untitled pages named by address; events are not pages');
  assert.deepEqual(v.referrers.map((r) => r.name), ['Direct (typed in, a bookmark or an app)', 'reddit.com'], 'empty name = direct; zero rows dropped');
  assert.deepEqual(v.countries.at(-1), { name: 'Unknown', visits: 7 });
  assert.equal(v.devices[0].name, 'Phones');
  assert.ok(!JSON.stringify(v).includes('KEY'), 'the key never ends up in the published file');

  const t = visitTotals(v);
  assert.deepEqual([t.today, t.week, t.month, t.all], [0, 57, 57, 57]);
  assert.deepEqual(t.best, { day: '2026-12-24', visits: 37 });
});

test('site stats: late evening in New York is still the same day there', async () => {
  // 11:30pm on Dec 21 in New York = 4:30am on Dec 22 in UTC. GoatCounter files that visit under Dec 21.
  const gc = fakeGoatCounter({ 'stats/total': { stats: [{ day: '2026-12-20', daily: 0 }, { day: '2026-12-21', daily: 3 }, { day: '2026-12-22', daily: 0 }] } });
  const v = await fetchVisits({ code: 'x', token: 'KEY', now: Date.parse('2026-12-22T04:30:00Z'), fetchFn: gc.fetchFn, sleep: async () => {} });
  assert.deepEqual(v.days, [{ day: '2026-12-21', visits: 3 }]);
  assert.equal(visitTotals(v).today, 3);
  assert.equal(zoneOf('US.America/New_York'), 'America/New_York');
  assert.equal(zoneOf('.UTC'), 'UTC');
  assert.equal(zoneOf('nonsense'), 'UTC');
});

test('site stats: a bad key gives a clear message without the key in it', async () => {
  for (const [status, hint] of [[401, /wrong or missing API key/], [403, /Read statistics/]]) {
    const gc = fakeGoatCounter({ me: status });
    await assert.rejects(fetchVisits({ code: 'x', token: 'SECRET123', fetchFn: gc.fetchFn, sleep: async () => {} }), (err) => hint.test(err.message) && !err.message.includes('SECRET123'));
  }
});
