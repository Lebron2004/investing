# StockWise

A stock-tracking and trading-education site:

- **My Portfolio**: import a positions CSV from your broker (Fidelity, Schwab, Vanguard, E*TRADE, …) or type holdings in. You get a step-by-step action plan: what to sell, trim, rebalance or buy more of, with share counts and a "sell if below" price for each holding. Your holdings never leave your browser.
- **Watchlist**: track stocks with live prices plus a short-term and long-term rating for each.
- **Stock analyzer**: candlestick chart (20/50/200-day averages, RSI, volume) and 0–100 scores where every point is explained. You also get a buy zone, stop-loss, three profit targets, how many shares to buy for *your* account, and a step-by-step plan for when to sell.
- **Top Ideas**: separate **Short-term buys** and **Long-term buys** lists across 133 large US stocks in all 11 sectors.
  - *Short-term* finds the chart setup (breakout, pullback, oversold bounce, momentum), checks strength vs. the S&P 500, and penalizes upcoming earnings. Each pick has a hold time, stop and targets.
  - *Long-term* is half price trend, half business fundamentals: quality, growth, value and analyst targets, graded A–F from Yahoo Finance company data.
  - The rest of Top Ideas: A *Sector strength* panel ranks the sectors by their sector ETF (XLK, XLF, XLV, …). Sector filters, top picks, and a sortable table of every stock (price, day, 1-month, 1-year, score).
- **Money Planner**: enter how much money you have, your risk style and goal. You get a split into cash, index funds, long-term picks and swing trades, with exact share counts.
- **Practice Trading** (paper trading): open a fake-money account and trade real stocks at real prices.
  - Market, limit and stop-loss orders, which fill when later daily candles reach them, gaps included.
  - A coach grades every buy on size, stop-loss, signals and earnings.
  - Positions, history, a report card, and your account charted against the S&P 500.
- **Sizer & Trade Tracker**: the 1%-risk calculator with a scale-out selling plan. Click *Track this trade* and it replays every daily candle since your buy date. It marks when targets or the stop were hit, trails the stop as you profit, and tells you each day to **Hold**, **Watch**, or **Sell N shares**, with a chart and a day-by-day log.
- **Day Trade Desk**: the day's day-trade candidates for your budget.
  - Picks are ranked by StockWise's own machine-learning model: logistic regression trained on ~55k past trading days, then tested on recent days it never saw.
  - Also uses live momentum, relative volume and VWAP.
  - Each pick has an entry, stop, targets and a share count sized to your risk.
  - Time-of-day tips and daily loss and PDT rules.
  - Opens as a narrow **side panel** next to your charts and refreshes on its own: every 30 s with a free Finnhub key, otherwise when the site updates.
- **Install as an app**: StockWise is installable (Chrome/Edge install icon, Safari "Add to Dock") and opens in its own window.
- **Signal Line** (Tools page): a buy / hold / sell line for your own candle charts, which you can switch on or off anytime.
  - Downloads for **TradingView** (`public/tools/stockwise-signal.pine`) and **thinkorswim** (`public/tools/stockwise-signal.ts`), with install steps.
  - Built into StockWise's stock charts with an on/off switch.
  - Green line under price = hold (trailing stop), red line above = sell / stay out, plus BUY / SELL / WAIT labels.
  - It is an ATR trailing line (SuperTrend 14 / 3) with a 200-bar trend filter, and it is tested to match TradingView's `ta.supertrend` bar for bar.
- **Trading Class** (in the Academy): a hands-on, step-by-step class on a real historical chart with the stock name hidden.
  - You read the trend, name the setup, place a stop, pick a target and size the position, with coach feedback and a *Show me how* button on every step.
  - Then you trade it day by day and get a results review with an R-multiple, a checklist, and a comparison against following the plan exactly.
- **Academy**: 18 lessons in 6 modules (basics, long-term investing, charts, indicators, risk management, building a plan), each with a quiz and progress tracking.

> Educational tool, not financial advice. Signals use price history plus company fundamentals (no news).

## Put it on GitHub Pages (free hosting)

1. In this repo on GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Open the **Actions** tab, pick **Deploy site**, and click **Run workflow** (or push any commit).
3. After a minute or two the site is live at `https://<your-username>.github.io/<repo-name>/`.

GitHub Pages can only host files and can't run `server.js`. So the workflow in `.github/workflows/deploy.yml` downloads fresh prices and publishes them with the site. It runs on every push and **every 15 minutes while the market is open**, plus once after the close. Company fundamentals are cached and refreshed about once a day.

**Staying fresh in the browser:**
- Open pages check for new prices every minute and update themselves.
- If you're typing (an order, a form), a **New prices · Refresh** button appears instead, so nothing gets wiped.
- For **real-time prices**, paste a free [Finnhub](https://finnhub.io/register) API key under *Your account → Real-time prices* on the Watchlist page. The stocks on the page you're viewing then update every ~30 seconds, and practice trades fill at the live price.

**Tracking more stocks:** the site includes 133 big stocks plus 17 ETFs (broad market and the 11 sector funds). To add others (for example, ones you own), list them in [`symbols.txt`](symbols.txt), one per line, and commit. They show up after the next run.

**Visit counter:** the site can count visits anonymously with [GoatCounter](https://www.goatcounter.com) (free, no cookies, so no cookie banner). Your GoatCounter dashboard then shows how many people visit, which pages they use and where they came from, and the site footer shows the total.
1. Sign up at goatcounter.com and pick a code (your dashboard becomes `https://<code>.goatcounter.com`).
2. In GoatCounter's settings, turn on **Allow adding visitor counts on your website** (for the footer total).
3. Put the code in `GOATCOUNTER` at the top of [`public/js/analytics.js`](public/js/analytics.js) and commit.

**Stats page:** StockWise has its own stats page at `#/stats` (not in the menu): visits per day, most-used pages, where visitors come from, devices and countries. GoatCounter still does the counting; the site build reads the numbers from GoatCounter's API. To switch it on, create a GoatCounter API key with only **Read statistics** ticked (your account name at the top → API), and save it in GitHub as a repository secret named `GOATCOUNTER_TOKEN` (Settings → Secrets and variables → Actions). The key stays in GitHub Actions and is never published. Opening the stats page doesn't count as a visit.

**Own tracker:** StockWise can also count visits with its own tracker, a small Cloudflare Worker with a database (separate repository: `stockwise-tracker`, see its README). Set `TRACKER` in `public/js/analytics.js` to its address and the Stats page switches to live numbers from it: people on the site now, people and page views per day, pages, where visitors came from, countries, devices, systems and browsers. GoatCounter keeps counting alongside until you set `GOATCOUNTER` to `''`.

Visits from your own computer (`localhost`) aren't counted. A visit counts once per person per page per session, so the total is page visits, not people.

**Link previews:** `public/og.png` and the tags at the top of `public/index.html` make shared links show a picture and description. If the site moves to a new address, update `og:url` and `og:image` there.

> Pages on a **private** repo needs a paid GitHub plan. On a free account, make the repo public. Your portfolio is still private, because it's stored only in your browser and never in the repo.

## Run it on your computer

Requires Node.js 18+. No `npm install` is needed because there are no dependencies.

```bash
npm start            # http://localhost:3000, live prices from Yahoo Finance
npm run demo         # simulated prices, works offline
npm test
```

If Yahoo Finance can't be reached, the server falls back to simulated data and the UI shows a "Demo data" warning.

Optional: the Copy Trades page reads Congress members' trade reports, which are PDFs. To load real ones
on your own computer, install Python 3 and run `pip install -r requirements.txt`. The GitHub Pages build
does this automatically.

## How it works

| File | Purpose |
| --- | --- |
| `server.js` | Local server: static files + `/api/history`, `/api/batch`, `/api/search` (10-min cache) |
| `lib/market-data.js` | Price downloads: Yahoo Finance → Stooq → demo fallback |
| `scripts/build-static.js` | Builds the GitHub Pages version into `dist/` with prices baked in |
| `.github/workflows/deploy.yml` | Tests, builds and deploys to Pages on push and on a schedule |
| `public/js/lib/portfolio.js` | Broker CSV import and the portfolio action rules |
| `lib/fundamentals.js` | Company fundamentals (P/E, growth, margins, debt, analyst targets, earnings date) from Yahoo |
| `public/js/lib/scan.js` | Compact per-stock summaries for Top Ideas / Planner (`/api/scan` or `data/scan.json`) |
| `public/js/lib/paper.js` | Practice-trading engine: fills, limit/stop orders, average cost, equity curve, coach |
| `public/js/lib/signal.js` | Signal Line (same rules as the TradingView / thinkorswim files in `public/tools/`) |
| `public/js/lib/daymodel.js` | Day-trade AI: features, logistic regression training, holdout metrics |
| `public/js/lib/daytrade.js` | Desk: market clock, intraday snapshot (VWAP, opening range, RVOL), ranking, plans, tips |
| `public/js/lib/classroom.js` | Trading Class: picks historical setups and grades each decision |
| `public/js/lib/tracker.js` | Candle-by-candle trade replay (targets, closing stop, trailing stop) |
| `public/js/lib/indicators.js` | SMA, EMA, RSI, MACD, ATR, Bollinger, pivots |
| `public/js/lib/analysis.js` | Scoring rules, support/resistance, trade and long-term plans |
| `public/js/lib/sizing.js` | Position sizing, sell plans, portfolio allocation |
| `public/js/lib/lessons.js` | Academy curriculum |
| `public/js/views/*` | One file per page |

Your account size, risk style, watchlist, portfolio and lesson progress are saved in your browser (localStorage).
