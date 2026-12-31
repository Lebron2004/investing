# Strategy research

Every trading rule here is judged the way the [Revelio AI trading contest](https://github.com/Revelio-Trading/ai-trading-contest)
judged its entries: **design it on one stretch of time, then judge it only on time it has never seen**,
with trading costs, and score it by yearly return divided by the worst drop. A rule only gets near
real money after it makes money on the unseen years, and then only after a paper test.

## How to run

```bash
NODE_USE_ENV_PROXY=1 node research/fetch-data.mjs   # downloads prices into research/.data (not committed)
node research/fund-rules.mjs                        # any script below
```

| Script | What it tests | Data |
|---|---|---|
| `bot-calibrate.mjs` | Hourly replay vs real 5-minute bars on the last 60 days (is hourly a fair stand-in?) | 5-min, hourly |
| `bot-retest.mjs` | The live bot's own code and settings on 2.7 unseen years, the contest method, weekly auto-learn | hourly, 2024–2026 |
| `bot-checks.mjs` | Data checks, how good the AI picks are, how trades ended, random picks vs AI picks | hourly |
| `fund-rules.mjs` | 13 one-fund rules on SPY and QQQ (trend, overnight, day trade, turn of month, weak close, RSI-2, gaps), 3x funds | daily, 1993–2026 |
| `stock-rules.mjs` | 9 pick-the-best rules on 133 stocks and 14 index/sector funds | daily, 2010–2026 |
| `intraday-rules.mjs` | 16 rules that trade within the day (morning strength into the close, first-hour winners/losers) | hourly, 2024–2026 |
| `weak-close.mjs` | Stress test of the weak-close rule: neighbouring settings, costs, year by year, cheap and 3x funds | daily |
| `trend-dip.mjs` | Stress test of the trend-and-dip rule (now a paper test, see `public/js/lib/trenddip.js`) | daily |
| `small-wins.mjs` | The live bot with smaller profit targets (0.5×–2× the risk), Dec 29 | hourly, 2024–2026 |
| `vix-band.mjs` | Round 2: VIX filters and buffer bands on trend-and-dip, each setting picked on 1994/1999–2012 only | daily, VIX |

Shared pieces for the bot replay are in `lib.mjs`: the AI's picks are retrained month by month on
the 2 years that ended 40 sessions earlier (no peeking), and each hourly bar is walked in order
(open → low → high → close on an up hour, open → high → low → close on a down hour).

## Results so far (round 1, Dec 22 2026)

About 90 rule versions. **Every day-trading rule lost money after costs on the unseen years.**

| What | Unseen years | Result |
|---|---|---|
| The live bot (opening-range breakout on the AI's picks, 60-min range) | Jan 2024 – Sep 2026 | −58% on $10,000, −35% on $200 (S&P 500: +58%). Luck score −2.6. None of 24 setting combos made money in the judged half. Weekly auto-learn: −44%. |
| The live bot's 30-minute range (5-min bars exist only for 60 days) | Sep – Dec 2026 (its tuning days) | −0.3% |
| Day trading SPY / QQQ (open → close) | 2013–2026 | −5% to −6% a year |
| Day trading the 133 stocks (yesterday's winners/losers, gaps) | 2018–2026 | −6% to −35% a year |
| Intraday rules (morning strength into the close, first-hour movers) | 2025–2026 | all lost after costs; nothing positive in both halves even before costs |
| RSI-2 dip buying on stocks | 2018–2026 | faded: +18.5%/yr (2010–2017) → +5.5%/yr |
| **Trend and dip on QQQ**: hold above the 200-day average, below it hold one day after a weak close | 2013–2026 | **+19.6%/yr, worst −29%** (holding: +19.3%, −35%). 1999–2012: +7.5%/yr vs +2.2%. Lags in choppy years (2026: −0.9% vs +10.9%). |
| **Weak close only on QQQ**: buy at the close when the day closed in its bottom 20%, sell the next close | 2013–2026 | +9.3%/yr, worst −16%, invested 17% of the time; made money in 23 of 28 years; costs matter (+3.2%/yr at 0.10% a trade) |
| 3x funds (TQQQ, UPRO) | 2013–2026 | highest returns, but −80% to −100% in 2000–2012: not used |

Why day trading loses here: the AI's picks do find stocks that move a lot (big-move days 35% vs 19%),
but big moves go both ways, and 0.05% per buy or sell eats the rest. Random picks lost less than the AI's.

Limits: the 150 stocks are today's list (survivorship flatters older stock results); the bot's news,
earnings and market-mood guards have no history, so they're not in the replay; hourly bars can't show
a 30-minute opening range.

## Round 2 (Dec 26 2026): can trend-and-dip avoid its whipsaws?

Trend-and-dip loses ground when the market keeps crossing its 200-day line (2026: about flat while
holding made +10% to +11%). Six fixes, 19 settings, each **picked on the design years only**
(QQQ 1999–2012, SPY 1994–2012) by yearly return / worst drop, then judged on 2013–2026.
**None reliably beat the plain rule, so the paper test and the bot's practice stay as they are.**

| Fix (picked setting) | QQQ judged 2013–2026 | SPY judged 2013–2026 |
|---|---|---|
| Plain trend and dip | +19.6%/yr, worst −29% | +13.5%/yr, worst −18% |
| Step aside while VIX ≥ 25 | +18.8%, −29% (worse in 5 of 14 years) | +11.9%, −19% (worse in 6) |
| Step aside when VIX jumps 20–30% over its 10-day average | +20.4%, −29% (×1.3) | +12.2%, −17% (×1.2); only ×1.3 helped, on both: too fragile |
| Weak closes only when VIX is high | design picked VIX ≥ 15 = no change | same |
| Buffer band around the average | +19.8%, −27% (±0.5%) | +12.9%, −21% (±3%) |
| 2–5 closes in a row before switching | +18.9%, −25% (2 closes, worse in 7 years) | +12.0%, −20% (5 closes) |

One to watch: buying weak closes **only when VIX ≥ 25–30** cut the worst drop on the judged years
(QQQ −29% → −22%) and did best in 2026 (+5.8% vs −0.9%), but it did worse on the design years
(QQQ +5.2%/yr vs +7.5%), so by the contest rules it isn't adopted. Re-check it once a year.

## Trade limits (Dec 28 2026)

The user asked for no daily trade limit. Same replay as `bot-retest.mjs` (Jan 2024 – Sep 2026, the AI's
picks retrained monthly, $200 unless noted):

| Setting | Result |
|---|---|
| 2 a day, 1 at a time (the old setting) | −36.3% |
| 4 a day or no limit, 1 at a time | −40.5% (only 14 more trades: it finds about one setup a day, so the limit rarely binds) |
| No limit, 2 at a time | −38.3% |
| No limit, 3 at a time | −36.2% ($1,000: −43.4% vs −48.4% one at a time); one at a time was better for $200 in the later half |
| **Now live: no limit, up to 3 at a time, open trades' risk counted against the 4% daily stop** | **−34.9%, worst −43%** ($1,000: −43.5%). S&P 500: +55.5% |

The bot gets +3% or more on about 1% of days (5 of 400 at the old setting). Every version loses
money, so this changes how it trades, not whether these day-trading rules work.

## Small wins (Dec 29 2026)

The user asked about taking small wins instead of big ones. Same replay, the bot's current settings
(no daily limit, up to 3 at once), $200, profit target as a multiple of the risk (`small-wins.mjs`):

| Target | Result | Won | Avg win / avg loss | First half / second half |
|---|---|---|---|---|
| 0.5× | −15.7%, worst −32% | 50% | $1.05 / −$1.15 | −4.3% / −14.6% |
| 0.75× | −36.3%, worst −50% | 44% | $1.42 / −$1.31 | +8.5% / −36.3% |
| 1× | −32.7%, worst −42% | 37% | $1.70 / −$1.17 | −1.7% / −31.6% |
| 1.5× | −34.1%, worst −37% | 30% | $2.21 / −$1.12 | −5.6% / −33.1% |
| 2× with break-even at 1× (live) | −34.9%, worst −43% | 22% | $2.94 / −$0.98 | −2.7% / −33.8% |

Smaller targets win more often but each win is smaller than each loss, and the 0.1% cost of a round
trip takes about a fifth of a $1 win. 0.5× lost the least, but its neighbours (0.75×, 1×) did no
better than 2×, and picking on the first half would have chosen 0.75× (the worst in the second
half), so the gain may be luck. Every target lost money; the S&P 500 made +55.5%.

## Real money switched (Dec 30 2026)

From Dec 30, 2026 the Schwab bot trades trend-and-dip with real money (the S&P 500 version, whole
SPYM shares at 3:55pm; `bot/trend-runner.js`), the user's choice after the small-wins test. Day
trading stays available (`node bot/schwab-bot.js daytrade`). The bot's S&P 500 practice matched the
closing prices on all 4 of its days (Dec 23–29). Deciding at 3:55pm instead of at the close gave a
different answer on 2 of 60 days for SPY and 1 of 60 for QQQ (Oct–Dec 2026 five-minute data), in both
directions; on Dec 29 the Nasdaq-100 practice bought on a 3:55pm weak close (14% up its range) that
finished at 24%. The Nasdaq-100 version keeps practising with a pretend $1,000.

## Day trading plus trend-and-dip at the close (Dec 31 2026)

After one day of trend-and-dip only (Dec 30: cash, correctly), the user asked to keep day trading and
use trend-and-dip at the end of the day with real orders. With about $200 and whole shares the two
can't share the money, so trend-and-dip now decides the overnight parking (`parkCash` in
`bot/runner.js`): at about 3:56pm, spare cash buys whole SPYM shares if SPY is above its 200-day
average or closing weak, and they're sold after the next open for day trading. The market-mood check
no longer blocks parking (the rule buys weak closes on purpose; VIX filters didn't help it, round 2).
Day trading's replays still lose (−34.9% on $200, Jan 2024 – Sep 2026). `trenddip` (hold only)
remains available.

## Paper test check-ins

- **Dec 26 2026** (closes through Dec 24): trend-and-dip bought 2 SPYM at the Dec 24 close, when the
  S&P 500 closed back above its 200-day average: pretend $202 → $201.97 (just the trading cost so far;
  holding SPYM +1.6%). The Nasdaq-100 is still below its average, so the QQQM account is in cash
  ($1,000; holding +1.7%). The bot's own practice also bought on Dec 24, so the two agree.
  Note: the website and the bot average plain closing prices; the research above used
  dividend-adjusted prices, whose average sits about 0.5% lower (on Dec 23 the S&P was above the
  adjusted average but below the plain one, so the research data would have bought a day earlier).
  Over 2013–2026 the two disagree on 1.6% of days for SPY and 0.7% for QQQ, and the results are
  about the same (SPY +13.5%/yr adjusted vs +12.6% plain, but +10.8% vs +11.1% in 1994–2012; QQQ
  +19.6% vs +19.7%), so the plain version stays.
  Dip buying since Dec 16: $102 → $103.40 (1 trade, won); $1,000 three at a time → $1,024.78
  (4 trades, all won); the S&P 500 rose 6.3% over the same days. Meme coins since Dec 18 ($102 each):
  follow the line $101.35, buy the dip $102.00, breakout $100.20.

## Ideas to test next

- Weak-close rule across several index funds at once (SPY, QQQ, IWM, DIA), so the money is invested more often.
- Partial leverage (for example half QQQM, half TQQQ) with the trend-and-dip rule, judged on 1999–2012 crashes.
- Monthly momentum rotation between sector funds.
- "Stocks in play" opening-range breakouts chosen by first-minutes volume (published by Zarattini, Barbon and Aziz),
  once enough 5-minute history has been collected (Yahoo keeps only 60 days).
- Turn of month combined with the trend filter.
