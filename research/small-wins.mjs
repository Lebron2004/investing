// "Small wins": take profit sooner (target 0.5x-2x the risk) with the bot's current settings
// (no daily limit, up to 3 at once), on the unseen replay used by research/bot-retest.mjs.
import { SESSIONS, M5, run, score, spyHold, LIVE } from './lib.mjs';
const seenFrom = Object.keys(M5.SPY).sort()[0];
const unseen = SESSIONS.filter((d) => d < seenFrom);
const half = Math.floor(unseen.length / 2), A = unseen.slice(0, half), B = unseen.slice(half);
const pct = (z) => `${z >= 0 ? '+' : ''}${(z * 100).toFixed(1)}%`;
console.log(`${unseen[0]} to ${unseen.at(-1)}; S&P 500 ${pct(spyHold(unseen[0], unseen.at(-1)).ret)}`);
for (const targetR of [0.5, 0.75, 1, 1.5, 2]) {
  for (const breakevenR of targetR <= 1 ? [0] : [0, 1]) {
    const rules = { ...LIVE, startCash: 200, budget: 200, targetR, breakevenR };
    const res = run(rules, unseen), s = score(res, unseen[0], unseen.at(-1));
    const t = res.account.trades, wins = t.filter((x) => x.pl > 0), losses = t.filter((x) => x.pl <= 0);
    const avgW = wins.reduce((a, x) => a + x.pl, 0) / (wins.length || 1), avgL = losses.reduce((a, x) => a + x.pl, 0) / (losses.length || 1);
    const a = score(run(rules, A), A[0], A.at(-1)), b = score(run(rules, B), B[0], B.at(-1));
    console.log(`target ${targetR}x${breakevenR ? ', break-even at 1x' : ''}`.padEnd(28) + `$200 -> $${s.end.toFixed(0)} (${pct(s.ret)}), worst ${(s.dd * 100).toFixed(0)}% | ${t.length} trades, ${(s.win * 100).toFixed(0)}% won, avg win $${avgW.toFixed(2)}, avg loss $${avgL.toFixed(2)} | halves ${pct(a.ret)} / ${pct(b.ret)}`);
  }
}
