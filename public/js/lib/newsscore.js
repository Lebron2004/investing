// Reading the news: scores headlines (good / bad for the stock), flags risky events, measures how
// much a stock is in the news ("buzz"), and sums up the market's mood. Pure functions, shared by
// the build (scripts/build-static.js), the live bot (Finnhub headlines) and the tests.
//
// Two layers:
//   1. A finance word list (always on): "beats", "upgrade", "raises guidance" vs "misses",
//      "downgrade", "lawsuit", "offering"…
//   2. A small learning model (naive Bayes) trained on headlines StockWise has saved, labeled by
//      how the stock actually did the next day vs the S&P 500. It only switches on once it has
//      enough data AND beats a coin flip on headlines it never saw.

// Risk events: the guard skips stocks with any of these in the last 2 days.
export const FLAGS = [
  { bit: 1, key: 'legal', label: 'lawsuit / investigation', re: /\b(sec|doj|ftc|fda|justice department|federal|regulators?|antitrust|criminal|attorneys? general)\b.{0,40}\b(investigat\w*|probe[sd]?|charges?|sues|sued|lawsuit|subpoena\w*|fines?d?)\b|\b(investigation|probe)\b.{0,12}\b(into|of)\b|\b(sued|sues|lawsuit|subpoena\w*|indict\w*|fraud charges?|whistleblower)\b/i },
  { bit: 2, key: 'downgrade', label: 'analyst downgrade', re: /\b(downgrade[sd]?|cuts? (?:to )?(?:sell|underperform|neutral|hold)|price target cut|lowers? price target)\b/i },
  { bit: 4, key: 'guidance', label: 'guidance cut / warning', re: /\b(cuts? (?:its |full-year |annual )?(?:guidance|outlook|forecast)|lowers? (?:guidance|outlook|forecast)|profit warning|warns|weak (?:guidance|outlook|forecast))\b/i },
  { bit: 8, key: 'offering', label: 'stock offering (dilution)', re: /\b((?:stock|share|equity) (?:offering|sale)|(?:secondary|public|follow-on|at-the-market) offering|prices? (?:\$?[\d.]+ ?(?:million|billion) )?(?:share |stock )?offering|(?:shareholder|stock|share) dilution|dilution (?:concerns?|risks?|fears?)|convertible (?:notes?|bonds?) offering)\b/i },
  { bit: 16, key: 'distress', label: 'bankruptcy / default', re: /\b(files? for (?:chapter 11|bankruptcy)|bankruptcy (?:filing|protection)|chapter 11|insolven\w*|defaults? on|going[- ]concern|delist\w*)\b/i },
  { bit: 32, key: 'recall', label: 'recall / halt', re: /\b(recalls?|recalled|trading halt\w*|halts? (?:production|shipments|sales)|grounded|outage)\b/i },
  { bit: 64, key: 'exec', label: 'executive exit', re: /\b(ceo|cfo|chief executive|chief financial)\b.{0,40}\b(resign\w*|steps? down|ousted|fired|depart\w*|exit\w*)\b/i },
  { bit: 128, key: 'miss', label: 'earnings miss', re: /\b(miss(?:es|ed)? (?:estimates|expectations|forecasts)|falls? short of|earnings miss|revenue miss)\b/i },
  { bit: 4096, key: 'short', label: 'short-seller report', re: /\b(short[- ]seller|short report)\b/i },
];
export const GOOD = [
  { bit: 256, key: 'upgrade', label: 'analyst upgrade', re: /\b(upgraded|upgrades? .{0,40}\bto (?:buy|outperform|overweight|strong buy|positive)|(?:analyst|rating) upgrade|raises? price target|price target (?:raised|hike[sd]?))\b/i },
  { bit: 512, key: 'beat', label: 'beat / raised guidance', re: /\b(beats? (?:estimates|expectations|forecasts)|tops? (?:estimates|expectations)|raises? (?:its |full-year )?(?:guidance|outlook|forecast)|record (?:revenue|profit|sales))\b/i },
  { bit: 1024, key: 'buyback', label: 'buyback / dividend increase', re: /\b(buyback|repurchase|dividend (?:hike|increase|raise)|raises? (?:its )?dividend)\b/i },
  { bit: 2048, key: 'approval', label: 'approval / big contract', re: /\b(fda (?:approv\w*|clear\w*)|approv(?:al|ed) by|wins? (?:\$?[\d.]+ ?(?:billion|million) )?contract|awarded)\b/i },
];
export const RISK_BITS = FLAGS.reduce((a, f) => a | f.bit, 0);

// Law-firm "shareholder alert" ads appear after almost any price drop. They're advertising, not
// news, so they're ignored completely.
export const isLawFirmAd = (title) => /\b(class action lead plaintiff|lead plaintiff deadline|investor alert|shareholder alert|shareholders? (?:who|that) (?:lost|purchased)|announces (?:an )?investigation|investigation on behalf|reminds investors|law offices?|rosen law|pomerantz|bronstein|levi ?& ?korsinsky|kessler topaz|faruqi|glancy|gross law|schall law|robbins geller|kirby mcinerney|bragar eagel|portnoy law|block & leviton|bernstein liebhard|hagens berman|johnson fistel|frank r\.? cruz|holzer & holzer)\b/i.test(title);

const POS = ['beat', 'beats', 'tops', 'surge', 'surges', 'surged', 'soar', 'soars', 'soared', 'jump', 'jumps', 'jumped', 'rally', 'rallies', 'rallied', 'gain', 'gains', 'climb', 'climbs', 'record', 'upgrade', 'upgraded', 'outperform', 'bullish', 'strong', 'stronger', 'growth', 'profit', 'buyback', 'approval', 'approved', 'wins', 'win', 'partnership', 'expands', 'raises', 'boost', 'boosts', 'rebound', 'rebounds', 'optimism', 'upbeat', 'higher', 'best', 'outperforms', 'upside', 'boom', 'soaring', 'skyrockets', 'rockets', 'rocketed', 'raised', 'upgrades', 'tops', 'accelerates'];
const NEG = ['miss', 'misses', 'missed', 'plunge', 'plunges', 'plunged', 'tumble', 'tumbles', 'tumbled', 'sink', 'sinks', 'sank', 'slump', 'slumps', 'drop', 'drops', 'dropped', 'fall', 'falls', 'fell', 'crash', 'crashes', 'downgrade', 'downgraded', 'cut', 'cuts', 'lawsuit', 'probe', 'investigation', 'fraud', 'recall', 'bankruptcy', 'layoffs', 'delay', 'delays', 'halt', 'halted', 'weak', 'weaker', 'warns', 'warning', 'loss', 'losses', 'bearish', 'selloff', 'sell-off', 'slides', 'slid', 'lower', 'worst', 'concern', 'concerns', 'fears', 'risk', 'risks', 'decline', 'declines', 'declined', 'underperform', 'struggles', 'pressure', 'slips', 'slip', 'slipped', 'dumps', 'dumped', 'overhang', 'tanks', 'tanked', 'skids', 'retreats', 'downbeat', 'disappoints', 'disappointing', 'headwinds', 'slashes', 'slashed', 'plummets', 'plummeted'];
const POSW = new Set(POS), NEGW = new Set(NEG);
const NEGATORS = new Set(['not', 'no', "isn't", "doesn't", "didn't", 'fails', 'failed', 'without']);

export const tokens = (s) => String(s).toLowerCase().replace(/&#x?[0-9a-f]+;|&\w+;/g, ' ').match(/[a-z][a-z'-]+/g) || [];

// One headline → { score (−1…1), risk (bits), good (bits) }.
export function scoreHeadline(title) {
  const words = tokens(title);
  let s = 0, n = 0;
  words.forEach((w, i) => {
    const flip = NEGATORS.has(words[i - 1]) || NEGATORS.has(words[i - 2]) ? -1 : 1;
    if (POSW.has(w)) { s += flip; n++; } else if (NEGW.has(w)) { s -= flip; n++; }
  });
  let risk = 0, good = 0;
  for (const f of FLAGS) if (f.re.test(title)) { risk |= f.bit; s -= 1.5; n++; }
  for (const f of GOOD) if (f.re.test(title)) { good |= f.bit; s += 1.5; n++; }
  let score = n ? Math.max(-1, Math.min(1, s / Math.max(2, n))) : 0;
  if (/\?\s*$/.test(title.split(' - ')[0])) score *= 0.5; // "Should you buy…?" headlines say little
  return { score: Math.round(score * 100) / 100, risk, good };
}

/**
 * Sums up a stock's recent headlines ([{ title, t (ms), source }], newest first).
 * Returns { n, score, risk, good, flags: [labels], top: [headlines] } for the last `hours`.
 */
export function summarizeNews(items, { now = Date.now(), hours = 48, model = null, names = null } = {}) {
  const recent = items.filter((x) => x.t <= now && now - x.t <= hours * 3600e3 && !isLawFirmAd(x.title));
  // Risk flags only count when the headline is about the company: it must be named (case-sensitive,
  // so "UPS" doesn't match "limit-ups"), and not just as the analyst ("Bank of America downgrades X",
  // "…price target cut by Wells Fargo").
  const esc = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Longest names first, so "Morgan Stanley" is judged before "Morgan". Short tickers ("F", "C", "MS")
  // only count in ticker form: "(F)", "NYSE:F", "$F".
  const named = names?.length ? [...names].sort((a, b) => b.length - a.length).map((n) => (n.length <= 2 && /^[A-Z]+$/.test(n)
    ? new RegExp(`(\\(|[:$])${esc(n)}(?![A-Za-z0-9-])`)
    : new RegExp(`(^|[^A-Za-z0-9.$€£-])${esc(n)}(?![A-Za-z0-9-])`))) : null;
  const about = (title) => {
    if (!named) return true;
    for (const re of named) {
      const m = title.match(re);
      if (!m) continue;
      const before = title.slice(0, m.index + m[1].length), after = title.slice(m.index + m[0].length);
      const analyst = /\b(by|from|at)\s*$/i.test(before)
        || /^\s*(?:securities\s+|capital\s+|research\s+|analysts?\s+|strategists?\s+|economists?\s+)?(downgrades?|upgrades?|cuts|lowers|raises|maintains|reiterates|initiates|keeps|trims|warns|says|sees|expects|predicts|rates|names|forecasts)\b/i.test(after);
      return !analyst; // judged on the most specific (longest) name found
    }
    return false;
  };
  let wsum = 0, ssum = 0, risk = 0, good = 0;
  const scored = recent.map((x) => {
    const h = scoreHeadline(x.title);
    const m = model ? predictNews(model, x.title) : null;
    const score = m == null ? h.score : Math.round(((h.score + (m - 0.5) * 2) / 2) * 100) / 100;
    const w = 1 / (1 + (now - x.t) / (12 * 3600e3)); // newer headlines count more
    wsum += w; ssum += w * score;
    const isAbout = about(x.title);
    if (isAbout) { risk |= h.risk; good |= h.good; }
    return { ...x, score, risk: isAbout ? h.risk : 0 };
  });
  const labels = (bits, list) => list.filter((f) => bits & f.bit).map((f) => f.label);
  return {
    n: recent.length,
    score: wsum ? Math.round((ssum / wsum) * 100) / 100 : 0,
    risk, good,
    flags: labels(risk, FLAGS), goodFlags: labels(good, GOOD),
    top: scored.sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || b.t - a.t).slice(0, 5).map(({ title, t, source, link, score, risk: r }) => ({ title, t, source, link, score, risky: !!r })),
  };
}

// --- Market mood ---------------------------------------------------------------------------
const MACRO_RISK = /\b(recession|crash|selloff|sell-off|bear market|rate hikes?|hotter[- ]than[- ]expected|inflation (?:jumps|surges|accelerat\w*)|war|invasion|tariffs?|shutdown|default|bank (?:failure|run)|panic|turmoil|volatility spikes?|plunge|tumble)\b/i;

/**
 * headlines: market headlines; vix: latest VIX close (fear gauge) or null; spyChange: SPY's last
 * daily change. Returns { level: 'calm'|'mixed'|'nervous'|'fearful', score, riskCount, vix, why }.
 */
export function marketMood(headlines, { vix = null, spyChange = null } = {}) {
  const scores = headlines.map((h) => scoreHeadline(h.title).score);
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const riskCount = headlines.filter((h) => MACRO_RISK.test(h.title)).length;
  const riskShare = headlines.length ? riskCount / headlines.length : 0;
  let points = 0;
  const why = [];
  if (vix != null) {
    if (vix >= 30) { points += 3; why.push(`The VIX "fear gauge" is ${vix.toFixed(1)} (very high).`); }
    else if (vix >= 22) { points += 2; why.push(`The VIX "fear gauge" is ${vix.toFixed(1)} (elevated).`); }
    else if (vix < 16) why.push(`The VIX "fear gauge" is ${vix.toFixed(1)} (calm).`);
  }
  if (spyChange != null && spyChange <= -0.02) { points += 2; why.push(`The S&P 500 fell ${(spyChange * -100).toFixed(1)}% last session.`); }
  else if (spyChange != null && spyChange <= -0.01) { points += 1; why.push(`The S&P 500 fell ${(spyChange * -100).toFixed(1)}% last session.`); }
  if (riskShare >= 0.3) { points += 2; why.push(`${riskCount} of ${headlines.length} top market headlines are about big risks (recession, rates, tariffs, selloffs…).`); }
  else if (riskShare >= 0.15) { points += 1; why.push(`${riskCount} of ${headlines.length} top market headlines mention big risks.`); }
  if (avg <= -0.25) { points += 1; why.push('Market headlines lean clearly negative.'); }
  else if (avg >= 0.2) why.push('Market headlines lean positive.');
  const level = points >= 4 ? 'fearful' : points >= 2 ? 'nervous' : points >= 1 ? 'mixed' : 'calm';
  return { level, score: Math.round(avg * 100) / 100, riskCount, vix, why };
}

// --- The learning layer: naive Bayes on saved headlines ------------------------------------
/**
 * samples: [{ title, up: 1|0 }] where up = the stock beat the S&P 500 the next trading day.
 * Trains on the older 75%, tests on the newest 25% (samples must be oldest first).
 * Returns null if there isn't enough data yet.
 */
export function trainNewsModel(samples, { minSamples = 3000, minDays = 40, ignore = new Set() } = {}) {
  const days = [...new Set(samples.map((r) => r.day))].sort();
  if (samples.length < minSamples || days.length < minDays) return null;
  // Split by DAY: every headline from a test day is unseen, so the model can't just memorize
  // "this company had a good day". Company names and tickers are ignored for the same reason.
  const cutDay = days[Math.floor(days.length * 0.75)];
  const words = (t) => new Set(tokens(t).filter((w) => !ignore.has(w)));
  const fit = (rows) => {
    const counts = [new Map(), new Map()], totals = [0, 0], docs = [0, 0];
    for (const r of rows) {
      docs[r.up]++;
      for (const w of words(r.title)) { counts[r.up].set(w, (counts[r.up].get(w) || 0) + 1); totals[r.up]++; }
    }
    const vocab = new Set([...counts[0].keys(), ...counts[1].keys()]);
    const logp = {};
    for (const w of vocab) {
      const a = counts[1].get(w) || 0, b = counts[0].get(w) || 0;
      if (a + b < 5) continue; // ignore rare words
      logp[w] = Math.log((a + 1) / (totals[1] + vocab.size)) - Math.log((b + 1) / (totals[0] + vocab.size));
    }
    return { logp, prior: Math.log((docs[1] + 1) / (docs[0] + 1)) };
  };
  const train = samples.filter((r) => r.day < cutDay), test = samples.filter((r) => r.day >= cutDay);
  const model = fit(train);
  const p = test.map((r) => predictNews(model, r.title));
  const auc = aucOf(p, test.map((r) => r.up));
  return { ...model, auc, trained: train.length, tested: test.length, days: days.length, active: auc >= 0.55 };
}

export function predictNews(model, title) {
  let s = model.prior;
  for (const w of new Set(tokens(title))) s += model.logp[w] || 0;
  return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, s))));
}

function aucOf(scores, labels) {
  const idx = scores.map((s, i) => i).sort((a, b) => scores[a] - scores[b]);
  let rank = 0, sumPos = 0, pos = 0;
  for (const i of idx) { rank++; if (labels[i]) { sumPos += rank; pos++; } }
  const neg = labels.length - pos;
  return pos && neg ? (sumPos - (pos * (pos + 1)) / 2) / (pos * neg) : 0.5;
}
