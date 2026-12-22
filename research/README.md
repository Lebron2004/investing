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

## Ideas to test next

- Weak-close rule across several index funds at once (SPY, QQQ, IWM, DIA), so the money is invested more often.
- Partial leverage (for example half QQQM, half TQQQ) with the trend-and-dip rule, judged on 1999–2012 crashes.
- Volatility filters: buy dips only when VIX is high, or step aside when VIX spikes.
- Monthly momentum rotation between sector funds.
- "Stocks in play" opening-range breakouts chosen by first-minutes volume (published by Zarattini, Barbon and Aziz),
  once enough 5-minute history has been collected (Yahoo keeps only 60 days).
- Turn of month combined with the trend filter.
