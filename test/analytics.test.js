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
