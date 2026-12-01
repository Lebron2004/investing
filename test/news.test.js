import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreHeadline, summarizeNews, marketMood, trainNewsModel, predictNews, RISK_BITS } from '../public/js/lib/newsscore.js';
import { parseRss, dedupe } from '../lib/news.js';
import { normalizeRules, pickWatchlist, newBotAccount, newDay, step } from '../public/js/lib/autopilot.js';

test('headline scoring and risk flags', () => {
  assert.ok(scoreHeadline('Apple beats estimates, raises guidance as iPhone sales surge').score > 0.5);
  assert.ok(scoreHeadline('Nvidia stock slips after analyst downgrade').score < 0);
  const l = scoreHeadline('SoFi faces class action lawsuit over lending practices');
  assert.ok(l.risk & 1, 'legal flag');
  assert.ok(scoreHeadline('Acme prices $500 million stock offering').risk & 8, 'dilution flag');
  assert.ok(scoreHeadline('Tesla CEO steps down amid board pressure').risk & 64);
  assert.ok(scoreHeadline('Pfizer wins FDA approval for new drug').good & 2048);
  assert.ok(scoreHeadline('Earnings were not weak this quarter').score > 0, 'negation flips');
  assert.equal(scoreHeadline('Should you buy Apple stock now?').score, 0);
});

test('law-firm ads are ignored, and flags need the company to be named', () => {
  const now = Date.parse('2026-12-01T14:00:00Z');
  const s = summarizeNews([
    { title: 'Rosen Law Firm reminds investors of Acme class action lead plaintiff deadline', t: now - 3600e3 },
    { title: 'Regulators probe Widgetco over safety claims', t: now - 3600e3 },
    { title: 'FTC sues Widgetco over pricing', t: now - 3600e3 },
  ], { now, names: ['ACME', 'Acme'] });
  assert.equal(s.n, 2, 'the ad is dropped');
  assert.equal(s.risk, 0, 'the lawsuit is about another company');
  assert.ok(!scoreHeadline('AI agents investigate cyber threats').risk, '"investigate" alone is not a legal risk');
});

test('news summary weighs recent headlines and keeps the flags', () => {
  const now = Date.parse('2026-12-01T14:00:00Z');
  const s = summarizeNews([
    { title: 'Acme hit with SEC probe', t: now - 3 * 3600e3, source: 'Reuters' },
    { title: 'Acme shares jump on record revenue', t: now - 30 * 3600e3, source: 'CNBC' },
    { title: 'Old news: Acme upgrade', t: now - 80 * 3600e3, source: 'X' },
  ], { now });
  assert.equal(s.n, 2, 'only the last 48 hours');
  assert.ok(s.risk & 1);
  assert.deepEqual(s.flags, ['lawsuit / investigation']);
  assert.ok(s.top[0].risky);
});

test('market mood from the fear gauge, the S&P and headlines', () => {
  assert.equal(marketMood([{ title: 'Stocks edge higher' }], { vix: 14, spyChange: 0.004 }).level, 'calm');
  assert.equal(marketMood([{ title: 'Recession fears spark selloff' }, { title: 'Stocks plunge as tariffs bite' }], { vix: 33, spyChange: -0.03 }).level, 'fearful');
  assert.equal(marketMood([{ title: 'Markets mixed' }], { vix: 24 }).level, 'nervous');
});

test('the news model only switches on when it beats a coin flip on unseen headlines', () => {
  assert.equal(trainNewsModel([{ title: 'x', up: 1 }]), null, 'not enough data');
  const rows = [];
  const day = (i) => `2026-${String(1 + Math.floor(i / 400)).padStart(2, '0')}-${String(1 + (i % 20)).padStart(2, '0')}`;
  for (let i = 0; i < 4000; i++) rows.push(i % 2 ? { title: `Company ${i} soars on blowout quarter`, up: 1, day: day(i) } : { title: `Company ${i} sinks on weak demand`, up: 0, day: day(i) });
  rows.sort((a, b) => a.day.localeCompare(b.day));
  assert.equal(trainNewsModel(rows.filter((r) => r.day < '2026-02'), { minSamples: 100 }), null, 'needs 40+ trading days');
  const m = trainNewsModel(rows);
  assert.ok(m.active && m.auc > 0.9);
  assert.ok(m.days >= 40);
  // Company names are ignored, so a model can't just memorize who had a good week.
  const leak = [];
  for (let d = 0; d < 60; d++) for (let k = 0; k < 60; k++) leak.push({ title: d % 2 ? `Zorbco update ${k}` : `Quixly update ${k}`, up: d % 2, day: `2026-${String(1 + Math.floor(d / 28)).padStart(2, '0')}-${String(1 + (d % 28)).padStart(2, '0')}` });
  leak.sort((a, b) => a.day.localeCompare(b.day));
  const blind = trainNewsModel(leak, { ignore: new Set(['zorbco', 'quixly']) });
  assert.ok(!blind.active, `ignored names leave nothing to learn (auc ${blind.auc})`);
  assert.ok(predictNews(m, 'Widget maker soars on blowout quarter') > 0.5);
});

test('RSS parsing: Google News source split, English only, duplicates removed', () => {
  const xml = `<rss><channel>
    <item><title>Nvidia rallies on new chip - Reuters</title><link>https://x/1</link><pubDate>Mon, 30 Nov 2026 19:57:13 GMT</pubDate><source url="https://reuters.com">Reuters</source></item>
    <item><title>Nvidia rallies on new chip - Barron's</title><link>https://x/2</link><pubDate>Mon, 30 Nov 2026 19:58:13 GMT</pubDate><source url="https://barrons.com">Barron's</source></item>
    <item><title>엔비디아 주가 급등</title><link>https://x/3</link><pubDate>Mon, 30 Nov 2026 20:00:00 GMT</pubDate><source url="https://k">조선일보</source></item>
    <item><title><![CDATA[Apple &amp; Google team up]]></title><link>https://x/4</link><pubDate>Mon, 30 Nov 2026 18:00:00 +0000</pubDate></item>
  </channel></rss>`;
  const items = parseRss(xml, { defaultSource: 'Yahoo Finance' });
  assert.equal(items[0].title, 'Nvidia rallies on new chip');
  assert.equal(items[0].source, 'Reuters');
  assert.equal(items[3].title, 'Apple & Google team up');
  assert.equal(items[3].source, 'Yahoo Finance');
  const d = dedupe(items);
  assert.equal(d.length, 2, 'duplicate and non-English removed');
});

test('loss guards: news, earnings and market mood', () => {
  const rec = (symbol, extra) => ({ symbol, sector: 'Technology', prevClose: 20, atr: 0.8, pBig: 0.5, dollarVol: 1e9, ...extra });
  const r = normalizeRules({ startCash: 100, budget: 100, marketFilter: false });
  assert.ok(r.newsGuard && r.earningsGuard && r.moodGuard, 'on by default');
  const acct = newBotAccount(r);
  const { watch, newsSkips } = pickWatchlist([
    rec('OK', { news: { s: 0.2, r: 0, n: 4 } }),
    rec('SUED', { news: { s: 0.1, r: 1, n: 3, f: ['lawsuit / investigation'] } }),
    rec('GLOOM', { news: { s: -0.5, r: 0, n: 6 } }),
    rec('EARN', { earningsIn: 1 }),
    rec('NONEWS'),
  ], r, acct);
  assert.deepEqual(watch.map((x) => x.symbol), ['OK', 'NONEWS']);
  assert.deepEqual(newsSkips.map((x) => x.symbol), ['SUED', 'GLOOM', 'EARN']);
  assert.equal(pickWatchlist([rec('SUED', { news: { s: 0, r: RISK_BITS } })], { ...r, newsGuard: false }, acct).watch.length, 1);

  // Fearful market: no buys. Nervous: half the risk.
  const run = (mood) => {
    const a = newBotAccount(r);
    const s = newDay('2026-12-01', [rec('ABC')], r, a, { mood: { level: mood, why: [] } });
    for (let m = 570; m < 600; m += 5) step(s, 'ABC', { m, o: 20, h: 20.2, l: 19.8, c: 20 }, a);
    step(s, 'ABC', { m: 600, o: 20.1, h: 20.3, l: 20.05, c: 20.25 }, a);
    return s;
  };
  assert.equal(run('fearful').positions.length, 0);
  const calm = run('calm').positions[0], nervous = run('nervous').positions[0];
  assert.ok(nervous.shares < calm.shares, `${nervous.shares} < ${calm.shares}`);
});
