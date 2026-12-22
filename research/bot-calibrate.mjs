// Check 1: on the last 60 days, does the hourly replay give about the same answer as real 5-minute bars?
import { SESSIONS, M5, run, score, LIVE } from './lib.mjs';
const last60 = SESSIONS.filter((d) => M5.SPY[d]);
const f = (s) => `${s.trades} trades, win ${(s.win * 100).toFixed(0)}%, ${s.totalR >= 0 ? '+' : ''}${s.totalR.toFixed(1)}R (avg ${s.avgR.toFixed(2)}R), account ${s.ret >= 0 ? '+' : ''}${(s.ret * 100).toFixed(1)}%, worst drop ${(s.dd * 100).toFixed(1)}%`;
console.log(`Last ${last60.length} sessions ${last60[0]} to ${last60.at(-1)}, $10,000 account, live settings:`);
for (const [label, rules, kind] of [
  ['5-min bars, 30-min range (the live bot)', { ...LIVE, orMinutes: 30, startCash: 10000, budget: 10000 }, 'm5'],
  ['5-min bars, 60-min range', { ...LIVE, startCash: 10000, budget: 10000 }, 'm5'],
  ['hourly bars, 60-min range', { ...LIVE, startCash: 10000, budget: 10000 }, 'hour'],
]) { const r = run(rules, last60, kind); console.log(`  ${label.padEnd(42)} ${f(score(r, last60[0], last60.at(-1)))}`); }
